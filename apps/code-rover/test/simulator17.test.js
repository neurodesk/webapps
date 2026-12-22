import { test } from 'node:test';
import assert from 'node:assert/strict';
import { campaignAction, campaignTerm } from '../live/campaign.js';
import { screenCampaign } from '../src/campaign.js';
import { legalPlan, scenario, examplePlan, simulate, simulations, comparePlans } from '../src/simulator.js';
import { Classroom } from '../live/worker.js';
import { newRoom, newSeat } from '../live/engine.js';
import { predict, ownForecast } from '../live/prediction.js';
import { publicPrediction, problem, mistake } from '../src/prediction.js';
import { suspend } from '../live/expedition.js';
import { readTerm } from '../src/semester.js';
import { waitingForAck } from '../src/room-client.js';
import { markBreakdown, freshVariant, repeatedMisses } from '../src/exam-focus.js';
import { forecastText } from '../src/prediction-panel.js';
import { Notebook } from '../src/kernel.js';
import { traceChange } from '../src/pip-working.js';
import { semesterKey, previousSemester } from '../src/save-keys.js';

test('Both simulators are deterministic and attainable in every round. Decisions are finite, bounded and dense', () => {
  for (const [kind] of simulations)
    for (let stage = 0; stage < 3; stage++)
      for (let i = 0; i < 300; i++) {
        const seed = 0x88888888 + i * 9271;
        const e = { kind, stage, prompt: scenario(kind, stage, seed) };
        assert.deepEqual(e.prompt, scenario(kind, stage, seed));
        const v = examplePlan(e);
        assert(
          JSON.stringify({ values: v, type: 'contribute', phase: 'results', step: 500, round: 23, stage })
            .length < 512,
        );
        const trial = simulate(e, v);
        assert(trial.ok);
        assert.deepEqual(trial, simulate(structuredClone(e), [...v]));
        assert(!legalPlan(e, v.slice(1)));
        if (!i) {
          for (const bad of [NaN, Infinity, 6, '0', true, 1.01, -1, -0, null])
            assert(!legalPlan(e, [bad, ...v.slice(1)]));
          delete v[0];
          assert(!legalPlan(e, v));
        }
      }
});
test('Higher generator output restores trains and emergency response. Pitting costs movement and restores charge', () => {
  const e = { kind: 'cityGrid', prompt: { demand: Array(8).fill(333) } };
  const good = examplePlan(e),
    poor = [...good];
  poor[0] = 0;
  const { left, right, first, effect } = comparePlans(e, poor, good);
  assert.equal(first, 0);
  assert.equal(effect, 0);
  assert.equal(left.frames[0].delivered, 0);
  assert.equal(right.frames[0].delivered, 3);
  assert.equal(left.frames[0].backlog, 3);
  assert.equal(right.frames[0].backlog, 0);
  const race = { kind: 'pitLane', prompt: scenario('pitLane', 2, 5) };
  const best = examplePlan(race),
    run = simulate(race, best);
  assert.equal(run.frames[12].event, 'Pit stop');
  assert.equal(run.frames[12].energy, 76);
  assert.equal(run.frames[12].move, 0);
  assert(run.frames.some((r) => r.event === 'Overtake'));
  best[3] = 5;
  race.prompt.demand[1] = 26;
  assert.equal(simulate(race, best).frames[1].event, 'Lost grip');
});
test('Worker recomputes submitted plans. Only four sizeable crews throughout earn a replay, including after a restore', () => {
  for (const [kind] of simulations)
    for (const size of [0, 1, 3, 11, 12, 1200]) {
      let room = { phase: 'lobby', weeks: [] };
      const seats = Array.from({ length: size }, (_, i) => ({ id: i + 1 }));
      const online = new Set(seats.map((s) => s.id));
      const send = (seat, m) =>
        campaignAction(
          room,
          seat,
          { round: 0, phase: 'lobby', step: room.segment?.id ?? 0, stage: room.campaign?.stage ?? 0, ...m },
          seats,
          online,
          () => 0xfedcba98,
        );
      assert(send(null, { type: 'campaign', kind, week: 8, earlier: 0 }));
      let points = 0;
      for (let i = 0; i < 3; i++) {
        const e = room.campaign;
        const values = examplePlan(e);
        const payload = { type: 'contribute', values, points: 5000 };
        points += simulate(e, values).points;
        for (const seat of seats) {
          assert(!send(seat, { ...payload, stage: -1 }));
          assert(!send(seat, { ...payload, values: [] }));
          assert(send(seat, payload));
          assert(!send(seat, payload));
          assert(!send(seat, { type: 'sealCampaign' }));
        }
        assert(!screenCampaign(e).finish);
        room = JSON.parse(JSON.stringify(room));
        assert(send(null, { type: 'sealCampaign' }));
      }
      const view = screenCampaign(room.campaign);
      assert.deepEqual(view, screenCampaign(view));
      for (const key of ['lanes', 'values', 'seed', 'hits', 'results', 'policies']) assert(!view[key]);
      if (size < 12) {
        assert(!view.board && !view.finish);
      } else {
        assert.equal(view.board.length, 4);
        assert(view.board.every((r) => r.points === points));
        assert.equal(view.finish.length, 4);
        assert.deepEqual(view.finish[0], view.finish[3]);
      }
    }
});
test('A previous demo cannot block slide or round predictions or supply inactive sensor data', () => {
  for (const phase of ['lobby', 'results', 'vote', 'code']) {
    const step = ['vote', 'code'].includes(phase) ? 0 : 4;
    const room = {
      phase,
      weeks: [],
      segment: { part: 'explain', week: 6, id: 4 },
      campaign: { id: 3, week: 4, kind: 'demo', stage: 0 },
    };
    const msg = {
      type: 'predictPause',
      round: 0,
      phase,
      step,
      pauseId: 0,
      stage: null,
      week: 6,
      topic: 2,
      x: 11,
      y: 2,
    };
    assert(!predict(room, 0, null, { ...msg, stage: 0 }, 100));
    assert(!predict(room, 0, null, { ...msg, topic: 0, tick: 0 }, 100));
    assert(predict(room, 0, null, msg, 100));
    assert.equal(room.prediction.week, 6);
    assert.equal(room.prediction.topic, 2);
  }
});
test('Only the connected lecturer gets the open reply count with the desk open or shut', () => {
  for (const dashboard of [false, true]) {
    const frames = [];
    const sockets = [0, 1].map((id) => ({
      readyState: 1,
      deserializeAttachment: () => ({ id, dashboard, fresh: true }),
      serializeAttachment() {},
      send: (raw) => (frames[id] = JSON.parse(raw)),
    }));
    const c = new Classroom({
      getWebSockets: (label) => (label ? [] : sockets),
      storage: { sql: { exec: () => ({ toArray: () => [] }) } },
    });
    c.room = newRoom('host', Date.now());
    c.add('student', newSeat(1));
    c.room.hold = { mode: 'pause', week: 8 };
    c.room.prediction = { id: 1, topic: 2, x: 10, y: 2, week: 8, counts: [0, 0, 0] };
    for (const n of [0, 1, 2, 3]) {
      c.room.prediction.counts[1] = n;
      c.broadcast();
      assert.equal(frames[0].predictCount, n);
      assert(!Object.hasOwn(frames[1], 'predictCount'));
      assert(!Object.hasOwn(frames[1].prediction, 'counts'));
    }
  }
});
test('Frozen poll counts the last choice, releases live totals and protects saved group reports', () => {
  for (const topic of [0, 1, 2, 3, 4])
    for (const size of [0, 1, 2, 3, 13]) {
      const kind = topic === 1 ? 'pitLane' : 'cityGrid';
      let room = {
        phase: 'lobby',
        segment: { part: 'off', id: 1 },
        weeks: [],
        deadline: 5000,
        expires: 10000,
        campaign: { kind, stage: 1, id: 1, week: 8, prompt: scenario(kind, 1, 101) },
      };
      const send = (id, seat, msg) =>
        predict(
          room,
          id,
          seat,
          { round: 0, phase: 'lobby', step: 1, pauseId: room.pauseId || 0, ...msg },
          1000,
        );
      const open = { type: 'predictPause', week: 8, topic, tick: 2, stage: 1, x: 7, y: 3 };
      assert(!send(1, {}, open));
      assert(!send(0, null, { ...open, stage: 2 }));
      assert(send(0, null, open));
      assert(!send(0, null, open));
      const p = room.prediction,
        q = problem(p.topic, p.x, p.y);
      const choice = topic >= 3 ? 1 : (q.correct + 1) % 3;
      const m = { type: 'forecast', poll: p.id, choice };
      assert(!send(0, null, m));
      for (let id = 1; id <= size; id++) {
        const seat = { id };
        assert(!send(id, seat, { ...m, choice: 1.5 }));
        assert(send(id, seat, m));
        assert(!send(id, seat, m));
        assert(send(id, seat, { ...m, choice: (choice + 1) % p.counts.length }));
        assert(send(id, seat, m));
        assert.equal(ownForecast(room, seat).forecastChoice, choice);
        assert(!('choice' in seat));
        const v = publicPrediction(room.prediction);
        assert(!v.prediction.counts);
        assert.deepEqual(v, publicPrediction(v.prediction));
        const ack = { round: 0, phase: 'lobby', ...v, me: {} };
        assert(waitingForAck({ ...m, round: 0, phase: 'lobby' }, ack));
        assert(!waitingForAck({ ...m, round: 0, phase: 'lobby' }, { ...ack, me: ownForecast(room, seat) }));
      }
      room = structuredClone(room);
      const close = { type: 'closePrediction', poll: p.id };
      assert(!send(2, {}, close));
      assert(send(0, null, close));
      assert(!send(0, null, close));
      assert(!send(size + 1, {}, m));
      const closed = publicPrediction(room.prediction).prediction;
      assert.equal(closed.counts[choice], size);
      assert(!('picks' in closed));
      assert.equal(mistake(closed), size >= 3 && topic < 3 ? choice : -1);
      assert.equal(!!campaignTerm(room).forecasts, size >= 3);
      if (topic < 3) {
        const run = { type: 'runCorrection', poll: p.id, output: q.options[q.correct] };
        assert(!send(1, {}, run));
        assert(!send(0, null, { ...run, output: -1 }));
        assert(send(0, null, run));
        assert(!send(0, null, run));
      }
      assert(suspend(room, 'resume', 2000, 8));
      assert(!room.prediction);
      assert.equal(room.deadline, 6000);
    }
});
test('Semester import keeps closed predictions private, rejects sparse evidence, and revision sheets contain questions only', () => {
  const record = {
    units: Array(14).fill(0),
    lessons: [],
    forecasts: [
      [8, 0, 3, 0, 2, 1, 1],
      [4, 3, 9, 3, 0, 0, -1],
    ],
  };
  const term = {
    goal: 14,
    plans: {},
    schema: Number(semesterKey.split(':').at(-1)),
    records: { 1800000000000: record },
  };
  assert.equal(+previousSemester.split(':').at(-1), term.schema - 1);
  const saved = readTerm(JSON.stringify(term));
  const text = forecastText(saved.records);
  assert.equal(text.lines.length, 2);
  assert.equal(text.tasks.length, 2);
  assert(!/reported|correct|replies/.test(text.tasks.join(' ')));
  record.forecasts[0][2] = 2;
  assert.throws(() => readTerm(JSON.stringify(term)));
});
test('Paper partial marks prioritise complete self-checks, and missed windows never count as failed answers', () => {
  const rows = markBreakdown(
    [
      { w: 1, paper: 'correct', mark: 3, written: true },
      { w: 2, paper: 'incorrect', mark: 1, written: true },
      { w: 4 },
    ],
    () => ({ task: { marks: ['A', 'B', 'C'] } }),
  );
  assert.deepEqual(
    rows.map((r) => r.points),
    [1, 3, 0],
  );
  assert.deepEqual(rows[1].missed, ['A']);
  const data = {
    'lens-3': {
      follow: [
        [1200, 1, -1207, -1228],
        [1240, 3, 1247, -1269],
        [1290, 8, -1297, 0],
      ],
    },
  };
  assert.deepEqual(repeatedMisses(data), [{ week: 3, both: 1, late: 1, recovered: 0 }]);
  assert.notEqual(freshVariant(data, 3, 0), 1);
  assert.equal(
    traceChange(
      [
        { event: 'line', names: [] },
        { event: 'line', names: [['x', '5']] },
        { event: 'line', line: 8, names: [['x', '5']] },
      ],
      'x',
      8,
    ),
    1,
  );
});
test('Preloading retries one transient download only and contains no user cell', async () => {
  const k = new Notebook();
  let calls = 0;
  k.request = async (m, code, signal, cb, stdin, preload) => {
    assert(preload && !code);
    if (!calls++) throw Object.assign(new Error('Failed to fetch'), { beforeExecution: true });
  };
  assert.equal(await k.prepare(), 'Python ready');
  assert.equal(calls, 2);
});
