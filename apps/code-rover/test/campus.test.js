import test from 'node:test';
import assert from 'node:assert/strict';
import { campusPlan, reviewText } from '../src/campus-lecture.js';
import { paperStage, dailyRoute, coaching } from '../src/campus-learning.js';
import { choices, readTerm } from '../src/semester.js';
import { minutes } from '../src/autopilot.js';
import { traceCard } from '../src/study-bank.js';
import { Notebook } from '../src/kernel.js';
import { exportProgress, importProgress, merge } from '../src/journal.js';
import { notebookExport, unfinishedStudio } from '../src/studio-projects.js';
import { campusGames } from '../src/campus-games.js';
import { campaigns } from '../src/campaign.js';
import { topics } from '../src/inference.js';

test('the lecturer can distinguish individual and crew traps in both game lists', () => {
  for (const entries of [campaigns, choices]) {
    const labels = new Map(entries);
    assert.equal(labels.get('breakCode'), 'Break My Code');
    assert.equal(labels.get('breakLab'), 'Break My Code · crew traps');
  }
});

test('Pip carries explicit follow-ups, but starts a new question with a hint', () => {
  const first = coaching({}, 8, 'Why is the index out of range?');
  assert.equal(first.idx, 3);
  const simpler = coaching({}, 8, 'Simpler, please!', 1, first.idx);
  assert.equal(simpler.idx, first.idx);
  assert.equal(simpler.level, 1);
  const fresh = coaching({}, 8, 'Why do both lists change?', 2, simpler.idx);
  assert.equal(fresh.idx, 6);
  assert.equal(fresh.level, 0);
  assert.ok(fresh.response.includes(topics[6][2]));
  assert.ok(!fresh.response.includes(fresh.example.why));
  assert.equal(coaching({}, 8, 'Why?', 1, fresh.idx).level, 1);
  for (const q of ['Why is Mars red?', 'Help me with a telescope', 'Explain Saturn']) {
    const unknown = coaching({}, 8, q, 2, fresh.idx);
    assert.equal(unknown.idx, -1);
    assert.equal(unknown.level, 0);
    assert.match(unknown.response, /could not match/);
  }
  const review = coaching({ 'log-8': { issue7: 3 } }, 8, 'Help with my mistakes', 2, fresh.idx);
  assert.equal(review.idx, 7);
  assert.equal(review.level, 0);
});

test('studio resume ignores empty visits, blank entries and completed projects', () => {
  const data = { 'studio-1': {}, 'studio-2': { cell0: '  ', medals: 0 }, 'studio-3': { cell2: 'done', medals: 15 } };
  assert.equal(unfinishedStudio(data), -1);
  data['studio-6'] = { cell3: 'gain = 1' };
  assert.equal(unfinishedStudio(data), 5);
  data['studio-4'] = { medals: 3 };
  assert.equal(unfinishedStudio(data), 3);
});

test('all fourteen teaching routes survive the semester archive and have valid steps', () => {
  const plans = {};
  const games = new Set();
  for (let w = 1; w <= 14; w++) {
    const { week, ...plan } = campusPlan(w);
    assert.equal(w, week);
    plans[w] = plan;
    const duration = plan.steps.reduce((n, x) => n + minutes(x), 0);
    assert(duration <= 55 && duration >= 40);
    games.add(plan.steps[6]);
    assert.equal(plan.pages[3], traceCard(w, 7).code);
    assert.equal(plan.steps.at(-1), 'exit');
  }
  assert.deepEqual(games, new Set(campusGames.map(([id]) => id)));
  const records = { 1800000000000: { units: Array(14).fill(1), lessons: [], signals: [[1, 16, 2, 3, 1]] } };
  const parsed = readTerm(JSON.stringify({ schema: 15, goal: 12, plans, records }));
  assert.deepEqual(parsed.plans, plans);
  assert.deepEqual(parsed.records['1800000000000'].signals, records['1800000000000'].signals);
});
test('reflection suppresses ineligible rows and weights each released response once', () => {
  const text = reviewText({
    a: {
      pulses: [
        [8, 3, 9, 9, 6],
        [9, 2, 10, 10, 10],
      ],
    },
    b: {
      pulses: [[8, 6, 27, 27, 30]],
      applications: [
        [8, 5, 1, 4],
        [10, 2, 1, 2],
      ],
    },
  });
  assert.match(text, /Clarity 4\.0/);
  assert.match(text, /first 1 \/ 5 · second 4 \/ 5/);
  assert.doesNotMatch(text, /W9 |W10 /);
});
test('journey offers a due transfer first, adapts to mistakes and avoids function prompts before week 3', () => {
  for (let w = 1; w <= 14; w++) {
    assert.equal(dailyRoute({}, w, 2400).w, w);
    assert.equal(new Set([0, 1, 2].map((i) => paperStage(w, i).v)).size, 3);
    for (let i = 0; i < 3; i++) {
      const q = paperStage(w, i);
      if (w <= 2) assert.doesNotMatch(q.code + q.other, /def /);
      assert.equal(q.marks.length, 3);
    }
  }
  const data = { 'flight-8': { application: [100, 1, 0] }, 'log-1': { issue7: 5 } };
  assert.equal(dailyRoute(data, 6, 107).w, 8);
  assert.equal(dailyRoute(data, 6, 106).w, 1);
  const first = coaching(data, 8, 'Why do both lists change?');
  assert(first.idx >= 0);
  const another = coaching(data, 8, 'simpler', 1, first.idx);
  assert.equal(first.idx, another.idx);
  assert.notEqual(first.response, another.response);
  assert.match(first.example.code, /right = left/);
  assert.notEqual(
    coaching({}, 8, 'Another example', 3, 6, 4).example.code,
    coaching({}, 8, 'Another example', 3, 6, 5).example.code,
  );
});
test('portfolio only includes selected projects, with unexecuted code and bounded drafts', () => {
  const state = {
    'studio-1': { cell0: 'measured = 10', medals: 1 },
    'cadet-1': { ink0: 'private answer', inkPass: 2 },
  };
  merge(state, { 'studio-1': { cell2: 'print(74)', medals: 4 }, 'cadet-1': { inkPass: 4 } });
  assert.equal(state['studio-1'].medals, 5);
  assert.equal(state['cadet-1'].inkPass, 6);
  assert.deepEqual(importProgress(exportProgress(state)), state);
  for (const row of [{ cell0: 'a'.repeat(3201) }, { cell4: '' }, { medals: 16 }, { room: '123456' }])
    assert.throws(() => exportProgress({ 'studio-1': row }));
  const book = notebookExport(state, [0]);
  const code = book.cells.filter((x) => x.cell_type === 'code');
  assert.equal(code.length, 5);
  assert(code.every((x) => x.execution_count === null && !x.outputs.length));
  assert.match(JSON.stringify(book), /measured = 10/);
  assert.doesNotMatch(JSON.stringify(book), /private answer/);
});
test('Python can retry preparation once and never restarts an executed cell', async (t) => {
  const before = globalThis.Worker,
    document = globalThis.document;
  t.after(() => {
    globalThis.Worker = before;
    globalThis.document = document;
  });
  globalThis.document = { baseURI: 'http://localhost/' };
  let replies = [],
    launches = 0;
  globalThis.Worker = class {
    terminate() {}
    postMessage() {
      launches++;
      const sending = replies.shift();
      queueMicrotask(() =>
        sending.forEach((type) => this.onmessage({ data: { type, output: 42, message: 'could not load' } })),
      );
    }
  };
  const run = () => new Notebook().run({ checks: [] }, 'print(42)', new AbortController().signal, () => {});
  replies = [['startupError'], ['running', 'result']];
  assert.equal(await run(), 42);
  assert.equal(launches, 2);
  replies = [['running', 'startupError']];
  await assert.rejects(run(), /could not load/);
  assert.equal(launches, 3);
  replies = [['startupError'], ['startupError']];
  await assert.rejects(run(), /could not load/);
  assert.equal(launches, 5);
});
