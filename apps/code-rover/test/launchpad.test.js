import test from 'node:test';
import assert from 'node:assert/strict';
import { newSeat } from '../live/engine.js';
import { campaignAction, campaignReport, ownCampaign, campaignTerm } from '../live/campaign.js';
import { relayTask, faulty, olympics, diagnosticSet, screenCampaign } from '../src/campaign.js';
import { readRecording } from '../src/studio.js';
import { obstacles, readTerm, relaysCompleted } from '../src/semester.js';
import { readMock } from '../src/exam-lab.js';
import { recordAttempt, weakest, nextWeek, readinessRows } from '../src/recall.js';
import { initialStores, simulateTown, sortRace } from '../src/engineering.js';
import { waitingForAck } from '../src/room-client.js';

function fixture(kind, week = 1) {
  const room = { phase: 'lobby', weeks: [] },
    seats = [1, 2, 3].map((n) => newSeat(n)),
    online = new Set([1, 2, 3]);
  const act = (seat, type, payload = {}) =>
    campaignAction(
      room,
      seat,
      { type, step: room.segment?.id || 0, stage: room.campaign?.stage, round: 0, phase: 'lobby', ...payload },
      seats,
      online,
      () => 1533,
    );
  const launch = () => act(null, 'campaign', { kind, week, earlier: 16 });
  assert.ok(launch());
  return {
    room,
    act,
    seats,
    online,
    post: (i, m) => act(seats[i], 'contribute', m),
    seal: () => act(null, 'sealCampaign'),
    report: () => campaignReport(room, seats, online),
  };
}
test('Relay passes actual output, rejects stale legs and the finale counts every connected student once', () => {
  const { act, room, post, seal, seats, report } = fixture('relay', 14);
  assert.equal(report().desk.waiting.length, 3);
  assert.ok(!JSON.stringify(report().public).includes(seats[0].name));
  const q = relayTask(room.campaign),
    values = q.target.map((v, i) => (i === room.campaign.seed % 4 ? 8 : v));
  assert.ok(!seal());
  assert.ok(!post(0, { values: [0] }));
  assert.ok(post(0, { values }));
  assert.ok(!post(0, { values }));
  assert.ok(!act(seats[0], 'sealCampaign'));
  assert.ok(!report().public.input);
  assert.ok(seal());
  assert.deepEqual(report().public.input, values);
  assert.equal(ownCampaign(room, seats[0]).cadet.sent, false);
  assert.ok(!post(1, { stage: 0, values }));
  assert.ok(post(1, { values: relayTask(room.campaign).target }));
  assert.ok(seal());
  const last = relayTask(room.campaign).target;
  assert.ok(post(0, { values: last }));
  assert.ok(!seal());
  assert.equal(report().public.remaining, 1);
  assert.ok(post(2, { values: last }));
  assert.ok(seal());
  assert.ok(!seal());
  assert.equal(report().public.completed, 16 | 8192);
  assert.equal(campaignTerm(room).relays, 8192);
  assert.ok(!post(2, { values: last }));
  room.segment.id++;
  assert.equal(report().public, null);
});
test('Diagnostic keeps no answer on a seat, reports private rates from three, hides the key until close', () => {
  const f = fixture('diagnose', 5),
    picks = diagnosticSet(f.room.campaign).map((q) => q.key);
  for (let i = 0; i < 2; i++) assert.ok(f.post(i, { picks }));
  assert.deepEqual(f.report().desk, {});
  assert.equal(f.report().public.seed, undefined);
  assert.deepEqual(f.seats[1].cadet, { id: 1, stage: 0 });
  assert.ok(!f.post(1, { picks }));
  assert.ok(f.post(2, { picks: picks.map((n) => (n + 1) % 3) }));
  assert.deepEqual(f.report().desk.rates, [67, 67, 67]);
  assert.doesNotMatch(JSON.stringify(f.report().public), /key|correct|rates|answer|picks|why|advice/i);
  assert.ok(f.seal());
  assert.equal(f.report().public.summary.length, 3);
  assert.deepEqual(campaignTerm(f.room).surveys, [[5, 3, 2, 2, 2]]);
  const small = fixture('diagnose');
  small.post(0, { picks });
  small.seal();
  assert.equal(small.report().public.summary.length, 3);
  assert.equal(small.report().public.advice, undefined);
  assert.equal(small.report().desk.rates, undefined);
  assert.deepEqual(campaignTerm(small.room), {});
});
test('Approved tools are arithmetic only, hidden from public views until the host accepts', () => {
  const f = fixture('market');
  for (const expr of ['x.__class__', 'print(x)', 'x**9', 'x; x', 'x +', 'foo', 'x+1\nprint(x)'])
    assert.ok(!f.post(0, { expr }));
  const expr = 'x * 7543 + 1';
  assert.ok(f.post(0, { expr }));
  assert.equal(f.report().desk.pending[0].expr, expr);
  assert.ok(!JSON.stringify(f.report().public).includes('7543'));
  assert.ok(!f.act(f.seats[0], 'moderateTool', { accept: true, n: 1 }));
  assert.ok(f.act(null, 'moderateTool', { accept: true, n: 1 }));
  assert.deepEqual(f.report().public.tools, [{ n: 1, expr }]);
  assert.ok(f.post(1, { expr: '2*x' }));
  assert.ok(f.act(null, 'moderateTool', { accept: false, n: 2 }));
  assert.equal(ownCampaign(f.room, f.seats[1]).cadet.sent, false);
  assert.ok(f.post(1, { expr: '3*x' }));
  for (let i = 0; i < 11; i++) assert.ok(f.act(newSeat(10 + i), 'contribute', { expr: 'x' }));
  assert.match(f.report().public.full, /queue full/);
  assert.ok(!f.post(2, { expr }));
  assert.ok(!f.post(0, { expr }));
  const marked = { ...f.report().public, term: 'private', tools: [{ n: 1, expr, key: 'private' }] };
  assert.ok(!JSON.stringify(screenCampaign(marked)).includes('private'));
});
test('Code along accepts only versioned lecturer text, clears stale controls and pauses safely', () => {
  const f = fixture('demo');
  const packet = { version: 0, code: 'x = 15\nprint(x)' };
  assert.ok(!f.act(f.seats[0], 'publishDemo', packet));
  assert.ok(!f.act(null, 'publishDemo', { ...packet, code: ' '.repeat(3500) }));
  assert.ok(f.act(null, 'publishDemo', packet));
  assert.ok(!f.act(null, 'publishDemo', packet));
  assert.equal(f.report().public.version, 1);
  f.room.hold = { week: 1 };
  assert.ok(!f.seal());
  f.room.hold = null;
  assert.ok(f.seal());
  assert.ok(!f.act(null, 'publishDemo', { ...packet, version: 1 }));
});
test('Break My Code and Olympics recalculate entries and withhold standings until reveal', () => {
  for (const kind of ['breakCode', 'olympics']) {
    const f = fixture(kind),
      q = faulty(f.room.campaign);
    const m =
      kind === 'breakCode' ? { x: q.example, y: q.correct(q.example) } : { values: [3, 3, 4, 5, 6, 2, 3, 7] };
    assert.ok(!f.post(0, { x: 0, y: 200, values: [0] }));
    assert.ok(f.post(0, m));
    assert.equal(f.report().public.winners, undefined);
    assert.ok(!f.post(0, m));
    f.seal();
    assert.ok(!f.post(1, m));
    assert.equal(f.report().public.winners[0].name, f.seats[0].name);
    if (m.values)
      assert.deepEqual(
        f.report().public.winners.map((w) => w.score),
        olympics(f.room.campaign).scores(m.values),
      );
  }
});
test('Retry only an unacknowledged submission for the same activity and leg', () => {
  const s = { me: { cadet: { sent: false } }, round: 1, phase: 'results', campaign: { id: 3, stage: 2 } };
  const m = { type: 'contribute', round: 1, phase: 'results', step: 3, stage: 2 };
  assert.ok(waitingForAck(m, s));
  assert.ok(!waitingForAck({ ...m, stage: 1 }, s));
  s.me.cadet.sent = true;
  assert.ok(!waitingForAck(m, s));
  s.me.cadet.sent = false;
  s.campaign.closed = true;
  assert.ok(!waitingForAck(m, s));
});
test('Teacher backups preserve stations and identify concepts below 70% across different sessions', () => {
  const item = {
    relays: 7,
    units: Array(14).fill(0),
    lessons: [],
    surveys: [
      [2, 6, 3, 4, 5],
      [2, 6, 1, 1, 2],
    ],
  };
  const data = {
    schema: 1,
    goal: 5,
    plans: {},
    records: { 1777111111111: item, 1777111111112: { ...item, relays: 8 } },
  };
  const parsed = readTerm(JSON.stringify(data));
  assert.equal(relaysCompleted(parsed), 15);
  assert.equal(obstacles(parsed)[0].low, 2);
  item.surveys[0][1] = 2;
  assert.throws(() => readTerm(JSON.stringify(data)));
});
test('Spacing advances on separate dates. A high confidence miss gets priority and resets spacing', () => {
  const data = { 'week-1': { solved: true } };
  assert.equal(nextWeek(data), 2);
  assert.ok(recordAttempt(data, 1, false, 2, 21));
  assert.ok(!recordAttempt(data, 1, true, 2, 21));
  assert.equal(weakest(data, 3, 1, 22)[0].w, 1);
  assert.equal(readinessRows(data, 21)[0].over, 1);
  recordAttempt(data, 1, true, 1, 22);
  assert.equal(readinessRows(data, 22)[0].due, 24);
  recordAttempt(data, 1, true, 2, 24);
  assert.equal(readinessRows(data, 25)[0].days, 2);
});
test('Replay and timed mock loaders reject unbounded, duplicate and malformed content', () => {
  const f = { at: 4, code: 'print(1)', prompt: 'Print one', output: '1', name: 'extra' };
  const read = (frames) => readRecording(JSON.stringify({ format: 'ENGG1001-code-demo-1', frames }));
  assert.deepEqual(Object.keys(read([f])[0]), ['at', 'code', 'prompt', 'output']);
  for (const bad of [
    [f, { ...f, at: 3 }],
    [{ ...f, output: '' }],
    Array(101).fill(f),
    [{ ...f, code: 'x'.repeat(4000) }],
  ])
    assert.throws(() => read(bad));
  const item = { w: 1, v: 1, answer: '', code: 'x', c: 2 },
    mock = (items) => readMock(JSON.stringify({ items, end: 50000 }), 10);
  assert.ok(mock([item]));
  assert.equal(mock([item, item]), null);
  assert.equal(mock([{ ...item, w: 15 }]), null);
});
test('Every race sorts numerically, and failed Tycoon plans cannot mutate a settlement', () => {
  for (let i = 3; i < 15; i++) {
    const data = Array.from({ length: i }, (_, j) => (j * 71 + 143) % 19);
    for (const race of sortRace(data))
      assert.deepEqual(
        race.output,
        [...data].sort((a, b) => a - b),
      );
  }
  const a = simulateTown(initialStores, [0, 1, 2, 3, 3, 3]);
  assert.ok(a.ok);
  assert.equal(a.next[4], 12);
  const empty = [1, 4, 4, 3, 10, 0];
  assert.ok(!simulateTown(empty, [3, 3, 3, 3, 3, 3]).ok);
  assert.equal(empty[2], 4);
});
