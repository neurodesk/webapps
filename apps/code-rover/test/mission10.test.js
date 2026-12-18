import { test } from 'node:test';
import assert from 'node:assert/strict';
import { campaignAction, campaignTerm, ownCampaign } from '../live/campaign.js';
import { launchSystems, systemPrompt } from '../live/systems-lab.js';
import { screenCampaign } from '../src/campaign.js';
import {
  systemsGames,
  joinGrid,
  validGrid,
  roleIndex,
  transferCase,
  driveCycle,
  driverCalls,
} from '../src/systems-lab.js';
import { readTerm } from '../src/semester.js';
import { portfolio, validPortfolio } from '../src/orbit-reports.js';
import { retention } from '../src/recap.js';
import { findings } from '../src/teaching-desk.js';
import { recordLesson, reviewList, recordReview, mergeReviews } from '../src/after-class.js';
import { exportProgress, importProgress, merge, withRecall } from '../src/journal.js';
import { allGames } from '../src/constellation.js';
import { misconceptionMap, worksheetItems, worksheet, evaluation } from '../src/teaching-review.js';
import { trafficAdvice } from '../src/venue.js';
import { today } from '../src/study-bank.js';

test('a relay running entirely on backup units still has a positive final payload', () => {
  const combinations = new Set();
  for (let r = 0; r < 256; r++) {
    const e = { kind: 'relayLab', stage: 2, baton: 3 };
    const p = systemPrompt(e, r);
    combinations.add([r % 7, (r >>> 6) % 4].join());
    p.choices.forEach((line, j) => {
      const [, x, gain, cost] = / · (\d+) \+ (\d+) - (\d+)$/.exec(line);
      assert.equal(e.solution[j], Number(x) + Number(gain) - Number(cost));
      assert(e.solution[j] > 0);
    });
  }
  assert.equal(combinations.size, 28);
});

test('backup restore keeps the first delayed result, repairs and city links without bringing back other work', () => {
  const local = {
    'lens-1': { grid: [2, 1, 0, 0], systems: 5 },
    'lens-8': {
      reviews: [
        [2, 101, 0, []],
        [1, 100, 1, [[1, 1]]],
      ],
    },
    'week-3': { code: 'old' },
  };
  const old = importProgress(
    JSON.stringify({ format: 'engg1001-progress-19', work: { 'week-3': { code: 'restored' } } }),
  );
  const kept = withRecall(old, local);
  assert.deepEqual(kept['lens-8'].reviews, local['lens-8'].reviews);
  assert.deepEqual(kept['lens-1'], { grid: [2, 1, 0, 0] });
  assert.equal(kept['week-3'].code, 'restored');
  const recent = {
    'lens-1': { grid: [1, 1, 0, 0] },
    'lens-8': {
      reviews: [
        [
          1,
          100,
          0,
          [
            [1, 0],
            [2, 0],
          ],
        ],
      ],
    },
  };
  const merged = withRecall(recent, local);
  assert.deepEqual(merged['lens-8'].reviews, [
    [2, 101, 0, []],
    [
      1,
      100,
      1,
      [
        [1, 1],
        [2, 0],
      ],
    ],
  ]);
  assert.deepEqual(merged['lens-1'].grid, [3, 1, 0, 0]);
  assert.deepEqual(importProgress(exportProgress(merged)), merged);
  assert.equal(recent['lens-8'].reviews[0][2], 0);
});

test('custom lecturer ballots never schedule standard weekly reviews', () => {
  const player = { data: {}, save() {} };
  for (const phase of ['vote', 'pair', 'revote', 'code', 'results']) {
    recordLesson(player, { phase, round: 1, custom: true, week: 4, me: { id: 1 }, expires: 1800000000000 });
  }
  assert.deepEqual(player.data, {});
});

test('every exam grid needs a final partial trip, including a grid with 60 replacements', () => {
  const seen = new Set();
  for (let seed = 0; seed < 64 * 5 * 3; seed++) {
    const e = { kind: 'examCrew', seed };
    launchSystems({}, e, {});
    const [rows, cols, c] = e.exam;
    seen.add(rows * 10 + cols);
    assert(Number.isInteger(c) && (rows * cols - 3) % c > 0);
  }
  assert.equal(seen.size, 30);
});
const empty = () => ({ lessons: [], units: Array(14).fill(0) });
function exercise(kind, n, w, miss = false) {
  let room = { phase: 'lobby', weeks: [] };
  const seats = Array.from({ length: n }, (_, i) => ({ id: i + 1 })),
    online = new Set(seats.map((s) => s.id));
  const act = (s, m) =>
    campaignAction(
      room,
      s,
      { phase: 'lobby', round: 0, step: room.segment?.id || 0, stage: room.campaign?.stage ?? 0, ...m },
      seats,
      online,
      () => 0xffffffff - w,
    );
  const launch = { type: 'campaign', kind, week: w, earlier: 0, group: 5, grid: [5, 0, 1, 0] };
  assert(!act({ id: 1 }, launch));
  assert(!act(null, { ...launch, grid: [0, 0, 0, 16384] }));
  if (kind === 'districts') assert(!act(null, { ...launch, group: undefined }));
  assert(act(null, launch), kind);
  for (let stage = 0; stage < 3; stage++) {
    const e = room.campaign;
    assert.equal(e.stage, stage);
    if (kind === 'examCrew') assert.notEqual((e.exam[0] * e.exam[1] - 3) % e.exam[2], 0);
    assert(!act({ id: 1 }, { type: 'sealCampaign' }));
    const send = { type: 'contribute', values: [1] };
    room.hold = {};
    assert(!act({ id: 1 }, send));
    delete room.hold;
    for (const values of [
      [1.5],
      [null],
      Array(513).fill(1),
      [1, 1],
      [Infinity],
      [NaN],
      ['1'],
      [null, 1, 1, 1, 1, 1],
    ])
      assert(!act({ id: 1 }, { ...send, values }));
    for (const s of seats) {
      const values =
        kind === 'autoRover'
          ? driverCalls.map(([surface, low]) =>
              miss ? 2 : Math.max(0, 2 - ((surface + e.prompt.demand[0]) % 3) - low),
            )
          : [
              miss
                ? kind === 'refute'
                  ? [0, 12, 0][stage]
                  : -999
                : kind === 'refute'
                  ? e.solution.at(-1)
                  : e.roles
                    ? e.solution[roleIndex(s.id, stage, e.roles.length)]
                    : e.solution,
            ];
      assert(!act(s, { ...send, values, stage: stage - 1 }));
      assert(act(s, { ...send, values }));
      assert.equal(s.cadet.passed, !miss);
      assert(!act(structuredClone(s), { ...send, values }));
      assert(!ownCampaign(room, s).cadet.last);
    }
    const pub = screenCampaign(e);
    assert.equal(pub.entries, n);
    assert.deepEqual(screenCampaign(pub), pub);
    assert.doesNotMatch(
      JSON.stringify(pub),
      /"(solution|reason|seed|results|lanes|group|roles|hits|baton|incident|exam|restored|reserve)":/,
    );
    assert(JSON.stringify(pub).length < 4000);
    if (!stage) assert(!pub.reveal && !pub.board);
    room = JSON.parse(JSON.stringify(room));
    if (kind === 'districts' && stage === 2) assert(!act(null, { type: 'sealCampaign', confirmGroup: 4 }));
    assert(act(null, { type: 'sealCampaign', confirmGroup: 5 }));
    assert.equal(!!screenCampaign(room.campaign).board, n >= 12);
    if (n) assert.equal(ownCampaign(room, seats[0]).cadet.last.passed, !miss);
  }
  assert(room.campaign.closed && room.campaign.ending);
  if (kind === 'allSystems') {
    assert.equal(room.campaign.reserve + room.campaign.restored, 14);
    if (n >= 20 && !miss) assert.equal(room.campaign.restored, 14);
  }
  const data = {
    schema: 18,
    goal: 12,
    plans: {},
    records: { 1800000000000: { ...empty(), ...campaignTerm(room) } },
  };
  const r = readTerm(JSON.stringify(data)).records[1800000000000];
  assert.equal(r.signals?.length || 0, n >= 3 ? 3 : 0);
  assert.equal(findings(r).length, n >= 3 ? 3 : 0);
  if (kind === 'districts') {
    assert.equal(!!r.grid, n >= 3 && !miss);
    if (r.grid) assert.deepEqual(r.grid, [0, 1 << (w - 1), 0, 0]);
  }
}
for (const [k] of systemsGames)
  test(k + ' · server scoring, retries, private review, limits, class backups and a full hall', () => {
    for (const n of [0, 1, 2, 3, 11, 12, 23, 1200]) exercise(k, n, 8);
    for (let w = 1; w <= 14; w++) {
      exercise(k, 20, w, true);
      exercise(k, 20, w);
    }
  });
test('all crew channels rotate, links merge exactly once and constant controllers cannot win', () => {
  for (const n of [3, 4, 5]) {
    for (let j = 0; j < 3; j++)
      assert.equal(new Set(Array.from({ length: n }, (_, i) => roleIndex(i + 1, j, n))).size, n);
    for (let i = 1; i <= 1200; i++) assert.equal(new Set([0, 1, 2].map((j) => roleIndex(i, j, n))).size, 3);
  }
  const a = [0, 1, 2, 4],
    b = [3, 2, 1, 4];
  assert(!validGrid([1, 2, 3, 4.2]));
  assert.deepEqual(joinGrid(a, b), joinGrid(b, a));
  assert.deepEqual(joinGrid(a, a), a);
  const p = portfolio([{ grid: a }, { grid: b }, { grid: a }]);
  assert(validPortfolio(p));
  assert.deepEqual(p.grid, [3, 3, 3, 4]);
  for (let i = 0; i <= 2; i++)
    for (let wind = 0; wind <= 2; wind++)
      assert(driveCycle(Array(6).fill(i), wind).reduce((x, y) => x + y, 0) < 54);
  for (let w = 1; w <= 14; w++)
    assert(new Set(Array.from({ length: 50 }, (_, i) => transferCase(w, i).answer)).size >= 2);
});
test('private reviews deduplicate retries, retain the first outcome and merge across devices', () => {
  const player = { data: {}, save() {} },
    day = today() - 7;
  const s = { expires: 1800000000000, campaign: { week: 5, kind: 'refute' }, me: { cadet: {} } };
  recordLesson(player, { ...s, host: true }, day);
  assert.deepEqual(player.data, {});
  recordLesson(player, s, day);
  assert.equal(reviewList(player.data, day)[0].items.length, 0);
  for (let stage = 0; stage < 3; stage++) {
    s.me.cadet.last = { stage, passed: stage === 1 };
    recordLesson(player, s, day);
    recordLesson(player, s, day + 1);
  }
  assert.equal(reviewList(player.data, day + 6)[0].rank, 1);
  const [r] = reviewList(player.data);
  assert.equal(r.rank, 0);
  assert.equal(r.items.length, 2);
  assert.equal(reviewList(player.data).length, 1);
  const saved = exportProgress(player.data);
  assert(!saved.includes(String(s.expires)));
  recordReview(player, 5, r.tag, null, false);
  recordReview(player, 5, r.tag, null, true);
  recordReview(player, 5, r.tag, r.items[0][0], true);
  merge(player.data, importProgress(saved));
  assert.equal(reviewList(player.data)[0].outcome, 1);
  assert.equal(reviewList(player.data)[0].items[0][1], 1);
  assert.deepEqual(importProgress(exportProgress(player.data)), player.data);
  assert.throws(() => exportProgress({ 'lens-2': { reviews: [[1, 2, 3, []]] } }));
  assert.throws(() => exportProgress({ 'lens-2': { reviews: [[1, 2, 1, [[999999, 0]]]] } }));
  assert.equal(mergeReviews(Array.from({ length: 80 }, (_, i) => [i, i, 0, []])).length, 12);
});
test('a later successful check clears its flag, with confidence and recall separate from the student handout', () => {
  const signal = allGames.findIndex(([k]) => k === 'inquiry');
  const a = {
    signals: [
      [8, signal, 1, 8, 3],
      [5, signal, 1, 2, 0],
    ],
    pulses: [
      [8, 5, 16, 19, 20],
      [3, 1, 1, 1, 1],
    ],
    trends: [[8, 5, 1, 4, 3]],
    insights: [
      { week: 8, level: 0, day: 140, votes: 5, correct: 1 },
      { week: 8, level: 2, day: 147, votes: 4, correct: 3 },
    ],
  };
  const data = { records: { 1800000000001: a, 1800000000002: { signals: [[8, signal, 1, 12, 1]] } } };
  const rows = misconceptionMap(data.records, findings);
  assert.equal(rows[7].state, 'Repeated difficulty');
  assert.equal(rows[4].attempts, 0);
  assert.equal(rows[2].ratings, 0);
  const items = worksheetItems(rows);
  assert.equal(items.length, 1);
  assert.match(worksheet(items, true), /Expected output/);
  assert.doesNotMatch(worksheet(items), /confidence|Expected output|Answer ·|difficulty|1\/12/);
  const report = evaluation(data, rows, retention(data));
  assert.match(report, /confidence 4.0\/5/);
  assert.match(report, /7\+ days 3\/4/);
  assert.match(report, /Matched volunteers · 5/);
  const improved = misconceptionMap(
    { 1: { signals: a.signals }, 2: { signals: [[8, signal, 1, 10, 7]] } },
    findings,
  );
  assert.equal(improved[7].state, 'Rechecked');
  assert.equal(worksheetItems(improved).length, 0);
  assert.match(trafficAdvice({ online: 20, slowLinks: 5 }), /paper/);
  assert.match(trafficAdvice({ online: 20, slowLinks: 2 }), /poll/);
});
