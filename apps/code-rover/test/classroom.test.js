import test from 'node:test';
import assert from 'node:assert/strict';
import { change, duration, expireTurn, newRoom, newSeat, summary } from '../live/engine.js';
import { rounds } from '../live/rounds.js';
import { practice, drill, recommendation } from '../src/practice.js';
import { missions } from '../src/missions.js';
import { Classroom, networkGroup, admit } from '../live/worker.js';
import { probe } from '../src/room-client.js';

const room = () => newRoom('host-secret', 0);
const act = (r, seat, type, fields = {}, now = 1000) => change(r, seat, { type, round: r.weeks.length, phase: r.phase, ...fields }, now);
const start = (r, week = 1) => act(r, null, 'start', { week, minutes: 2 });
const report = (r, ...seats) => summary(r, seats, new Set(seats.map(s => s.id)), 1000);

test('end flushes even the last contribution and completes a coding ballot before closing', async () => {
  const frames = [];
  const host = { readyState: 1, deserializeAttachment: () => ({ id: 0 }),
    send: raw => frames.push(JSON.parse(raw)), close: () => frames.push('closed') };
  const c = new Classroom({getWebSockets: () => [host], storage: {
    sql:{exec: () => ({toArray:()=>[]})}, deleteAll:async()=>{}, deleteAlarm:async()=>{},
  }});
  const r = c.room = newRoom('host', Date.now());
  assert.ok(start(r));
  for(const id of [1,2,3]){
    const seat = newSeat(id);
    c.add('key'+id,seat);
    assert.ok(act(r,seat,'vote',{choice:0}));
  }
  assert.ok(act(r,null,'reveal'));
  r.base={units:[1,...Array(13).fill(0)],prior:Array(14).fill(0),goal:2};
  c.queue();
  await c.end();
  assert.equal(frames[0].term.lessons[0].votes,3);
  assert.equal(frames[0].term.units[0],1);
  assert.equal(frames[1],'closed');
});

test('one vote, no early answers, no personal progress in student snapshots', () => {
  const r = room(), a = newSeat(1), b = newSeat(2);
  a.key = 'secret-a';
  assert.ok(!act(r, b, 'start', { week: 1, minutes: 2 }));
  assert.ok(!start(r, 15));
  assert.ok(start(r));
  assert.ok(!act(r, a, 'reveal'));
  assert.ok(!act(r, a, 'vote', { choice: 3 }));
  assert.ok(act(r, a, 'vote', { choice: 1 }));
  assert.ok(act(r, a, 'vote', { choice: 0 }));
  assert.deepEqual(report(r, a, b).host.counts, [1, 0, 0]);
  assert.ok(act(r, a, 'vote', { choice: 1 }));
  const vote = report(r, a, b);
  assert.ok(vote.stage.host);
  for (const field of ['rows', 'history', 'counts', 'hands', 'answer']) assert.ok(!(field in vote.stage));
  assert.deepEqual(vote.host.counts, [0, 1, 0]);
  assert.equal(vote.host.rows[0].score, 0);
  const view = vote.student(b);
  for (const field of ['rows', 'counts', 'history', 'answer', 'reason', 'misses', 'difficulty']) assert.ok(!(field in view));
  assert.equal(view.me.choice, null);
  assert.ok(!JSON.stringify([vote.host, view]).includes('secret'));
  assert.ok(act(r, null, 'reveal'));
  assert.equal(report(r, a, b).student(a).me.score, 10);
  assert.deepEqual(report(r, a, b).stage.counts, [0, 1, 0]);
  assert.ok(!act(r, b, 'vote', { choice: 1 }));
  assert.ok(!act(r, a, 'finish'));
  assert.ok(act(r, b, 'help', { value: true }));
  assert.equal(report(r, a, b).host.hands, 1);
  assert.ok(!('hands' in report(r, a, b).student(a)));
});

test('a delayed heartbeat probes a healthy tab and closes only after a missed reply', () => {
  let pings = 0, closed = 0;
  const socket = { readyState: 1, send: text => { assert.equal(text, 'ping'); pings++; }, close: () => closed++ };
  probe(socket, 0, 60000);
  const pending = probe(socket, 0, 120000); // The first ping was answered.
  probe(socket, pending, 138000);
  assert.equal(pings, 2);
  assert.equal(closed, 0);
  probe(socket, pending, 180000);
  assert.equal(closed, 1);
});

test('only the lecturer can lock admission and inactive visitors do not strand the goal', () => {
  const r = room(), a = newSeat(1), b = newSeat(2);
  assert.ok(!act(r, a, 'lock', { value: true }));
  assert.ok(act(r, null, 'lock', { value: true }));
  assert.ok(report(r, a).stage.locked);
  assert.ok(start(r));
  act(r, a, 'vote', { choice: 1 });
  const closed = summary(r, [a, b], new Set(), 1000);
  assert.equal(closed.stage.active, 1);
  assert.equal(closed.stage.voted, 1);
  const withdrawn = [];
  const ctx = { getWebSockets: () => [], storage: { sql: {
    exec: (q, key) => { if (q.startsWith('DELETE')) withdrawn.push(key); return { toArray: () => [] }; },
  } } };
  const object = new Classroom(ctx);
  for (const seat of [a, b]) {
    object.add('key' + seat.id, seat);
    seat.offline = 1000;
  }
  object.reclaim(60999);
  assert.equal(object.seats.size, 2);
  object.reclaim(61000);
  assert.deepEqual(withdrawn, ['key2']);
  assert.equal(object.keys.size, 1);
  // Late socket events may reach a new object instance after room closure.
  object.webSocketClose({ close() {} });
  object.webSocketMessage({ deserializeAttachment: () => ({ id: 0 }) }, 'ping');
  assert.equal(object.pending, undefined);
});

test('IPv6 network budgets cover a lecture burst, limit new seats and refill', () => {
  const key = networkGroup('2001:0db8:002a:00::1');
  assert.equal(key, networkGroup('2001:db8:2a:0:ffff::abcd'));
  assert.notEqual(key, networkGroup('2001:db8:2a:1::1'));
  assert.equal(networkGroup('192.0.2.1'), '192.0.2.1');
  const budgets = new Map();
  for (let i = 0; i < 400; i++) assert.ok(admit(budgets, key, 100));
  assert.ok(!admit(budgets, key, 101));
  assert.ok(admit(budgets, key, 150));
});

test('every week supports a complete round with server-scored answers, retries, ties and cumulative progress', () => {
  assert.equal(rounds.length, missions.length);
  const r = room(), a = newSeat(1), b = newSeat(2);
  for (const m of missions) {
    const week = m.week;
    assert.ok(start(r, week));
    const poll = rounds[week - 1];
    assert.ok(poll[1][poll[2]]);
    for (const seat of [a, b]) assert.ok(act(r, seat, 'vote', { choice: poll[2] }));
    assert.ok(act(r, null, 'reveal'));
    for (const seat of [a, b]) {
      assert.ok(!act(r, seat, 'answer', { attempt: 1, answer: 0, score: 9999 }));
      assert.ok(!act(r, seat, 'run', { attempt: 1, week, mask: 999 }));
      assert.ok(act(r, seat, 'run', { attempt: 1, week, mask: 0 }));
      assert.ok(!act(r, seat, 'run', { attempt: 1, week, mask: 1 }));
      const mask = (1 << m.checks.length) - 1;
      assert.ok(act(r, seat, 'run', { attempt: 2, week, mask }));
      const view = report(r, a, b).student(seat);
      const [question, answer] = poll[4](4 + ((seat.id * 13 + week * 7) % 23));
      assert.equal(view.me.problem, question);
      assert.equal(view.me.answer, undefined);
      assert.ok(act(r, seat, 'answer', { attempt: 1, answer: -1 }));
      assert.ok(!act(r, seat, 'answer', { attempt: 1, answer }));
      assert.ok(act(r, seat, 'answer', { attempt: 2, answer }));
      assert.ok(!act(r, seat, 'answer', { attempt: 3, answer }));
    }
    const result = report(r, a, b).host;
    assert.deepEqual(result.leaders.map(x => x.rank), [1, 1]);
    assert.equal(result.rows[1].score, week * 60);
    assert.equal(result.rows[1].solved, week);
    assert.equal(result.history.at(-1).finishes, 2);
    assert.ok(act(r, null, 'finish'));
  }
});

test('deadlines, repeated weeks, lost messages and the room expiry are enforced', () => {
  const r = room(), a = newSeat(1);
  start(r);
  act(r, null, 'reveal');
  assert.ok(!act(r, a, 'run', { attempt: 1, week: 1, mask: 3 }, r.deadline));
  assert.ok(expireTurn(r, r.deadline));
  assert.equal(r.phase, 'results');
  assert.ok(start(r));
  assert.ok(!act(r, a, 'vote', { round: 1, choice: 1 }));
  assert.ok(act(r, null, 'reveal'));
  assert.ok(act(r, a, 'run', { attempt: 1, week: 1, mask: 3 }));
  for (const attempt of [1, 2, 3]) assert.ok(act(r, a, 'answer', { attempt, answer: -1 }));
  assert.ok(!act(r, a, 'answer', { attempt: 4, answer: 42 }));
  assert.ok(act(r, null, 'finish'));
  assert.ok(!act(r, null, 'start', { week: 1, minutes: 0 }, duration));
  assert.equal(report(r, a).student(a).me.score, 0);
});

test('a full-size teaching room has a bounded public leaderboard and a separate lecturer roster', () => {
  const r = room();
  start(r);
  const seats = Array.from({ length: 1200 }, (_, i) => newSeat(i + 1));
  for (const seat of seats) act(r, seat, 'vote', { choice: seat.id % 3 });
  act(r, null, 'reveal');
  const data = report(r, ...seats);
  assert.equal(data.host.rows.length, 1200);
  assert.deepEqual(data.host.counts, [400, 400, 400]);
  assert.equal(data.student(seats[800]).leaders.length, 10);
  assert.ok(JSON.stringify(data.student(seats[800])).length < 2000);
});

test('personal practice responds to wrong predictions, repeated misses, prior skills and mastery', () => {
  assert.equal(practice.length, 14);
  for (const pair of practice) {
    assert.equal(pair.length, 2);
    for (const [prompt, answer, explanation] of pair) assert.ok(prompt && Number.isFinite(answer) && explanation);
  }
  assert.equal(drill({}), null);
  assert.equal(drill({ misread: true }), 'guided');
  assert.equal(drill({ misses: 2 }), 'guided');
  assert.equal(drill({ solved: true, guided: true }), 'stretched');
  assert.equal(drill({ solved: true, stretched: true }), null);
  const progress = { 'week-9': { misses: 3 } };
  assert.equal(recommendation(progress, 9)[0].week, 8);
  progress['week-8'] = { solved: true };
  assert.equal(recommendation(progress, 8)[0].week, 9);
  progress['week-9'] = { solved: true, guided: true, stretched: true };
  assert.equal(recommendation(progress, 9)[0].week, 1);
});
