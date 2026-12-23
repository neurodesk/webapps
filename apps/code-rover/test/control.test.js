import { test } from 'node:test';
import assert from 'node:assert/strict';
import { change, newRoom, newSeat, summary, paceOf, paceTotals, setPace } from '../live/engine.js';
import { activity, hunts } from '../src/bugs.js';
import { score } from '../src/flight.js';

const act = (room, seat, type, fields = {}) => change(room, seat,
  { round: room.weeks.length, phase: room.phase, type, ...fields }, 100);
const view = (room, seats) => summary(room, seats, new Set(seats.map(s => s.id)), 100);

test('each Bug Hunt has an identifiable fault, two probes and independent awards', () => {
  assert.equal(hunts.length, 14);
  const work = {};
  for (const hunt of hunts) {
    assert.equal(activity(hunt.week, true), hunt);
    const normal = activity(hunt.week, false);
    assert.notEqual(hunt.id, normal.id);
    assert.notEqual(hunt.starter, normal.starter);
    assert.equal(hunt.checks.length, 2);
    const fixed = hunt.solution.split('\n');
    const diff = hunt.starter.split('\n').map((s, i) => s !== fixed[i] ? 'Line ' + (i + 1) : '').filter(Boolean);
    assert.deepEqual(diff, [hunt.predict[1][hunt.predict[2]]]);
    work[hunt.id] = { predicted: true, solved: true };
  }
  assert.equal(score(work).xp, 560);
  assert.equal(score(work).solved, 0);
  assert.equal(score(work).predicted, 0);
});

test('crew results use per-round means with ties, no vote leakage, and fixed membership', () => {
  const room = newRoom('key', 0);
  const start = { week: 1, minutes: 0, teams: 2, hunt: true };
  const seats = [newSeat(1), newSeat(2), newSeat(3)];
  const [a, b, c] = seats;
  assert.ok(!act(room, a, 'start', start));
  for (const teams of [1, -2, 7, '3']) assert.ok(!act(room, null, 'start', { ...start, teams }));
  assert.ok(act(room, null, 'start', start));
  for (const seat of seats) assert.ok(act(room, seat, 'vote', { choice: 1 }));
  const hidden = view(room, seats).student(b);
  assert.deepEqual(hidden.teams.map(t => t.score), [0, 0]);
  assert.deepEqual(hidden.leaders, []);
  assert.equal(hidden.me.crew, 'Phobos');
  assert.ok(act(room, null, 'reveal'));
  assert.deepEqual(view(room, seats).stage.teams.map(t => t.rank), [1, 1]);
  const run = { week: 1, mask: 3, attempt: 1 };
  assert.ok(!act(room, a, 'run', run));
  assert.ok(act(room, a, 'run', { ...run, hunt: true }));
  assert.ok(act(room, a, 'answer', { attempt: 1, answer: 96 }));
  const scored = view(room, seats);
  assert.equal(scored.student(c).me.crew, scored.student(a).me.crew);
  assert.deepEqual(scored.stage.teams.map(t => t.score), [35, 10]);
  assert.deepEqual(scored.stage.teams.map(t => t.rank), [1, 2]);
  assert.equal(scored.host.history[0].hunt, true);
  assert.ok(act(room, null, 'finish'));
  assert.ok(!act(room, null, 'start', { ...start, teams: 4 }));
  assert.ok(act(room, null, 'start', { ...start, hunt: false }));
  seats.push(newSeat(4), newSeat(5));
  assert.ok(act(room, b, 'vote', { choice: 1 }));
  assert.deepEqual(view(room, seats).stage.teams.map(t => t.score), [35, 10]);
  assert.ok(act(room, null, 'reveal'));
  assert.deepEqual(view(room, seats).stage.teams.map(t => t.score), [35, 20]);
  assert.ok(!act(room, a, 'run', { ...run, hunt: true }));
  assert.ok(act(room, a, 'run', run));
});

test('a first attempt cannot dilute a crew score and late finishes stay within the round limit', () => {
  const room = newRoom('key', 0);
  const seats = [newSeat(1), newSeat(2), newSeat(3)];
  const [a, b, c] = seats;
  const points = () => view(room, seats).stage.teams.find(t => t.name === 'Aurora').score;
  assert.ok(act(room, null, 'start', { week: 1, minutes: 0, teams: 2, hunt: true }));
  assert.ok(act(room, a, 'vote', { choice: 1 }));
  assert.ok(change(room, null, { type: 'reveal', round: 1, phase: 'vote' }, 100, [a.id, b.id, c.id]));
  assert.equal(points(), 5);
  const run = { week: 1, hunt: true, mask: 0, attempt: 1 };
  assert.ok(act(room, c, 'run', run));
  assert.equal(points(), 5);
  const late = newSeat(5);
  seats.push(late);
  assert.ok(act(room, late, 'run', run));
  assert.equal(points(), 5);
  // Freeze scores even if more students finish than the size at reveal.
  for (const seat of [a, c, late]) {
    assert.ok(act(room, seat, 'run', { ...run, mask: 3, attempt: seat === a ? 1 : 2 }));
    const distance = 4 + ((seat.id * 13 + 7) % 23);
    assert.ok(act(room, seat, 'answer', { attempt: 1, answer: distance * 4 }));
  }
  assert.equal(points(), 55);
});

test('pace counts from the first student, allows changes and withdrawals and resets by round', () => {
  const room = newRoom('key', 0);
  const connections = [0, 1, 2, 3].map(id => ({ id }));
  const choose = (id, value) => setPace(room, connections[id], { round: 0, phase: 'lobby', value });
  assert.ok(!choose(0, 2));
  assert.ok(!choose(1, 3));
  assert.deepEqual(paceTotals(connections, 0), [0, 0, 0]);
  assert.ok(choose(1, 0));
  assert.deepEqual(paceTotals([...connections, { ...connections[1] }], 0), [1, 0, 0]);
  assert.ok(choose(2, 1));
  assert.deepEqual(paceTotals(connections, 0), [1, 1, 0]);
  assert.ok(choose(3, 1));
  assert.deepEqual(paceTotals(connections, 0), [1, 2, 0]);
  assert.ok(choose(2, 2));
  assert.deepEqual(paceTotals(connections, 0), [1, 1, 1]);
  assert.deepEqual(paceTotals(connections.slice(1, 3), 0), [1, 0, 1]);
  assert.ok(choose(2, null));
  assert.deepEqual(paceTotals(connections, 0), [1, 1, 0]);
  assert.ok(act(room, null, 'start', { week: 2, minutes: 2 }));
  assert.ok(!choose(2, 1));
  assert.equal(paceOf(connections[1], 1), null);
  assert.deepEqual(paceTotals(connections, 1), [0, 0, 0]);
  assert.doesNotMatch(JSON.stringify(room), /signal|pace/);
});
