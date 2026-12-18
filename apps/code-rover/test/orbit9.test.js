import { test } from 'node:test';
import assert from 'node:assert/strict';
import { campaignAction, campaignTerm } from '../live/campaign.js';
import { enterOrbit, orbitPrompt } from '../live/orbit-games.js';
import { screenCampaign } from '../src/campaign.js';
import { defaultFormula, formulaResults, orbitalGames, legalOrbit, toolYield } from '../src/orbit-games.js';
import { readTerm } from '../src/semester.js';
import { teachingWeek } from '../src/teaching-desk.js';
import { exportProgress, importProgress, merge, validated } from '../src/journal.js';
import { portfolio, validPortfolio, dependencies, classSummary } from '../src/orbit-reports.js';
import { replay, traceProblem, marks, rescuePlan, lesson } from '../src/trace-clinic.js';
import { dispatchPair, incident } from '../src/freight.js';
import { revisionNotebook } from '../src/academy-paper.js';

test('the emergency sheet follows the resumed Mars event before the reset week picker', () => {
  const state = { phase: 'lobby', segment: { part: 'off', week: 8 }, colony: { week: 8 } };
  assert.equal(teachingWeek(state, 1), 8);
  assert.equal(teachingWeek({ ...state, hold: { week: 5 } }, 1), 5);
  assert.equal(teachingWeek({ ...state, colony: null }, 1), 1);
});
test('salvaging a local trace ignores unknown fields while file imports reject them', () => {
  const draft = { 'lens-1': { badges: 3, unknown: 1 } };
  assert.deepEqual(validated(draft, false), { 'lens-1': { badges: 3 } });
  assert.throws(() => validated(draft));
});
test('every tutorial needs the 40-unit limit in the station commissioning heat', () => {
  for (let group = 0; group < 24; group++) {
    const e = { kind: 'orbitalBuild', group, stage: 2 };
    e.prompt = orbitPrompt(e, 0xffffffff);
    const uncapped = e.prompt.demand.map((x) =>
      x === 0 ? 1 : [x + 2, x * 2, x + 3, x * 3, x + 4, x + 5][group % 6],
    );
    assert.equal(enterOrbit(e, {}, 0, uncapped), false, 'uncapped tutorial ' + (group + 1));
    assert.equal(
      enterOrbit(
        e,
        {},
        0,
        uncapped.map((v) => Math.min(40, v)),
      ),
      true,
    );
  }
});
test('same-day rescue edits sync to unchanged tabs without attaching ticks to other schedules', () => {
  const saved = { 'lens-1': { route: [19355, 3, 1, 2, 3, 4, 5, 6, 7] } };
  const incoming = { 'lens-1': { route: [19355, 0, 8, 7, 6, 5, 4, 3, 2] } };
  const data = structuredClone(saved);
  merge(data, incoming, saved);
  assert.deepEqual(data, incoming);
  data['lens-1'].route[1] = 1;
  merge(data, saved, incoming);
  assert.deepEqual(data['lens-1'].route, [19355, 1, 8, 7, 6, 5, 4, 3, 2]);
  merge(data, { 'lens-1': { route: [19355, 2, 8, 7, 6, 5, 4, 3, 2] } }, incoming);
  assert.equal(data['lens-1'].route[1], 3);
});
test('the fuel explanation adds the updated left cart to the unchanged right cart', () => {
  const q = traceProblem(12, 123);
  const math = lesson(12, 123, 1);
  assert(math.includes('left.fuel = ' + (q.x + q.y) + '.'));
  assert(math.includes('left.fuel + b = ' + q.values[2] + '.'));
});
function exercise(kind, n, w, fail = false) {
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
  const launch = {
    type: 'campaign',
    kind,
    week: w,
    earlier: 0,
    stationBits: 0,
    formula: defaultFormula,
    group: w % 6,
    stars: 0,
  };
  assert(!act({ id: 1 }, launch));
  if (kind === 'duelLive') assert(!act(null, { ...launch, formula: '2*x+3' }));
  if (kind === 'orbitalBuild' || kind === 'fieldMeet') assert(!act(null, { ...launch, group: null }));
  assert(act(null, launch), kind);
  for (let i = 0; i < 3; i++) {
    const e = room.campaign;
    assert.equal(e.stage, i);
    assert(!act({ id: 1 }, { type: 'sealCampaign' }));
    const submit = { type: 'contribute', values: [1] };
    room.hold = {};
    assert(!act({ id: 1 }, submit));
    delete room.hold;
    for (const bad of [[1.5], [1, 2.5], [1, 13], [null], Array(1000).fill(1), [Infinity], [NaN], ['1']])
      assert(!act({ id: 1 }, { ...submit, values: bad }));
    for (const s of seats) {
      const slot = (s.id - 1) % 4;
      const values =
        kind === 'cpuRelay'
          ? [e.solution[slot]]
          : kind === 'toolMarket'
            ? [e.solution, 8]
            : kind === 'duelLive'
              ? [e.solution[0]]
              : kind === 'fieldMeet'
                ? [e.solution]
                : [...e.solution];
      if (fail) values[0]--;
      const m = { type: 'contribute', values };
      assert(!act(s, { ...m, stage: i - 1 }));
      assert(act(s, m));
      assert(!act(structuredClone(s), m));
      assert.equal(s.cadet.passed, !fail);
    }
    const pub = screenCampaign(e);
    assert.deepEqual(screenCampaign(pub), pub);
    assert.doesNotMatch(
      JSON.stringify(pub),
      /"(roll|seed|solution|hits|group|lanes|formula|pointsBySeat|results|votes|draft)":/,
    );
    assert.equal(pub.entries, n);
    if (!i) assert(!pub.reveal);
    room = JSON.parse(JSON.stringify(room));
    if (i === 2 && ['orbitalBuild', 'fieldMeet'].includes(kind))
      assert(!act(null, { type: 'sealCampaign', confirmGroup: 15 }));
    assert(act(null, { type: 'sealCampaign', confirmGroup: w % 6 }));
    assert.equal(!!screenCampaign(room.campaign).board, n >= 12);
  }
  assert(room.campaign.closed);
  const record = { ...campaignTerm(room), units: Array(14).fill(0), lessons: [] };
  assert.equal(!!record.stars, n >= 3 && !fail);
  assert.equal(!!record.stationBits, kind === 'orbitalBuild' && n >= 3 && !fail);
  assert.equal(!!record.meet, kind === 'fieldMeet' && n >= 3);
  const saved = readTerm(
    JSON.stringify({ schema: 17, goal: 5, records: { 1800000000000: record }, plans: {} }),
  ).records[1800000000000];
  for (const k of ['stars', 'meet', 'stationBits', 'signals']) assert.deepEqual(saved[k], record[k]);
  if (kind === 'toolMarket' && n >= 12) assert.deepEqual(room.campaign.balances, [0, 0, 0, 0]);
  if (kind === 'fieldMeet' && n >= 12) assert.equal(room.campaign.heats.length, 12);
}
for (const [kind] of orbitalGames)
  test('Orbit · ' + kind + ' · semester, roles, stage, projection and seat boundaries', () => {
    for (const n of [0, 1, 2, 3, 11, 12, 23, 1200]) exercise(kind, n, 8);
    for (let w = 1; w <= 14; w++) exercise(kind, 12, w);
    if (kind === 'fieldMeet' || kind === 'orbitalBuild') exercise(kind, 12, 8, true);
  });
test('integer expressions match Python floor and remainder and need a counterexample in each band', () => {
  for (const expr of [
    '2*x+3',
    '2**x',
    '01',
    'x/2',
    'x//0',
    '().__class__',
    'x;print(x)',
    'x + 1000001',
    'x '.repeat(40),
    'x%',
    '1.25',
  ])
    assert.equal(formulaResults(expr), null, expr);
  assert.equal(formulaResults('x // 3')[7], -1);
  assert.equal(formulaResults('x % 3')[7], 2);
  assert.equal(formulaResults('-(x + 2) * 3')[7], -3);
});
test('a register stays in range through the relay and tools recover their own losses', () => {
  assert(!legalOrbit({ kind: 'cpuRelay', stage: 0 }, 0, [101]));
  assert(legalOrbit({ kind: 'cpuRelay', stage: 1 }, 0, [200]));
  assert(legalOrbit({ kind: 'cpuRelay', stage: 2 }, 0, [-307]));
  assert.equal(toolYield(5, [4, 7, 11]), 15);
});

test('tutorial results merge in either order and count a replay once', () => {
  const a = { stars: 1, stationBits: 1, meet: [[1, 0, 50, 80, 60]] },
    b = {
      stars: 2,
      stationBits: 4,
      meet: [
        [1, 0, 40, 50, 20],
        [2, 1, 50, 50, 50],
      ],
    };
  const v = portfolio([a, b, a]);
  assert.deepEqual(v, portfolio([b, a]));
  assert.equal(v.stars, 3);
  assert.equal(v.stationBits, 5);
  assert(validPortfolio(v));
  assert.equal(v.meet.length, 2);
  assert(!validPortfolio({ ...v, meet: [[1, 24, 0, 1, 2]] }));
  const saved = readTerm(JSON.stringify({ schema: 17, plans: {}, goal: 5, records: {}, coop: v }));
  assert.deepEqual(saved.coop, v);
});
test('local notebook contains replay evidence, never runs, and imported drafts are bounded', () => {
  const v = {
    'lens-8': {
      draft: [321, 'pass', '12', '-3', ''],
      mistake: [300, 0, 7],
      paper: [300, 0, 1, 1, 1, 0],
      faults: 1,
      badges: 1,
      route: [17000, 3, 1, 2, 3, 4, 5, 6, 7],
    },
  };
  assert.deepEqual(importProgress(exportProgress(v)), v);
  const copy = JSON.parse(revisionNotebook(v, [8]));
  assert(copy.cells.some((c) => c.source[0].includes('My prediction was 7')));
  assert(
    copy.cells
      .filter((c) => c.cell_type === 'code')
      .every((c) => c.execution_count === null && !c.outputs.length),
  );
  for (const bad of [
    { stars: 16384 },
    { mistake: [0, 5, 0] },
    { atlas: 'x'.repeat(35) },
    { draft: [1, 'x'.repeat(3201), '', '', ''] },
    { route: [0, 0, 1, 2, 3, 4, 5, 6, '7'] },
  ])
    assert.throws(() => exportProgress({ 'lens-1': bad }));
  assert.equal(marks([123, 3, 2, 1, 1, 1]), 6);
  assert.equal(rescuePlan(v, 8)[2], 8);
  for (let w = 1; w <= 14; w++) {
    const q = traceProblem(w, 99);
    assert.equal(replay(q, q.values).at, -1);
    assert.equal(replay(q, [-4, -5, -6]).at, 0);
  }
});
test('every shift is solvable with an explicit stop and transfer', () => {
  for (let w = 1; w <= 14; w++)
    for (let day = 0; day < 30; day++) {
      const e = incident(w, day);
      const moves = [1, 1, 1, 1, 1, 1, 2, 2, 3, 2, 2];
      assert(!dispatchPair(moves, e).won);
      moves.splice(e.stop, 0, 0);
      assert(dispatchPair(moves, e).won);
      assert(
        !dispatchPair(
          moves.filter((x) => x !== 3),
          e,
        ).won,
      );
    }
  for (const plan of [[NaN], [], [4], Array(13).fill(0), [true]])
    assert.equal(dispatchPair(plan, incident(1, 1)), null);
});
test('teaching suggestions suppress small groups, draft notes and unpublished questions', () => {
  const rows = [
    { week: 2, label: 'SMALL', n: 2, hits: 1 },
    { week: 3, label: 'Main', n: 10, hits: 4, advice: 'Try again' },
  ];
  const [a, b, c] = dependencies(rows);
  assert(!a.attempts && !b.attempts);
  assert.match(c.prompt, /Slow/);
  const text = classSummary(
    rows,
    [{ type: 'code', released: 'print(9)', copy: 'DRAFT', note: 'SECRET' }],
    [{ text: 'What changed?' }],
  );
  assert.match(text, /print\(9\)/);
  assert.doesNotMatch(text, /SMALL|DRAFT|SECRET/);
});
