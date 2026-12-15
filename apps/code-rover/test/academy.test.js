import { test } from 'node:test';
import assert from 'node:assert/strict';
import { newRoom, newSeat } from '../live/engine.js';
import { campaignAction, campaignTerm, campaignReport, ownCampaign } from '../live/campaign.js';
import { screenCampaign } from '../src/campaign.js';
import { readTerm } from '../src/semester.js';
import { contract, capacity, blueprint, incident, flightPlan, combineModules } from '../src/academy-data.js';
import { freshWorld, journey, validWorld } from '../src/outpost.js';
import { validated, importProgress, exportProgress, merge } from '../src/journal.js';
import { paceAdvice, conceptTrends, practicePlan } from '../src/academy-teaching.js';
import { revisionNotebook } from '../src/academy-paper.js';

function lobby() {
  let room = newRoom('host', 1800000000000),
    seats = [1, 2, 3, 4].map(newSeat);
  const online = new Set(seats.map((s) => s.id));
  function send(i, m) {
    return campaignAction(
      room,
      i ? seats[i - 1] : null,
      { phase: 'lobby', round: 0, step: room.segment?.id || 0, stage: room.campaign?.stage, ...m },
      seats,
      online,
      () => 37,
    );
  }
  return {
    launch: (kind, week = 1, modules) =>
      send(0, { type: 'campaign', kind, week, modules, goal: 3, prior: Array(14).fill(0), earlier: 0 }),
    play: (i, m) => send(i, { type: 'contribute', ...m }),
    send,
    close: () => send(0, { type: 'sealCampaign' }),
    view: () => campaignReport(room, seats, online),
    mine: (i) => ownCampaign(room, seats[i - 1]).cadet,
    sleep: () => {
      [room, seats] = structuredClone([room, seats]);
    },
    term: () => campaignTerm(room),
  };
}
test('Academy flights carry verified units through semester backups and require all modules for takeoff', () => {
  const a = lobby();
  assert(!a.launch('spaceport', 14, Array(14).fill(10)));
  for (let w = 1; w < 14; w++) {
    assert(a.launch('spaceport', w));
    const design = { system: w - 1, path: w % 5, values: contract(w, w % 5).answer };
    assert(!a.play(1, { ...design, system: w }));
    assert(!a.play(1, { ...design, values: [-100] }));
    assert(a.play(1, design));
    assert(!a.play(1, design));
    assert(a.close());
    assert.equal(a.term().modules[w - 1], capacity(design.values));
  }
  const data = readTerm(
    JSON.stringify({
      schema: 1,
      goal: 3,
      records: { 1800000000000: { units: Array(14).fill(0), lessons: [], ...a.term() } },
      plans: { 14: { steps: ['spaceport'], when: '', discipline: 0 } },
    }),
  );
  const b = lobby();
  assert(b.launch('spaceport', 14, combineModules(data.records)));
  assert(!b.close());
  assert(!b.send(1, { type: 'sealCampaign' }));
  assert(b.play(1, { system: 13, path: 2, values: contract(14, 2).answer }));
  b.sleep();
  assert.equal(b.mine(1).repairs, 1 << 13);
  assert(b.close());
  const frame = screenCampaign(b.view().public);
  assert(frame.launched);
  assert(flightPlan(frame.modules).range > 0);
  assert.deepEqual(b.term().modules.slice(0, 13), Array(13).fill(0));
});
test('Academy finale lets one connected student recover missing designs, including across restarts', () => {
  const a = lobby();
  a.launch('spaceport', 14);
  for (let i = 0; i < 14; i++) {
    assert(a.play(1, { system: i, path: 4, values: contract(i + 1, 4).answer }));
    a.sleep();
  }
  assert.equal(a.mine(1).repairs, 16383);
  assert(a.close());
});
test('Academy workshop accepts only tested templates with consent, approval and one attempt per stage', () => {
  const a = lobby();
  a.launch('makers');
  const t = blueprint({ parts: [2, 6, 0, 3, 7] });
  const design = { parts: t.parts, consent: true, values: t.answer };
  for (const bad of [
    { consent: false },
    { values: [0] },
    { parts: [1, 2, 3, 4, 5, 6] },
    { parts: [0, 2, 'print(12)', 2, 3] },
  ])
    assert(!a.play(1, { ...design, ...bad }));
  assert(a.play(1, design));
  assert(!a.play(2, design));
  assert(!a.play(1, design));
  const publish = { type: 'curate', accept: true, n: 1 };
  assert(!a.send(1, publish));
  const view = a.view();
  assert.deepEqual(view.desk.designs[0].parts, design.parts);
  assert(!('parts' in view.public || 'proposals' in view.public));
  assert.deepEqual(screenCampaign(view.public), view.public);
  assert(a.play(1, { move: 'withdraw' }));
  assert(!a.send(0, publish));
  assert(a.play(1, design));
  assert(a.send(0, { ...publish, n: 2 }));
  a.sleep();
  assert.deepEqual(screenCampaign(a.view().public).parts, design.parts);
  assert(!a.view().desk?.designs);
  assert(!a.play(2, { stage: 0, values: t.answer }));
  assert(!a.play(2, { values: [1, 2, 3, 4] }));
  assert(a.play(2, { values: t.answer }));
  assert(!a.play(2, { values: t.answer }));
  assert(a.close());
  assert(!a.play(3, { values: t.answer }));
});
test('Academy disaster carries common damage, validates crew data and rejects late or repeated actions', () => {
  const a = lobby();
  a.launch('disaster');
  const values = incident(0, 0, 37, 0).answer;
  assert(!a.play(2, { values }));
  assert(a.play(1, { values }));
  assert(!a.play(1, { values }));
  assert(a.close());
  assert(!a.play(2, { values, stage: 0 }));
  a.sleep();
  assert.deepEqual(a.view().public.damage, [1, 2, 2, 2]);
  for (let stage = 1; stage <= 2; stage++) {
    for (let i = 0; i < 4; i++) assert(a.play(i + 1, { values: incident(stage, i, 37, i ? 2 : 1).answer }));
    assert(a.close());
  }
  assert.deepEqual(a.view().public.history, [3, 0, 0]);
});
test('Outpost trips are bounded, transactional and recover from empty storage', () => {
  const a = freshWorld();
  a[1] = a[2] = 0;
  assert(journey(a, [1, 4, 2, 2, 1, 0, 1, 7, 0], []).error);
  assert.equal(a[0], 14);
  assert(journey(a, Array(123).fill(1), []).error);
  const b = journey(a, [3, 0, 0, 3, 0, 0, 2, 1, 0, 3, 0, 0, 1, 1, 2, 2, 2, 0, 3, 0, 0], [1, 1]).steps.at(-1);
  assert(validWorld(b));
  assert.equal(b[1], 5);
  assert.equal(b[2], 3);
  assert(!validWorld([...a, 5]));
});
test('Academy saves preserve exam attempts as a unit and notebook exports include no room state', () => {
  const r = {
    'academy-1': { world: freshWorld(), path: 4, notes: '<b>mine</b>' },
    'cup-4': { version: 1, deadline: 100000, sealed: false, code: 'private' },
    'job2-1': { solved: true, capacity: 6, labCode: 'def solve(x): return x*7' },
  };
  const old = structuredClone(r);
  r['cup-4'].code = 'edited';
  merge(r, { 'cup-4': { sealed: true, code: 'old' } }, old);
  assert.equal(r['cup-4'].sealed, false);
  assert.deepEqual(importProgress(exportProgress(r)), r);
  assert.throws(() => validated({ 'academy-1': { world: [-1] } }));
  assert.throws(() => validated({ 'maker-8': { parts: [0, 0, 1, 1, 5] } }));
  const text = revisionNotebook({ ...r, room: 'ROOM_MARKER' }, [1]);
  assert(!text.includes('ROOM_MARKER'));
  assert(!text.includes('private'));
  assert(JSON.parse(text).cells.some((c) => c.cell_type === 'raw' && c.source[0] === '<b>mine</b>'));
  assert(
    JSON.parse(text)
      .cells.filter((c) => c.cell_type === 'code')
      .every((c) => c.execution_count === null),
  );
});
test('Teaching evidence suppresses small groups, uses a week gap and distinguishes readiness signals', () => {
  const records = {
    a: {
      insights: [
        { level: 1, week: 3, votes: 5, correct: 1, day: 20 },
        { level: 1, week: 3, votes: 6, correct: 3, day: 27 },
        { level: 1, week: 2, votes: 2, correct: 1, day: 1 },
      ],
    },
  };
  const rows = conceptTrends({ records });
  assert.equal(rows.length, 1);
  assert.match(rows[0].action, /Recurring/);
  assert.match(paceAdvice(4, [1, 0, 2])[0], /Slow/);
  assert.match(paceAdvice(4, null, { counts: [1, 2, 2], key: 0 })[0], /Revisit W3/);
  assert.match(paceAdvice(4, [0, 1, 3], null, 0, { n: 10, correct: 9 })[0], /Stretch/);
  const plan = ['diagnose', 'demo', 'lecture', 'vote', 'exit'];
  const sim = practicePlan(plan, 1000, 35, true, 1);
  assert.deepEqual(
    sim.map((s) => s.active),
    [1000, 1000, 750, 1000, 1000],
  );
  assert(sim.at(-1).correct > practicePlan(plan, 1000, 35, true).at(-1).correct);
});
