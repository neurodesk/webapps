import test from 'node:test';
import assert from 'node:assert/strict';
import { apply, newRoom, view } from '../live/room-rules.js';
import { LectureRoom } from '../live/lecture-room.js';

// Block 0 is a slide, 1 a question with three options, 2 a code cell, 3 a question with two.
const start = () => newRoom('w01a', [0, 3, 0, 2]);
const ada = '11111111-1111-4111-8111-111111111111';
const bo = '22222222-2222-4222-8222-222222222222';
const host = message => ['host', message];
const run = (...steps) => steps.reduce((room, [actor, message]) => apply(room, actor, message), start());
const answer = (seat, index, choice) => [seat, { type: 'answer', index, choice }];
const ask = (seat, text) => [seat, { type: 'ask', text }];

test('pace is per connected seat and only the lecturer receives counts, starting at one', () => {
  const client = actor => ({
    readyState: 1, state: { actor, messages: 0, since: Date.now() },
    send(json) { this.last = JSON.parse(json); },
    deserializeAttachment() { return { ...this.state }; },
    serializeAttachment(value) { this.state = { ...value }; },
    vote(value) { session.webSocketMessage(this, JSON.stringify({ type: 'pace', value })); },
  });
  const [desk, screen, a, copy, b] = ['host', 'screen', ada, ada, bo].map(client);
  const session = Object.create(LectureRoom.prototype);
  session.ctx = { getWebSockets: () => [desk, screen, a, copy, b] };
  session.stored = { room: start(), expires: Date.now() + 60000 };
  session.save = () => assert.fail('pace must not enter the saved room');
  session.publish();
  desk.vote(0);
  screen.vote(1);
  for (const bad of [-1, 3, '1', true, [], {}, 1.5]) a.vote(bad);
  assert.deepEqual(desk.last.pace, [0, 0, 0]);
  a.vote(0);
  assert.deepEqual(desk.last.pace, [1, 0, 0]);
  assert.equal(copy.last.pace, 0);
  assert.equal(b.last.pace, null);
  copy.vote(1);
  b.vote(1);
  assert.deepEqual(desk.last.pace, [0, 2, 0]);
  a.vote(null);
  assert.deepEqual(desk.last.pace, [0, 1, 0]);
  b.readyState = 3;
  session.publish();
  assert.deepEqual(desk.last.pace, [0, 0, 0]);
  assert.ok(!('pace' in screen.last));
  assert.equal(a.last.pace, null);
  assert.deepEqual(session.stored.room, start());
});

test('a lecturer can stop and restore questions for one seat without revealing the sender or blocking other feedback', () => {
  const before = run(ask(ada, 'One'), ask(bo, 'Two'), ask(ada, 'Three'));
  const mute = { type: 'mute', id: 1, on: true };
  for (const actor of [ada, bo, 'screen']) assert.equal(apply(before, actor, mute), before);
  const room = apply(before, 'host', mute);
  assert.equal(apply(room, ...ask(ada, 'Blocked')), room);
  assert.equal(view(room, ada).muted, true);
  assert.equal(view(room, bo).muted, false);
  assert.deepEqual(view(room, 'host').asked.map(item => item.done), [true, false, true]);
  assert.ok(!JSON.stringify(view(room, 'host')).includes(ada));
  assert.ok(!('muted' in view(room, 'screen')));
  assert.equal(apply(room, ...answer(ada, 1, 1)).answers[ada][1], 1);
  const back = apply(room, 'host', { ...mute, on: false });
  assert.equal(view(apply(back, ...ask(ada, 'Back')), ada).open, 1);
});

test('the latest choice counts until the question is revealed', () => {
  const room = run(answer(ada, 1, 0), answer(ada, 1, 2), answer(bo, 1, 2), host({ type: 'reveal', index: 1 }), answer(bo, 1, 0));
  assert.deepEqual(view(room, 'host').totals[1], [0, 0, 2]);
  assert.equal(view(room, bo).answers[1], 2);
});

test('a student sees their own choice and no totals before the reveal', () => {
  const room = run(answer(ada, 1, 2), answer(bo, 1, 0), answer(bo, 3, 1), host({ type: 'reveal', index: 3 }));
  const seen = view(room, ada);
  assert.deepEqual(seen.answers, { 1: 2 });
  assert.deepEqual(seen.totals, { 3: [0, 1] });
  assert.deepEqual(seen.revealed, [3]);
  assert.ok(!JSON.stringify(seen).includes(bo));
  assert.deepEqual(view(room, 'screen'), { lecture: 'w01a', index: 0, revealed: [3], totals: { 3: [0, 1] } });
});

test('the lecturer sees counts before the reveal and never who chose what', () => {
  const room = run(
    answer(ada, 1, 2), answer(bo, 1, 2),
    [ada, { type: 'ran', index: 2 }], [ada, { type: 'ran', index: 2 }], [bo, { type: 'ran', index: 2 }],
    [bo, { type: 'lost', on: true }],
    ask(ada, 'Why is it 10?'),
  );
  const seen = view(room, 'host');
  assert.deepEqual(seen.totals, { 1: [0, 0, 2], 3: [0, 0] });
  assert.deepEqual(seen.ran, { 2: 2 });
  assert.equal(seen.lost, 1);
  assert.deepEqual(seen.asked, [{ id: 1, text: 'Why is it 10?', done: false }]);
  assert.ok(!JSON.stringify(seen).includes(ada));
});

test('asking for the explanation again is withdrawn by the student or by moving on', () => {
  const lost = [ada, { type: 'lost', on: true }];
  assert.equal(view(run(lost), ada).lost, true);
  assert.equal(view(run(lost, [ada, { type: 'lost', on: false }]), 'host').lost, 0);
  assert.equal(view(run(lost, host({ type: 'goto', index: 0 })), 'host').lost, 1);
  assert.equal(view(run(lost, host({ type: 'goto', index: 2 })), 'host').lost, 0);
});

test('a question is trimmed, at most 200 characters, and each seat has at most three open', () => {
  assert.deepEqual(view(run(ask(ada, '   '), ask(ada, 'x'.repeat(201)), ask(ada, 7)), 'host').asked, []);
  assert.equal(view(run(ask(ada, '  ' + 'x'.repeat(200) + '  ')), 'host').asked[0].text.length, 200);
  const three = [ask(ada, 'one'), ask(ada, 'two'), ask(ada, 'three')];
  const full = run(...three, ask(ada, 'four'), ask(bo, 'mine'));
  assert.deepEqual(view(full, 'host').asked.map(entry => entry.text), ['one', 'two', 'three', 'mine']);
  assert.equal(view(full, ada).open, 3);
  const answered = run(...three, host({ type: 'settle', id: 2 }), ask(ada, 'four'));
  assert.deepEqual(view(answered, 'host').asked.map(entry => [entry.text, entry.done]), [['one', false], ['two', true], ['three', false], ['four', false]]);
});

test('only the lecturer moves, reveals, settles and ends', () => {
  const before = run(ask(bo, 'Why?'));
  for (const message of [{ type: 'goto', index: 2 }, { type: 'reveal', index: 1 }, { type: 'settle', id: 1 }, { type: 'end' }]) {
    assert.equal(apply(before, ada, message), before, message.type);
    assert.notEqual(apply(before, 'host', message), before, message.type);
  }
});

test('invalid messages change nothing', () => {
  const room = start();
  const bad = [
    host(null), host('goto'), host({ type: 'goto', index: 4 }), host({ type: 'goto', index: -1 }), host({ type: 'goto', index: '1' }),
    host({ type: 'reveal', index: 0 }), host({ type: 'settle', id: 9 }), host({ type: 'constructor' }), host({ type: 'toString' }),
    answer(ada, 0, 0), answer(ada, 1, 3), answer(ada, 1, -1), answer(ada, 1, 1.5), answer(ada, 9, 0),
    [ada, { type: 'ran', index: 1 }], [ada, { type: 'ran', index: 12 }], [ada, { type: 'lost', on: 'yes' }], [ada, { type: '__proto__' }],
  ];
  for (const [actor, message] of bad) assert.equal(apply(room, actor, message), room, JSON.stringify(message));
});

test('nothing is accepted once the class has ended', () => {
  const ended = run(host({ type: 'end' }));
  assert.equal(apply(ended, ada, { type: 'ask', text: 'Still there?' }), ended);
  assert.equal(apply(ended, 'host', { type: 'goto', index: 1 }), ended);
});
