import { test } from 'node:test';
import assert from 'node:assert/strict';
import { newRoom, newSeat } from '../live/engine.js';
import { campaignAction, campaignReport, campaignTerm, ownCampaign } from '../live/campaign.js';
import { screenCampaign } from '../src/campaign.js';
import { waitingForAck } from '../src/room-client.js';
import { readTerm } from '../src/semester.js';
import {
  dispatch,
  layerLimit,
  atlasFor,
  combineAtlas,
  emptyAtlas,
  validAtlas,
  branchChoice,
  branchCard,
  eventTask,
} from '../src/mission-control.js';
import { objectives, makePaper, totalMarks, priorities } from '../src/full-paper.js';
import { readMock, recordMarks } from '../src/exam-lab.js';
import { skills } from '../src/companion.js';
import { experiment } from '../src/engineering-sandbox.js';
import { evidenceReport, conceptRows, recommendation, teachingPack } from '../src/teaching-kit.js';

function lobby() {
  let room = newRoom('host', 1800000000000),
    seats = [1, 2, 3, 4].map(newSeat);
  const online = new Set([1, 2, 3, 4]);
  const send = (i, m) =>
    campaignAction(
      room,
      i ? seats[i - 1] : null,
      { phase: 'lobby', round: 0, step: room.segment?.id || 0, stage: room.campaign?.stage, ...m },
      seats,
      online,
      () => 37,
    );
  return {
    launch: (kind, week = 1, opts = {}) => send(0, { type: 'campaign', kind, week, earlier: 0, ...opts }),
    play: (i, m) => send(i, { type: 'contribute', ...m }),
    close: () => send(0, { type: 'sealCampaign' }),
    view: () => campaignReport(room, seats, online),
    mine: (i) => ownCampaign(room, seats[i - 1]).cadet,
    sleep: () => {
      [room, seats] = structuredClone([room, seats]);
    },
    term: () => campaignTerm(room),
  };
}
test('Expeditions settle a validated trip once after a reconnect and ignore superseded attempts', () => {
  const a = lobby();
  assert(!a.launch('commons', 1, { atlas: emptyAtlas + '1' }));
  assert(a.launch('commons', 8));
  const e = a.view().public;
  const values = [1, 2, 3, 2, 2, 0, 3, 0, 0, 5, 2, 0];
  const message = { type: 'contribute', step: e.id, stage: e.stage, round: 0, phase: 'lobby', values };
  const retry = () =>
    waitingForAck(message, { round: 0, phase: 'lobby', campaign: a.view().public, me: { cadet: a.mine(1) } });
  assert(retry());
  for (const invalid of [
    [],
    [1, 1, 5],
    [5, 1, 0],
    [5, 2, 0, 5, 2, 0, 5, 2, 0],
    [3, 0, 0, 4, 0, 0],
    [1, 2, 1.1],
    Array(41).fill([3, 0, 0]).flat(),
  ]) {
    assert(dispatch(e, 0, invalid).error);
    assert(!a.play(1, { values: invalid }));
    assert.equal(a.term().atlas, undefined);
    assert.deepEqual(a.view().public.cargo, [0, 0, 0, 0]);
  }
  assert(a.play(1, message));
  a.sleep();
  assert(!retry());
  assert(!a.play(1, message));
  assert.equal(a.term().atlas[23], '3');
  assert.deepEqual(a.view().public.cargo, [0, 2, 0, 0]);
  assert(a.play(2, { values: [1, 2, 3, 2, 3, 0] }));
  assert.equal(a.term().atlas[23], '4');
  assert(a.close());
  a.sleep();
  assert.deepEqual(a.view().public.bonus, [0, 2, 0, 0]);
  assert(!retry());
  assert(!a.play(1, message));
  assert(a.play(2, { values: [1, 2, 3, 2, 3, 0] }));
  assert.equal(a.term().atlas[23], '7');
  assert(a.launch('medley'));
  assert(a.launch('commons'));
  assert.equal(a.view().public.base[23], '7');
  assert(!a.play(3, message));
});
test('Maps merge deterministically across rooms, preserve old archives and exclude the active class', () => {
  const one = '35a' + emptyAtlas.slice(3),
    two = '44a' + emptyAtlas.slice(3);
  const prior = { units: Array(14).fill(0), lessons: [] };
  const term = {
    schema: 1,
    goal: 5,
    plans: {},
    records: {
      1800000000000: { ...prior, atlas: one, branches: [[8, 2, 3, 1]] },
      1800000000010: { ...prior, atlas: two },
      1800000000020: prior,
    },
  };
  const get = () => readTerm(JSON.stringify(term)).records;
  assert.equal(atlasFor(get()), combineAtlas(two, one));
  assert.equal(atlasFor(get()).slice(0, 3), '45a');
  assert.equal(atlasFor(get(), 1800000000000), two);
  term.records[1800000000010].atlas = one;
  assert.equal(atlasFor(get()), one);
  for (const bad of ['x'.repeat(35), [], 0, 'a'.repeat(36)]) {
    assert(!validAtlas(bad));
    term.records[1800000000010].atlas = bad;
    assert.throws(get);
  }
  term.records[1800000000010].atlas = two;
  term.records[1800000000000].branches = [[8, 2, 2, 1]];
  assert.throws(get);
});
test('Olympic entries are bounded, one per stage, with results sealed through all four events', () => {
  const a = lobby();
  assert(a.launch('medley'));
  for (let stage = 0; stage < 4; stage++) {
    const e = a.view().public;
    assert.equal(e.results, undefined);
    assert.equal(e.stage, stage);
    const q = eventTask(e);
    assert(!a.play(3, { answer: '', values: [55, -1, 3, 1] }));
    const m = stage
      ? { values: stage === 1 ? [0, 1, 1, 1] : JSON.parse(q.solution.split(' = ')[1]) }
      : { answer: q.solution };
    assert(a.play(1, m));
    assert(!a.play(1, m));
    a.sleep();
    assert.equal(a.view().public.results, undefined);
    assert(a.close());
  }
  assert.deepEqual(a.view().public.results, Array(4).fill([100, 0, 0, 0]));
  assert(!a.play(3, { values: [1, 2, 3, 4] }));
});
test('Branches need approval, thresholded groups and a private matched report', () => {
  assert.equal(branchChoice(8, 2, 0), null);
  assert.deepEqual(branchChoice(8, 10, 8, 3), { week: 5, track: 0 });
  assert.deepEqual(branchChoice(8, 10, 5), { week: 8, track: 1 });
  assert.equal(recommendation({ week: 8, entries: 10 }, { rates: [90], lowest: 9 }), null);
  assert.deepEqual(recommendation({ week: 8, closed: true, entries: 10 }, { rates: [90], lowest: 9 }), {
    week: 8,
    track: 2,
  });
  const a = lobby();
  assert(!a.launch('detour', 8, { track: 4 }));
  for (const n of [2, 3]) {
    assert(a.launch('detour', 8, { track: 1 }));
    const answer = branchCard(a.view().public).q.answer;
    for (let i = 1; i <= n; i++) assert(a.play(i, { answer }));
    assert(!a.view().desk.branch);
    assert(a.close());
    assert.equal(a.view().public.summary, undefined);
    assert.equal(screenCampaign({ ...a.view().public, summary: [n, n] }).summary, undefined);
    assert.deepEqual(a.view().desk.branch, n === 2 ? undefined : [3, 3]);
  }
  assert.deepEqual(a.term().branches, [[8, 1, 3, 3]]);
  const list = conceptRows({
    branches: [[8, 1, 3, 3]],
    surveys: [
      [5, 5, 4, 3, 2],
      [4, 2, 0, 0, 1],
      [8, 6, 1, 1, 0],
    ],
  });
  assert.equal(list.length, 3);
  assert.equal(list[0].prior.h, 2);
  assert.equal(list[0].h, 0);
  assert.equal(list[0].label, 'lowest diagnostic');
  assert.equal(list[2].h, 3);
  assert.equal(list[2].label, 'guided branch');
  const groups = evidenceReport({
    a: {
      trends: [
        [8, 3, 1, 2, -1],
        [8, 2, 1, 2, -1],
      ],
    },
    b: {
      trends: [
        [8, 4, 1, 3, 2],
        [8, 3, 1, 1, -1],
      ],
    },
  });
  assert.deepEqual(groups, [
    { week: 8, n: 6, first: 2, second: 3, later: null },
    { week: 8, n: 4, first: 1, second: 3, later: 2 },
  ]);
});
test('Full practice papers freeze weights, duration and topic variants across a reload', () => {
  assert.equal(objectives.length, 14);
  const d = { 'week-4': { solved: true }, 'academy-4': { guided: true, needsReview: true } };
  assert.equal(priorities(d)[3], 3);
  assert.equal(skills(d).filter((x) => x.earned).length, 1);
  assert(!skills({ 'week-4': { solved: true } })[3].earned);
  for (const minutes of [60, 90, 120, 150, 180])
    for (let seed = 0; seed < 20; seed++) {
      const weights = objectives.map((_, i) => (seed + i) % 4);
      const p = makePaper(weights, minutes, seed, 5000);
      const restored = readMock(JSON.stringify(p), 5500);
      assert.equal(restored.end, 5000 + minutes * 60000);
      assert.equal(
        totalMarks(restored.items),
        weights.reduce((n, w) => n + 4 * w, 0),
      );
      for (const q of restored.items) assert.equal(q.weight, weights[q.w - 1]);
      p.items[0].weight = 0;
      assert(!readMock(JSON.stringify(p), 5500));
    }
  assert(!makePaper(Array(14).fill(0), 60, 2));
  assert(!makePaper(Array(14).fill(1), 181, 2));
});
test('All 14 separate teaching packs keep solutions out of slides and student handouts', () => {
  for (let w = 1; w <= 14; w++) {
    for (const kind of ['slides', 'worksheet']) {
      const html = teachingPack(w, kind);
      assert(!html.includes('One possible answer') && !html.includes('A · Output'));
      for (const mode of ['time', 'traceLab', 'notes', 'career'])
        assert(html.includes('?today=' + mode + '&amp;week=' + w + '"'));
    }
    assert(teachingPack(w, 'key').includes('One possible answer'));
    assert(teachingPack(w, 'pilot').includes('Pending physical trial'));
  }
});
test('Digital twins match hand-calculated loads, charges, queues, vibration, tank volume and filter samples', () => {
  assert.equal(experiment(0, 8, 4).reference[20], 2);
  assert(experiment(1, 10, 4).reference.every((x) => !x));
  assert.equal(experiment(2, 3, 5).reference[10], 2);
  assert.equal(experiment(3, 5, 4).reference[2], 4.8);
  assert.equal(experiment(4, 5, 7).reference[12], 23);
  assert.equal(experiment(5, 3, 4).reference[0], 1.2);
});

test('Mars construction advances in every teaching week and respects existing plots', () => {
  let atlas = emptyAtlas,
    layers = 0;
  for (let week = 1; week <= 14; week++) {
    const e = { week, base: atlas, bonus: [0, 0, 0, 0] };
    let sum = 0;
    for (let plot = 0; plot < 35; plot++) {
      const cap = layerLimit(week, plot);
      sum += cap;
      const commands = [1, plot % 7, Math.floor(plot / 7), 2, 1, 0];
      const run = dispatch(e, 0, commands);
      if (run.error) assert.equal(Math.ceil((parseInt(atlas[plot], 11) - 1) / 3), cap);
      else atlas = combineAtlas(atlas, run.atlas);
      assert(dispatch({ ...e, base: atlas }, 0, commands).error);
    }
    assert(sum > layers);
    layers = sum;
  }
  assert.equal(layers, 105);
  assert.equal(atlas, '8'.repeat(35));
});
test('Late arrivals cannot multiply a crew score and first guesses have zero points', () => {
  const room = newRoom('host', 1800000000000),
    seats = [1, 5, 9, 13].map(newSeat);
  const send = (s, m) =>
    campaignAction(
      room,
      s,
      { round: 0, phase: 'lobby', step: room.segment?.id || 0, stage: room.campaign?.stage, ...m },
      seats,
      new Set([1]),
      () => 37,
    );
  assert(send(null, { type: 'campaign', kind: 'medley', earlier: 0, week: 5 }));
  const answer = eventTask(room.campaign).solution;
  for (const s of seats) assert(send(s, { type: 'contribute', answer: s.id === 1 ? 'wrong' : answer }));
  assert(send(null, { type: 'sealCampaign' }));
  assert.equal(room.campaign.results[0][0], 75);
  assert(send(seats[0], { type: 'contribute', values: [1, 0, 0, 0] }));
  assert(send(null, { type: 'sealCampaign' }));
  assert.equal(room.campaign.results[1][0], 0);
});
test('A paper-only trace, a mixed attempt and skipped parts keep independent records', () => {
  const data = {
    'cadet-3': { guide: 1, handScore: 2 },
    'academy-3': { needsReview: false },
    'cadet-2': { guide: 1, handScore: 1 },
  };
  const q = { answer: '', code: '', v: 1 };
  const results = recordMarks(data, [
    { ...q, w: 1, weight: 2, paper: 'correct', mark: 7 },
    { ...q, w: 2, answer: '-100', paper: 'correct' },
    { ...q, w: 3 },
    { ...q, w: 4, written: true, paper: 'incorrect' },
  ]);
  assert.deepEqual(results, { traces: 3, correct: 1, programs: 2, syntax: 1, logic: 2, weighted: 8 });
  assert.deepEqual(data['cadet-1'], { guide: 1, handScore: 2 });
  assert.equal(data['academy-1'].needsReview, false);
  assert.deepEqual(data['cadet-2'], { guide: 1, handScore: 1 });
  assert.equal(data['academy-2'].needsReview, true);
  assert.deepEqual(data['cadet-3'], { guide: 1, handScore: 2 });
  assert.equal(data['academy-3'].needsReview, false);
  assert.deepEqual(data['cadet-4'], { guide: 0, handScore: 0 });
  const p = makePaper(Array(14).fill(1), 180, 7, 600000);
  p.items[0].paper = 'correct';
  p.items[1].written = true;
  const restored = readMock(JSON.stringify(p), 490000);
  assert.equal(restored.end, p.end);
  assert.equal(restored.items[0].paper, 'correct');
  assert(restored.items[1].written);
  assert(!readMock(JSON.stringify(p), 250000));
});
