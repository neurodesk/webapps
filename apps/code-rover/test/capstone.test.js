import { rounds } from '../live/rounds.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { campaignAction, campaignTerm, campaignReport, ownCampaign } from '../live/campaign.js';
import { newRoom, newSeat } from '../live/engine.js';
import { chain, projectTask } from '../src/capstone.js';
import { revisionRoute } from '../src/investigations.js';
import { questionFor, application } from '../live/questions.js';
import { duel, stormTask, shields } from '../src/class-challenges.js';
import { screenCampaign } from '../src/campaign.js';
import { cast, recoveryPlan, studySheet, validComparison } from '../src/teaching-lab.js';
import { exportProgress, importProgress, merge } from '../src/journal.js';
import { readTerm } from '../src/semester.js';

function fixture(week, kind, params = {}) {
  const r = newRoom('key', 0);
  const seats = Array.from({ length: 5 }, (_, i) => newSeat(i + 1));
  const online = new Set(seats.map((s) => s.id));
  function send(seat, msg) {
    return campaignAction(
      r,
      seat,
      { phase: 'lobby', round: 0, stage: r.campaign?.stage, step: r.segment?.id || 0, ...msg },
      seats,
      online,
      () => 111,
    );
  }
  const start = (params) => send(null, { type: 'campaign', week, kind, earlier: 0, ...params });
  assert.equal(start(params), 'room');
  return {
    r,
    seats,
    send,
    start,
    play: (i, m) => send(seats[i], { type: 'contribute', ...m }),
    close: () => send(null, { type: 'sealCampaign' }),
    report: () => campaignReport(r, seats, online),
  };
}

test('seven verified numerical handovers are portable and a design change revalidates downstream outputs', () => {
  const data = {};
  for (let w = 8; w <= 14; w++) {
    const t = projectTask(data, w);
    const samples = t.model.outputs[w - 8];
    assert(!t.correct([]));
    assert(t.correct(samples));
    data['base-' + w] = { samples, code: 'raise Exception("never run")' };
  }
  const saved = importProgress(exportProgress(data));
  assert(chain(saved).own.every(Boolean));
  assert(!projectTask(saved, 14).suffix.includes('Exception'));
  assert(chain(saved).route >= 0);
  saved['base-10'].route = 0;
  assert.equal(chain(saved).route, -1);
  assert.deepEqual(chain(saved).own.slice(0, 4), [true, true, false, false]);
  assert.throws(() => exportProgress({ 'base-10': { samples: ['bad'] } }));
  assert.throws(() => exportProgress({ 'base-8': { samples: Array(9).fill(42) } }));
  const fallback = chain({});
  assert.equal(fallback.own.filter(Boolean).length, 0);
  assert.equal(fallback.outputs.length, 7);
});
test('weekly revision favours unresolved mistakes, respects the teaching week and uses each topic once', () => {
  const data = {
    'log-1': { issue3: 3, retry3: 3 },
    'log-2': { issue0: 2, issue1: 4 },
    'log-3': { issue1: 7 },
    'log-4': { issue2: 9 },
  };
  const route = revisionRoute(data, 3);
  assert.deepEqual(
    route.map((r) => r.week),
    [3, 2, 1],
  );
  assert.equal(route[1].index, 1);
  assert.equal(route[2].index, 9);
});
test('a weekly route and its completed checkpoints survive changed priorities and backups until Monday', () => {
  const data = { 'log-2': { issue1: 5 } };
  const ids = (day) => revisionRoute(data, 8, day).map((r) => [r.week, r.index]);
  const monday = 20003;
  assert.equal((monday + 3) % 7, 0);
  const route = ids(monday);
  const key = 'casebook-8';
  data[key].weekly[1] = 1;
  const copy = importProgress(exportProgress(data));
  copy[key].weekly[1] = 2;
  merge(data, copy);
  assert.equal(data[key].weekly[1], 3);
  data['log-8'] = { issue4: 10 };
  assert.deepEqual(ids(monday + 6), route);
  assert.deepEqual(ids(monday + 7)[0], [8, 4]);
  assert.equal(data[key].weekly[1], 0);
  for (const weekly of [
    [9, 8, 21, 31, 42],
    [9, 1, 10, 11],
    [9, 0, 91],
    [9, 0, 11.5],
  ]) {
    assert.throws(() => exportProgress({ [key]: { weekly } }));
  }
});
test('a fresh written attempt remains private after a stale sealed copy is merged or restored', () => {
  const key = 'paperlab-5';
  const draft = { code: 'def tail(x):', labCode: '', handScore: 0, sealed: false };
  const prior = { [key]: { code: 'old', labCode: 'solution', handScore: 5, sealed: true } };
  const local = structuredClone(prior);
  const ref = local[key];
  merge(local, { [key]: draft }, prior);
  assert.equal(ref, local[key]);
  assert.deepEqual(ref, draft);
  merge(local, prior, {});
  assert.deepEqual(importProgress(exportProgress(local)), { [key]: draft });
  assert.throws(() => exportProgress({ [key]: { sealed: 1 } }));
});
test('every lecturer puzzle has a smallest counterexample. Bad parameters, duplicate and stale submissions fail', () => {
  for (let rule = 0; rule < 4; rule++)
    for (let n = 3; n <= 30; n++) {
      const q = duel(rule, n);
      assert(q.accepts(q.minimum, q.correct(q.minimum)));
      for (let i = 0; i < q.minimum; i++) assert(!q.accepts(i, q.correct(i)));
      assert(!q.accepts(61, 999));
    }
  const f = fixture(1, 'duel', { rule: 0, limit: 10 });
  assert(!f.start({ rule: 10 }));
  assert(!f.start({ limit: NaN }));
  assert(!f.play(0, { x: 13, y: 12 }));
  assert(f.play(0, { x: 13, y: 10 }));
  assert(!f.play(0, { x: 12, y: 10 }));
  assert(f.play(1, { x: 12, y: 10 }));
  assert(f.play(2, { x: 12, y: 10 }));
  assert(!('podium' in f.report().public));
  f.close();
  assert.deepEqual(
    f.report().public.podium,
    f.seats.slice(1, 3).map((s) => s.name),
  );
  assert.equal(f.report().public.best, 12);
  assert(!f.play(3, { x: 12, y: 10 }));
});
test('private transfer statistics match only the same respondents, survive rehydration and enforce small group thresholds', () => {
  for (let w = 1; w <= 14; w++)
    for (const n of [2, 3]) {
      const f = fixture(w, 'apply');
      const q = questionFor(f.r.campaign);
      const unseen = screenCampaign(f.report().public);
      assert.deepEqual(Object.keys(unseen.card), ['code', 'options']);
      for (let i = 0; i < n; i++) assert(f.play(i, { pick: q.key }));
      assert(!f.send(f.seats[0], { type: 'sealCampaign' }));
      f.close();
      assert(!f.play(0, { stage: 0, pick: q.key }));
      f.r.campaign = structuredClone(f.r.campaign);
      for (let i = 0; i < n; i++) f.seats[i] = structuredClone(f.seats[i]);
      const second = questionFor(f.r.campaign);
      assert.notEqual(q.code, second.code);
      assert(!('initial' in f.report().public));
      assert(!('baseline' in ownCampaign(f.r, f.seats[0]).cadet));
      for (let i = 0; i < n; i++) assert(f.play(i, { pick: second.options.indexOf(second.trap) }));
      assert(f.play(4, { pick: second.key }));
      f.close();
      const { desk, public: p } = f.report();
      assert.equal(p.initial.key, q.key);
      assert.equal(p.card.key, second.key);
      assert(!('matched' in screenCampaign(p)));
      assert(!('traps' in p));
      if (n < 3) {
        assert(!desk.matched);
        assert(!campaignTerm(f.r).applications);
      } else {
        assert.deepEqual(desk.matched, [w, 3, 3, 0, 0, 3]);
        assert.deepEqual(campaignTerm(f.r).applications, [desk.matched]);
        assert(validComparison(desk.matched));
      }
    }
});
test('crew points value reasoning twice, never expose an open key and reject extra votes', () => {
  const f = fixture(5, 'reasons');
  const q = questionFor(f.r.campaign);
  assert(f.play(0, { pick: q.key, answer: 'incorrect' }));
  assert(f.play(1, { pick: (q.key + 1) % 3, answer: q.answer }));
  assert(!f.play(1, { pick: q.key, answer: q.answer }));
  const card = f.report().public;
  assert(!card.scores && !('key' in card.card) && !('answer' in card.card));
  f.close();
  assert.deepEqual(screenCampaign(f.report().public).scores, [2, 1, 0, 0]);
});
test('course storm shield bests carry over across rooms without cumulative repeats', () => {
  let previous = shields();
  for (let w = 1; w <= 14; w++) {
    const f = fixture(w, 'tempest', { shields: previous });
    assert(!f.start({ shields: [100] }));
    assert(!f.play(0, { values: [1] }));
    const values = stormTask(f.r.campaign).target;
    assert(f.play(0, { values }));
    assert(!f.play(0, { values }));
    assert(f.play(1, { values }));
    assert(f.play(2, { values }));
    f.close();
    previous = shields(previous, campaignTerm(f.r).shields);
    assert.equal(previous[w - 1], 100);
    assert.deepEqual(f.report().public.shields, previous);
  }
  assert(previous.every((v) => v === 100));
});
test('rehearsal models votes, dropout, help and reconnect without a term or sockets', () => {
  for (let w = 1; w <= 14; w++) {
    const c = cast(w, 24);
    assert(!rounds.some(([question]) => question === c.read().question));
    c.disconnect();
    c.step();
    assert.equal(c.read().voted, 18);
    c.reconnect();
    c.step();
    c.step();
    assert.equal(c.read().hands, 8);
    c.step();
    assert.equal(c.read().phase, 'results');
    assert.equal(c.read().solved, 24);
  }
});
test('study sheet and one-click recovery use current aggregate evidence. Invalid or tiny samples never import', () => {
  const r = {
    units: Array(14).fill(0),
    lessons: [],
    covered: [7, 8],
    applications: [[8, 6, 5, 2, 1, 3]],
    shields: shields(),
  };
  const data = { schema: 1, goal: 10, records: { 1800000000000: r }, plans: {} };
  assert.deepEqual(readTerm(JSON.stringify(data)), data);
  assert.equal(recoveryPlan(data).plan.week, 8);
  assert(studySheet(r)[1].join(' ').includes('Frequent incorrect answer'));
  for (const a of [
    [8, 2, 1, 1, 1, 0],
    [8, 6, 6, 5, 2, 0],
    [8, 6, 5, 2, 2, 1],
    [8, 6, 1, 4, 0, 3],
  ]) {
    r.applications = [a];
    assert.throws(() => readTerm(JSON.stringify(data)));
  }
  r.applications = [[8, 6, 5, 5, 4, 0]];
  assert(!recoveryPlan(data));
  r.surveys = [[8, 60, 24, 40, 50]];
  r.insights = [
    { week: 8, votes: 60, correct: 57, level: 1 },
    { week: 8, votes: 60, correct: 24, level: 0 },
  ];
  r.lessons = [{ week: 8, votes: 60, correct: 57 }];
  r.applications = [[8, 60, 24, 57, 23, 0]];
  assert(!recoveryPlan(data));
  r.applications = [];
  r.lessons = [];
  assert(!recoveryPlan(data));
  r.insights = [];
  assert.equal(recoveryPlan(data).plan.steps.length, 4);
});
test('worked examples exclude every live explanation game and application', () => {
  for (let w = 1; w <= 14; w++) {
    const q = questionFor({ kind: 'reasons', week: w, seed: 13 });
    for (const trap of [0, 3]) {
      const sheet = studySheet({ covered: [w], lessons: [], applications: [[w, 6, 4, 2, 1, trap]] })[0].join(
        ' ',
      );
      assert(!sheet.includes(q.code) && !sheet.includes(q.why));
      assert(!sheet.includes(application(w).code));
    }
  }
});
