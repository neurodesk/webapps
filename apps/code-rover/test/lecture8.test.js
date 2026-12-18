import { test } from 'node:test';
import assert from 'node:assert/strict';
import { campaignAction, campaignTerm, ownCampaign } from '../live/campaign.js';
import { screenCampaign } from '../src/campaign.js';
import { lectureGames, championship, stationTable, checkMarket, exchange } from '../src/interactive.js';
import { includePanel, lectureAid, lectureExercise } from '../src/interactive.js';
import { systems, lecturePrompt } from '../live/interactive.js';
import { journal, exportProgress, importProgress } from '../src/journal.js';
import { readTerm } from '../src/semester.js';
import { readMock, mockQuestion, recordMarks } from '../src/exam-lab.js';
import { mockTopics } from '../src/paper-partner.js';
import { progressKey, previousProgress } from '../src/save-keys.js';
import { sessions, sessionPlan } from '../src/session-bank.js';
import { classClips, rememberStage, clearClips, reelNotebook } from '../src/class-reel.js';

const trade = [1, 0, 1, 0, 0, 0, 0, 0, 0, -1, 0, -1];
function solve(e, id) {
  const slot = (id - 1) % 4;
  if (e.kind === 'factoryLine') return stationTable(slot, e.stage);
  if (e.kind === 'detectiveLab') return [...e.solution];
  if (e.kind === 'pitchLeague') return [1, 2, 3, 3, 3, 3, 1, 2, 1, 2, 1, 2];
  if (e.kind === 'stockBots') return trade;
  if (e.kind === 'earthLift')
    return [
      systems(6 + (e.roll % 9))[
        ownCampaign({ campaign: e, segment: { id: e.id }, phase: 'lobby' }, { id }).cadet.subsystem.week - 1
      ][2],
    ];
  const [w, col, min, k] = e.prompt.demand;
  const x = (id - 1) % w,
    v = (id - 1) % 10;
  return [[Number(x === col), Number(v > min), v + x + k][e.stage]];
}

test('a late Human NumPy arrival can index their cell without changing anyone else’s board', () => {
  for (let stage = 0; stage < 3; stage++) {
    const e = { kind: 'matrixLive', width: 5, extent: 12, stage };
    e.prompt = lecturePrompt(e, 17);
    const late = includePanel(e, 21);
    assert.match(late.prompt.code, /rows = 5\n/);
    assert.equal(late.prompt.demand[4], 21);
    assert.match(e.prompt.code, /rows = 3\n/);
    assert.equal(e.prompt.demand[4], 12);
    assert.equal(e.prompt.code.split('\n').at(-1), late.prompt.code.split('\n').at(-1));
    assert.equal(includePanel(e, 2), e);
    assert.equal(includePanel(e), e);
  }
});

function exercise(kind, size, week, clubs, miss = false) {
  let room = { phase: 'lobby', weeks: [] };
  const seats = Array.from({ length: size }, (_, i) => ({ id: i + 1 }));
  const online = new Set(seats.map((s) => s.id));
  const act = (s, m) =>
    campaignAction(
      room,
      s,
      { phase: 'lobby', round: 0, step: room.segment?.id || 0, stage: room.campaign?.stage ?? 0, ...m },
      seats,
      online,
      () => 0xffffffff - week,
    );
  assert(act(null, { type: 'campaign', kind, week, earlier: 0, clubs }));
  for (let stage = 0; stage < 3; stage++) {
    const e = room.campaign;
    assert.equal(e.stage, stage);
    if (kind === 'matrixLive') assert.equal(e.width % 2, 1);
    if (kind === 'stockBots' || kind === 'factoryLine') {
      const starter = kind === 'stockBots' ? Array(12).fill(2) : Array(6).fill(-1);
      assert(!act(seats[0], { type: 'contribute', values: starter }));
    }
    assert(!act({ id: 1 }, { type: 'sealCampaign' }));
    assert(!act({ id: 1 }, { type: 'contribute', values: [] }));
    const sample = solve(e, 1);
    for (const bad of [NaN, null, 3.5, Infinity, 30000, false, '1']) {
      assert(!act({ id: 1 }, { type: 'contribute', values: [bad, ...sample.slice(1)] }));
    }
    const first = { type: 'contribute', values: sample };
    assert(!act({ id: 1 }, { ...first, stage: stage - 1 }));
    room.hold = {};
    assert(!act({ id: 1 }, first));
    delete room.hold;
    for (const s of seats) {
      const m = { type: 'contribute', values: miss ? [9999] : solve(e, s.id) };
      assert(JSON.stringify(m).length < 200);
      assert(act(s, m), kind);
      assert(!act(structuredClone(s), m));
      assert.deepEqual(Object.keys(s.cadet), ['id', 'stage', 'passed']);
      if (!miss && !['pitchLeague', 'stockBots'].includes(kind)) assert(s.cadet.passed);
    }
    const pub = screenCampaign(e);
    assert.equal(pub.entries, size);
    assert.deepEqual(screenCampaign(pub), pub);
    assert(!pub.playback || pub.playback.stage === stage - 1);
    assert.doesNotMatch(
      JSON.stringify(pub),
      /"(?:seed|roll|solution|subsystem|news|results|lanes|hits|policies|clubs|tests|totals)":/,
    );
    room = JSON.parse(JSON.stringify(room));
    assert(act(null, { type: 'sealCampaign' }));
    const closed = screenCampaign(room.campaign);
    assert.equal(closed.playback.stage, stage);
    assert.equal(!!closed.board, size >= 12);
    assert.equal(!!closed.totals, stage === 2 && size >= 12);
    assert.equal(campaignTerm(room).signals?.length || 0, size >= 3 ? stage + 1 : 0);
    if (size >= 12 && kind === 'factoryLine') assert.match(closed.reveal, /6 of 6/);
    if (kind === 'earthLift' && size >= 15 && stage === 2)
      assert.deepEqual(closed.playback.values, Array(14).fill(miss ? 1 : 2));
    if (kind === 'pitchLeague')
      assert(closed.playback.frames.every((f) => f.length % 10 === 0 && f.length > 700 && f.length <= 1100));
  }
  assert(!act(null, { type: 'sealCampaign' }));
  const record = { ...campaignTerm(room), units: Array(14).fill(0), lessons: [] };
  const term = { schema: 16, goal: 5, plans: {}, records: { 1800000000000: record } };
  const restored = readTerm(JSON.stringify(term));
  assert.deepEqual(restored.records[1800000000000].raceTable, record.raceTable);
  assert.equal(!!record.raceTable, size >= 12);
  return room;
}
for (const [kind] of lectureGames)
  test(kind + ' · three stages, role and projection boundaries, reconnect, small and full rooms', () => {
    for (const count of [0, 1, 2, 3, 11, 12, 23, 1200]) exercise(kind, count, 8);
    for (let w = 1; w <= 14; w++) exercise(kind, 15, w);
  });
test('a failed launch stays grounded and a rehearsal cannot claim full repairs', () => {
  assert.match(exercise('earthLift', 30, 14, undefined, true).campaign.ending, /on hold/);
  assert.match(exercise('earthLift', 30, 14).campaign.ending, /liftoff/);
  assert.match(exercise('earthLift', 2, 14).campaign.ending, /Training/);
});
test('semester results are best by event and replay-safe across imports and rooms', () => {
  const r = exercise('matrixLive', 16, 8);
  const records = { a: campaignTerm(r), b: campaignTerm(r), c: { raceTable: [[1, 1, 10, 20, 30, 40]] } };
  const clubs = championship(records, 8, 0);
  assert.deepEqual(clubs, [10, 20, 30, 40, 300, 300, 300, 300]);
  const replay = exercise('matrixLive', 16, 8, clubs);
  assert.deepEqual(replay.campaign.totals, [310, 320, 330, 340]);
  assert(exchange([trade], checkMarket).wealth[0] > 30);
});
test('all four session templates use valid steps, the content week and a real class day', () => {
  for (let w = 1; w <= 14; w++)
    for (const i of sessions.keys()) {
      const item = sessionPlan(w, i);
      if (w === 5 && i === 1) {
        assert.equal(item, null);
        continue;
      }
      const { plan } = item;
      const term = { schema: 16, goal: 5, plans: { [plan.week]: plan }, records: {} };
      assert.deepEqual(readTerm(JSON.stringify(term)).plans[plan.week].pages, plan.pages);
      if (w === 8) assert.equal(plan.week, i < 2 ? 8 : 7);
    }
});
test('early lectures and private tutor cards stay within the selected week', () => {
  for (const i of [0, 1]) {
    const plan = sessionPlan(4, i).plan;
    assert(plan.steps.includes('human'));
    assert(!plan.steps.includes('detectiveLab'));
  }
  for (const [game] of lectureGames)
    for (let stage = 0; stage < 3; stage++)
      for (let w = 1; w <= 14; w++) {
        const [, , code, answer] = lectureAid(game, stage, w);
        assert.deepEqual(
          [code, answer],
          [lectureExercise(game, stage, w).code, lectureExercise(game, stage, w).answer],
        );
        if (w < 3) assert.doesNotMatch(code, /\bdef\b/);
        if (w < 5) assert.doesNotMatch(code, /\[/);
        if (w < 6) assert.doesNotMatch(code, /\bfor\b/);
        if (w < 8) assert.doesNotMatch(code, /\b(?:import|numpy)\b/);
      }
});
test('a typing stream uses one demo slot and preserves local notes, edits and other rooms', () => {
  clearClips();
  const publish = (n, expires = 1) =>
    rememberStage({ expires, campaign: { kind: 'demo', id: 3, week: 4, code: 'print(' + n + ')' } });
  rememberStage({ expires: 1, segment: { part: 'brief', week: 4, id: 2, page: 'Predict first.' } });
  publish(0);
  const [brief, cell] = classClips();
  brief.note = 'keep me';
  for (let i = 1; i <= 75; i++) publish(i);
  assert.equal(cell.copy, 'print(75)');
  cell.copy = 'print(76)';
  cell.edited = true;
  cell.note = 'private';
  for (let i = 76; i <= 150; i++) publish(i);
  assert.equal(cell.released, 'print(150)');
  assert.equal(cell.copy, 'print(76)');
  publish(50, 2);
  assert.equal(classClips().length, 3);
  assert.equal(classClips()[0].note, 'keep me');
  assert.equal(classClips()[1].note, 'private');
  assert.equal(classClips()[2].copy, 'print(50)');
  assert.doesNotMatch(reelNotebook(), /expires|onPublish|print\(150\)/);
  clearClips();
});

test('lecture notebook excludes private data and keeps copies of distinct published examples only', () => {
  clearClips();
  for (let i = 0; i < 200; i++)
    rememberStage({
      term: { note: 'secret' },
      campaign: { kind: 'demo', week: 3, code: 'print(5)', secret: 'private' },
    });
  rememberStage({ campaign: { kind: 'makers', week: 3, code: 'secret' } });
  assert.equal(classClips().length, 1);
  const file = JSON.parse(reelNotebook());
  assert.equal(file.cells[1].execution_count, null);
  assert.deepEqual(file.cells[1].outputs, []);
  assert.doesNotMatch(JSON.stringify(file), /secret|private/);
  clearClips();
});
test('photo-independent personal mocks retain the error type through reload and marking', () => {
  const data = { 'log-4': { issue4: 3 } };
  const picked = mockTopics(data, 8, 8)[0];
  assert.equal(picked.issue, 4);
  const row = { w: picked.w, issue: 4, c: 1, v: 2, answer: '1', code: '' };
  const item = readMock(JSON.stringify({ items: [row], end: Date.now() + 5000 })).items[0];
  assert.match(mockQuestion(item).trace.code, /while/);
  assert.equal(recordMarks(data, [item]).correct, 1);
});
test('upgrade and rollback preserve both 7.0 edits and new looks, with strict imports', (t) => {
  const prior = JSON.stringify({ 'week-2': { code: 'test' } });
  const store = new Map([[previousProgress, prior]]);
  globalThis.window = { addEventListener() {} };
  t.after(() => delete globalThis.window);
  const data = {
    setItem: (k, v) => store.set(k, v),
    removeItem: (k) => store.delete(k),
    getItem: (k) => store.get(k) ?? null,
  };
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: data });
  t.after(() => delete globalThis.localStorage);
  const player = journal({}, {});
  player.data.avatar = 57;
  player.data.simpleHome = 1;
  player.save();
  assert.equal(store.get(previousProgress), prior);
  assert.equal(JSON.parse(store.get(progressKey)).avatar, 57);
  store.set(previousProgress, JSON.stringify({ 'week-2': { code: 'edited' } }));
  const merged = journal({}, {}).data;
  assert.equal(merged['week-2'].code, 'edited');
  assert.equal(merged.avatar, 57);
  assert.deepEqual(importProgress(exportProgress(merged)), merged);
  assert.throws(() => exportProgress({ ...merged, avatar: 64 }));
  store.set(previousProgress, 'off');
  assert.deepEqual(journal({}, {}).data, {});
});
