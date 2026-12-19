import test from 'node:test';
import assert from 'node:assert/strict';
import {prepareArchiveMerge,validateBackup} from '../js/db.js';
import {mergePlayerProfiles} from '../js/merge.js';
import {evaluateTurn,computeStats,playerCode} from '../js/engine.js';
import {buildWorkbook} from '../js/export.js';

const started='2026-12-01T18:00:00.000Z';
const stamp=i=>new Date(Date.parse(started)+(i+1)*60000).toISOString();
const D=(sector,multiplier=1)=>({sector,multiplier});
const T60=[D('20',3),D('20',3),D('20',3)];
const empty={players:[],matches:[],turns:[]};

/** Partita a giocatori alternati; visits = [[pid, darts], ...]. turnId(i) personalizza l'ID del turno. */
function game(id,players,visits,{initialScore=301,checkout='straight',schemaVersion=2,turnId=i=>`t-${id}-${i}`}={}) {
  const ids=players.map(p=>p.id);
  const scores=Object.fromEntries(ids.map(p=>[p,initialScore]));
  const turns=[];let index=0,winner=null;
  visits.forEach((darts,i)=>{
    const pid=ids[index];
    const r=evaluateTurn(scores[pid],darts,checkout);
    assert.ok(r.complete);
    turns.push({id:turnId(i+1),matchId:id,playerId:pid,sequence:i+1,createdAt:stamp(i),startScore:scores[pid],
      endScore:r.remainingScore,rawPoints:r.rawPoints,creditedPoints:r.creditedPoints,darts:r.darts,bust:r.bust,win:r.win});
    scores[pid]=r.remainingScore;
    if(r.win)winner=pid;else index=(index+1)%ids.length;
  });
  return {app:'Darts Score Tracker',schemaVersion,
    players:players.map(p=>({createdAt:started,...p})),
    matches:[{id,initialScore,checkout,playerIds:ids,currentPlayerIndex:index,turnCounter:visits.length,scores,
      status:winner?'completed':'in_progress',winnerId:winner,createdAt:started,
      endedAt:winner?stamp(visits.length):null,pendingDraft:[null,null,null]}],
    turns};
}
// 301 straight in tre visite: 180, 60... per un solo giocatore.
const solo301=(id,p)=>game(id,[p],[T60,[D('20',3),D('20',3),D('1')]]);

test('backup v1 letto come v2: ID turni "partita:n" conservati e alias vuoti',()=>{
  const v1=game('m1',[{id:'p1',name:'Ada'}],[T60],{schemaVersion:1,turnId:i=>`m1:${i}`});
  const safe=validateBackup(v1);
  assert.equal(safe.turns[0].id,'m1:1');
  assert.deepEqual(safe.players[0].aliases,[]);
  // Le partite v1 restano unibili con nuovi turni v2 (UUID) della stessa partita.
  const longer=game('m1',[{id:'p1',name:'Ada'}],[T60,T60],{turnId:i=>i===1?'m1:1':'uuid-2'});
  const merged=prepareArchiveMerge(prepareArchiveMerge(empty,[v1]).data,[longer]);
  assert.equal(merged.summary.updatedMatches,1);
  assert.deepEqual(merged.data.turns.map(t=>t.id),['m1:1','uuid-2']);
});

test('ID turni UUID accettati, ID turni duplicati rifiutati',()=>{
  const g=game('m1',[{id:'p1',name:'Ada'}],[T60,T60]);
  assert.equal(validateBackup(g).turns[1].id,'t-m1-2');
  g.turns[1].id=g.turns[0].id;
  assert.throws(()=>validateBackup(g),/duplicati/);
});

test('unione profili: statistiche sommate, alias registrato, input invariato',()=>{
  const data=prepareArchiveMerge(empty,[solo301('m1',{id:'a',name:'Marco'}),solo301('m2',{id:'b',name:'marco'})]).data;
  const before=JSON.stringify(data);
  const {data:merged,summary}=mergePlayerProfiles(data,'a','b');
  assert.equal(JSON.stringify(data),before);
  assert.equal(summary.matches,1);assert.equal(summary.turns,2);
  assert.deepEqual(merged.players.map(p=>[p.id,p.aliases]),[['a',['b']]]);
  const s=computeStats(merged)[0];
  assert.equal(s.played,2);assert.equal(s.wins,2);
  validateBackup({app:'Darts Score Tracker',schemaVersion:2,...merged});
  // Reimportare il vecchio backup di "b" non ricrea il profilo né duplica partite.
  const again=prepareArchiveMerge(merged,[solo301('m2',{id:'b',name:'marco'}),solo301('m3',{id:'b',name:'Marco B'})]);
  assert.equal(again.summary.newPlayers,0);
  assert.equal(again.summary.skippedMatches,1);
  assert.equal(again.summary.newMatches,1);
  assert.deepEqual(again.data.matches.map(m=>m.playerIds),[['a'],['a'],['a']]);
});

test('unione profili vietata se hanno giocato nella stessa partita',()=>{
  const g=game('m1',[{id:'a',name:'Ada'},{id:'b',name:'Bea'}],[T60,T60]);
  const data=validateBackup(g);
  assert.throws(()=>mergePlayerProfiles(data,'a','b'),/stessa partita/);
  assert.throws(()=>mergePlayerProfiles(data,'a','a'),/diversi/);
  assert.throws(()=>mergePlayerProfiles(data,'a','zzz'),/non trovato/);
});

test('unione fatta su un altro dispositivo: gli alias in ingresso puntano al profilo locale',()=>{
  const local=prepareArchiveMerge(empty,[solo301('m1',{id:'a',name:'Ada'})]).data;
  // Sull'altro dispositivo "a" è stato unito in "b".
  const remote=solo301('m2',{id:'b',name:'Ada',aliases:['a']});
  const {data,summary}=prepareArchiveMerge(local,[remote]);
  assert.equal(summary.newPlayers,0);assert.equal(summary.updatedPlayers,1);
  assert.deepEqual(data.players.map(p=>[p.id,p.aliases]),[['a',['b']]]);
  assert.deepEqual(data.matches.map(m=>m.playerIds[0]),['a','a']);
  assert.deepEqual(local.players[0].aliases,[]);
});

test('statistiche filtrabili per modalità 301/501 e double/straight',()=>{
  const p={id:'p1',name:'Ada'};
  const s301=solo301('m1',p);
  const d501=game('m2',[p],[T60,T60,[D('20',3),D('19',3),D('12',2)]],{initialScore:501,checkout:'double'});
  const data=prepareArchiveMerge(empty,[s301,d501]).data;
  assert.equal(computeStats(data)[0].played,2);
  const only301=computeStats(data,{initialScore:301,checkout:'all'})[0];
  assert.equal(only301.played,1);assert.equal(only301.turns,2);
  const double501=computeStats(data,{initialScore:'501',checkout:'double'})[0];
  assert.equal(double501.played,1);assert.equal(double501.wins,1);assert.equal(double501.average3,167);
  assert.equal(computeStats(data,{checkout:'double',initialScore:301})[0].played,0);
  assert.equal(computeStats(data,'m1')[0].played,1);
  assert.throws(()=>computeStats(data,{initialScore:401}),/non valido/);
});

test('codice breve e foglio Statistiche con righe per modalità',()=>{
  assert.equal(playerCode('2f1c-7k3f'),'7K3F');
  const p={id:'p1',name:'Ada'};
  const data=prepareArchiveMerge(empty,[solo301('m1',p),
    game('m2',[p],[T60,T60,[D('20',3),D('19',3),D('12',2)]],{initialScore:501,checkout:'double'})]).data;
  const text=new TextDecoder().decode(buildWorkbook(data));
  assert.ok(text.includes('501 Double-out'));
  assert.ok(text.includes('301 Straight-out'));
  assert.ok(!text.includes('301 Double-out'));
});
