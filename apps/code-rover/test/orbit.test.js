import test from 'node:test';
import assert from 'node:assert/strict';
import { newRoom, newSeat, change } from '../live/engine.js';
import {
  board,
  support,
  epoch,
  launch,
  dispatch,
  contribute,
  myEvent,
  termReport,
  squadSeed,
  closeRace,
  season,
  standings,
} from '../live/colony.js';
import { courses, evaluate, assignment } from '../src/orbit-data.js';
import { classify, errorKinds, topics } from '../src/inference.js';
import { distance } from '../src/mars-art.js';
import { recall, evidence, portfolio } from '../src/passport.js';
import { revision, today } from '../src/study-bank.js';
import { readTerm, totals, pennants } from '../src/semester.js';
import { exportProgress, importProgress } from '../src/journal.js';

const make = (mode = 'colony') => ({ mode, step: 0, week: 1, variant: 0, goal: 2, prior: Array(14).fill(0) });
test('server validates speeds and costs on unseen courses, and ghost positions use elapsed ticks', () => {
  for (let seed = 1; seed <= 600; seed++) {
    const route = courses(seed);
    const speeds = route.flat().map((v) => Math.min(2, v));
    for (const mode of ['race', 'golf']) {
      assert.ok(evaluate(mode, 1, seed, 0, speeds).ok);
      assert.ok(!evaluate(mode, 1, seed, 0, Array(24).fill(1)).ok);
      assert.ok(!evaluate(mode, 1, seed, 0, [...speeds.slice(1), 0]).ok);
    }
  }
  assert.equal(distance([2, 1, 4], 12), 1.5);
  assert.equal(distance([2, 1, 4], 30), 3);
});
test('a class adds one unit per station and seat, replays cannot farm progress', () => {
  const r = newRoom('key', 0),
    a = newSeat(1),
    b = newSeat(2);
  assert.ok(!launch(r, { ...make(), prior: [1] }, 10));
  assert.ok(launch(r, make(), 10));
  const m = { step: 1, variant: 0, values: [7] };
  assert.ok(!contribute(r, a, { ...m, values: [null] }));
  assert.ok(!contribute(r, a, { ...m, values: [8] }));
  assert.ok(contribute(r, a, m));
  assert.ok(!contribute(r, a, m));
  assert.ok(launch(r, { ...make(), step: 1 }, 11));
  assert.ok(!contribute(r, b, m));
  for (const s of [a, b]) assert.ok(contribute(r, s, { ...m, step: 2 }));
  assert.equal(board(r, [a, b]).counts[0], 2);
  assert.equal(board(r, [a, b]).done, 2);
  assert.ok(!JSON.stringify(board(r, [a, b])).includes('key'));
});
test('squads advance sequentially, including after serialisation', () => {
  const r = newRoom('key', 0),
    a = newSeat(1),
    b = newSeat(3),
    other = newSeat(6);
  launch(r, make('escape'), 123);
  const online = new Set([1, 3, 6]);
  assert.notEqual(squadSeed(123, 1), squadSeed(123, 2));
  for (let i = 0; i < 3; i++) {
    const message = { step: 1, variant: i, values: assignment('escape', 1, 123, i).expected };
    if (i === 1) {
      assert.equal(myEvent(r, a, online).relay, true);
      assert.equal(myEvent(r, a, new Set([1, 6])).relay, false);
      assert.ok(!contribute(r, a, message, online));
      const idle = structuredClone(r);
      idle.relayUntil[1] = Date.now() - 1;
      assert.ok(contribute(idle, structuredClone(a), message, online));
    }
    assert.ok(contribute(r, i === 1 ? b : a, message, online));
    assert.ok(!contribute(r, b, message));
    assert.equal(myEvent(JSON.parse(JSON.stringify(r)), b).lock, i + 1);
    assert.equal(myEvent(r, other).lock, 0);
  }
  assert.equal(board(r, [a, b, other]).escaped, 1);
  assert.equal(r.base.units[0], 2);
});
test('sealed races keep speeds private until close and carry club awards once per week', () => {
  const r = newRoom('host', 0);
  const seats = [1, 2, 3].map((id) => newSeat(id));
  const seed = 5230;
  launch(r, make('race'), seed);
  const msg = {
    step: 1,
    variant: 0,
    values: courses(seed)
      .flat()
      .map((n) => Math.min(2, n)),
  };
  for (const seat of seats) assert.ok(contribute(r, seat, msg));
  assert.ok(!('paceCar' in board(r, seats)));
  assert.ok(!closeRace(r, seats, 0));
  assert.ok(closeRace(r, seats, 1));
  assert.deepEqual(board(r, seats).paceCar, msg.values);
  assert.ok(!contribute(r, newSeat(4), msg));
  const sample = termReport(r, []);
  const term = readTerm(
    JSON.stringify({ schema: 1, plans: {}, goal: 2, records: { 1800000000000: sample, 1800000000001: sample } }),
  );
  const next = newRoom('host', 0);
  assert.ok(launch(next, { ...make('race'), cups: pennants(term) }, 20));
  assert.deepEqual(
    standings(season(next).cups).map((r) => r.points),
    [1, 1, 1, 0],
  );
  assert.ok(!JSON.stringify(sample).includes('speeds'));
  const small = newRoom('host', 0);
  launch(small, make('race'), seed);
  closeRace(small, seats.slice(0, 2), 1);
  assert.equal(termReport(small, []).cups, undefined);
});
test('live explanation counts, thresholded heatmap and tutor assignments stay out of semester records', () => {
  const r = newRoom('k', 0);
  r.weeks = [1];
  r.phase = 'code';
  const seats = [1, 2, 3].map(newSeat);
  const connections = seats.map((s) => ({ id: s.id, lost: epoch(r) }));
  for (const seat of seats) {
    assert.ok(
      change(r, seat, { type: 'run', week: 1, round: 1, phase: 'code', attempt: 1, mask: 0, issue: 2 }, 10),
    );
    assert.ok(change(r, seat, { type: 'help', value: true, round: 1, phase: 'code' }, 100 - seat.id));
  }
  const small = support(r, seats.slice(1), connections.slice(1));
  assert.equal(small.bins[2], 0);
  assert.equal(small.signals, 2);
  assert.equal(support(r, seats, connections.slice(0, 1)).signals, 1);
  const data = support(r, seats, connections);
  assert.equal(data.bins[2], 3);
  assert.equal(data.signals, 3);
  assert.equal(data.queue[0].id, 3);
  assert.equal(dispatch(r, seats[0], { tutor: 9 }), false);
  assert.ok(dispatch(r, seats[0], { tutor: 3 }));
  assert.ok(dispatch(r, seats[0], { tutor: 0 }));
  assert.equal(support(r, seats, connections).queue.length, 2);
  assert.deepEqual(termReport(r, [{ week: 1, round: 1, votes: 3, correct: 2 }]).lessons, []);
  r.phase = 'results';
  assert.deepEqual(termReport(r, [{ week: 1, round: 1, votes: 2, correct: 1 }]).lessons, []);
  assert.deepEqual(termReport(r, [{ week: 1, round: 1, votes: 3, correct: 2 }]).lessons, [
    { week: 1, votes: 3, correct: 2 },
  ]);
});
test('semester restores a validated local plan and omits the current room from carried totals', () => {
  const id = 1800000000000;
  const data = {
    schema: 1,
    goal: 3,
    plans: { 1: { when: '', steps: ['colony', 'exit'], discipline: 0 } },
    records: { [id]: { units: [2, ...Array(13).fill(0)], lessons: [{ week: 1, votes: 4, correct: 2 }] } },
  };
  assert.deepEqual(readTerm(JSON.stringify(data)), data);
  assert.equal(totals(data)[0].units, 2);
  assert.equal(totals(data, id)[0].units, 0);
  assert.throws(() => readTerm(JSON.stringify({ ...data, goal: 0 })));
  data.plans[1].steps = ['invalid'];
  assert.throws(() => readTerm(JSON.stringify(data)));
});
test('spaced recall requires separate days, and portfolio drafts never execute or embed private notes', () => {
  const row = { solved: true, code: 'print("draft")', notes: 'private note' };
  const data = { 'week-8': row, 'mars-race-1': { solved: true, ghost: '1:' + '2'.repeat(24) } };
  recall(row, true, 30);
  recall(row, true, 30);
  assert.equal(evidence(data, 30).ready, 0);
  assert.equal(revision(data, 1, 31)[0].w, 8);
  recall(row, true, 31);
  assert.equal(evidence(data, 31).ready, 1);
  assert.equal(row.due, 33);
  assert.equal(evidence(data, 33).ready, 0);
  assert.deepEqual(importProgress(exportProgress(data)), data);
  const nb = JSON.parse(portfolio(data));
  assert.equal(nb.cells.at(-1).execution_count, null);
  assert.ok(!JSON.stringify(nb).includes('private note'));
  assert.throws(() => exportProgress({ 'mars-race-1': { ghost: 'malformed' } }));
});
test('Python errors retain their saved category, report label and written clues', () => {
  const cases = [
    ['IndentationError', 'Indentation or syntax'],
    ['NameError', 'Name or scope'],
    ['TypeError', 'Data type'],
    ['IndexError', 'Index or key'],
    ['Time limit reached', 'Loop limit'],
    ['ZeroDivisionError', 'Arithmetic'],
    ['AttributeError', 'Object or attribute'],
    ['ValueError: operands could not be broadcast together with shapes (2,) (3,)', 'Arrays'],
    ['Check failed', 'Check not met'],
  ];
  assert.deepEqual(errorKinds, cases.map(([, label]) => label));
  for (const [index, [message]] of cases.entries()) {
    assert.equal(classify(message), index);
    const [, , prompt, hint] = topics[index];
    assert.ok(prompt && hint);
  }
});
test('revision uses the local calendar and keeps a recent mistake available immediately', () => {
  const morning = new Date(2027, 2, 1, 9, 50);
  const later = new Date(2027, 2, 1, 10, 10);
  assert.equal(today(morning), today(later));
  assert.equal(today(new Date(2027, 2, 2, 0, 1)), today(morning) + 1);
  const row = { review: 1 };
  recall(row, false, today(morning));
  assert.equal(revision({ 'week-8': row }, 1, today(later))[0].w, 8);
});
