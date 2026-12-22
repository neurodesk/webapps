import { lecturerTools, moreAction } from './course-navigation.js';
import { test, expect } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { readTerm } from '../src/semester.js';
import { allGames } from '../src/constellation.js';
import { traceProblem } from '../src/trace-clinic.js';
import { transferCase } from '../src/systems-lab.js';
import { stageExercise } from '../src/crew-practice.js';
import { progressKey, previousProgress, semesterKey, previousSemester } from '../src/save-keys.js';
const game = allGames.findIndex(([k]) => k === 'inquiry');
async function download(p, selector) {
  const [file] = await Promise.all([p.waitForEvent('download'), p.click(selector)]);
  return readFile(await file.path(), 'utf8');
}
async function narrow(p) {
  expect(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBeTruthy();
  await p.addScriptTag({ path: createRequire(import.meta.url).resolve('axe-core/axe.min.js') });
  const violations = await p.evaluate(async () =>
    (
      await window.axe.run('#today', { runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21aa'] } })
    ).violations.map((x) => [x.id, x.nodes.map((n) => n.target)]),
  );
  expect(violations).toEqual([]);
}
test.use({ reducedMotion: 'reduce' });
test('local classroom review, changed inputs, first prediction, accessible explanation and curated export', async ({
  page: p,
}) => {
  test.setTimeout(90000);
  p.setDefaultTimeout(11000);
  const errors = [];
  p.on('pageerror', (e) => errors.push(e.message));
  await p.setViewportSize({ width: 320, height: 780 });
  await p.goto('./?today=home');
  // The page load can finish before the lazy course module has mounted.
  await expect(p.locator('#todayMode')).toHaveValue('home');
  const day = await p.evaluate(() => {
    const d = new Date();
    return Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) / 86400000;
  });
  const work = {
    'lens-8': { reviews: [[50, day - 7, 0, [[game * 3 + 2, 0]]]], mistake: [125, 1, 18] },
    'studio-1': { cell0: 'print("MY_DRAFT")' },
    'studio-2': { cell0: 'NOT_SELECTED' },
  };
  await p.evaluate(([key, record]) => localStorage.setItem(key, JSON.stringify(record)), [progressKey, work]);
  await p.reload();
  await expect(p.locator('#dayChoices').locator('..')).toContainText('Seven-day field challenge due');
  await p.press('#startDay', 'Enter');
  const due = p.locator('#delayed50w8');
  await due.fill('-300');
  await due.press('Enter');
  await expect(p.locator('#delayed50w8Result')).toContainText('First prediction recorded');
  await due.fill(String(transferCase(8, 63).answer));
  await due.press('Enter');
  const retry = p.locator('#repair50w8n' + (game * 3 + 2));
  await retry.fill(stageExercise('inquiry', 1, 8).answer);
  await retry.press('Enter');
  await expect(p.locator('#today')).toContainText('Repaired');
  await narrow(p);
  await p.reload();
  await expect(p.locator('#today')).toContainText('First field prediction missed');
  await p.goto('./?today=practice&week=8');
  await p.locator('summary').filter({ hasText: 'Predict, explain and retry' }).press('Enter');
  const q = traceProblem(8, 125);
  for (let i = 0; i < 3; i++) await p.fill('#pipPoint' + i, String(i === 1 ? -100 : q.values[i]));
  await p.click('#pipExplain');
  await expect(p.locator('#pipDebugStatus')).toContainText('Start at b');
  await p.fill('#pipReason', 'MY_UNSAVED_REASON');
  await p.click('#pipCompare');
  await expect(p.locator('#today')).toContainText('First difference at b');
  await p.fill('#pipRetry', String(traceProblem(8, 174).values[2]));
  await p.click('#pipTestRule');
  await expect(p.locator('#pipRetryStatus')).toContainText('Correct');
  await narrow(p);
  expect(await p.evaluate(() => JSON.stringify(localStorage))).not.toContain('MY_UNSAVED_REASON');
  await p.goto('./?today=showcase&week=8');
  await p.locator('summary').filter({ hasText: 'Build a portfolio' }).click();
  await p.check('#portfolioItem0');
  await p.fill('#portfolioSummary', 'Tested a model');
  const raw = await download(p, '#exportExhibits');
  expect(raw).toContain('MY_DRAFT');
  expect(raw).not.toContain('NOT_SELECTED');
  expect(
    JSON.parse(raw)
      .cells.filter((c) => c.cell_type === 'code')
      .every((c) => c.execution_count === null && c.outputs.length === 0),
  ).toBeTruthy();
  await narrow(p);
  expect(errors).toEqual([]);
});
test('teacher can review a flagged topic, save a private guide and preview a follow-up after a previous-semester upgrade', async ({
  page: p,
}) => {
  test.setTimeout(50000);
  p.setDefaultTimeout(15000);
  const old = JSON.stringify({
    schema: Number(previousSemester.split(':').at(-1)),
    goal: 12,
    plans: {},
    records: {
      1800000000000: {
        units: Array(14).fill(0),
        lessons: [],
        pulses: [[8, 5, 14, 14, 20]],
        signals: [[8, 0, 1, 8, 2]],
      },
    },
  });
  await p.addInitScript(
    ([k, t]) => {
      if (!localStorage.getItem(k)) localStorage.setItem(k, t);
    },
    [previousSemester, old],
  );
  await p.goto('./?today=home');
  await lecturerTools(p);
  await p.click('#teachReview');
  await p.locator('#planner summary').filter({ hasText: 'Semester analytics and backup' }).click();
  await p.locator('#planner summary').filter({ hasText: 'Semester misconception map' }).click();
  expect(await download(p, '#downloadEvaluation')).toContain('confidence 4.0/5');
  const sheet = await download(p, '#saveAdaptiveSheet');
  expect(sheet).not.toMatch(/Expected output|Answer ·|confidence|2\/8/);
  expect(await download(p, '#saveAdaptiveGuide')).toContain('Expected output');
  await p.click('#planRepair8');
  expect(await p.evaluate((k) => localStorage.getItem(k), previousSemester)).toEqual(old);
  await expect(p.locator('#presentSaved')).toContainText('Follow-up tutorial');
  await p.click('#teachStep1');
  await expect(p.locator('#teachPreview pre')).toBeVisible();
  expect(await p.evaluate(k => localStorage.getItem(k), semesterKey)).toBeNull();
  await p.click('#teachSchedule > summary');
  await p.selectOption('#lectureDiscipline', '1');
  const term = await p.evaluate((k) => JSON.parse(localStorage.getItem(k)), semesterKey);
  expect(term.plans[8].steps).toEqual(['brief', 'check', 'demo', 'explain', 'exit']);
  const exported = await download(p, '#exportTerm');
  expect(JSON.parse(exported).schema).toBe(Number(semesterKey.split(':').at(-1)));
  expect(readTerm(exported).plans[8]).toEqual(term.plans[8]);
  // A group imported a separate archive while the previous release was active.
  const prior = JSON.parse(old);
  prior.coop = { format: 'ENGG1001-orbit-1', stationBits: 2, stars: 4, atlas: '0'.repeat(35), meet: [] };
  prior.champs = { 1800000000001: [[8, 3, 8, 500]] };
  prior.imported = { 1800000000002: [[9, 1, 4, 300]] };
  term.coop = { ...prior.coop, format: 'ENGG1001-orbit-2', stationBits: 1, stars: 1, grid: [1, 0, 0, 0] };
  term.champs = { 1800000000003: [[10, 4, 6, 400]] };
  await p.evaluate(
    ([key, previous, current, rollback]) => {
      localStorage.setItem(key, JSON.stringify(current));
      localStorage.setItem(previous, JSON.stringify(rollback));
    },
    [semesterKey, previousSemester, term, prior],
  );
  await p.reload();
  await expect(p).toHaveURL(/teach=review&week=8/);
  await expect(p.locator('#teachResults')).toBeVisible();
  await p.locator('#planner summary').filter({ hasText: 'Semester analytics and backup' }).click();
  const combined = readTerm(await download(p, '#exportTerm'));
  expect(combined.coop).toEqual({ ...term.coop, stationBits: 3, stars: 5 });
  expect(combined.champs).toEqual({ ...prior.champs, ...term.champs });
  expect(combined.imported).toEqual(prior.imported);
  expect(combined.plans[8]).toEqual(term.plans[8]);
});

test('restoring 9.0 work offers to keep after-class repair and map data even without a trail record', async ({
  page: p,
}) => {
  const work = { 'lens-8': { reviews: [[12, 20000, 1, [[1, 1]]]] }, 'lens-1': { grid: [2, 1, 0, 0] } };
  await p.addInitScript(([k, v]) => localStorage.setItem(k, JSON.stringify(v)), [progressKey, work]);
  await p.goto('./?today=home');
  await expect(p.locator('#todayMode')).toHaveValue('home');
  if (await p.locator('#controls').isHidden()) await moreAction(p, '#showTools');
  await p.locator('#deviceTools summary').first().click();
  const restored = { 'week-3': { code: 'print(5)' } };
  await p.locator('#restoreProgress').setInputFiles({
    name: 'older.json',
    mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify({ format: 'engg1001-progress-19', work: restored })),
  });
  await expect(p.locator('#retainRecall')).toBeVisible();
  await expect(p.locator('#retainRecall')).toBeChecked();
  await p.click('#applyRestore');
  await expect(p.locator('#backupNote')).toContainText('Restored');
  const saved = await p.evaluate((k) => JSON.parse(localStorage.getItem(k)), progressKey);
  for (const [key, item] of Object.entries({ ...work, ...restored })) expect(saved[key]).toMatchObject(item);
});
test('Prior progress remains byte-identical and a newer tab can still read older work', async ({ page: p }) => {
  const old = JSON.stringify({ 'week-8': { code: 'print(8)' }, 'lens-1': { systems: 5 } });
  await p.addInitScript(
    ([k, t]) => {
      if (!localStorage.getItem(k)) localStorage.setItem(k, t);
    },
    [previousProgress, old],
  );
  await p.goto('./?today=after&week=8');
  await expect(p.locator('#freshApplication')).toBeVisible();
  expect(await p.evaluate((k) => localStorage.getItem(k), previousProgress)).toBe(old);
  expect(await p.evaluate((k) => JSON.parse(localStorage.getItem(k))['lens-1'].systems, progressKey)).toBe(5);
});
