/** Unione pura di archivi GIÀ validati dal motore di gioco.
 * Non modifica i dati in input: l'applicazione IndexedDB avviene separatamente e in modo atomico.
 */
const equal = (a,b) => JSON.stringify(a) === JSON.stringify(b);

function sameTurn(a,b) {
  return a.id === b.id && a.matchId === b.matchId && a.playerId === b.playerId &&
    a.sequence === b.sequence && a.createdAt === b.createdAt &&
    a.startScore === b.startScore && a.endScore === b.endScore &&
    a.rawPoints === b.rawPoints && a.creditedPoints === b.creditedPoints &&
    a.bust === b.bust && a.win === b.win && equal(a.darts,b.darts);
}

function sameIdentity(a,b) {
  return a.id === b.id && a.initialScore === b.initialScore &&
    a.checkout === b.checkout && a.createdAt === b.createdAt && equal(a.playerIds,b.playerIds);
}

const nameKey = name => String(name).toLocaleLowerCase('it');

/** Indice ID + alias -> giocatore. Gli alias sono gli ID di profili uniti in passato. */
function indexPlayers(players) {
  const index=new Map();
  for (const p of players) {
    index.set(p.id,p);
    for (const alias of p.aliases || []) if (!index.has(alias)) index.set(alias,p);
  }
  return index;
}

/**
 * Unione pura di archivi già validati.
 * I giocatori si riconciliano SOLO per ID (o alias di un profilo unito): due omonimi con ID
 * differenti restano profili distinti e vengono segnalati come possibili duplicati.
 */
export function mergeValidatedArchives(current, archives) {
  if (!Array.isArray(archives) || archives.length === 0) throw new Error('Scegli almeno un backup JSON.');
  const data = {
    players:current.players.map(p=>({...p,aliases:[...(p.aliases||[])]})),
    matches:[...current.matches], turns:[...current.turns],
  };
  const originalPlayers=new Map(current.players.map(p=>[p.id,JSON.stringify(p.aliases||[])]));
  let byKey=indexPlayers(data.players);
  const byMatchId=new Map(data.matches.map((m,i)=>[m.id,i]));
  const turnsByMatch=new Map();
  for (const t of data.turns) {
    if (!turnsByMatch.has(t.matchId)) turnsByMatch.set(t.matchId,[]);
    turnsByMatch.get(t.matchId).push(t);
  }
  const summary={files:archives.length,newPlayers:0,updatedPlayers:0,newMatches:0,updatedMatches:0,
    skippedMatches:0,newTurns:0,possibleDuplicates:[]};

  for (const archive of archives) {
    const playersIds=new Map();
    for (const player of archive.players) {
      const incomingKeys=[player.id,...(player.aliases||[])];
      let existing=incomingKeys.map(k=>byKey.get(k)).find(Boolean);
      if (!existing) {
        const homonym=data.players.find(p=>nameKey(p.name)===nameKey(player.name));
        existing={...player,aliases:[...(player.aliases||[])]};
        data.players.push(existing);
        summary.newPlayers++;
        if (homonym && !summary.possibleDuplicates.includes(player.name)) summary.possibleDuplicates.push(player.name);
      } else {
        // Il nome locale vince; si aggiungono solo gli ID alternativi ancora sconosciuti.
        for (const key of incomingKeys) {
          if (key!==existing.id && !existing.aliases.includes(key) && !byKey.has(key)) existing.aliases.push(key);
        }
      }
      for (const key of incomingKeys) if (!byKey.has(key)) byKey.set(key,existing);
      playersIds.set(player.id,existing.id);
    }
    const inputTurns=new Map();
    for (const turn of archive.turns) {
      if (!inputTurns.has(turn.matchId)) inputTurns.set(turn.matchId,[]);
      inputTurns.get(turn.matchId).push({...turn,playerId:playersIds.get(turn.playerId)});
    }
    for (const match of archive.matches) {
      const playerIds=match.playerIds.map(id=>playersIds.get(id));
      if (new Set(playerIds).size !== playerIds.length) {
        throw new Error(`Nella partita ${match.id} due giocatori corrispondono allo stesso profilo: importazione annullata.`);
      }
      const incoming={...match,playerIds,
        winnerId:match.winnerId==null?null:playersIds.get(match.winnerId),
        scores:Object.fromEntries(match.playerIds.map(id=>[playersIds.get(id),match.scores[id]]))};
      const incomingTurns=(inputTurns.get(match.id)||[]).sort((a,b)=>a.sequence-b.sequence);
      const index=byMatchId.get(match.id);
      if (index === undefined) {
        byMatchId.set(match.id,data.matches.length);
        data.matches.push(incoming);
        data.turns.push(...incomingTurns);
        turnsByMatch.set(match.id,incomingTurns);
        summary.newMatches++;
        summary.newTurns+=incomingTurns.length;
        continue;
      }
      const existing=data.matches[index];
      if (!sameIdentity(existing,incoming)) {
        throw new Error(`Conflitto sulla partita ${match.id}: impostazioni o giocatori differenti. Nessun dato importato.`);
      }
      const previousTurns=(turnsByMatch.get(match.id)||[]).slice().sort((a,b)=>a.sequence-b.sequence);
      const common=Math.min(previousTurns.length,incomingTurns.length);
      for (let i=0;i<common;i++) {
        if (!sameTurn(previousTurns[i],incomingTurns[i])) {
          throw new Error(`Conflitto sui tiri della partita ${match.id} (turno ${i+1}). Nessun dato importato.`);
        }
      }
      if (incomingTurns.length > previousTurns.length) {
        if (existing.status==='completed') {
          throw new Error(`La partita ${match.id} risulta già conclusa con turni differenti.`);
        }
        // Una copia successiva può completare una partita presente in un vecchio backup.
        data.matches[index]=incoming;
        const extra=incomingTurns.slice(previousTurns.length);
        data.turns.push(...extra);
        turnsByMatch.set(match.id,incomingTurns);
        summary.updatedMatches++;
        summary.newTurns+=extra.length;
      } else {
        // Versione uguale o più vecchia: conserva anche l'eventuale bozza locale.
        summary.skippedMatches++;
      }
    }
  }
  for (const p of data.players) {
    if (originalPlayers.has(p.id) && originalPlayers.get(p.id)!==JSON.stringify(p.aliases)) summary.updatedPlayers++;
  }
  return {data,summary};
}

/**
 * Unisce il profilo sourceId in targetId (operazione pura, nessun effetto sui dati in ingresso).
 * Partite e turni passano a targetId; l'ID sorgente resta come alias per le importazioni future.
 */
export function mergePlayerProfiles(data, targetId, sourceId) {
  if (targetId===sourceId) throw new Error('Scegli due profili diversi.');
  const target=data.players.find(p=>p.id===targetId);
  const source=data.players.find(p=>p.id===sourceId);
  if (!target || !source) throw new Error('Giocatore non trovato.');
  if (data.matches.some(m=>m.playerIds.includes(targetId) && m.playerIds.includes(sourceId))) {
    throw new Error(`${source.name} e ${target.name} hanno giocato nella stessa partita: non possono essere la stessa persona.`);
  }
  const swap=id=>id===sourceId?targetId:id;
  let matchCount=0,turnCount=0;
  const matches=data.matches.map(m=>{
    if (!m.playerIds.includes(sourceId)) return m;
    matchCount++;
    return {...m,playerIds:m.playerIds.map(swap),winnerId:m.winnerId==null?null:swap(m.winnerId),
      scores:Object.fromEntries(Object.entries(m.scores).map(([id,v])=>[swap(id),v]))};
  });
  const turns=data.turns.map(t=>{
    if (t.playerId!==sourceId) return t;
    turnCount++;
    return {...t,playerId:targetId};
  });
  const aliases=[...new Set([...(target.aliases||[]),sourceId,...(source.aliases||[])])].filter(a=>a!==targetId);
  const players=data.players.filter(p=>p.id!==sourceId).map(p=>p.id===targetId?{...p,aliases}:p);
  return {data:{players,matches,turns},summary:{matches:matchCount,turns:turnCount,target,source}};
}
