import { visibleStep, publicLesson } from '../live/seminar.js';
import { newRoom, newSeat, summary } from '../live/engine.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { lectures, route, advise } from '../src/autopilot.js';
import { contests, design, hearing } from '../src/contests.js';
import { campaignAction, campaignReport } from '../live/campaign.js';
import { screenCampaign } from '../src/campaign.js';
import { tutorAction, tutorFeed } from '../live/tutors.js';
import { diagnostic } from '../src/voyage-data.js';
import { explanation, revisionPlan } from '../src/teaching.js';
import { collection } from '../src/red-planet.js';
import { importProgress, exportProgress } from '../src/journal.js';
import { recoverRelease, restore, single, deployed } from '../scripts/deployment.mjs';

test('coding difficulty groups only unresolved checks by current attempt count in the private dashboard', () => {
  const r = newRoom('host', 0);
  r.phase = 'code';
  r.weeks.push(1);
  r.hunts.push(false);
  const seats = [1, 2, 3, 4, 5].map((id) => {
    const seat = newSeat(id);
    seat.turns = [{ runs: id, mask: id === 2 ? 1 : 0, passed: id === 4, vote: null }];
    return seat;
  });
  const report = summary(r, seats, new Set(), 0);
  assert.deepEqual(report.host.difficulty[0], [1, 0, 2]);
  assert.deepEqual(report.host.difficulty[1], [1, 1, 2]);
  assert(!report.stage.difficulty && !report.student(seats[0]).difficulty);
});
test('weekly plan decisions respect both evidence and time without mutating the plan', () => {
  assert.equal(lectures.length, 14);
  for (let w = 1; w <= 14; w++) {
    const plan = { week: w, steps: route(w) };
    assert.deepEqual(plan.steps.slice(-2), ['paper', 'exit']);
    assert.ok(
      plan.steps.includes('demo') &&
        plan.steps.includes('vote') &&
        plan.steps.some((id) => contests.some(([k]) => k === id)),
    );
    assert.equal(advise({ phase: 'lobby' }, plan, 1, 3).jump, plan.steps.length - 1);
    assert.equal(advise({ phase: 'lobby' }, plan, 1, 9).jump, plan.steps.length - 2);
    assert.equal(advise({ phase: 'code' }, plan, 1, 2).jump, undefined);
    assert.deepEqual(plan.steps, route(w));
    for (let v = 0; v < 3; v++) {
      const q = diagnostic(w, v);
      for (let i = 0; i < 3; i++) assert.ok(explanation(w, i, v).includes(q.why));
    }
  }
  const s = { phase: 'lobby', term: { surveys: [[8, 10, 9, 6, 7]] } };
  assert.equal(advise(s, { week: 8, steps: route(8) }, 1, 47).extra, 'example');
  assert.equal(advise(s, { week: 8, steps: route(8) }, 1, 4).extra, undefined);
  const plan = { week: 8, steps: route(8) },
    used = new Set([advise(s, plan, 1, 47).evidence]);
  const result = { ...s, phase: 'results', round: 1, active: 10, week: 8, solved: 2 };
  used.add(advise(result, plan, 2, 35, used).evidence);
  assert.equal(advise({ ...result, round: 2, solved: 9 }, plan, 2, 35, used).extra, undefined);
  assert.equal(advise(s, plan, 2, 35, used).extra, undefined);
  s.term.surveys.push([8, 5, 1, 3, 3]);
  assert.equal(advise(s, plan, 2, 35, used).extra, 'example');
});
test('personal dates and cards round trip with prior progress, and deadlines use calendar days', () => {
  const data = {
    'flight-8': { issue0: 3, hits: 1, practised: true, handScore: 1 },
    'flight-14': { date: 22005 },
    'flight-1': { base: [3, 2, 2, 2, 3] },
    'supply-4': true,
  };
  assert.deepEqual(importProgress(exportProgress(data)), data);
  const plan = revisionPlan(data, 12, 14, 22000);
  assert.equal(plan.length, 14);
  assert.equal(plan[0].w, 8);
  assert.ok(plan.every((r) => r.date >= 22000 && r.date < 22005));
  assert.deepEqual(revisionPlan(data, 8, 14, 22006), []);
  assert.equal(collection(data).filter((r) => r.earned).length, 2);
  assert.throws(() => exportProgress({ 'flight-1': { base: [3, 2, 2, 2, 4] } }));
  assert.deepEqual(
    importProgress(JSON.stringify({ format: 'engg1001-progress-5', work: { 'week-8': { code: 'pass' } } })),
    { 'week-8': { code: 'pass' } },
  );
});
function game(kind, seed) {
  let room = { phase: 'lobby', weeks: [] };
  const online = new Set([1, 2, 3]);
  const play = (id, type, extra = {}) =>
    campaignAction(
      room,
      id,
      { round: 0, phase: 'lobby', step: room.segment?.id || 0, stage: room.campaign?.stage || 0, type, ...extra },
      [],
      online,
      () => seed,
    );
  const view = () => campaignReport(room, [], online).public;
  assert.equal(play(null, 'campaign', { kind, week: 8, earlier: 0 }), 'room');
  return {
    play,
    view,
    reload() {
      room = JSON.parse(JSON.stringify(room));
    },
  };
}
test('crew games reject forged scores, repeated and stale entries and withhold results through restart', () => {
  for (const kind of ['hack', 'defence', 'mystery']) {
    const { play, view, reload } = game(kind, 1811);
    const a = { id: 1 };
    assert.equal(play(a, 'sealCampaign'), false);
    for (const values of [null, {}, 'x', [2, 1, 9, -1, 1, 1], [8, 8, 8, 8, 8, 8], [1.5, 0]])
      assert.equal(play(a, 'contribute', { values }), false);
    const values = kind === 'mystery' ? [1, 1] : [1, 2, 3, 4, 3, 2];
    assert.equal(play(a, 'contribute', { values, score: 9000 }), 'both');
    reload();
    assert.equal(play(a, 'contribute', { values }), false);
    const e = view();
    assert(!e.table && !e.best && !e.rounds);
    assert.deepEqual(screenCampaign(e), e);
    play(null, 'sealCampaign');
    assert.equal(view().table[0].score, design(e, 0).score(values));
    assert.equal(play({ id: 2 }, 'contribute', { values }), false);
  }
});
test('team auction enforces a shared budget and settles separate lots with no disclosure of bids', () => {
  const { play, view } = game('auction', 1),
    a = { id: 1 };
  assert.equal(play(a, 'contribute', { values: [30, 1, 0] }), false);
  for (const [i, values] of [
    [1, [18, 5, 7]],
    [2, [1, 28, 0]],
    [3, [9, 9, 12]],
    [4, [12, 6, 6]],
  ])
    play(i === 1 ? a : { id: i }, 'contribute', { values });
  assert(!view().owners && !view().rounds);
  play(null, 'sealCampaign');
  assert.deepEqual(view().owners, [0, 1, 2]);
  assert.deepEqual(view().prices, [15, 28, 12]);
  assert.equal(play(a, 'contribute', { values: [0, 1, 2], stage: 0 }), false);
  const e = view(),
    task = design(e, 0);
  assert.ok(task.prefix.includes('calibrate') && !task.prefix.includes('def guard'));
  assert.equal(play(a, 'contribute', { values: [0, 0, 0, 0, 0, 0] }), 'both');
  play(null, 'sealCampaign');
  assert.equal(view().table[0].score, 0);
});
test('court reveals team defences first, then the vote and answer', () => {
  for (let seed = 0; seed < 12; seed++) {
    const { play, view } = game('court', seed),
      a = { id: 1 };
    play(a, 'contribute', { values: [1, 2] });
    assert(!view().arguments);
    play(null, 'sealCampaign');
    assert.deepEqual(view().arguments[0], [1, 2]);
    assert(!view().verdict);
    const q = hearing(view());
    assert.equal(q.results[0][q.correct], 'False / 1');
    play(a, 'contribute', { values: [q.correct] });
    assert(!view().verdict && !view().table);
    play(null, 'sealCampaign');
    assert.equal(view().table[0].score, 100);
  }
});
test('tutors receive only the queue and questions, with no access to room controls or other assignments', () => {
  const room = {
    host: 'PRIVATE',
    phase: 'code',
    weeks: [5],
    wall: [{ text: 'Please explain', id: 1, approved: false, secret: 'PRIVATE' }],
  };
  const seats = new Map([[1, { turns: [{ help: true, assigned: 2 }] }]]);
  const feed = tutorFeed(room, 1, [{ id: 1, name: 'Nova', assigned: 2, key: 'PRIVATE' }]);
  assert(!JSON.stringify(feed).includes('PRIVATE'));
  const act = (msg) => tutorAction(room, 1, { round: 1, phase: 'code', ...msg }, seats);
  for (const type of [
    'end',
    'campaign',
    'dashboard',
    'vote',
    'start',
    'lock',
    'staff',
    'ready',
    'duo',
    'sealCampaign',
  ])
    assert.equal(act({ type }), null);
  assert.equal(act({ type: 'assist', id: 1, tutor: 1 }), null);
  assert.equal(act({ type: 'moderate', qid: 1, accept: true }).type, 'moderate');
  assert.equal(act({ type: 'moderate', qid: 1, accept: true, round: 0 }), null);
  room.hold = {};
  assert.equal(act({ type: 'moderate', qid: 1, accept: true }), null);
});
test('release recovery restores only the expected immediate predecessor after a failed check', async () => {
  const a = crypto.randomUUID(),
    b = crypto.randomUUID(),
    other = crypto.randomUUID();
  const record = (id) => ({ versions: [{ version_id: id, percentage: 100 }] });
  assert.equal(deployed('Current Version ID: ' + b + '\n'), b);
  assert.throws(() => deployed('no published ID'));
  assert.throws(() => single({ versions: [...record(a).versions, ...record(b).versions] }));
  let ids = [b, a],
    writes = 0;
  const api = async (body) => {
    if (body) {
      writes++;
      assert.deepEqual(body, { strategy: 'percentage', ...record(a) });
      ids.unshift(a);
    }
    return { deployments: ids.map(record) };
  };
  await restore(a, b, api);
  await restore(a, b, api);
  ids = [other, b, a];
  await assert.rejects(restore(a, b, api));
  ids = [b, other, a];
  await assert.rejects(restore(a, b, api));
  assert.equal(writes, 1);
});
test('a partial upload requires the matching release marker before recovery', async () => {
  const a = crypto.randomUUID(),
    b = crypto.randomUUID();
  const record = (id) => ({ versions: [{ version_id: id, percentage: 100 }] });
  let ids = [b, a],
    writes = 0;
  const api = async (body, version) => {
    if (version) {
      assert.equal(version, b);
      return { resources: { bindings: [{ name: 'ENGG1001_RELEASE', type: 'plain_text', text: '123-1' }] } };
    }
    if (body) {
      writes++;
      ids.unshift(body.versions[0].version_id);
    }
    return { deployments: ids.map(record) };
  };
  await assert.rejects(recoverRelease(a, '', '123-2', api));
  assert.equal(writes, 0);
  await recoverRelease(a, '', '123-1', api);
  assert.equal(writes, 1);
  assert.equal(ids[0], a);
});
test('an older server can close a game without the current score fields', () => {
  for (const kind of ['auction', 'court', 'hack', 'defence', 'mystery']) {
    const view = screenCampaign({ kind, id: 1, stage: 1, closed: true, participants: 2, week: 8 });
    assert.equal(view.goal, undefined);
  }
});
test('pause and connection controls follow the step the host sees after a slide', () => {
  const room = { segment: { part: 'off', week: 8, id: 36 } };
  for (const phase of ['lobby', 'vote', 'pair', 'revote', 'code', 'results']) {
    room.phase = phase;
    assert.equal(visibleStep(room), publicLesson(room, []).segment?.id || 0);
  }
});
