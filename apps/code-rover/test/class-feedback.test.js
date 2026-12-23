import test from 'node:test';
import assert from 'node:assert/strict';
import { epoch, support } from '../live/colony.js';
import { newRoom, newSeat } from '../live/engine.js';
import { muteQuestions, ownLesson, pendingQuestions, publicLesson, teaching } from '../live/seminar.js';
import { tutorAction } from '../live/tutors.js';
import { needsStudent } from '../src/lecture-tasks.js';
import { welcomePlan } from '../src/welcome.js';

test('each connected student counts once for this step, including during a tab handover', () => {
  const room = newRoom('key', 0);
  room.segment = { id: 1, frame: 0 };
  const connections = [0, 1, 2, 2, undefined].map(id => ({ id, lost: epoch(room) }));
  const total = () => support(room, [], connections).signals;
  assert.equal(total(), 2);
  room.segment.frame++;
  assert.equal(total(), 2);
  connections[1].lost = null;
  assert.equal(total(), 1);
  room.segment.id++;
  assert.equal(total(), 0);
});

test('only actionable lecture steps ask for a device by default', () => {
  const { pages, steps } = welcomePlan();
  const tasks = steps.flatMap((part, i) => needsStudent({ part, week: 0, page: pages[i] }) ? [i] : []);
  assert.deepEqual(tasks, [1, 2, 3, 5, 6, 7, 8, 9, 13]);
  for (const part of ['opinion', 'check', 'exit', 'retry', 'field', 'paper'])
    assert.ok(needsStudent({ week: 8, part }));
  for (const part of ['brief', 'example', 'explain', 'off', 'showTotals'])
    assert.ok(!needsStudent({ week: 8, part }));
  assert.ok(!needsStudent({ week: 8, part: 'exit', results: { n: 1, correct: [1] } }));
});

test('mute is enforced at the room, removes only that sender’s posts and survives a seat restore', () => {
  const room = newRoom('key', 0);
  const [a, b] = [newSeat(1), newSeat(2)];
  const seats = new Map([[1, a], [2, b]]);
  const action = { round: 0, phase: room.phase };
  const ask = (seat, question) => teaching(room, seat, { ...action, type: 'ask', question }, seats);
  const mute = { ...action, type: 'muteQuestions', qid: 1, muted: true };
  assert.ok(ask(a, 'Published example'));
  assert.ok(ask(b, 'Another student'));
  assert.ok(ask(a, 'Pending example'));
  assert.ok(teaching(room, null, { ...action, type: 'moderate', qid: 1, accept: true }, seats));
  assert.deepEqual(publicLesson(room, [a, b]).wall, [{ id: 1, text: 'Published example', votes: 0 }]);
  assert.deepEqual(pendingQuestions(room), [{ id: 2, text: 'Another student' }, { id: 3, text: 'Pending example' }]);
  assert.equal(tutorAction(room, 1, mute, seats), null);
  for (const stale of [{ qid: 0 }, { qid: '1' }, { qid: 4 }, { muted: 'false' }, { round: 1 }, { phase: 'code' }])
    assert.equal(muteQuestions(room, seats, { ...mute, ...stale }), undefined);
  assert.equal(muteQuestions({ ...room, hold: {} }, seats, mute), undefined);
  assert.equal(muteQuestions(room, seats, mute), a);
  assert.equal(muteQuestions(room, seats, mute), undefined);
  assert.deepEqual(pendingQuestions(room), [{ id: 2, text: 'Another student' }]);
  assert.deepEqual(publicLesson(room, [a, b]).wall, []);
  const rejoined = structuredClone(a);
  seats.set(1, rejoined);
  assert.equal(ownLesson(room, rejoined).questionsMuted, true);
  assert.equal(ownLesson(room, b).questionsMuted, false);
  assert.equal(ask(rejoined, 'Blocked'), false);
  assert.ok(ask(b, 'Still works'));
  assert.equal(muteQuestions(room, seats, { ...mute, muted: false }), rejoined);
  assert.equal(ownLesson(room, rejoined).questionsMuted, false);
  assert.ok(ask(rejoined, 'Third question'));
  assert.equal(ask(rejoined, 'Fourth question'), false);
  assert.deepEqual(ownLesson(room, rejoined).myQuestions.map(q => q.status), ['removed', 'removed', 'pending']);
});
