import { test } from 'node:test';
import assert from 'node:assert/strict';
import { campaignAction, campaignTerm } from '../live/campaign.js';
import { screenCampaign } from '../src/campaign.js';
import { baseline, limit } from '../src/connected-games.js';
import {
  census,
  validSeason,
  mergeSeason,
  mergeLeague,
  validLeague,
  tutorialRanks,
  serviceHours,
} from '../src/outpost-season.js';
import { portfolio, validPortfolio } from '../src/orbit-reports.js';
import { readTerm } from '../src/semester.js';
import { semesterKey } from '../src/save-keys.js';
import { practiceRoute, rehearsalCard } from '../src/pip-path.js';
import { commentary } from '../src/race-call.js';
import { handwrittenSet, saveHandwriting, handwritingClock } from '../src/handwritten.js';
import { mockQuestion, readMock } from '../src/exam-lab.js';
import { traceCard } from '../src/study-bank.js';
import { lessonPack } from '../src/lesson-pack.js';
import { recovery, weekSignals } from '../src/adaptive-desk.js';
import { readiness } from '../live/expedition.js';
import { importProgress, exportProgress } from '../src/journal.js';

const season = (s) => s.padEnd(14, '-');
test('Food, migration and emergency reserves use completed weeks only and never depend on file order', () => {
  assert.equal(validSeason(season('j')), false);
  assert(validSeason(season('i')));
  const up = census(season('i--0'), 3);
  assert.deepEqual([up.residents, up.food, up.reserve, up.weeks.length], [28, 42, 6, 1]);
  const down = census(season('00'));
  assert.equal(down.food, 0);
  assert.equal(down.residents, 12);
  assert.equal(down.weeks[1].shortage, 18);
  assert.equal(down.reserve, 3);
  assert.equal(mergeSeason(season('f0-'), season('4ai')), season('fai'));
  assert.equal(
    serviceHours([
      [
        [4, 0, 0, 0],
        [0, 0, 0, 0],
        [1, 0, 4, 0],
        [1, 0, 0, 2],
        [1, 1, 0, 0],
      ],
    ]),
    1,
  );
  for (let i = 0; i <= 18; i++)
    for (const r of census(i.toString(19).repeat(14)).weeks) {
      assert(r.residents >= 12 && r.residents <= 60 && r.food >= 0 && r.food <= 72);
    }
});
test('All three shifts need every desk for population and race results. Race confirmation is host only', () => {
  for (const size of [11, 12])
    for (const kind of ['roverConvoy', 'relayRescue']) {
      const rover = kind === 'roverConvoy';
      let room = { phase: 'lobby', weeks: [] };
      const seats = Array.from({ length: size }, (_, i) => ({ id: i + 1 }));
      const online = new Set(seats.map((s) => s.id));
      const send = (s, m) =>
        campaignAction(
          room,
          s,
          { round: 0, phase: 'lobby', stage: room.campaign?.stage ?? 0, step: room.segment?.id ?? 0, ...m },
          seats,
          online,
          () => 123,
        );
      const launch = {
        type: 'campaign',
        week: 8,
        kind,
        earlier: 0,
        ...(rover ? { raceGroup: 0 } : { habitat: season('i') }),
      };
      assert(!send(null, { ...launch, habitat: season('y') }));
      for (const bad of [-1, 0.1, null, '0', 24]) assert(!send(null, { ...launch, raceGroup: bad }));
      assert(send(null, launch));
      for (let stage = 0; stage < 3; stage++) {
        const e = room.campaign;
        const publicView = screenCampaign(e);
        assert.deepEqual(screenCampaign(publicView), publicView);
        assert.doesNotMatch(
          JSON.stringify(publicView),
          /"(group|raceGroup|rally|solution|policies|lanes|seed|seasonBook)":/,
        );
        for (const seat of seats) {
          const values = rover
            ? Array.from({ length: 12 }, (_, i) => limit(i, stage))
            : baseline(e, (seat.id - 1) % 4);
          assert(send(seat, { type: 'contribute', values }));
        }
        if (rover && stage === 2) {
          assert(!send(null, { type: 'sealCampaign' }));
          assert(!send(null, { type: 'sealCampaign', confirmGroup: 1 }));
          assert(!send(seats[0], { type: 'sealCampaign', confirmGroup: 0 }));
        }
        assert(send(null, { type: 'sealCampaign', confirmGroup: 0 }));
        room = JSON.parse(JSON.stringify(room));
      }
      const term = campaignTerm(room);
      if (size < 12) {
        assert(!term.habitat && !term.rally);
        continue;
      }
      if (rover) assert.deepEqual(term.rally, [[8, 0, 300]]);
      else {
        assert.equal(term.habitat, season('-------' + serviceHours(room.campaign.history).toString(19)));
        assert.equal(room.campaign.habitat[0], 'i');
      }
      const records = { 1800000000000: { lessons: [], units: Array(14).fill(0), ...term } };
      const schema = Number(semesterKey.split(':').at(-1));
      assert.deepEqual(readTerm(JSON.stringify({ schema, goal: 20, plans: {}, records })).records, records);
    }
});
test('Tutorial league accepts legacy portfolios, keeps weekly best, shares ties and counts missing weeks as zero', () => {
  const a = [
    [1, 0, 300],
    [2, 0, 300],
    [3, 0, 300],
    [4, 0, 290],
    [14, 0, 300],
  ];
  const b = [
    [1, 0, 28],
    [14, 1, 300],
    [2, 1, 300],
    [3, 1, 300],
    [5, 1, 300],
    [1, 2, 150],
  ];
  const rows = mergeLeague(a, b, a);
  assert.deepEqual(mergeLeague(b, a), rows);
  assert.deepEqual(
    tutorialRanks(rows).map((r) => [r.place, r.points]),
    [
      [1, 900],
      [1, 900],
      [3, 50],
    ],
  );
  assert(validLeague(rows));
  assert(!validLeague([...a, ...a]));
  for (const bad of [
    [15, 0, 10],
    [1, 24, 300],
    [0, 0, 0],
    [1, 23, 301],
  ])
    assert(!validLeague([bad]));
  const old = portfolio([{ works: '0'.repeat(14), heats: [] }]),
    next = portfolio([{ rally: a, habitat: season('i') }, { rally: b }, old]);
  assert.equal(old.format, 'ENGG1001-orbit-3');
  assert(validPortfolio(old));
  assert(validPortfolio(next));
  assert.equal(next.format, 'ENGG1001-orbit-4');
  assert.deepEqual(next.rally, rows);
  assert.deepEqual(portfolio([next, next]), next);
  assert(!validPortfolio({ ...next, habitat: season('z') }));
});
test('Race comparison resolves ties, a real pass and the largest change from rounded mean paths', () => {
  const call = commentary(
    [0, 1, 2, 3],
    1,
    [
      [2.1, 3, 4, 4],
      [1.1, 3, 5, 6],
    ],
    ['Jade', 'Amber'],
  );
  assert.equal(call.pivot, 0);
  assert.equal(call.passes, 1);
  assert.match(call.rows[2].line, /Amber overtakes/);
  assert.match(call.margin, /Winning margin 2 m/);
});
test('Guided practice resolves the recorded category only. Timed handwriting survives reload and retains fully marked topics only', () => {
  const data = { 'log-5': { issue3: 4 }, 'log-6': { issue3: 2 }, 'log-9': { issue1: 999 } };
  const path = practiceRoute(data, 8);
  assert.equal(path[0].w, 5);
  assert.match(path[0].reason, /6 runs across 2 weeks/);
  data['log-5'].retry3 = 4;
  assert.equal(practiceRoute(data, 8)[0].w, 6);
  const now = 1800000000000;
  const draft = handwrittenSet(data, 8, 60, 17, now);
  assert.equal(draft.items.length, 6);
  assert.equal(handwritingClock(draft, now).seconds, 300);
  assert.equal(handwritingClock(draft, now + 300000).seconds, 3600);
  assert.equal(handwritingClock(draft, draft.end).seconds, 0);
  const resumed = readMock(JSON.stringify(draft), now + 500000);
  assert.equal(resumed.items[0].w, 6);
  assert.equal(resumed.items[0].issue, 3);
  assert.deepEqual(mockQuestion(resumed.items[0]), mockQuestion(draft.items[0]));
  assert.equal(mockQuestion(draft.items[0]).trace.answer, rehearsalCard(6, 3, 18).answer);
  Object.assign(resumed.items[0], { written: true, paper: 'correct', mark: 5 });
  resumed.items[1].paper = 'incorrect';
  saveHandwriting(data, resumed);
  saveHandwriting(data, resumed);
  assert.deepEqual(data['lens-6'].papers, [[now, 3, 0]]);
  assert(!data['lens-' + resumed.items[1].w]);
  assert(!data['cadet-6']);
  assert.deepEqual(importProgress(exportProgress(data))['lens-6'].papers, [[now, 3, 0]]);
});
test('Follow-up sheets use eligible closed checks and keep the solution, advice and class results private', () => {
  const rows = weekSignals(
    [
      [
        { week: 5, label: 'confidential', n: 2, hits: 0 },
        { week: 8, label: 'private', n: 4, hits: 1, game: 'roverConvoy', stage: 1 },
      ],
    ],
    (r) => r,
  );
  const pack = lessonPack(rows, recovery);
  assert.equal(pack.sections.length, 1);
  assert.match(pack.tutorial, /speed/);
  assert.match(pack.guide, /Lecturer guide/);
  assert.doesNotMatch(pack.tutorial + pack.revision, /private|confidential|Lecturer|1 \/ 4|Week 5/);
  assert.equal(lessonPack([{ n: 2, hits: 0, week: 1 }], recovery), null);
  for (const week of [1, 2]) {
    const early = lessonPack([{ n: 3, hits: 2, week }], recovery);
    const q = traceCard(week, 7);
    assert(early.revision.includes(q.code));
    assert(!early.tutorial.includes(q.code));
    assert(early.guide.endsWith('Seven days · ' + q.answer));
    assert.doesNotMatch(early.revision, /def /);
  }
});
test('Seat confirmation excludes staff, does not expose single connections, and measures separately from Python startup', () => {
  const samples = [
    { id: 0, admission: 91 },
    { id: 1, admission: 2 },
    { id: 2, admission: 1 },
    { tutor: 2, admission: 50 },
  ];
  assert(!readiness(samples).admission);
  const r = readiness([...samples, { id: 3, admission: 5 }]);
  assert.deepEqual(r.admission, { n: 3, median: 2, p90: 5 });
  assert(!r.startup);
});

import { Notebook } from '../src/kernel.js';
test('Slow startup can finish after package progress, but never repeats a timed-out cell', async (t) => {
  const prior = globalThis.Worker,
    page = globalThis.document;
  t.after(() => {
    globalThis.Worker = prior;
    globalThis.document = page;
  });
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 });
  globalThis.document = { baseURI: 'http://localhost/' };
  let posts = 0,
    emit;
  globalThis.Worker = class {
    postMessage() {
      posts++;
      emit = (data) => this.onmessage({ data });
    }
    terminate() {}
  };
  const notebook = new Notebook();
  const run = () => notebook.run({ checks: [] }, 'print(2)', new AbortController().signal, () => {});
  const first = run();
  emit({ type: 'bootStage', stage: 'interpreter' });
  t.mock.timers.tick(85000);
  emit({ type: 'bootStage', stage: 'packages' });
  t.mock.timers.tick(10000);
  emit({ type: 'running' });
  emit({ type: 'result', output: '2' });
  assert.equal(await first, '2');
  notebook.dispose();
  const second = run();
  t.mock.timers.tick(88000);
  emit({ type: 'bootStage', stage: 'packages' });
  t.mock.timers.tick(10000);
  emit({ type: 'bootStage', stage: 'workspace' });
  t.mock.timers.tick(22000);
  await assert.rejects(second, /preparing the workspace/);
  assert.equal(posts, 2);
  assert(!notebook.readyFor([]));
  const third = run();
  emit({ type: 'running' });
  emit({ type: 'bootStage', stage: 'packages' });
  t.mock.timers.tick(12000);
  await assert.rejects(third, /Time limit reached/);
  assert.equal(posts, 3);
});
