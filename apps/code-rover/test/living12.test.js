import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Notebook } from '../src/kernel.js';
import { exportProgress, importProgress, merge } from '../src/journal.js';
import { readTerm } from '../src/semester.js';
import { campaignAction, campaignTerm, campaignReport } from '../live/campaign.js';
import { screenCampaign } from '../src/campaign.js';
import {
  worlds,
  targets,
  simulate,
  exchange,
  forecast,
  settlement,
  evaluatePlan,
  jobs,
} from '../src/world.js';
import { createSchedule, validSchedule, networkQuestion } from '../src/revision-plan.js';
import { simulationPlan, learningReport, rehearse, revisionPack } from '../src/teaching-simulator.js';
import { recordLesson } from '../src/after-class.js';
import { exportSchedule } from '../src/test-bench.js';

test('dispose settles active and queued work, cancels retry, permits immediate preload and new execution', async (t) => {
  const signals = [];
  const original = globalThis.Worker,
    doc = globalThis.document;
  t.after(() => {
    globalThis.Worker = original;
    globalThis.document = doc;
  });
  globalThis.document = { baseURI: 'http://localhost/' };
  globalThis.Worker = class {
    postMessage() {
      signals.push(this.onmessage);
    }
    terminate() {}
  };
  const kernel = new Notebook();
  const invoke = (c = new AbortController()) => kernel.run({ checks: [] }, 'pass', c.signal, () => {});
  const run = invoke(),
    joined = kernel.prepare();
  kernel.dispose();
  const cold = kernel.prepare(['numpy']);
  await assert.rejects(run, { name: 'AbortError' });
  assert.equal(await joined, 'Stopped');
  assert.equal(signals.length, 2);
  signals[0]({ data: { type: 'result' } });
  assert(!kernel.readyFor());
  const waiting = invoke();
  kernel.dispose();
  const next = invoke();
  await assert.rejects(waiting, { name: 'AbortError' });
  assert.equal(await cold, 'Stopped');
  assert.equal(signals.length, 3);
  signals[2]({ data: { type: 'result' } });
  await next;
  assert(kernel.readyFor());
  assert(!kernel.readyFor(['numpy']));
  kernel.dispose();
  const retry = invoke();
  signals[3]({ data: { type: 'startupError', message: 'failed' } });
  kernel.dispose();
  await assert.rejects(retry, { name: 'AbortError' });
  assert.equal(signals.length, 4);
  const preload = kernel.prepare(),
    cancel = new AbortController(),
    stopped = invoke(cancel);
  cancel.abort();
  await assert.rejects(stopped, { name: 'AbortError' });
  assert.equal(await preload, 'Stopped');
  assert(!kernel.readyFor());
});
test('four desk market conserves permits and cash, never borrows, and respects both limits', () => {
  for (let t = 0; t < 800; t++) {
    const orders = jobs.map((_, i) => [((t + i * 3) % 5) - 2, 1 + ((t + i) % 4)]);
    const credit = jobs.map((_, i) => (t + i) % 9);
    const m = exchange(orders, credit, t % 3);
    assert.equal(
      m.delta.reduce((a, b) => a + b),
      0,
    );
    assert.equal(
      m.money.reduce((a, b) => a + b),
      credit.reduce((a, b) => a + b),
    );
    assert(m.money.every((x) => x >= 0));
    for (const [s, b, n, p] of m.trades) {
      assert(orders[b][1] >= p && orders[s][1] <= p && n > 0);
      assert(orders[b][0] >= m.delta[b] && orders[s][0] <= m.delta[s]);
    }
  }
});
test('all 14 weeks have reachable controllers and repeatable futures with a common prefix', () => {
  for (let w = 1; w <= 14; w++)
    for (const [kind] of worlds) {
      const rows = forecast(w, 0, kind),
        plans = jobs.map((_, j) => targets(rows, j));
      const state = { rows, plans };
      plans.forEach((v, j) => assert(evaluatePlan(v, rows, j).ok));
      const base = simulate(state);
      assert(base.reliable >= 6);
      for (let fault = 0; fault < 6; fault++) {
        const x = simulate({ ...state, fault });
        const y = simulate({ ...state, fault }, { tick: 3, job: 0, value: 0 });
        assert.deepEqual(x.ticks.slice(0, 3), y.ticks.slice(0, 3));
        assert(x.ticks.every((t) => t.charge >= 0 && t.water >= 0 && t.queue >= 0));
        assert.deepEqual(x, simulate({ ...state, fault }));
      }
    }
  const quiet = { plans: jobs.map(() => [1]), rows: [[6, 4, 5]], initial: [0, 2, 0] };
  const first = simulate(quiet);
  assert.deepEqual(first.end, [3, 3, 2]);
  assert.equal(first.energy, 3);
  assert.deepEqual(simulate(quiet, { tick: 0, job: 0, value: 0 }).end, [5, 4, 2]);
});
for (const [kind] of worlds)
  test(kind + ' · authority, consent, moderation, reconnect, privacy and small group defaults', () => {
    for (const size of [0, 1, 2, 3, 11, 12, 30, 1200]) {
      let room = { phase: 'lobby', weeks: [] };
      const seats = Array.from({ length: size }, (_, i) => ({ id: i + 1 }));
      const online = new Set(seats.map((s) => s.id));
      const send = (seat, msg) =>
        campaignAction(
          room,
          seat,
          { round: 0, phase: 'lobby', stage: room.campaign?.stage || 0, step: room.segment?.id || 0, ...msg },
          seats,
          online,
          () => 2718330011,
        );
      const start = { type: 'campaign', kind, week: 8, earlier: 0 };
      assert(!send(null, { ...start, works: 'bad' }));
      assert(!send({ id: 2 }, start));
      assert(send(null, start));
      const design = kind === 'designStorm';
      for (let i = 0; i < 3; i++) {
        const e = room.campaign;
        assert.equal(e.stage, i);
        const seal = {
          type: 'sealCampaign',
          ...(design && !i ? { approve: size ? [1] : [] } : !design ? { event: 0 } : {}),
        };
        assert(!send({ id: 1 }, seal));
        if (design && !i) assert(!send(null, { ...seal, approve: [0] }));
        if (!design) assert(!send(null, { ...seal, event: 6 }));
        for (const s of seats) {
          const job = (s.id - 1) % 4;
          const values = design && i < 2 ? [1 - i] : [...targets(e.weather, job), 0, 2];
          const msg = { type: 'contribute', values };
          if (design && !i) {
            assert(!send(s, msg));
            msg.consent = true;
          }
          assert(!send(s, { ...msg, values: [...values, 0] }));
          assert(!send(s, { ...msg, stage: i + 1 }));
          assert(!send(s, { ...msg, values: values.map(() => 0.3) }));
          room.hold = {};
          assert(!send(s, msg));
          delete room.hold;
          assert(send(s, msg));
          assert(!send(s, msg));
        }
        const frame = screenCampaign(e);
        assert.deepEqual(screenCampaign(frame), frame);
        assert.doesNotMatch(
          JSON.stringify(frame),
          /"(proposals|votes|approved|incident|lanes|hits|orders|results|seed|solution)":/,
        );
        if (design && !i && size) assert.deepEqual(campaignReport(room, seats, online).desk.shortlist, [1]);
        room = structuredClone(room);
        assert(send(null, seal));
      }
      const view = screenCampaign(room.campaign);
      assert(view.closed);
      assert.equal(view.world.history.length, design ? 1 : 3);
      if (size >= 12) assert.equal(view.world.history.at(-1).automatic.length, 0);
      if (size < 3) assert(!room.signals);
      if (kind === 'marsWorks') assert.equal(!!room.works, size >= 12);
      assert(JSON.stringify(view).length < 5200);
      const data = {
        schema: 20,
        plans: { 8: { steps: [kind], discipline: 0, when: '' } },
        goal: 5,
        records: { 1800000000000: { units: Array(14).fill(0), lessons: [], ...campaignTerm(room) } },
      };
      assert.deepEqual(readTerm(JSON.stringify(data)).records, data.records);
      const player = { data: {}, save() {} };
      recordLesson(player, { me: {}, campaign: view, expires: 1800000000000 }, 3000);
      assert.deepEqual(importProgress(exportProgress(player.data)), player.data);
    }
  });
test('calendar is bounded, personalised and merges matching ticks only', () => {
  const data = { 'lens-3': { practice: [[42, 1, 1, 0, 0, 3]] } };
  for (const duration of [7, 14, 28]) {
    const study = createSchedule(data, 8, duration, 1);
    assert(validSchedule(study));
    assert.equal(study[4], 3);
    const copy = {
      'lens-1': {
        study,
        schedule: exportSchedule(Array.from({ length: 24 }, (_, i) => i)),
        tests: 'assert measure(1) == 4',
        caught: 3,
      },
    };
    const back = importProgress(exportProgress(copy));
    back['lens-1'].study[3] = 1;
    study[3] = 2;
    merge(copy, back);
    assert.equal(copy['lens-1'].study[3], 3);
    assert.throws(() => exportProgress({ 'lens-1': { study: [...study, 15] } }));
  }
  assert.throws(() => exportProgress({ 'lens-2': { schedule: [2, -1] } }));
  assert.equal(
    settlement({ a: { works: '12300000000000' }, b: { works: '23100000000000' } }),
    '23300000000000',
  );
});
test('semester rehearsal uses every saved step, honours branches and never writes to the real record', () => {
  for (let w = 1; w <= 14; w++) {
    const plan = { week: w, steps: simulationPlan(w) };
    const copy = structuredClone(plan);
    assert.equal(rehearse(plan, 1200, 80, 25).length, plan.steps.length);
    assert.deepEqual(plan, copy);
    assert(Number.isFinite(networkQuestion(w, 991).answer));
  }
  const tasks = { week: 8, steps: ['check', 'fork'], forks: [null, ['paper', 'floodWatch']] };
  assert.equal(rehearse(tasks, 20, 0, 0)[1].id, 'paper');
  assert.equal(rehearse(tasks, 20, 100, 0)[1].id, 'floodWatch');
  const report = learningReport({
    records: {
      a: {
        trends: [
          [8, 2, 0, 1, 2],
          [8, 15, 5, 10, 8],
          [8, 8, 2, 4, -1],
        ],
      },
    },
  });
  assert.match(report, /initial 5\/15 · after 10\/15 · 7\+ days 8\/15/);
  assert.match(report, /initial 2\/8 · after 4\/8/);
  assert.doesNotMatch(report, /0\/2/);
  assert.doesNotMatch(
    revisionPack([{ week: 7, n: 2, hits: 0, label: 'PRIVATE' }], 8),
    /PRIVATE|Output ·|Week 7/,
  );
});

import { deskOrder, worldPrompt, orderWorld, closeWorld } from '../live/world.js';
import { options, publicWorld, stormProfile } from '../src/world.js';

test('desk quantities are symmetric and only supporting traders set the safe limit', () => {
  function decision(orders) {
    const l = { n: 0 };
    const e = { kind: 'smartCity', stage: 0, week: 8, lanes: [l] };
    worldPrompt(e);
    for (const order of orders) {
      assert.equal(orderWorld(e, { values: [...targets(e.weather, 0), ...order] }, l, 0), true);
      l.n++;
    }
    return deskOrder(l);
  }
  const buys = [
    [2, 2],
    [1, 3],
    [2, 4],
    [-2, 4],
    [0, 1],
    [0, 4],
  ];
  assert.deepEqual(decision(buys), [1, 2]);
  assert.deepEqual(decision(buys.map(([n, p]) => [-n, 5 - p])), [-1, 3]);
  assert.deepEqual(
    decision([
      [2, 1],
      [2, 1],
      [-1, 4],
    ]),
    [0, 1],
  );
  assert.deepEqual(
    decision([
      [1, 1],
      [1, 1],
      [1, 1],
      [-1, 4],
      [-1, 4],
      [-1, 4],
    ]),
    [0, 1],
  );
  assert.deepEqual(
    decision([
      [1, 1],
      [1, 1],
      [1, 1],
      [0, 4],
    ]),
    [1, 1],
  );
});
test('all 30 storm trials use the released disruption, timing and traffic, never the private ballot', () => {
  for (const [id] of options) {
    const e = {
      kind: 'designStorm',
      week: 8,
      stage: 1,
      entries: 3,
      approved: [id],
      votes: [3],
      credits: [8, 8, 8, 8],
      lanes: jobs.map(() => ({ n: 0 })),
      history: [],
      start: [0, 6, 0],
    };
    assert(!('challenge' in publicWorld(e).world));
    closeWorld({}, e);
    e.stage++;
    worldPrompt(e);
    const view = publicWorld(e).world;
    assert.equal(view.challenge, id);
    const local = simulate({
      rows: view.weather,
      plans: jobs.map((_, j) => targets(view.weather, j)),
      initial: view.start,
      ...stormProfile(view.challenge),
    });
    closeWorld({}, e);
    const saved = JSON.parse(JSON.stringify(publicWorld(e))).world.history[0];
    assert.deepEqual(simulate(saved), local);
    assert.equal(local.ticks.filter((t) => t.event !== 0).length, 3);
    assert.equal(view.weather[0][2], 2 + Math.floor(id / 10));
  }
});
test('practice ballots do not inflate rehearsal evidence and Mars uses the saved battery', () => {
  const s = rehearse(
    { week: 8, steps: ['opinion', 'designStorm', 'marsWorks'] },
    30,
    80,
    0,
    0,
    '33300000000000',
  );
  assert.equal(s[0].rows[0].hits, null);
  assert.deepEqual(
    s[1].rows.slice(0, 2).map((r) => r.hits),
    [null, null],
  );
  assert.match(s[1].rows[2].note, /Cloudburst/);
  assert.match(s[2].rows[0].note, /Start 9 kWh/);
  const rescue = rehearse({ week: 8, steps: ['mayday'] }, 30, 80, 0)[0];
  assert.deepEqual(
    rescue.rows.map((r) => r.hits === null),
    [true, false, false, true, false],
  );
});
