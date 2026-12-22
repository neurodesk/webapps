import { lecturerTools } from './course-navigation.js';
import './illustrated20.js';
import './presenter.js';
import './welcome.js';
import './class-feedback.js';
import './teach19.js';
import './student18.js';
import './simulator17.js';
import { test, expect } from '@playwright/test';
import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
import { labAnswer } from '../test/field-answers.js';
import { semesterKey, progressKey } from '../src/save-keys.js';
import { application } from '../src/field-revision.js';

import './living12.js';
import './connected13.js';
import './adaptive14.js';
import './living15.js';
import './classroom16.js';
test.use({ reducedMotion: 'reduce' });
async function narrow(p) {
  expect(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBeTruthy();
  await p.addScriptTag({ path: createRequire(import.meta.url).resolve('axe-core/axe.min.js') });
  const problems = await p.evaluate(async () =>
    (
      await window.axe.run('#today', { runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21aa'] } })
    ).violations.map((v) => [v.id, v.nodes.map((n) => n.target)]),
  );
  expect(problems).toEqual([]);
}
async function download(p, id) {
  const [file] = await Promise.all([p.waitForEvent('download'), p.click(id)]);
  return readFile(await file.path(), 'utf8');
}

test('visual regression for responsive instruments, changed inputs and two feasible designs', async ({
  page: p,
}) => {
  test.setTimeout(140000);
  const errors = [];
  p.on('pageerror', (e) => errors.push(e.message));
  await p.setViewportSize({ width: 320, height: 780 });
  await p.goto('./?today=home&week=1');
  await expect(p.locator('.nd-view-tab')).toHaveText(['Join class','Learn','Revise']);
  let kernels=0;
  p.on('request',req=>{if(req.url().includes('/kernel/'))kernels++});
  await p.click('[data-view=mission]');
  await p.getByText('Activity library', {exact:true}).click();
  await p.click('#fieldToday');
  await p.check('#fieldLowData');
  await p.focus('#fieldPython');
  await expect(p.locator('#lowData')).toBeChecked();
  await expect(p.locator('#fieldGraph')).toBeVisible();
  expect(kernels).toBe(0);
  const plot = p.locator('#fieldGraph');
  await expect(plot).toBeVisible();
  await narrow(p);
  // Compare bar silhouettes at fixed device pixels. Avoid OS-specific font rasterization.
  const raster = () =>
    plot.evaluate((el) => {
      const c = el.getContext('2d');
      return Array.from({ length: 24 }, (_, i) => {
        const strip = c.getImageData(82 + 24 * i, 47, 1, 140).data;
        let count = 0;
        for (let j = 0; j < strip.length; j += 4)
          if (strip[j] === 97 && strip[j + 1] === 113 && strip[j + 2] === 180) count++;
        return count;
      });
    });
  const image = () => plot.evaluate((el) => el.toDataURL());
  const initial = await image();
  const baseline = await raster();
  expect(baseline.slice(1, 7)).toEqual([0, 0, 0, 0, 0, 0]);
  expect(baseline.slice(11, 17)).toEqual([139, 139, 139, 139, 139, 139]);
  await p.press('#fieldParam', 'End');
  expect(await image()).not.toEqual(initial);
  await p.press('#fieldTime', 'ArrowRight');
  await expect(p.locator('#fieldReading')).toContainText('Hour 2');
  await p.click('#runField');
  await expect(p.locator('#fieldResult')).toContainText('Current scenario', { timeout: 60000 });
  for (let id = 0; id < 7; id++) {
    await p.selectOption('#fieldLab', String(id));
    if (id === 0) expect(await image()).toEqual(initial);
    await p.fill('#fieldPython', labAnswer(id, true));
    await p.click('#runField');
    await expect(p.locator('#fieldResult')).toContainText('Both scenarios passed', { timeout: 30000 });
    const dims = await plot.boundingBox();
    expect(dims.width).toBeGreaterThan(130);
    expect(dims.x + dims.width).toBeLessThanOrEqual(321);
  }
  await p.selectOption('#fieldLab', '0');
  await expect(p.locator('#fieldPython')).toHaveValue(labAnswer(0, true));
  await p.setViewportSize({ width: 1280, height: 800 });
  expect(await image()).toEqual(initial);
  expect((await plot.boundingBox()).width).toBeGreaterThan(360);
  await p.locator('summary').filter({ hasText: 'Data and results' }).click();
  expect((await download(p, '#fieldCSV')).trim().split('\n')).toHaveLength(25);
  await p.reload();
  await expect(p.locator('#fieldPython')).toHaveValue(labAnswer(0, true));
  expect(errors).toEqual([]);
});

test('a failed first answer survives a retry and assisted work is distinct from independent passes', async ({
  page: p,
}) => {
  test.setTimeout(60000);
  await p.setViewportSize({ width: 320, height: 780 });
  await p.goto('./?today=mistakes&week=8');
  const history = () =>
    p.evaluate((k) => JSON.parse(localStorage.getItem(k))['lens-8'].practice, progressKey);
  await p.click('#adaptiveBegin');
  await narrow(p);
  await p.fill('#adaptiveAnswer', '-1');
  await p.press('#adaptiveAnswer', 'Enter');
  await expect(p.locator('#adaptiveResult')).toContainText('retry');
  await p.reload();
  const correct = async () => {
    const row = (await history())[0];
    await p.fill('#adaptiveAnswer', String(application(8, row[1]).answer));
    await p.click('#adaptiveCheck');
  };
  await correct();
  expect((await history())[0].slice(2)).toEqual([1, 0, 1, -1]);
  await p.click('#adaptiveBegin');
  await p.click('#adaptiveHint');
  await correct();
  expect((await history())[0].slice(2, 4)).toEqual([2, 1]);
  for (let j = 0; j < 2; j++) {
    await p.click('#adaptiveBegin');
    await correct();
  }
  await expect(p.locator('#today')).toContainText('Suggested support · Exam conditions');
  await p.selectOption('#todayMode', 'memory');
  await p.selectOption('#memoryTopic', '6');
  await p.click('#traceMemory');
  await p.locator('#memoryEnd').click({ timeout: 45000 });
  await expect(p.locator('#executionDetail')).toContainText('Byte strides');
  await expect(p.locator('#executionDetail')).toContainText('[0,1] = 11');
  await p.selectOption('#memoryTopic', '7');
  await p.click('#traceMemory');
  await p.locator('#memoryForward').waitFor();
  await p.click('#nextWrite');
  await p.click('#stepOver');
  await expect(p.locator('#executionDetail')).toBeVisible();
});

test('tutor library, session labels, evidence boundaries and timed tutorial', async ({ page: p }) => {
  const record = (n) => ({ units: Array(14).fill(0), lessons: [], signals: [[8, 0, 1, 8, n]] });
  const records = { 1800000000000: record(2), 1800100000000: record(3) };
  await p.addInitScript(
    ([key, records]) => {
      if (!localStorage.getItem(key))
        localStorage.setItem(key, JSON.stringify({ schema: Number(key.split(':').at(-1)), plans: {}, records, goal: 20 }));
    },
    [semesterKey, records],
  );
  await p.goto('./?today=home');
  await lecturerTools(p);
  const expand = (text) => p.locator('#planner summary').filter({ hasText: text }).first().click();
  await p.click('#teachReview');
  await expand('Semester analytics and backup');
  await expand('Search demos');
  await p.selectOption('#libraryWeek', '8');
  await p.fill('#librarySearch', 'incident investigation');
  await expect(p.locator('#libraryStatus')).toContainText('3 results');
  await expand('Semester misconception map');
  await expand('Compare teaching approaches');
  await p.selectOption('#approachLabel', '1');
  await p.selectOption('#approachRoom', '1800000000000');
  await p.selectOption('#approachLabel', '2');
  const exported = await download(p, '#downloadEvaluation');
  expect(exported).toContain('Peer discussion · 2/8');
  expect(exported).toContain('Worked demonstration · 3/8');
  const sheet = await download(p, '#saveAdaptiveSheet');
  expect(sheet).toContain('45–50 min');
  expect(sheet).not.toMatch(/2\/8|3\/8|Expected output|teaching approach|Answer ·/i);
});
