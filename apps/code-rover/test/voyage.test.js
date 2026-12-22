import assert from 'node:assert/strict';
import test from 'node:test';
import { expeditionAction, voyageReport, myVoyage, suspend, termExtras, readiness } from '../live/expedition.js';
import { diagnostic, component, stationCard, evaluatePolicy } from '../src/voyage-data.js';
import { healthResult, inspectCourse } from '../live/monitor.js';
import { screenEvent } from '../src/live-voyage.js';
import { readTerm } from '../src/semester.js';
import { recap, retention, priorDecisions } from '../src/recap.js';
import { notebookQueue, noteMistake } from '../src/learning-data.js';
import { roomClient, waitingForAck } from '../src/room-client.js';
import { merge } from '../src/journal.js';

function fixture() {
  const room = { weeks: [], phase: 'lobby', expires: 200000 },
    seats = Array.from({ length: 6 }, (_, i) => ({ id: i + 1, name: 'Crew ' + (i + 1) }));
  const act = (seat, type, extra = {}) =>
    expeditionAction(
      room,
      seat,
      { round: 0, phase: 'lobby', step: room.segment?.id || 0, type, ...extra },
      seats,
      () => 12563,
    );
  const launch = (kind, week = 1, extra) =>
    act(null, 'expedition', { week, kind, routes: Array(14).fill(0), ...extra });
  const vote = (seat, pick) => act(seat, 'solve', { pick });
  const report = () => voyageReport(room, seats);
  return { room, seats, act, launch, vote, report };
}
test('No early answer or counts. Decisions affect the next chapter without creating coding rounds', () => {
  const { room, seats, act, launch, vote, report } = fixture();
  assert.ok(!act(seats[0], 'expedition', { kind: 'return', week: 1 }));
  assert.ok(!launch('bad'));
  assert.ok(launch('council'));
  assert.ok(vote(seats[0], 0));
  assert.ok(vote(seats[0], 1));
  assert.ok(!vote(seats[0], 2));
  assert.equal(myVoyage(room, seats[0]).voyager.pick, 1);
  assert.equal(report().public.n, 1);
  assert.equal(report().public.counts, undefined);
  assert.equal(report().public.winner, undefined);
  assert.ok(!act(seats[0], 'seal'));
  assert.ok(act(null, 'seal'));
  assert.ok(!vote(seats[0], 0));
  assert.deepEqual(screenEvent(report().public).counts, [0, 1]);
  assert.equal(termExtras(room).decisions[0], 2);
  assert.ok(launch('assembly', 2));
  assert.equal(report().public.route, 2);
  for (let part = 0; part < 4; part++) {
    const values = component(2, 2, part).expected;
    assert.ok(!act(seats[part], 'solve', { part, values, step: 1 }));
    assert.ok(act(seats[part], 'solve', { part, values }));
    assert.ok(!act(seats[2], 'solve', { part, values }));
    assert.equal(report().public.fitted, part + 1);
  }
  assert.equal(myVoyage(room, seats[0]).voyager.parts, 15);
  assert.equal(myVoyage(room, seats[4]).voyager.parts, 0);
  assert.equal(report().public.complete, 1);
  assert.deepEqual(room.weeks, []);
});
test('Submitted puzzles require review, answers wait for seal and one rating per solver is allowed', () => {
  const { room, seats, act, launch, vote, report } = fixture();
  const entry = { title: 'Find 3**2', options: ['6', '9', '32'], key: 1, explain: 'multiply 3 by 3' };
  for (const patch of [{ title: 'a\nb' }, { key: 4 }, { options: ['6', '6', '1'] }, { explain: 'x'.repeat(97) }])
    assert.ok(!act(seats[0], 'propose', { ...entry, ...patch }));
  assert.ok(act(seats[0], 'propose', entry));
  assert.equal(report().public, null);
  assert.ok(!act(seats[0], 'dismissPuzzle', { number: 1 }));
  assert.ok(launch('puzzle', 1, { number: 1 }));
  assert.equal(room.puzzles.length, 0);
  assert.equal(report().public.explain, undefined);
  const forged = { ...report().public, explain: 'do not show', key: 1, private: 'secret', counts: [1, 2, 3] };
  assert.equal(screenEvent(forged).key, undefined);
  assert.equal(screenEvent(forged).counts, undefined);
  for (const seat of seats.slice(0, 3)) assert.ok(vote(seat, 1));
  assert.ok(act(null, 'seal'));
  assert.equal(report().public.explain, entry.explain);
  assert.ok(!act(seats[4], 'rate', { stars: 4 }));
  for (let i = 0; i < 3; i++) {
    assert.ok(act(seats[i], 'rate', { stars: i + 1 }));
    assert.ok(!act(seats[i], 'rate', { stars: 5 }));
    assert.equal(report().public.rating, i === 2 ? '2.0' : undefined);
  }
});
test('Showdown validates thresholds, keeps fresh streams private, and replays equal policies identically', () => {
  const { room, seats, act, launch, report } = fixture();
  assert.ok(launch('duel'));
  for (const values of [[1], ['2', 3, 4, 5], [1, 2, 3, 11], [1.1, 1, 1, 1]])
    assert.ok(!act(seats[0], 'solve', { values }));
  const values = [7, 6, 5, 3];
  for (const p of seats) assert.ok(act(p, 'solve', { values }));
  assert.ok(!act(seats[0], 'solve', { values }));
  assert.equal(report().public.waves, undefined);
  assert.equal(myVoyage(room, seats[0]).voyager.score, undefined);
  assert.ok(act(null, 'seal'));
  const result = report().public;
  assert.equal(result.leaders.length, 5);
  assert.deepEqual(result.waves, evaluatePolicy(values, 12563).waves);
  assert.deepEqual(result.leaders[0].trail, result.leaders[1].trail);
  assert.notEqual(evaluatePolicy(values, 1).waves[0].join(''), result.waves[0].join(''));
  assert.equal(result.leaders[0].trail.at(-1), myVoyage(room, seats[5]).voyager.score);
});
test('All thirteen stations must report. A paused room retains its remaining time and rejects work', () => {
  const { room, act, launch, seats, report } = fixture();
  assert.ok(launch('return', 14));
  room.deadline = 22000;
  assert.ok(suspend(room, 'pause', 3200, 4));
  assert.equal(room.deadline, 0);
  assert.ok(!launch('probe'));
  assert.ok(suspend(room, 'paper', 3400, 4));
  assert.ok(suspend(room, 'resume', 9900, 4));
  assert.equal(room.deadline, 28700);
  assert.equal(room.pauseId, 3);
  for (let i = 0; i < 13; i++) {
    const item = { part: i, value: Number(stationCard(i + 1).answer) };
    assert.ok(!report().public.lights.every(Boolean));
    assert.ok(!act(seats[0], 'solve', { ...item, value: item.value + 1 }));
    assert.ok(act(seats[i % 6], 'solve', item));
    assert.ok(!act(seats[i % 6], 'solve', item));
  }
  assert.ok(report().public.lights.every(Boolean));
  assert.deepEqual(readiness([{ id: 0 }, { id: 1, ready: 'ready' }, { id: 2 }, { id: 4, ready: 'paper' }]), {
    ready: 1,
    paper: 1,
    waiting: 1,
    failed: 0,
  });
});
test('Delayed checks need three entries and seven days. Recaps exclude identifiers and text', () => {
  const { room, act, launch, seats, report, vote } = fixture();
  const q = diagnostic(1);
  assert.ok(launch('probe'));
  for (const p of seats.slice(0, 2)) assert.ok(vote(p, q.key));
  assert.equal(report().insight, undefined);
  assert.ok(act(null, 'seal'));
  assert.equal(room.insights, undefined);
  assert.equal(screenEvent(report().public).counts[q.key], 2);
  assert.ok(launch('probe'));
  for (const p of seats) vote(p, q.trap);
  assert.equal(report().insight[q.trap], 6);
  assert.equal(report().public.counts, undefined);
  act(null, 'seal');
  const first = room.insights[0];
  const sample = {
    units: Array(14).fill(0),
    lessons: [],
    private: 'marker',
    decisions: [2, ...Array(13).fill(0)],
    insights: [
      first,
      { ...first, day: first.day + 6, level: 2 },
      { ...first, day: first.day + 7, level: 2, correct: 4 },
    ],
  };
  const data = { schema: 1, plans: {}, goal: 3, records: { 1800000000000: sample } };
  const filtered = readTerm(JSON.stringify(data));
  assert.equal(retention(filtered)[0].early, 1);
  assert.equal(retention(filtered)[0].stages[2].votes, 6);
  assert.equal(priorDecisions(filtered)[0], 2);
  assert.match(recap(filtered, false), /4 \/ 6 correct/);
  assert.doesNotMatch(recap(filtered, true), /marker|1800000000000/);
  first.votes = 2;
  assert.throws(() => readTerm(JSON.stringify(data)));
});
test('Reconnection resends only unacknowledged responses for this stage', () => {
  const snapshot = {
    round: 2,
    phase: 'lobby',
    voyage: { id: 3, kind: 'assembly' },
    me: { voyager: { parts: 1 } },
  };
  const action = { type: 'solve', part: 1, step: 3, round: 2, phase: 'lobby' };
  assert.ok(waitingForAck(action, snapshot));
  for (const patch of [{ step: 1 }, { part: 0 }, { type: 'propose' }, { phase: 'vote' }])
    assert.ok(!waitingForAck({ ...action, ...patch }, snapshot));
  assert.ok(waitingForAck(action, { ...snapshot, hold: { mode: 'paper' } }));
  const poll = { ...snapshot, voyage: { id: 3, kind: 'council' }, me: { voyager: { sent: true, pick: 0 } } };
  assert.ok(waitingForAck({ ...action, pick: 1 }, poll));
  assert.ok(!waitingForAck({ ...action, pick: 0 }, poll));
  assert.ok(!waitingForAck({ ...action, type: 'run', attempt: 1 }, { ...snapshot, me: { runs: 1 } }));
});
test('Retry ranking uses local categories and never saves the error text', () => {
  const player = { data: {}, save() {} };
  noteMistake(player, 8, 'IndexError: SECRET');
  noteMistake(player, 8, 'IndexError: SECRET');
  noteMistake(player, 3, null);
  assert.equal(notebookQueue(player.data)[0].count, 2);
  assert.ok(!JSON.stringify(player.data).includes('SECRET'));
  player.data['log-8'].retry3 = 2;
  assert.equal(notebookQueue(player.data)[0].week, 3);
  const older = structuredClone(player.data);
  noteMistake(player, 8, 'IndexError: again');
  merge(player.data, older);
  assert.equal(notebookQueue(player.data)[0].week, 8);
  assert.equal(notebookQueue(player.data)[0].retried, false);
});
test('True division always offers the exact decimal output in all three polls', () => {
  for (let variant = 0; variant < 3; variant++) {
    for (const [week, expected] of [
      [10, '100.0'],
      [11, 4 + variant + '.0'],
    ]) {
      const q = diagnostic(week, variant);
      assert.equal(q.options[q.key], expected);
    }
  }
});
test('A paused reconnect waits for resume to resend a ballot and a check completed during pause', (t) => {
  t.mock.timers.enable({apis:['setTimeout']});
  let socket;
  const sent = [];
  class Channel {
    constructor() {
      socket = this;
      this.readyState = 1;
    }
    close() {}
    send(data) {
      sent.push(JSON.parse(data));
    }
    deliver(state) {
      this.onmessage({ data: JSON.stringify(state) });
    }
  }
  for (const [key, value] of Object.entries({
    location: { origin: 'https://practice.invalid' },
    WebSocket: Channel,
    window: new EventTarget(),
    document: new EventTarget(),
  })) {
    const before = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    t.after(() => {
      if (before) Object.defineProperty(globalThis, key, before);
      else delete globalThis[key];
    });
  }
  const client = roomClient({ update() {}, status() {}, exit() {} });
  try {
    client.join('ABCDEFGH', 'key');
    const voting = { round: 1, phase: 'vote', me: { voted: false } };
    const vote = { type: 'vote', round: 1, phase: 'vote', choice: 2 };
    socket.deliver(voting);
    client.send(vote);
    socket.onclose({ code: 1006 });
    const disconnected = socket;
    window.dispatchEvent(new Event('online'));
    // Queued answers take priority within the short network-return window.
    t.mock.timers.tick(3200);
    assert.notEqual(socket, disconnected);
    socket.deliver({ ...voting, hold: { mode: 'pause' } });
    socket.deliver({ ...voting, hold: { mode: 'paper' } });
    assert.deepEqual(sent, [vote]);
    socket.deliver(voting);
    socket.deliver({ ...voting, me: { voted: true } });
    assert.deepEqual(sent, [vote, vote]);
    const coding = { phase: 'code', round: 1, me: { runs: 0 } };
    const result = { type: 'run', phase: 'code', round: 1, attempt: 1, mask: 3 };
    socket.deliver({ ...coding, hold: { mode: 'paper' } });
    assert.ok(client.deferRun(result));
    socket.deliver(coding);
    socket.deliver({ ...coding, me: { runs: 1 } });
    assert.deepEqual(sent, [vote, vote, result]);
  } finally {
    client.leave();
  }
});
test('Scheduled monitor distinguishes a real runtime header, bad assets and an overdue sample', async () => {
  const snapshot = { at: Date.now(), python: true, page: true, rooms: true };
  assert.ok(healthResult(snapshot).ok);
  assert.ok(!healthResult({ ...snapshot, at: snapshot.at - 3600000 }).ok);
  assert.ok(!healthResult(null).ok);
  const env = {
    ASSETS: {
      fetch: async (req) =>
        req.url.endsWith('/')
          ? new Response('<div id="voyage">')
          : new Response(new Uint8Array([0, 97, 115, 109]), { status: 206 }),
    },
  };
  assert.deepEqual(await inspectCourse(env), { page: true, python: true, rooms: false });
  env.ASSETS.fetch = () => new Response('oops');
  assert.ok(!(await inspectCourse(env)).python);
});
