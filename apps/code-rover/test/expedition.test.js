import test from 'node:test';
import assert from 'node:assert/strict';
import { newRoom, newSeat, change } from '../live/engine.js';
import { teaching, prompts, privateLesson, publicLesson, responseStats } from '../live/seminar.js';
import { pairAction, pairInfo } from '../live/pairing.js';
import { validated, exportProgress, importProgress, merge } from '../src/journal.js';
import { traceCard, quiz, quizzes, revision, writing } from '../src/study-bank.js';
import { score } from '../src/flight.js';
import { simulate, fieldwork } from '../src/fieldwork.js';

test('quiz trainers follow the practical timetable, including breaks and separate file and graph topics', () => {
  assert.deepEqual(quizzes.map(row => row[0]), [2, 3, 4, 6, 7, 8, 9, 10, 11, 12]);
  quizzes.forEach(([, , a, b], i) => {
    const cards = quiz(i + 1, 20);
    assert.deepEqual(cards.map(c => c.w), i === 0 ? [1,2,1,1,2] : [a,b,a,b,b]);
    assert.equal(new Set(cards.map(c => c.code)).size, 5);
  });
  for (let w = 1; w <= 14; w++) {
    const writingSet = new Set(), outputSet = new Set();
    for (let v = 1; v <= 20; v++) {
      const q = writing(w, v);
      assert.equal(q.marks.length, 3);
      writingSet.add(q.prompt);
      outputSet.add(traceCard(w, v).code);
    }
    assert.equal(writingSet.size, 20);
    assert.equal(outputSet.size, 20);
  }
  assert.equal(revision({ 'week-9': { errors: 3 } }, 1)[0].w, 9);
});

test('simulator validates finite bounds, integrates signed velocity, tests pickup, calibration and one-time credit', () => {
  assert.equal(fieldwork.length, 14);
  for (const xs of [[], null, [NaN], [Infinity], Array(121).fill(3), ['7']]) assert.throws(() => simulate(1, xs));
  assert.ok(simulate(11, [2,2,0,0,-2,-2]).ok);
  assert.ok(!simulate(11, [-2,2,2,2,-2,-2]).ok);
  assert.ok(!simulate(14, [1,1,1,0,0,0,0]).ok);
  assert.ok(simulate(14, [1,1,0,0,1,0,0]).ok);
  assert.ok(simulate(3, [2,4,6,6,4,2]).ok);
  assert.ok(!simulate(3, [3,4,7,7,4,2]).ok);
  assert.equal(score({ 'week-3': { expedition: true } }).xp, 40);
});

test('old drafts migrate and awards merge while progress files reject unknown records, oversize drafts and secrets', () => {
  const old = { 'week-2': { code: 'print(4)', predicted: true, notes: 'hi' }, paint: 1 };
  const next = validated(old, false);
  next['week-2'].code = 'local edit';
  merge(next, { 'week-2': { code: 'other tab', expedition: true }, 'week-5': { guide: 3 } }, old);
  assert.equal(next['week-2'].code, 'local edit');
  assert.ok(next['week-2'].expedition);
  assert.equal(next['week-5'].guide, 3);
  assert.deepEqual(importProgress(exportProgress(next)), next);
  for (const value of [{ 'week-1': { code: 'x'.repeat(150001) } }, { 'week-15': {} }, { host: 'key' }, { gear: [20] }, { 'week-1': { solved: 42 } }]) {
    assert.throws(() => exportProgress(value));
  }
  assert.throws(() => importProgress('{"format":"engg1001-progress-2","work":{"__proto__":{}}}'));
  assert.throws(() => importProgress('{"format":"engg1001-progress-3","work":{"week-1":{}}}'));
});

test('independent lecture steps reject delayed and duplicate ballots and compare only the same three students', () => {
  const room = newRoom('private', 0), students = [1, 2, 3, 4].map(newSeat);
  const send = (s, msg) => teaching(room, s, { round: 0, phase: 'lobby', step: room.segment?.id || 0, ...msg });
  const respond = (s, good = true) => send(s, { type: 'respond', values: prompts(room.segment).map(q => good ? q.answer : '0') });
  assert.ok(!send(students[0], { type: 'slide', part: 'check', week: 3 }));
  assert.ok(send(null, { type: 'slide', part: 'check', week: 3 }));
  assert.ok(respond(students[0], false));
  assert.ok(!respond(students[0]));
  students.slice(1,3).forEach(s => assert.ok(respond(s)));
  assert.ok(send(null, { type: 'slide', part: 'retry', week: 3 }));
  assert.ok(!send(students[1], { type: 'respond', step: 1, values: ['2'] }));
  students.slice(1).forEach(s => assert.ok(respond(s)));
  assert.equal(responseStats(room, students).comparison, undefined);
  assert.ok(respond(students[0]));
  assert.deepEqual(responseStats(room, students).comparison, { n: 3, before: 2, after: 3 });
  assert.equal(room.weeks.length, 0);
  assert.ok(change(room, null, { type: 'start', phase: 'lobby', round: 0, minutes: 2, week: 1 }, 1));
  assert.ok(!teaching(room, null, { type: 'slide', phase: 'vote', round: 1, step: 2, part: 'intro', week: 1 }));
});

test('the moderated wall omits authors and unapproved text, limits posts and counts one vote per seat', () => {
  const room = newRoom('private', 0), student = newSeat(1);
  const send = (s, type, extra = {}) => teaching(room, s, { type, round: 0, phase: 'lobby', qid: 1, ...extra });
  assert.ok(send(student, 'ask', { question: 'Test marker' }));
  assert.deepEqual(publicLesson(room, [student]).wall, []);
  assert.equal(privateLesson(room, [student]).pending[0].text, 'Test marker');
  assert.ok(!send(student, 'moderate', { accept: true }));
  assert.ok(!send(student, 'upvote'));
  assert.ok(send(null, 'moderate', { accept: true }));
  assert.ok(send(student, 'upvote'));
  assert.ok(!send(student, 'upvote'));
  assert.deepEqual(publicLesson(room, [student]).wall[0], { id: 1, text: 'Test marker', votes: 1 });
  for (const question of ['two', 'three']) assert.ok(send(student, 'ask', { question }));
  assert.ok(!send(student, 'ask', { question: 'four' }));
});

test('code is never saved in a seat and a stale driver cannot overwrite the partner after a handover', () => {
  const room = { phase: 'code', weeks: [1] };
  const a = newSeat(1), b = newSeat(2), c = newSeat(3);
  const seats = new Map([a,b,c].map(s => [s.id, s]));
  const send = (seat, action, options = {}) => pairAction(room, seat, {
    phase: 'code', round: 1, token: seat.duo?.token, action, ...options,
  }, seats, () => crypto.randomUUID(), 10000);
  assert.ok(send(a, 'create'));
  assert.ok(send(b, 'request', { invite: a.duo.invite }));
  assert.ok(!send(b, 'accept'));
  assert.ok(!send(a, 'edit', { code: 'secret' }));
  assert.ok(send(a, 'accept'));
  const token = a.duo.token;
  assert.ok(!send(c, 'edit', { token, code: 'secret' }));
  assert.ok(!send(a, 'edit', { code: '🪨'.repeat(2000) }));
  assert.equal(send(a, 'edit', { code: 'secret' }).target.id, b.id);
  assert.ok(send(a, 'pass', { code: 'secret' }));
  assert.ok(!send(a, 'pass', { code: 'secret', token }));
  assert.ok(!send(a, 'edit', { code: 'secret' }));
  assert.ok(!JSON.stringify([a,b,c]).includes('secret'));
  assert.ok(pairInfo(room, b, seats).driver);
  assert.ok(send(b, 'leave'));
  assert.equal(pairInfo(room, a, seats), null);
});
