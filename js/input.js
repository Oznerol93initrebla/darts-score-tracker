/** Inserimento rapido dei tiri: logica pura, senza DOM, riusa engine.js. */
import { normalizeDart, evaluateTurn } from './engine.js';

const MISS_CODES = new Set(['0', 'M', 'MISS', 'X', '-']);
const OUTER_BULL = new Set(['25', 'B', 'SB', 'B25', 'S25', 'OB']);
const INNER_BULL = new Set(['50', 'DB', 'BB', 'B50', 'D25', 'BULL', 'IB']);

/**
 * Converte un codice digitato in una freccetta { sector, multiplier }.
 * Esempi: "T20", "d16", "s5", "20", "25", "B", "50", "DB", "0", "M".
 * Lancia un errore se il codice non è valido.
 */
export function parseDartCode(text) {
  const code = String(text ?? '').trim().toUpperCase().replace(/\s+/g, '');
  if (!code) throw new Error('Tiro vuoto.');
  if (MISS_CODES.has(code)) return { sector: 'MISS', multiplier: 1 };
  if (OUTER_BULL.has(code)) return { sector: 'B25', multiplier: 1 };
  if (INNER_BULL.has(code)) return { sector: 'B50', multiplier: 1 };
  const m = /^([SDT]?)(\d{1,2})$/.exec(code);
  if (!m) throw new Error(`Tiro non riconosciuto: "${text}". Usa ad es. T20, D16, 5, 25, 50, 0.`);
  const multiplier = { '': 1, S: 1, D: 2, T: 3 }[m[1]];
  const dart = { sector: String(Number(m[2])), multiplier };
  normalizeDart(dart); // valida settore 1-20
  return dart;
}

/** Più tiri in una riga: "T20 T20 D16", "t20,19,d8". */
export function parseDartLine(text) {
  const parts = String(text ?? '').trim().split(/[\s,;+]+/).filter(Boolean);
  if (parts.length > 3) throw new Error('Massimo tre tiri per turno.');
  return parts.map(parseDartCode);
}

/** Bozza vuota a tre caselle. */
export const emptyDraft = () => [null, null, null];

/**
 * Rimuove i tiri che seguono una vittoria o un bust (non vengono consumati
 * dal motore) e restituisce { draft, result }.
 */
export function settleDraft(startScore, draft, checkout) {
  const result = evaluateTurn(startScore, draft, checkout);
  const next = draft.slice(0, 3);
  while (next.length < 3) next.push(null);
  if (result.complete) for (let i = result.dartCount; i < 3; i++) next[i] = null;
  return { draft: next, result };
}

/**
 * Inserisce un tiro nella casella indicata (o nella prima libera).
 * Restituisce { draft, result, index } dove index è la casella scritta,
 * oppure lancia un errore se il turno è già completo.
 */
export function placeDart(startScore, draft, dart, checkout, index = null) {
  const current = settleDraft(startScore, draft, checkout);
  const slot = index ?? current.draft.findIndex(d => d == null);
  if (slot < 0 || slot > 2) throw new Error('Turno completo: conferma o annulla un tiro.');
  if (index == null && current.result.complete) throw new Error('Turno completo: conferma o annulla un tiro.');
  const firstFree = current.draft.findIndex(d => d == null);
  if (firstFree !== -1 && slot > firstFree) throw new Error('Inserisci i tiri in ordine.');
  const next = current.draft.slice();
  next[slot] = { sector: dart.sector, multiplier: dart.multiplier };
  normalizeDart(next[slot]);
  return { ...settleDraft(startScore, next, checkout), index: slot };
}

/** Cancella l'ultimo tiro inserito. */
export function removeLastDart(draft) {
  const next = draft.slice(0, 3);
  for (let i = 2; i >= 0; i--) if (next[i] != null) { next[i] = null; break; }
  return next;
}
