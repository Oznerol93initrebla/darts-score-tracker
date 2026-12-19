import test from 'node:test';
import assert from 'node:assert/strict';
import {parseDartCode, parseDartLine, placeDart, removeLastDart, settleDraft, emptyDraft} from '../js/input.js';

test('codici da tastiera: singoli, doppi, tripli', () => {
  assert.deepEqual(parseDartCode('T20'), {sector:'20',multiplier:3});
  assert.deepEqual(parseDartCode('d16'), {sector:'16',multiplier:2});
  assert.deepEqual(parseDartCode(' s5 '), {sector:'5',multiplier:1});
  assert.deepEqual(parseDartCode('7'), {sector:'7',multiplier:1});
  assert.deepEqual(parseDartCode('t07'), {sector:'7',multiplier:3});
});
test('codici bull e fuori bersaglio', () => {
  for (const c of ['25','b','SB','B25']) assert.deepEqual(parseDartCode(c), {sector:'B25',multiplier:1});
  for (const c of ['50','DB','bull','B50','D25']) assert.deepEqual(parseDartCode(c), {sector:'B50',multiplier:1});
  for (const c of ['0','m','miss','x']) assert.deepEqual(parseDartCode(c), {sector:'MISS',multiplier:1});
});
test('codici non validi rifiutati', () => {
  for (const c of ['', 'T21', 'T25', 'Q5', '21', 'D0', 'abc', '100']) assert.throws(() => parseDartCode(c));
});
test('riga con più tiri', () => {
  assert.deepEqual(parseDartLine('T20 T19, d12').map(d=>d.sector+d.multiplier), ['203','193','122']);
  assert.throws(() => parseDartLine('1 2 3 4'));
});
test('placeDart riempie in ordine e chiude a 3 tiri', () => {
  let draft = emptyDraft();
  for (const d of ['T20','T20','T20']) draft = placeDart(501, draft, parseDartCode(d), 'double').draft;
  const r = settleDraft(501, draft, 'double').result;
  assert.equal(r.creditedPoints, 180); assert.equal(r.complete, true);
  assert.throws(() => placeDart(501, draft, parseDartCode('1'), 'double'), /completo/);
});
test('vittoria al primo tiro: niente altri tiri', () => {
  const out = placeDart(40, emptyDraft(), parseDartCode('D20'), 'double');
  assert.equal(out.result.win, true); assert.deepEqual(out.draft.slice(1), [null,null]);
  assert.throws(() => placeDart(40, out.draft, parseDartCode('1'), 'double'));
});
test('correzione di un tiro già inserito ricalcola il turno', () => {
  let draft = emptyDraft();
  for (const d of ['20','20','20']) draft = placeDart(120, draft, parseDartCode(d), 'double').draft;
  // correggendo il primo tiro in un bust, gli altri non vengono più considerati
  const bust = placeDart(30, ['5','5','5'].map(parseDartCode), parseDartCode('T20'), 'double', 0);
  assert.equal(bust.result.bust, true); assert.deepEqual(bust.draft.slice(1), [null,null]);
  const fixed = placeDart(120, draft, parseDartCode('T20'), 'double', 1);
  assert.equal(fixed.result.creditedPoints, 100); assert.equal(fixed.result.remainingScore, 20);
  assert.equal(fixed.index, 1);
});
test('removeLastDart cancella solo l’ultimo', () => {
  assert.deepEqual(removeLastDart([{sector:'1',multiplier:1},{sector:'2',multiplier:1},null]), [{sector:'1',multiplier:1},null,null]);
  assert.deepEqual(removeLastDart(emptyDraft()), emptyDraft());
});
