import { evaluateTurn, computeStats, playerCode, normalizeDart } from './engine.js';
import { parseDartLine, placeDart, settleDraft, removeLastDart, emptyDraft } from './input.js';
import { getAllData, createMatch, saveDraft, commitTurn, undoLastTurn,
  renamePlayer, mergePlayers, replaceWithBackup, prepareArchiveMerge, importBackups } from './db.js';
import { exportXlsx, exportBackup, selectMatchData } from './export.js';

const state = {data:{players:[],matches:[],turns:[]},activeId:null,detailId:null,busy:false,view:'setup',selectedIds:new Set(),statsFilter:{initialScore:'all',checkout:'all'},draft:[null,null,null],draftKey:null,mult:1,editSlot:null};
const $ = id => document.getElementById(id);
const safe = value => String(value ?? '').replace(/&/g,'&amp;').replace(/</g,'&lt;')
  .replace(/>/g,'&gt;').replace(/"/g,'&quot;').replace(/'/g,'&#39;');
const date = iso => iso ? new Intl.DateTimeFormat('it-IT',{dateStyle:'short',timeStyle:'short'}).format(new Date(iso)) : '—';
const fmt = value => new Intl.NumberFormat('it-IT',{maximumFractionDigits:2}).format(value);
/** Nome a video; con omonimi aggiunge il codice breve derivato dall'ID. */
const playerName = id => {
  const player=state.data.players.find(p=>p.id===id);
  if(!player)return 'Giocatore sconosciuto';
  const key=player.name.toLocaleLowerCase('it');
  const homonym=state.data.players.some(p=>p.id!==id&&p.name.toLocaleLowerCase('it')===key);
  return homonym?`${player.name} · #${playerCode(id)}`:player.name;
};
const NEW_PLAYER='__new__';
const sortedPlayers = () => [...state.data.players].sort((a,b)=>a.name.localeCompare(b.name,'it')||a.id.localeCompare(b.id));
const activeMatch = () => state.data.matches.find(m=>m.id===state.activeId);
function notify(message,error=false){
  const el=$('notification'); el.textContent=message; el.classList.toggle('error',error);el.hidden=false;
}
function clearNotice(){ $('notification').hidden=true; }
function view(name){
  state.view=name; clearNotice();
  document.querySelectorAll('.view').forEach(el=>{el.hidden=el.id!==`view-${name}`;});
  document.querySelectorAll('.tab').forEach(el=>{
    const on=el.dataset.view===name;
    el.classList.toggle('active',on);
    if(on)el.setAttribute('aria-current','page');else el.removeAttribute('aria-current');
  });
  window.scrollTo({top:0,behavior:'instant'});
}
async function refresh(){
  state.data=await getAllData();
  state.selectedIds=new Set([...state.selectedIds].filter(id=>state.data.matches.some(m=>m.id===id)));
  renderSetupKnownNames();renderGame();renderHistory();renderStats();
}
/** Ogni giocatore si sceglie per ID dall'elenco, oppure si crea un profilo nuovo. */
function setupPlayerFields(){
  const count=Number($('player-count').value);
  const previous=[...document.querySelectorAll('[data-player-slot]')].map(el=>({
    choice:el.querySelector('[data-player-choice]').value,
    name:el.querySelector('[data-player-name]').value}));
  const known=sortedPlayers();
  // Dopo l'avvio di una partita i nuovi profili diventano scelte esistenti (evita omonimi involontari).
  const pending=state.pendingChoices;state.pendingChoices=null;
  if(pending)pending.forEach((id,i)=>{previous[i]={choice:id,name:''};});
  $('player-inputs').innerHTML=Array.from({length:count},(_,i)=>{
    const prev=previous[i];
    const choice=prev && (prev.choice===NEW_PLAYER || known.some(p=>p.id===prev.choice)) ? prev.choice : NEW_PLAYER;
    const options=[`<option value="${NEW_PLAYER}" ${choice===NEW_PLAYER?'selected':''}>+ Nuovo giocatore</option>`,
      ...known.map(p=>`<option value="${safe(p.id)}" ${choice===p.id?'selected':''}>${safe(p.name)} · #${playerCode(p.id)}</option>`)].join('');
    return `<div class="player-name" data-player-slot="${i}"><span class="number-chip">${i+1}</span>
      <div class="player-pick">
        <label class="field">Giocatore ${i+1}
          <select data-player-choice="${i}" aria-label="Giocatore ${i+1}">${options}</select></label>
        <label class="field" ${choice===NEW_PLAYER?'':'hidden'}>Nome nuovo giocatore
          <input name="player-${i}" data-player-name type="text" maxlength="48" autocomplete="off"
            placeholder="Nome giocatore" value="${safe(prev?.name||'')}" ${choice===NEW_PLAYER?'required':''} /></label>
      </div></div>`;
  }).join('');
}
function readPlayerChoices(){
  return [...document.querySelectorAll('[data-player-slot]')].map(el=>{
    const choice=el.querySelector('[data-player-choice]').value;
    return choice===NEW_PLAYER ? {name:el.querySelector('[data-player-name]').value} : {id:choice};
  });
}
function renderSetupKnownNames(){ setupPlayerFields(); }
function recentTurns(matchId){
  return state.data.turns.filter(t=>t.matchId===matchId).sort((a,b)=>b.sequence-a.sequence);
}
const SECTOR_SPECIAL=['B25','B50','MISS'];
const dartLabel=d=>d?normalizeDart(d).label:'';
const dartPoints=d=>d?normalizeDart(d).points:null;
const isTypingTarget=el=>el&&(el.tagName==='TEXTAREA'||el.tagName==='SELECT'||(el.tagName==='INPUT'&&!['checkbox','radio','button','submit'].includes(el.type))||el.isContentEditable);
const currentPlayerScore=m=>m.scores[m.playerIds[m.currentPlayerIndex]];
/** Allinea la bozza in memoria alla partita attiva (nuovo turno o partita diversa). */
function syncDraft(match){
  const key=match?`${match.id}:${match.turnCounter}`:null;
  if(state.draftKey===key)return;
  state.draftKey=key;state.mult=1;state.editSlot=null;
  state.draft=match?(match.pendingDraft??emptyDraft()).map(d=>d?{sector:d.sector,multiplier:d.multiplier}:null):emptyDraft();
  while(state.draft.length<3)state.draft.push(null);
}
function keypadHtml(){
  const nums=Array.from({length:20},(_,i)=>`<button type="button" class="key key-num" data-key-sector="${i+1}">${i+1}</button>`).join('');
  return `<div class="keypad" id="keypad">
    <div class="mult-row" role="group" aria-label="Moltiplicatore del prossimo tiro">
      <button type="button" class="key key-mult" data-key-mult="1" aria-pressed="true">Singolo</button>
      <button type="button" class="key key-mult" data-key-mult="2" aria-pressed="false">Doppio</button>
      <button type="button" class="key key-mult" data-key-mult="3" aria-pressed="false">Triplo</button>
    </div>
    <div class="num-grid">${nums}</div>
    <div class="special-row">
      <button type="button" class="key key-bull" data-key-sector="B25">25<small>Bull</small></button>
      <button type="button" class="key key-bull" data-key-sector="B50">50<small>Bullseye</small></button>
      <button type="button" class="key key-miss" data-key-sector="MISS">0<small>Fuori</small></button>
      <button type="button" class="key key-back" id="key-back" aria-label="Cancella ultimo tiro">⌫</button>
    </div></div>`;
}
function turnPanelHtml(match){
  const playingId=match.playerIds[match.currentPlayerIndex];
  const slots=[0,1,2].map(i=>`<button type="button" class="dart-slot" data-slot="${i}" aria-label="Tiro ${i+1}">
      <span class="slot-n">TIRO ${i+1}</span><span class="slot-label" data-slot-label="${i}">—</span><span class="slot-pts" data-slot-pts="${i}"></span></button>`).join('');
  return `<div class="panel turn-panel">
    <div class="turn-title"><div><p class="turn-label">Tocca a</p><h3>${safe(playerName(playingId))}</h3></div>
      <div class="turn-label">RESIDUO ${match.scores[playingId]} PT</div></div>
    <div class="dart-slots" id="dart-slots">${slots}</div>
    <div class="preview"><div><p class="subtle">Anteprima del turno</p><strong id="preview-result">—</strong></div>
      <div id="preview-remaining" class="subtle" aria-live="polite"></div></div>
    <div class="kbd-entry">
      <label class="field" for="dart-code">Inserimento da tastiera</label>
      <div class="kbd-row"><input id="dart-code" type="text" autocomplete="off" autocapitalize="characters" spellcheck="false"
        enterkeyhint="done" placeholder="es. T20 ↵  oppure  T20 T19 D16 ↵" aria-describedby="kbd-help" />
        <span id="dart-code-hint" class="kbd-parse" aria-live="polite"></span></div>
      <p id="kbd-help" class="kbd-help"><kbd>T20</kbd> triplo · <kbd>D16</kbd> doppio · <kbd>5</kbd> singolo · <kbd>25</kbd>/<kbd>50</kbd> bull · <kbd>0</kbd> fuori ·
        <kbd>Invio</kbd> aggiunge o conferma il turno · <kbd>⌫</kbd> (campo vuoto) cancella l’ultimo tiro · <kbd>Esc</kbd> azzera · <kbd>Ctrl</kbd>+<kbd>Z</kbd> annulla</p>
    </div>
    ${keypadHtml()}
    <div class="actions"><button type="button" class="btn btn-primary" id="confirm-turn">Conferma turno →</button>
      <button type="button" class="btn btn-secondary" id="reset-darts">Azzera tiri</button></div>
  </div>`;
}
function renderGame(){
  const match=activeMatch(), host=$('game-content');
  const refocus=document.activeElement?.id==='dart-code';
  if (!match) {
    syncDraft(null);
    $('game-mode').textContent='301 / 501';
    host.innerHTML=`<div class="panel empty"><h3>Nessuna partita selezionata</h3>
      <p>Inizia una nuova partita oppure riprendi un incontro dallo storico.</p>
      <button class="btn btn-primary" data-view="setup">Crea una partita</button></div>`;
    return;
  }
  syncDraft(match);
  $('game-mode').textContent=`${match.initialScore} · ${match.checkout==='double'?'Double-out':'Straight-out'}`;
  $('game-kicker').textContent=match.status==='completed'?'PARTITA CONCLUSA':`TURNO ${match.turnCounter+1}`;
  const playingId=match.playerIds[match.currentPlayerIndex];
  const tiles=match.playerIds.map(id=>`<div class="score-card ${id===playingId?'active':''}">
    <span class="caption">${id===playingId&&match.status==='in_progress'?'● AL TIRO':'GIOCATORE'}</span>
    <strong>${safe(playerName(id))}</strong><span class="score">${match.scores[id]}</span>
    <span class="caption">punti rimanenti</span></div>`).join('');
  const recent=recentTurns(match.id);
  const undo=`<button type="button" id="undo-turn" class="btn btn-ghost" ${!match.turnCounter?'disabled':''}>↶ Annulla ultimo turno</button>`;
  const finished=match.status==='completed'
    ? `<div class="panel completed"><p class="eyebrow">GAME SHOT!</p><h3>Vince ${safe(playerName(match.winnerId))} 🎯</h3>
      <p class="subtle">Chiusura valida. La partita è salvata nello storico.</p></div>`
    : '';
  const active=match.status==='in_progress' ? turnPanelHtml(match) : '';
  const recentHtml=recent.length?`<div class="last-turns"><h3>Ultimi turni</h3><div class="recent-list">`+
    recent.slice(0,6).map(t=>`<div class="recent-item"><span>#${t.sequence} · ${safe(playerName(t.playerId))} · ${t.darts.map(d=>safe(d.label)).join(' / ')}</span>
    <strong>${t.bust?'BUST':t.win?'VITTORIA':`−${t.creditedPoints}`}</strong></div>`).join('')+`</div></div>`:'';
  host.innerHTML=`<div class="score-grid">${tiles}</div>${finished}${active}
    <div class="game-foot">${undo}<button type="button" class="btn btn-ghost" data-view="history">Storico partite ↗</button></div>${recentHtml}`;
  if(match.status==='in_progress'){
    updateTurnUI(false);
    if(refocus)$('dart-code')?.focus();
  }
}
/** Aggiorna caselle, tastierino e anteprima senza ricostruire il pannello (il focus resta dov'è). */
function updateTurnUI(shouldPersist=true){
  const match=activeMatch();
  if(!match||match.status!=='in_progress'||!$('dart-slots'))return;
  let settled;
  try { settled=settleDraft(currentPlayerScore(match),state.draft,match.checkout); }
  catch(error){ notify(error.message,true); state.draft=emptyDraft(); settled=settleDraft(currentPlayerScore(match),state.draft,match.checkout); }
  state.draft=settled.draft;
  const result=settled.result;
  if(state.editSlot!=null && state.draft[state.editSlot]==null)state.editSlot=null;
  const nextSlot=state.editSlot ?? (result.complete?-1:state.draft.findIndex(d=>d==null));
  for(let i=0;i<3;i++){
    const d=state.draft[i];
    const slot=document.querySelector(`[data-slot="${i}"]`);
    slot.classList.toggle('filled',!!d);
    slot.classList.toggle('next',i===nextSlot);
    slot.classList.toggle('editing',i===state.editSlot);
    slot.classList.toggle('inactive',!d && result.complete);
    slot.disabled=!d;
    slot.setAttribute('aria-label',d?`Tiro ${i+1}: ${dartLabel(d)}, ${dartPoints(d)} punti. Tocca per correggere`:`Tiro ${i+1}: vuoto`);
    document.querySelector(`[data-slot-label="${i}"]`).textContent=d?dartLabel(d):(i===nextSlot?'…':'—');
    document.querySelector(`[data-slot-pts="${i}"]`).textContent=d?`${dartPoints(d)} pt`:'';
  }
  const locked=result.complete && state.editSlot==null;
  document.querySelectorAll('#keypad [data-key-sector]').forEach(b=>{
    b.disabled=locked;
  });
  document.querySelectorAll('#keypad [data-key-mult]').forEach(b=>{
    const on=Number(b.dataset.keyMult)===state.mult;
    b.setAttribute('aria-pressed',String(on));b.disabled=locked;
  });
  $('key-back').disabled=!state.draft.some(Boolean);
  $('keypad').dataset.mult=String(state.mult);
  const score=$('preview-result'),remaining=$('preview-remaining');
  score.className='';
  if(result.bust){score.textContent='BUST · 0 punti';score.className='bust';}
  else if(result.win){score.textContent='GAME SHOT!';score.className='win';}
  else score.textContent=`${result.creditedPoints} punti`;
  remaining.textContent=`Residuo: ${result.remainingScore} · ${state.editSlot!=null?`Correggi il tiro ${state.editSlot+1}`:result.complete?'Turno pronto per la conferma':`Mancano ${result.missingDarts} tiro/i`}`;
  const confirmBtn=$('confirm-turn');
  confirmBtn.disabled=!result.complete||state.busy;
  confirmBtn.classList.toggle('ready',result.complete);
  if(shouldPersist){
    saveDraft(match.id,match.turnCounter,state.draft).catch(e=>notify(`Bozza non salvata: ${e.message}`,true));
  }
}
/** Aggiunge (o corregge) un tiro tramite il motore: la validazione resta in engine.js. */
function addDart(dart){
  const match=activeMatch();
  if(!match||match.status!=='in_progress'||state.busy)return false;
  try {
    const out=placeDart(currentPlayerScore(match),state.draft,dart,match.checkout,state.editSlot);
    state.draft=out.draft;state.editSlot=null;state.mult=1;clearNotice();
    updateTurnUI();
    if(navigator.vibrate)try{navigator.vibrate(12);}catch{}
    return true;
  } catch(error){ notify(error.message,true); return false; }
}
function removeLast(){
  if(state.editSlot!=null){state.editSlot=null;updateTurnUI(false);return;}
  if(!state.draft.some(Boolean))return;
  state.draft=removeLastDart(state.draft);state.mult=1;clearNotice();updateTurnUI();
}
function resetDarts(){
  state.draft=emptyDraft();state.mult=1;state.editSlot=null;clearNotice();updateTurnUI();
}
async function confirmTurn(){
  const m=activeMatch();if(!m||m.status!=='in_progress'||state.busy)return;
  const result=evaluateTurn(currentPlayerScore(m),state.draft,m.checkout);
  if(!result.complete){notify(`Mancano ${result.missingDarts} tiro/i: usa 0 per un tiro fuori bersaglio.`,true);return;}
  state.busy=true;$('confirm-turn').disabled=true;
  try {await commitTurn(m.id,m.turnCounter,state.draft);await refresh();clearNotice();}
  catch(e){notify(e.message,true);$('confirm-turn')?.removeAttribute('disabled');}
  finally{state.busy=false;}
}
async function undoTurn(){
  const m=activeMatch();if(!m||!m.turnCounter||state.busy)return;
  if(!confirm('Annullare l’ultimo turno confermato?'))return;
  state.busy=true;
  try {await undoLastTurn(m.id);state.draftKey=null;await refresh();notify('Ultimo turno annullato.');}
  catch(e){notify(e.message,true);}finally{state.busy=false;}
}
/** Gestione del campo "Inserimento da tastiera". */
function updateCodeHint(){
  const input=$('dart-code'),hint=$('dart-code-hint');if(!input||!hint)return;
  const text=input.value.trim();
  hint.className='kbd-parse';
  if(!text){hint.textContent='';return;}
  try {
    const darts=parseDartLine(text);
    hint.textContent='→ '+darts.map(d=>`${dartLabel(d)} (${dartPoints(d)})`).join(' · ');
  } catch { hint.textContent='?';hint.classList.add('invalid'); }
}
function submitCode(input){
  const text=input.value.trim();
  if(!text){confirmTurn().catch(e=>notify(e.message,true));return;}
  let darts;
  try { darts=parseDartLine(text); } catch(error){ notify(error.message,true); return; }
  for(const d of darts){ if(!addDart(d))return; }
  input.value='';updateCodeHint();
}
function handleGameKeydown(event){
  if(state.view!=='game')return;
  const match=activeMatch();if(!match||match.status!=='in_progress')return;
  const inCode=event.target.id==='dart-code';
  if(inCode){
    if(event.key==='Enter'){event.preventDefault();submitCode(event.target);return;}
    if(event.key==='Escape'){event.preventDefault();event.target.value='';updateCodeHint();resetDarts();return;}
    if(event.key==='Backspace'&&!event.target.value){event.preventDefault();removeLast();return;}
    if((event.ctrlKey||event.metaKey)&&event.key.toLowerCase()==='z'&&!event.target.value){
      event.preventDefault();
      if(state.draft.some(Boolean))removeLast();else undoTurn().catch(e=>notify(e.message,true));
    }
    return;
  }
  if(isTypingTarget(event.target)||event.altKey)return;
  if((event.ctrlKey||event.metaKey)&&event.key.toLowerCase()==='z'){
    event.preventDefault();
    if(state.draft.some(Boolean))removeLast();else undoTurn().catch(e=>notify(e.message,true));
    return;
  }
  if(event.ctrlKey||event.metaKey)return;
  if(event.key==='Backspace'){event.preventDefault();removeLast();return;}
  if(event.key==='Escape'){resetDarts();return;}
  if(event.key==='Enter'&&!event.target.closest?.('button')){event.preventDefault();confirmTurn().catch(e=>notify(e.message,true));return;}
  // Qualsiasi carattere utile porta il focus nel campo di inserimento.
  if(event.key.length===1&&/[0-9sdtbmxSDTBMX]/.test(event.key)){
    const input=$('dart-code');if(!input)return;
    event.preventDefault();input.focus();input.value+=event.key;updateCodeHint();
  }
}
function updateSelectionStatus(){
  const count=state.selectedIds.size;
  $('selection-status').textContent=`${count} ${count===1?'partita selezionata':'partite selezionate'} su ${state.data.matches.length}`;
  $('export-all').disabled=count===0;
  $('export-selected-json').disabled=count===0;
  $('select-all').disabled=state.data.matches.length===0 || count===state.data.matches.length;
  $('select-none').disabled=count===0;
}
function selectedData(){ return selectMatchData(state.data, state.selectedIds); }
function renderHistory(){
  const host=$('history-content');
  updateSelectionStatus();
  const matches=[...state.data.matches].sort((a,b)=>b.createdAt.localeCompare(a.createdAt));
  if(!matches.length){host.innerHTML='<div class="panel empty"><h3>Nessuna partita archiviata</h3><p>Le tue partite appariranno qui non appena ne inizierai una.</p></div>';return;}
  host.innerHTML=matches.map(m=>{
    const detail=state.detailId===m.id;
    const turns=recentTurns(m.id).reverse();
    const names=m.playerIds.map(pid=>safe(playerName(pid))).join(' · ');
    const detailHTML=detail?`<div class="table-scroll"><table class="detail-table">
      <thead><tr><th>Turno</th><th>Giocatore</th><th>Tiri</th><th>Lanciati</th><th>Accreditati</th><th>Residuo</th><th>Esito</th></tr></thead><tbody>`+
      turns.map(t=>`<tr><td>${t.sequence}</td><td>${safe(playerName(t.playerId))}</td><td>${t.darts.map(d=>safe(d.label)).join(' / ')}</td>
      <td>${t.rawPoints}</td><td>${t.creditedPoints}</td><td>${t.endScore}</td><td>${t.bust?'Bust':t.win?'Vittoria':'OK'}</td></tr>`).join('')+
      `</tbody></table></div>`:'';
    return `<article class="history-card">
      <div class="history-top"><label class="match-select"><input type="checkbox" data-match-select="${safe(m.id)}" ${state.selectedIds.has(m.id)?'checked':''} aria-label="Seleziona partita ${safe(date(m.createdAt))}: ${safe(names)}" /><span>Seleziona</span></label><div><p class="eyebrow">${safe(date(m.createdAt))}</p>
        <h3>${m.initialScore} · ${m.checkout==='double'?'Double-out':'Straight-out'}</h3>
        <p class="meta">${names}</p><p class="meta">${m.status==='completed'?`Vincitore: ${safe(playerName(m.winnerId))}`:'Partita sospesa / in corso'} · ${m.turnCounter} turni</p></div>
        <span class="badge ${m.status==='in_progress'?'live':''}">${m.status==='completed'?'Conclusa':'In corso'}</span></div>
      <div class="history-actions">
        ${m.status==='in_progress'?`<button class="btn btn-primary small-btn" data-action="resume" data-id="${safe(m.id)}">Riprendi</button>`:''}
        <button class="btn btn-secondary small-btn" data-action="details" data-id="${safe(m.id)}" aria-expanded="${detail}">${detail?'Chiudi dettagli':'Mostra turni'}</button>
        <button class="btn btn-ghost small-btn" data-action="export-match" data-id="${safe(m.id)}">Excel partita</button>
      </div>${detailHTML}</article>`;
  }).join('');
}
function statsFilterBar(){
  const f=state.statsFilter;
  return `<div class="panel stats-filter"><div class="form-grid">
    <label class="field">Modalità<select data-stats-filter="initialScore">
      ${[['all','Tutte'],['301','301'],['501','501']].map(([v,l])=>`<option value="${v}" ${String(f.initialScore)===v?'selected':''}>${l}</option>`).join('')}
    </select></label>
    <label class="field">Uscita<select data-stats-filter="checkout">
      ${[['all','Tutte'],['double','Double-out'],['straight','Straight-out']].map(([v,l])=>`<option value="${v}" ${f.checkout===v?'selected':''}>${l}</option>`).join('')}
    </select></label></div></div>`;
}
function renderStats(){
  const host=$('stats-content');
  if(!state.data.players.length){host.innerHTML='<div class="panel empty"><h3>Ancora nessun giocatore</h3><p>Le statistiche appariranno qui.</p></div>';return;}
  const f=state.statsFilter, filtered=f.initialScore!=='all'||f.checkout!=='all';
  // Con un filtro attivo si mostrano solo i giocatori che hanno giocato in quella modalità.
  const stats=computeStats(state.data,f).filter(s=>!filtered||s.played||s.turns);
  const inFilter=m=>(f.initialScore==='all'||m.initialScore===Number(f.initialScore))&&(f.checkout==='all'||m.checkout===f.checkout);
  const completed=state.data.matches.filter(m=>m.status==='completed'&&inFilter(m)).length;
  const overview=`<div class="panel archive-summary"><h3>Archivio ${filtered?'filtrato':'complessivo'}</h3>
    <p class="subtle">Statistiche per ID giocatore: gli omonimi restano separati finché non li unisci.</p>
    <div class="stat-grid">${statTile('Partite concluse',completed)}
      ${statTile('Partite totali',state.data.matches.filter(inFilter).length)}
      ${statTile('Giocatori',state.data.players.length)}</div></div>`;
  const others=id=>sortedPlayers().filter(p=>p.id!==id);
  const cards=stats.length?stats.map(s=>`<article class="player-stat">
    <div class="stat-header"><div><h3>${safe(s.name)}</h3><p class="player-code">#${safe(s.code)}</p></div><span class="pill">${s.played} PARTITE</span></div>
    <div class="stat-grid">
      ${statTile('Vittorie',s.wins)}${statTile('Percentuale vittorie',fmt(s.winRate)+'%')}
      ${statTile('Media / 3 freccette',fmt(s.average3))}
      ${statTile('Media / turno',fmt(s.averageVisit))}${statTile('Miglior turno',s.bestTurn)}${statTile('Bust',s.busts)}
    </div><p class="stat-extras">Turni: ${s.turns} · Freccette: ${s.darts} · Punti accreditati: ${s.totalCredited}<br>
      Visite 100+: ${s.visits100} · 140+: ${s.visits140} · 180: ${s.visits180}</p>
    <details class="profile-tools"><summary>Gestisci profilo</summary>
    <form data-rename-form="${safe(s.id)}" class="rename-form">
      <label class="field" for="rename-${safe(s.id)}" style="flex:1 1 180px">Rinomina giocatore
        <input id="rename-${safe(s.id)}" type="text" name="name" value="${safe(s.name)}" maxlength="48" required /></label>
      <button class="btn btn-ghost" type="submit" style="align-self:end">Salva nome</button></form>
    ${others(s.id).length?`<form data-merge-form="${safe(s.id)}" class="rename-form">
      <label class="field" style="flex:1 1 180px">Unisci in questo profilo (stessa persona)
        <select name="source">${others(s.id).map(p=>`<option value="${safe(p.id)}">${safe(p.name)} · #${playerCode(p.id)}</option>`).join('')}</select></label>
      <button class="btn btn-ghost" type="submit" style="align-self:end">Unisci profili</button></form>`:''}
    </details>
  </article>`).join(''):'<div class="panel empty"><h3>Nessuna partita in questa modalità</h3></div>';
  host.innerHTML=statsFilterBar()+overview+cards;
}
function statTile(name,value){return `<div class="stat-tile"><span class="stat-value">${safe(value)}</span><span class="stat-name">${safe(name)}</span></div>`;}
async function handleClick(event){
  const tab=event.target.closest('[data-view]');
  if(tab){view(tab.dataset.view);return;}
  const action=event.target.closest('[data-action]');
  if(action){
    const id=action.dataset.id;
    if(action.dataset.action==='resume'){state.activeId=id;renderGame();view('game');}
    if(action.dataset.action==='details'){state.detailId=state.detailId===id?null:id;renderHistory();}
    if(action.dataset.action==='export-match')exportXlsx(state.data,id);
    return;
  }
  if(event.target.closest('#select-all')){state.selectedIds=new Set(state.data.matches.map(m=>m.id));renderHistory();return;}
  if(event.target.closest('#select-none')){state.selectedIds.clear();renderHistory();return;}
  if(event.target.closest('#export-all')){exportXlsx(selectedData());return;}
  if(event.target.closest('#export-selected-json')){exportBackup(selectedData(),true);return;}
  if(event.target.closest('#backup')){exportBackup(state.data);return;}
  if(event.target.closest('#persistent-storage')){
    if(!navigator.storage?.persist){notify('Il browser non supporta la richiesta di storage persistente. Usa backup JSON.',true);return;}
    const accepted=await navigator.storage.persist();
    await storageStatus();
    notify(accepted?'Storage persistente autorizzato. Esegui comunque backup periodici.':'Il browser non ha concesso lo storage persistente. Esegui backup JSON periodici.',!accepted);
    return;
  }
  if(event.target.closest('#import-trigger')){if(!state.busy)$('import-files').click();return;}
  if(event.target.closest('#restore-trigger')){if(!state.busy)$('backup-file').click();return;}
  if(event.target.closest('#undo-turn')){await undoTurn();return;}
  const key=event.target.closest('#keypad [data-key-sector]');
  if(key){
    const sector=key.dataset.keySector;
    // Bull e fuori bersaglio hanno valore fisso: il moltiplicatore non si applica.
    addDart({sector,multiplier:SECTOR_SPECIAL.includes(sector)?1:state.mult});
    return;
  }
  const mult=event.target.closest('#keypad [data-key-mult]');
  if(mult){
    const value=Number(mult.dataset.keyMult);
    state.mult=state.mult===value?1:value;updateTurnUI(false);return;
  }
  if(event.target.closest('#key-back')){removeLast();return;}
  const slot=event.target.closest('[data-slot]');
  if(slot){
    const i=Number(slot.dataset.slot);
    if(state.draft[i]){state.editSlot=state.editSlot===i?null:i;state.mult=1;updateTurnUI(false);}
    return;
  }
  if(event.target.closest('#reset-darts')){resetDarts();return;}
  if(event.target.closest('#confirm-turn')){await confirmTurn();}
}
async function handleSubmit(event){
  if(event.target.id==='new-match-form'){
    event.preventDefault();
    if(state.busy)return;
    const players=readPlayerChoices();
    const clash=players.filter(p=>p.name!=null).map(p=>p.name.trim().replace(/\s+/g,' '))
      .filter(n=>state.data.players.some(x=>x.name.toLocaleLowerCase('it')===n.toLocaleLowerCase('it')));
    if(clash.length && !confirm(`Esiste già un giocatore chiamato ${clash.join(', ')}.\nPer usare il suo storico sceglilo dall'elenco. Creare comunque un profilo nuovo (omonimo)?`))return;
    if(state.data.matches.some(m=>m.status==='in_progress') && !confirm('Ci sono partite in corso. La nuova partita non le cancellerà: potrai riprenderle dallo storico. Proseguire?'))return;
    state.busy=true;
    try {
      const m=await createMatch({initialScore:Number($('initial-score').value),checkout:$('checkout').value,players});
      state.activeId=m.id;state.pendingChoices=m.playerIds;await refresh();view('game');
    }catch(e){notify(e.message,true);}finally{state.busy=false;}
    return;
  }
  const mergeForm=event.target.closest('[data-merge-form]');
  if(mergeForm){
    event.preventDefault();
    if(state.busy)return;
    const targetId=mergeForm.dataset.mergeForm, sourceId=mergeForm.elements.source.value;
    if(!confirm(`Unire "${playerName(sourceId)}" in "${playerName(targetId)}"?\nPartite e statistiche passeranno a "${playerName(targetId)}". L'operazione non si può annullare: esegui prima un backup JSON.`))return;
    state.busy=true;
    try {const r=await mergePlayers(targetId,sourceId);await refresh();notify(`Profili uniti: ${r.matches} partite e ${r.turns} turni spostati.`);}
    catch(e){notify(e.message,true);}finally{state.busy=false;}
    return;
  }
  const form=event.target.closest('[data-rename-form]');
  if(form){
    event.preventDefault();
    try {await renamePlayer(form.dataset.renameForm,form.elements.name.value);await refresh();notify('Nome aggiornato nello storico.');}
    catch(e){notify(e.message,true);}
  }
}

/** Importa più JSON in un'unica operazione: se un file non è valido, non si scrive nulla. */
async function importFiles(event){
  const files=[...event.target.files];event.target.value='';
  if(!files.length)return;
  if(state.busy)return;
  if(files.length>100){notify('Seleziona al massimo 100 file per importazione.',true);return;}
  if(files.some(f=>!f.name.toLocaleLowerCase().endsWith('.json'))){
    notify('Sono accettati soltanto file con estensione .json.',true);return;
  }
  if(files.some(f=>f.size>25*1024*1024)||files.reduce((n,f)=>n+f.size,0)>100*1024*1024){
    notify('Limite: 25 MB per file e 100 MB complessivi.',true);return;
  }
  state.busy=true;
  try {
    const backups=[];
    for(const file of files){
      try{backups.push(JSON.parse(await file.text()));}
      catch{throw new Error(`JSON illeggibile: ${file.name}`);}
    }
    // Mostra il risultato previsto, senza toccare IndexedDB.
    const preview=prepareArchiveMerge(state.data,backups).summary;
    const dup=preview.possibleDuplicates.length
      ? `\n\nOmonimi con ID diverso (restano separati, puoi unirli da Statistiche): ${preview.possibleDuplicates.join(', ')}` : '';
    const message=`File: ${files.length}\nNuove partite: ${preview.newMatches}\nPartite aggiornate: ${preview.updatedMatches}\nGià presenti: ${preview.skippedMatches}\nNuovi giocatori: ${preview.newPlayers}${dup}\n\nConfermi l'importazione nello storico locale?`;
    if(!confirm(message))return;
    const summary=await importBackups(backups);
    await refresh();
    view('stats');
    // view() elimina le notifiche: ripristina il riepilogo dopo il cambio schermata.
    notify(`Importazione completata: ${summary.newMatches} nuove partite, ${summary.updatedMatches} aggiornate, ${summary.skippedMatches} già presenti. Statistiche aggiornate.`);
  }catch(error){notify(`Importazione annullata: ${error.message}`,true);}
  finally{state.busy=false;}
}

async function restoreFile(event){
  const file=event.target.files?.[0];event.target.value='';
  if(!file)return;
  if(file.size>25*1024*1024){notify('Il file JSON supera il limite di 25 MB.',true);return;}
  if(!confirm('Il ripristino SOSTITUIRÀ giocatori, partite e tiri locali. Hai già scaricato un backup dello storico attuale?'))return;
  state.busy=true;
  try {
    const contents=JSON.parse(await file.text());
    await replaceWithBackup(contents);
    state.activeId=null;state.detailId=null;state.selectedIds.clear();await refresh();
    const latest=[...state.data.matches].sort((a,b)=>b.createdAt.localeCompare(a.createdAt))[0];
    state.activeId=latest?.id||null;
    renderGame();view('history');notify('Backup verificato e ripristinato.');
  }catch(e){notify(`Impossibile ripristinare: ${e.message}`,true);}finally{state.busy=false;}
}
async function storageStatus(){
  const el=$('storage-status');
  if(navigator.storage?.persisted){
    try {el.textContent=await navigator.storage.persisted()?'Storage persistente attivo':'Backup periodico consigliato';}
    catch{el.textContent='Backup periodico consigliato';}
  }
}
function connection(){
  $('connection-status').textContent=navigator.onLine?'Pronta per offline':'Offline · dati locali';
}
async function init(){
  document.addEventListener('click',e=>{handleClick(e).catch(err=>notify(err.message,true));});
  document.addEventListener('submit',e=>{handleSubmit(e).catch(err=>notify(err.message,true));});
  document.addEventListener('change',event=>{
    if(event.target.matches('[data-match-select]')){
      const id=event.target.dataset.matchSelect;
      if(event.target.checked)state.selectedIds.add(id);else state.selectedIds.delete(id);
      updateSelectionStatus();
    }
    if(event.target.id==='player-count')setupPlayerFields();
    if(event.target.matches('[data-player-choice]')){
      const slot=event.target.closest('[data-player-slot]');
      const isNew=event.target.value===NEW_PLAYER;
      const input=slot.querySelector('[data-player-name]');
      input.closest('label').hidden=!isNew;input.required=isNew;
      if(isNew)input.focus();
    }
    if(event.target.matches('[data-stats-filter]')){
      state.statsFilter={...state.statsFilter,[event.target.dataset.statsFilter]:event.target.value};
      renderStats();
    }
  });
  document.addEventListener('input',event=>{if(event.target.id==='dart-code')updateCodeHint();});
  document.addEventListener('keydown',handleGameKeydown);
  $('backup-file').addEventListener('change',restoreFile);
  $('import-files').addEventListener('change',importFiles);
  window.addEventListener('online',connection);window.addEventListener('offline',connection);
  setupPlayerFields();connection();
  try {
    await refresh();
    const sorted=[...state.data.matches].sort((a,b)=>b.createdAt.localeCompare(a.createdAt));
    const match=sorted.find(m=>m.status==='in_progress') || sorted[0];
    state.activeId=match?.id??null;renderGame();
    view(match?.status==='in_progress'?'game':'setup');
    await storageStatus();
  } catch(error){notify('Database locale non disponibile: '+error.message,true);}
  if('serviceWorker' in navigator){
    navigator.serviceWorker.register('./sw.js').catch(e=>notify('Modalità offline PWA non attiva: '+e.message,true));
  }
}
init();
