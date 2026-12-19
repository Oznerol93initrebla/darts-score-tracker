import { CHECKOUTS, MODE_SCORES, MAX_PLAYERS, evaluateTurn, normalizeDart } from './engine.js';
import { mergeValidatedArchives, mergePlayerProfiles } from './merge.js';

const NAME = 'darts-score-tracker-v1';
const VERSION = 2;
/** Versione del formato JSON prodotto; in lettura si accettano anche i backup v1. */
export const SCHEMA_VERSION = 2;
export const SUPPORTED_SCHEMAS = [1, 2];
let dbPromise;
const requestResult = request => new Promise((resolve, reject) => {
  request.onsuccess = () => resolve(request.result);
  request.onerror = () => reject(request.error || new Error('Errore IndexedDB'));
});
const transactionDone = tx => new Promise((resolve, reject) => {
  tx.oncomplete = () => resolve();
  tx.onabort = () => reject(tx.error || new Error('Operazione annullata.'));
  tx.onerror = () => reject(tx.error || new Error('Errore salvataggio.'));
});
const uid = () => crypto.randomUUID();
const now = () => new Date().toISOString();
export function validName(name) {
  const v = String(name ?? '').trim().replace(/\s+/g, ' ');
  if (!v || v.length > 48) throw new Error('Ogni nome deve contenere da 1 a 48 caratteri.');
  return v;
}

export function openDb() {
  if (!dbPromise) dbPromise = new Promise((resolve, reject) => {
    const request = indexedDB.open(NAME, VERSION);
    request.onupgradeneeded = event => {
      const db = request.result;
      if (!db.objectStoreNames.contains('players')) db.createObjectStore('players', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('matches')) db.createObjectStore('matches', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('turns')) {
        const store = db.createObjectStore('turns', { keyPath: 'id' });
        store.createIndex('matchId', 'matchId', { unique: false });
      }
      // v1 -> v2: ogni giocatore riceve l'elenco alias (ID di profili uniti). Nessun dato rimosso.
      if (event.oldVersion >= 1 && event.oldVersion < 2) {
        const cursorRequest = request.transaction.objectStore('players').openCursor();
        cursorRequest.onsuccess = () => {
          const cursor = cursorRequest.result;
          if (!cursor) return;
          if (!Array.isArray(cursor.value.aliases)) cursor.update({ ...cursor.value, aliases: [] });
          cursor.continue();
        };
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => { dbPromise = null; reject(request.error); };
    request.onblocked = () => { dbPromise = null; reject(new Error('Chiudi le altre schede dell’app e riprova.')); };
  });
  return dbPromise;
}

export async function getAllData() {
  const db = await openDb();
  const tx = db.transaction(['players', 'matches', 'turns'], 'readonly');
  const read = Promise.all(['players','matches','turns'].map(s => requestResult(tx.objectStore(s).getAll())));
  const [players, matches, turns] = await read;
  await transactionDone(tx);
  return { players, matches, turns };
}

export async function createMatch(config) {
  const score = Number(config.initialScore);
  if (!MODE_SCORES.includes(score) || !CHECKOUTS.includes(config.checkout)) throw new Error('Modalità non valida.');
  const entries = Array.isArray(config.players) ? config.players
    : Array.isArray(config.names) ? config.names.map(name => ({ name })) : null;
  if (!entries || entries.length < 1 || entries.length > MAX_PLAYERS) {
    throw new Error('Servono da 1 a 8 giocatori.');
  }
  const wanted = entries.map(e => e && typeof e.id === 'string' && e.id ? { id: e.id } : { name: validName(e?.name) });
  const chosenIds = wanted.filter(e => e.id).map(e => e.id);
  if (new Set(chosenIds).size !== chosenIds.length) throw new Error('Lo stesso giocatore è stato scelto due volte.');
  const db = await openDb();
  const tx = db.transaction(['players','matches'], 'readwrite');
  const playersStore = tx.objectStore('players');
  const matchesStore = tx.objectStore('matches');
  const all = await requestResult(playersStore.getAll());
  const byId = new Map(all.map(p => [p.id, p]));
  const selected = [];
  for (const entry of wanted) {
    if (entry.id) {
      // Profilo esistente scelto per ID: gli omonimi restano distinti.
      if (!byId.has(entry.id)) { tx.abort(); throw new Error('Giocatore non trovato: aggiorna la pagina.'); }
      selected.push(entry.id);
    } else {
      const player = { id: uid(), name: entry.name, createdAt: now(), aliases: [] };
      playersStore.put(player);
      selected.push(player.id);
    }
  }
  const match = {
    id: uid(), initialScore: score, checkout: config.checkout,
    playerIds: selected, currentPlayerIndex: 0, turnCounter: 0,
    scores: Object.fromEntries(selected.map(id => [id, score])),
    status: 'in_progress', winnerId: null, createdAt: now(), endedAt: null,
    pendingDraft: [null,null,null],
  };
  matchesStore.put(match);
  await transactionDone(tx);
  return match;
}

export async function saveDraft(matchId, expectedTurnCounter, draft) {
  const safe = sanitizeDraft(draft);
  const db = await openDb();
  const tx = db.transaction('matches', 'readwrite');
  const store = tx.objectStore('matches');
  const match = await requestResult(store.get(matchId));
  if (match?.status === 'in_progress' && match.turnCounter === expectedTurnCounter) {
    match.pendingDraft = safe;
    store.put(match);
  }
  await transactionDone(tx);
}

function sanitizeDraft(draft) {
  if (!Array.isArray(draft) || draft.length !== 3) throw new Error('Bozza non valida.');
  return draft.map(d => d == null ? null : (() => {
    const n = normalizeDart(d);
    return { sector: n.sector, multiplier: n.multiplier };
  })());
}

export async function commitTurn(matchId, expectedTurnCounter, draft) {
  const safe = sanitizeDraft(draft);
  const db = await openDb();
  const tx = db.transaction(['matches','turns'], 'readwrite');
  const ms = tx.objectStore('matches');
  const match = await requestResult(ms.get(matchId));
  if (!match || match.status !== 'in_progress' || match.turnCounter !== expectedTurnCounter) {
    tx.abort();
    throw new Error('Turno non più attivo. Aggiorna la partita.');
  }
  const playerId = match.playerIds[match.currentPlayerIndex];
  const startScore = match.scores[playerId];
  let result;
  try {
    result = evaluateTurn(startScore, safe, match.checkout);
    if (!result.complete) throw new Error('Inserisci tutti e tre i tiri, salvo bust o vittoria.');
  } catch (error) { tx.abort(); throw error; }
  const turn = {
    id: uid(), matchId: match.id,
    playerId, sequence: match.turnCounter+1, createdAt: now(),
    startScore, endScore: result.remainingScore,
    rawPoints: result.rawPoints, creditedPoints: result.creditedPoints,
    darts: result.darts, bust: result.bust, win: result.win,
  };
  match.scores[playerId] = result.remainingScore;
  match.turnCounter += 1;
  match.pendingDraft = [null,null,null];
  if (result.win) {
    match.status = 'completed'; match.winnerId = playerId; match.endedAt = now();
  } else {
    match.currentPlayerIndex = (match.currentPlayerIndex + 1) % match.playerIds.length;
  }
  tx.objectStore('turns').add(turn);
  ms.put(match);
  await transactionDone(tx);
  return turn;
}

export async function undoLastTurn(matchId) {
  const db = await openDb();
  const tx = db.transaction(['matches','turns'], 'readwrite');
  const store = tx.objectStore('matches');
  const match = await requestResult(store.get(matchId));
  if (!match || match.turnCounter <= 0) {
    tx.abort(); throw new Error('Non ci sono turni da annullare.');
  }
  const ts = tx.objectStore('turns');
  // Ricerca per sequenza: gli ID dei turni sono UUID (v2) o "partita:n" (archivi v1).
  const matchTurns = await requestResult(ts.index('matchId').getAll(matchId));
  const turn = matchTurns.find(t => t.sequence === match.turnCounter);
  if (!turn) { tx.abort(); throw new Error('Dati del turno non trovati.'); }
  match.scores[turn.playerId] = turn.startScore;
  match.currentPlayerIndex = match.playerIds.indexOf(turn.playerId);
  match.turnCounter -= 1;
  match.status = 'in_progress'; match.winnerId = null; match.endedAt = null;
  match.pendingDraft = [null,null,null];
  ts.delete(turn.id); store.put(match);
  await transactionDone(tx);
  return turn;
}

export async function renamePlayer(id, name) {
  name = validName(name);
  const db = await openDb();
  const tx = db.transaction('players', 'readwrite');
  const store = tx.objectStore('players');
  const all = await requestResult(store.getAll());
  const current = all.find(p => p.id === id);
  if (!current) { tx.abort(); throw new Error('Giocatore non trovato.'); }
  store.put({...current,name});
  await transactionDone(tx);
}

/** Valida e normalizza backup; viene RICALCOLATA ogni partita, mai fiducia nei punteggi importati. */
export function validateBackup(raw) {
  if (raw && raw.app === 'Darts Score Tracker' && Number.isInteger(raw.schemaVersion) && raw.schemaVersion > SCHEMA_VERSION) {
    throw new Error('Backup creato da una versione più recente dell’app: aggiorna la pagina e riprova.');
  }
  if (!raw || raw.app !== 'Darts Score Tracker' || !SUPPORTED_SCHEMAS.includes(raw.schemaVersion) ||
      !Array.isArray(raw.players) || !Array.isArray(raw.matches) || !Array.isArray(raw.turns)) {
    throw new Error('Backup JSON non riconosciuto o versione incompatibile.');
  }
  if (raw.players.length > 10000 || raw.matches.length > 100000 || raw.turns.length > 2000000) {
    throw new Error('Backup troppo grande.');
  }
  const id = value => typeof value === 'string' && value.length > 0 && value.length <= 150;
  const iso = value => typeof value === 'string' && Number.isFinite(Date.parse(value));
  const players = raw.players.map(p => {
    if (!p || !id(p.id) || !iso(p.createdAt)) throw new Error('Anagrafica giocatore non valida.');
    const aliases = p.aliases == null ? [] : p.aliases;
    if (!Array.isArray(aliases) || aliases.length > 1000 || !aliases.every(id)) throw new Error('Alias giocatore non validi.');
    return {id:p.id,name:validName(p.name),createdAt:p.createdAt,aliases:[...new Set(aliases)].filter(a=>a!==p.id)};
  });
  // Gli omonimi sono ammessi: l'identità è l'ID. ID e alias devono però essere univoci.
  if (new Set(players.map(p=>p.id)).size !== players.length) throw new Error('ID giocatori duplicati nel backup.');
  const allKeys = players.flatMap(p => [p.id, ...p.aliases]);
  if (new Set(allKeys).size !== allKeys.length) throw new Error('Alias giocatore in conflitto nel backup.');
  const pids = new Set(players.map(p=>p.id));
  const matches = raw.matches.map(m => {
    if (!m || !id(m.id) || !MODE_SCORES.includes(m.initialScore) || !CHECKOUTS.includes(m.checkout) ||
        !['in_progress','completed'].includes(m.status) || !iso(m.createdAt) ||
        (m.endedAt != null && !iso(m.endedAt)) ||
        !Array.isArray(m.playerIds) || m.playerIds.length < 1 || m.playerIds.length > MAX_PLAYERS ||
        new Set(m.playerIds).size !== m.playerIds.length || m.playerIds.some(pid => !pids.has(pid)) ||
        !Number.isInteger(m.turnCounter) || m.turnCounter < 0 ||
        !Number.isInteger(m.currentPlayerIndex) || m.currentPlayerIndex < 0 || m.currentPlayerIndex >= m.playerIds.length) {
      throw new Error('Partita non valida nel backup.');
    }
    if (m.status === 'completed' && (!m.playerIds.includes(m.winnerId) || !m.endedAt)) throw new Error('Vincitore non valido.');
    if (m.status === 'in_progress' && (m.winnerId != null || m.endedAt != null)) throw new Error('Stato partita non coerente.');
    if (!m.scores || typeof m.scores !== 'object') throw new Error('Punteggi mancanti.');
    const scores = Object.fromEntries(m.playerIds.map(pid=>[pid,m.scores[pid]]));
    if (Object.values(scores).some(s => !Number.isInteger(s) || s < 0 || s > m.initialScore)) throw new Error('Punteggi non validi.');
    const pendingDraft = sanitizeDraft(Array.isArray(m.pendingDraft) ? m.pendingDraft : [null,null,null]);
    return {id:m.id, initialScore:m.initialScore, checkout:m.checkout, playerIds:[...m.playerIds],
      currentPlayerIndex:m.currentPlayerIndex,turnCounter:m.turnCounter,scores,
      status:m.status,winnerId:m.winnerId,createdAt:m.createdAt,endedAt:m.endedAt,pendingDraft};
  });
  if (new Set(matches.map(m=>m.id)).size !== matches.length) throw new Error('ID partite duplicati.');
  const matchMap = new Map(matches.map(m=>[m.id,m]));
  const turns = raw.turns.map(t => {
    if (!t || !id(t.id) || !id(t.matchId) || !pids.has(t.playerId) ||
        !matchMap.has(t.matchId) || !Number.isInteger(t.sequence) || t.sequence < 1 ||
        !iso(t.createdAt) || !Array.isArray(t.darts) || t.darts.length < 1 || t.darts.length > 3) {
      throw new Error('Turno non valido.');
    }
    return {id:t.id,matchId:t.matchId,playerId:t.playerId,sequence:t.sequence,createdAt:t.createdAt,
      startScore:t.startScore,endScore:t.endScore,rawPoints:t.rawPoints,creditedPoints:t.creditedPoints,
      darts:t.darts.map(d => normalizeDart(d)),bust:t.bust,win:t.win};
  });
  if (new Set(turns.map(t=>t.id)).size !== turns.length) throw new Error('Turni duplicati.');
  for (const m of matches) {
    const gameTurns = turns.filter(t=>t.matchId === m.id).sort((a,b)=>a.sequence-b.sequence);
    if (gameTurns.length !== m.turnCounter) throw new Error('Numero turni non coerente.');
    const scores = Object.fromEntries(m.playerIds.map(pid=>[pid,m.initialScore]));
    let index = 0, winner = null;
    for (const [i,t] of gameTurns.entries()) {
      if (t.sequence !== i+1 || t.playerId !== m.playerIds[index] || winner) {
        throw new Error('Ordine dei turni alterato.');
      }
      const result = evaluateTurn(scores[t.playerId],t.darts,m.checkout);
      if (!result.complete || t.startScore !== scores[t.playerId] || t.endScore !== result.remainingScore ||
          t.rawPoints !== result.rawPoints || t.creditedPoints !== result.creditedPoints ||
          t.bust !== result.bust || t.win !== result.win || t.darts.length !== result.darts.length) {
        throw new Error('Punteggi o tiri del backup incoerenti.');
      }
      scores[t.playerId] = result.remainingScore;
      if (result.win) winner = t.playerId;
      else index = (index+1)%m.playerIds.length;
    }
    if (m.currentPlayerIndex !== index || m.winnerId !== winner ||
        (m.status === 'completed') !== Boolean(winner) ||
        m.playerIds.some(pid=>m.scores[pid] !== scores[pid])) {
      throw new Error('Stato finale partita incoerente.');
    }
    if (winner && m.pendingDraft.some(Boolean)) throw new Error('Bozza su partita conclusa.');
    if (!winner) evaluateTurn(scores[m.playerIds[index]], m.pendingDraft, m.checkout);
  }
  return {players,matches,turns};
}

export async function replaceWithBackup(raw) {
  const safe = validateBackup(raw);
  const db = await openDb();
  const tx = db.transaction(['players','matches','turns'], 'readwrite');
  for (const kind of ['players','matches','turns']) {
    const store = tx.objectStore(kind);
    store.clear();
    for (const item of safe[kind]) store.put(item);
  }
  await transactionDone(tx);
  return safe;
}


/** Prepara l'unione dei backup, senza accesso al database e senza effetti collaterali. */
export function prepareArchiveMerge(current, rawBackups) {
  if (!Array.isArray(rawBackups) || rawBackups.length===0) throw new Error('Nessun file JSON selezionato.');
  const validated=rawBackups.map((entry,i)=>{
    try {return validateBackup(entry);}
    catch(error) {throw new Error(`File ${i+1}: ${error.message}`);}
  });
  const merged=mergeValidatedArchives(current,validated);
  // Validazione completa anche DOPO la riconciliazione degli ID dei giocatori.
  const safe=validateBackup({app:'Darts Score Tracker',schemaVersion:SCHEMA_VERSION,...merged.data});
  return {data:safe,summary:merged.summary};
}

/** Salva l'unione nella STESSA transazione IndexedDB: nessuna sostituzione dello storico. */
export async function importBackups(rawBackups) {
  // Rigetta dati incompatibili prima ancora di aprire una transazione di scrittura.
  const validated=rawBackups.map((entry,i)=>{
    try{return validateBackup(entry);}
    catch(error){throw new Error(`File ${i+1}: ${error.message}`);}
  });
  if (!validated.length) throw new Error('Nessun backup da importare.');
  const db=await openDb();
  const tx=db.transaction(['players','matches','turns'],'readwrite');
  const done=transactionDone(tx);
  try {
    const [players,matches,turns]=await Promise.all(['players','matches','turns']
      .map(kind=>requestResult(tx.objectStore(kind).getAll())));
    const {data,summary}=mergeValidatedArchives({players,matches,turns},validated);
    validateBackup({app:'Darts Score Tracker',schemaVersion:SCHEMA_VERSION,...data});
    const existingPlayers=new Map(players.map(x=>[x.id,JSON.stringify(x.aliases||[])]));
    const existingMatches=new Map(matches.map(x=>[x.id,x]));
    const existingTurns=new Set(turns.map(x=>x.id));
    for (const player of data.players) {
      if (!existingPlayers.has(player.id)) tx.objectStore('players').add(player);
      else if (existingPlayers.get(player.id)!==JSON.stringify(player.aliases)) tx.objectStore('players').put(player);
    }
    for (const match of data.matches) {
      const previous=existingMatches.get(match.id);
      if (!previous) tx.objectStore('matches').add(match);
      else if (match.turnCounter > previous.turnCounter) tx.objectStore('matches').put(match);
    }
    for (const turn of data.turns) if (!existingTurns.has(turn.id)) tx.objectStore('turns').add(turn);
    await done;
    return summary;
  } catch(error) {
    try {tx.abort();} catch { /* La transazione potrebbe essere già terminata. */ }
    await done.catch(()=>{});
    throw error;
  }
}

/** Unisce il profilo sourceId in targetId in un'unica transazione (vedi mergePlayerProfiles). */
export async function mergePlayers(targetId, sourceId) {
  const db=await openDb();
  const tx=db.transaction(['players','matches','turns'],'readwrite');
  const done=transactionDone(tx);
  try {
    const [players,matches,turns]=await Promise.all(['players','matches','turns']
      .map(kind=>requestResult(tx.objectStore(kind).getAll())));
    const {data,summary}=mergePlayerProfiles({players,matches,turns},targetId,sourceId);
    validateBackup({app:'Darts Score Tracker',schemaVersion:SCHEMA_VERSION,...data});
    const ps=tx.objectStore('players'), ms=tx.objectStore('matches'), ts=tx.objectStore('turns');
    ps.delete(sourceId);
    ps.put(data.players.find(p=>p.id===targetId));
    for (const m of data.matches) if (m.playerIds.includes(targetId)) ms.put(m);
    for (const t of data.turns) if (t.playerId===targetId) ts.put(t);
    await done;
    return summary;
  } catch(error) {
    try {tx.abort();} catch { /* già terminata */ }
    await done.catch(()=>{});
    throw error;
  }
}
