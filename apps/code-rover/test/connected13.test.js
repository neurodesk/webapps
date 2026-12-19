import { test } from 'node:test';
import assert from 'node:assert/strict';
import { campaignAction, campaignTerm } from '../live/campaign.js';
import { screenCampaign } from '../src/campaign.js';
import { baseline, limit, connectedGames, cascade, validPolicy, drive } from '../src/connected-games.js';
import { connectedPlan, cueClock, nextMove } from '../src/connected-session.js';
import { readTerm } from '../src/semester.js';
import { curatedNotebook } from '../src/review-lab.js';
import { importProgress, exportProgress, withRecall } from '../src/journal.js';
import {
  mergeReturns,
  validReturns,
  returnProblem,
  dueReturn,
  paperSupport,
  logError,
} from '../src/control-review.js';
import { learningReport } from '../src/teaching-simulator.js';
import { semesterKey } from '../src/save-keys.js';
const schema = Number(semesterKey.split(':').at(-1));
for (const [kind] of connectedGames)
  test(kind + ' · three shifts, late arrival, rehydration, threshold, role and submission boundaries', () => {
    for (const size of [0, 1, 2, 3, 11, 12, 23, 30, 1200]) {
      let room = { phase: 'lobby', weeks: [] },
        seats = Array.from({ length: size }, (_, i) => ({ id: i + 1 }));
      const online = new Set(seats.slice(1).map((s) => s.id));
      const send = (seat, m) =>
        campaignAction(
          room,
          seat,
          { round: 0, phase: 'lobby', stage: room.campaign?.stage ?? 0, step: room.segment?.id ?? 0, ...m },
          seats,
          online,
          () => 4294967295,
        );
      const launch = {
        type: 'campaign',
        week: 13,
        earlier: 0,
        kind,
        atlas: '0a' + '0'.repeat(33),
        works: '3' + '0'.repeat(13),
      };
      assert(!send({ id: 1 }, launch));
      assert(!send(null, { ...launch, atlas: 'bad' }));
      assert(!send(null, { ...launch, works: '999' }));
      assert(send(null, launch));
      for (let stage = 0; stage < 3; stage++) {
        const e = room.campaign;
        assert.equal(e.stage, stage);
        const seal = { type: 'sealCampaign' };
        assert(!send({ id: 1 }, seal));
        assert(!send(null, { ...seal, stage: stage - 1 }));
        for (const s of seats) {
          const values =
            kind === 'relayRescue'
              ? baseline(e, (s.id - 1) % 4)
              : Array.from({ length: 12 }, (_, i) => limit(i, stage));
          const m = { type: 'contribute', values };
          assert(!send(s, { ...m, stage: stage - 1 }));
          assert(!send(s, { ...m, values: [...values, 2] }));
          room.hold = {};
          assert(!send(s, m));
          delete room.hold;
          assert(send(s, m));
          assert(!send(s, m));
          assert(s.cadet.passed);
          assert.equal(s.cadet.values, undefined);
        }
        const view = screenCampaign(e);
        assert.deepEqual(screenCampaign(view), view);
        assert.doesNotMatch(
          JSON.stringify(view),
          /"(seed|roll|solution|path|lanes|values|hits|pointsBySeat|results|policies)":/,
        );
        assert.equal(view.entries, size);
        assert(JSON.stringify(e).length < 5000);
        room = JSON.parse(JSON.stringify(room));
        seats = structuredClone(seats);
        if (size)
          assert(
            !send(seats[0], { type: 'contribute', values: Array(kind === 'relayRescue' ? 6 : 12).fill(1) }),
          );
        assert(send(null, seal));
      }
      const view = screenCampaign(room.campaign);
      assert(view.closed);
      assert(!send(null, { type: 'sealCampaign' }));
      assert.equal(room.signals?.length || 0, size >= 3 ? 3 : 0);
      if (kind === 'relayRescue') {
        assert.equal(!!room.works, size >= 12);
        assert.equal(view.atlas[1], 'a');
        assert.equal(view.works[0], '3');
        assert.equal(view.history.length, 3);
        if (size >= 12) {
          assert.equal(room.works[0], '0');
          assert.equal(room.works[12], '3');
          assert.equal(room.atlas[1], '0');
        }
      } else {
        assert.equal(view.history.length, size >= 12 ? 3 : 0);
        if (size < 12) assert(!view.board);
        else assert(view.board.every((r) => r.points === 300));
      }
      const records = { 1800000000000: { lessons: [], units: Array(14).fill(0), ...campaignTerm(room) } };
      const plans = { 13: { steps: connectedPlan(13), discipline: 0, when: '' } };
      assert.deepEqual(readTerm(JSON.stringify({ schema, goal: 20, plans, records })).records, records);
    }
  });
test('Control errors cascade, a full recovery is possible and the rover cannot win at constant speed', () => {
  for (const k of ['relayRescue', 'roverConvoy']) {
    for (const bad of [
      null,
      {},
      new Array(12),
      ...[-0, -1, 5.1, Infinity, NaN, 10, '1', false].map((x) => Array(k === 'relayRescue' ? 6 : 12).fill(x)),
    ])
      assert(!validPolicy(k, bad));
  }
  for (let stage = 0; stage < 3; stage++) {
    const e = { stage, carry: [1, 0, 0, 0], works: '0'.repeat(14), prompt: { demand: [8, 8, 8, 8, 8, 8] } };
    const plans = [0, 1, 2, 3].map((j) => baseline(e, j));
    const outage = cascade(e, [Array(6).fill(0), ...plans.slice(1)]);
    assert.deepEqual(outage.rows[0], [0, 1, 0, 0]);
    assert.deepEqual(outage.rows.at(-1), [0, 4, 4, 4]);
    assert(!outage.ok);
    assert(cascade({ ...e, carry: outage.rows.at(-1) }, plans).ok);
    for (let start = 0; start < 12; start++) {
      const track = { stage, prompt: { demand: Array.from({ length: 16 }, (_, i) => (start + i * 5) % 12) } };
      for (let v = 0; v <= 4; v++) assert(!drive(track, Array(12).fill(v)).ok);
    }
  }
});
test('pause and extension never advance the plan or manufacture advice', () => {
  const c = cueClock();
  assert.equal(c.update('a', 90, false, 1000), 90);
  assert.equal(c.update('a', 90, true, 4000), 87);
  c.extend();
  assert.equal(c.update('a', 90, false, 100000), 147);
  assert.equal(c.update('a', 90, false, 300000), 0);
  c.extend(300000);
  assert.equal(c.update('a', 90, false, 300000), 60);
  assert.equal(c.update('a', 90, true, 400000), 0);
  c.extend(500000);
  assert.equal(c.update('a', 90, false, 550000), 60);
  assert.equal(c.update('b', 23, false, 550001), 23);
  assert.match(nextMove({}, [{ week: 2, n: 2, hits: 0 }], 2), /Wait/);
  assert.match(
    nextMove({}, [{ week: 2, n: 3, hits: 0, label: 'Example', advice: 'Try again' }], 2),
    /Work through/,
  );
  assert.match(nextMove({ hold: {} }, [], 2), /paused/);
});
test('Missed-rule variants, calendar windows, recovery and first outcomes survive backup restore', () => {
  const player = { data: {} };
  for (let w = 1; w <= 14; w++) {
    const r = logError(player, w, [3, w - 1, 121, 0], 100);
    for (let v = 0; v < 4; v++) assert(Number.isSafeInteger(returnProblem(r, v).answer));
    assert.equal(dueReturn(r, 106), 0);
    assert.equal(dueReturn(r, 107), 7);
    assert.equal(dueReturn(r, 128), 28);
    r[5] = -107;
    r[6] = 128;
    assert.equal(dueReturn(r, 140), 0);
    assert(validReturns([r]));
    const b = [...r.slice(0, 5), 109, -129];
    assert.deepEqual(mergeReturns([r], [b]), [r]);
    assert(!validReturns([[...r.slice(0, 5), 106, 128]]));
    assert(validReturns([[...r.slice(0, 5), -127, 128]]));
    assert(!validReturns([[...r.slice(0, 5), 128, 0]]));
    assert(!validReturns([[...r.slice(0, 5), -128, 129]]));
  }
  const sample = { 'lens-1': { papers: [[12, 4, 2]] } };
  assert.equal(paperSupport(sample, 1), 1);
  sample['lens-1'].papers.unshift([13, 4, 1]);
  assert.equal(paperSupport(sample, 1), 0);
  sample['lens-1'].papers.unshift([14, 2, 0]);
  assert.equal(paperSupport(sample, 1), 2);
  const copy = withRecall(sample, player.data);
  assert.deepEqual(importProgress(exportProgress(copy)), copy);
  assert(copy['lens-1'].returns && copy['lens-1'].papers);
  assert.throws(() => exportProgress({ 'lens-1': { returns: [[10, 9, 0, 0, 0, 0, 0]] } }));
});
test('Semester reporting separates delayed windows and never reports just one explanation', () => {
  const room = {
    insights: [
      [0, 1, 2],
      [1, 2, 4],
      [2, 7, 4],
      [2, 8, 2],
      [2, 29, 1],
    ].map(([level, day, correct]) => ({ level, day, correct, week: 8, votes: 4 })),
    trials: [[8, 5, 5, 1, 4, 5, 4, 2, 4]],
  };
  const report = () => learningReport({ records: { a: room } });
  assert.match(report(), /2\/4 \| 4\/4 \| 2\/4 \| 1\/4/);
  assert.match(report(), /returning difficulty/);
  assert.doesNotMatch(report(), /assigned ·/);
  room.trials[0][6] = 5;
  assert.equal(report().match(/assigned ·/g).length, 2);
});
test('Portfolio is opt-in and never includes saved mock papers or output', () => {
  const work = {
    'week-1': { code: 'print(5)' },
    'lens-1': { fieldCode: 'level = 2', tests: 'assert True' },
    'academy-1': { code: 'SECRET' },
    'lens-2': { tests: 'PRIVATE' },
  };
  const book = (w) => curatedNotebook(work, [], false, '<test>', w);
  assert(!JSON.stringify(book([])).includes('print(5)'));
  const b = book([1, 1]);
  assert.equal(b.cells.filter((x) => x.cell_type === 'code').length, 3);
  assert(!JSON.stringify(b).match(/PRIVATE|SECRET/));
  for (const c of b.cells)
    if (c.cell_type === 'code') {
      assert.equal(c.execution_count, null);
      assert.deepEqual(c.outputs, []);
    }
});
