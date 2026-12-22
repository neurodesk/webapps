import { lecturerTools } from './course-navigation.js';
import { semesterKey } from '../src/save-keys.js';
import { test, expect } from '@playwright/test';
import { traceCard, writing } from '../src/study-bank.js';
import { series } from '../src/measurements.js';
const click = (p, id) => p.locator('#' + id).click();
import { pickActivity as choose } from './activity-picker.js';
async function write(p, id, code) {
  const cell = p.locator('#' + id + ' .cm-content');
  await cell.click();
  await p.keyboard.press('ControlOrMeta+a');
  await p.keyboard.insertText(code);
}
test('All fourteen chapters, experiments, portfolio and paired paper evidence travel together', async ({
  page: p,
}) => {
  test.setTimeout(180000);
  const errors = [];
  p.on('pageerror', (e) => errors.push(e.message));
  await p.addInitScript(() => {
    if (!localStorage.getItem('engg1001:rover:v7'))
      localStorage.setItem('engg1001:rover:v7', JSON.stringify({ 'week-8': { code: '# old experiment' } }));
  });
  await p.goto('./?today=book&week=1');
  for (let w = 1; w <= 14; w++) {
    await p.locator('#chapterPrediction').fill(traceCard(w, 5).answer);
    await click(p, 'chapterCheck');
    await expect(p.locator('#chapterAnswer')).toContainText('Correct');
    await click(p, 'chapterStep');
    if (w < 14) await click(p, 'nextChapter');
  }
  await p.locator('#todayWeek').selectOption('8');
  // Log only local asset paths on failure. Distinguish a stalled download
  // from an interpreter that failed to start after all assets arrived.
  const requests = new Map();
  const workers = [];
  p.on('worker', worker => {
    const item = { path: new URL(worker.url()).pathname, closed: false };
    workers.push(item);
    worker.on('close', () => { item.closed = true; });
  });
  p.on('request', req => {
    const path = new URL(req.url()).pathname;
    if (path.includes('/kernel/') || path.includes('kernel.worker')) requests.set(req, { path, state: 'pending' });
  });
  p.on('response', response => {
    const item = requests.get(response.request());
    if (item) item.status = response.status();
  });
  p.on('requestfinished', req => {
    if (requests.has(req)) requests.get(req).state = 'finished';
  });
  p.on('requestfailed', req => {
    if (requests.has(req)) requests.get(req).state = req.failure()?.errorText || 'failed';
  });
  await click(p, 'chapterRun');
  try {
    await expect(p.locator('#chapterOutput')).toContainText(traceCard(8, 5).answer, { timeout: 100000 });
  } catch (error) {
    console.error('Week 8 Python startup', JSON.stringify({ workers, requests: [...requests.values()], errors }));
    throw error;
  }
  await click(p, 'chapterApply');
  await write(p, 'fadeEditor', writing(8, 3).code);
  await click(p, 'fadeRun');
  await expect(p.locator('#fadeStatus')).toContainText('Example passes', { timeout: 25000 });
  await click(p, 'transferCheck');
  await expect(p.locator('#transfer8')).toContainText('alternate');
  await click(p, 'transfer8');
  await expect(p.locator('#launchPanel')).not.toContainText(writing(8, 13).code);
  await click(p, 'transferReveal');
  await p.locator('#paperCriterion1').check();
  await p.locator('#paperCriterion2').check();
  await click(p, 'transferSave');
  await p.reload();
  await expect(p.locator('#launchPanel')).toContainText('Revisit Python syntax');
  await expect(p.locator('#launchPanel')).toContainText('Alternate paper 2/3');
  await choose(p, 'showcase');
  const download = p.waitForEvent('download');
  await click(p, 'downloadShowcase');
  const notebook = JSON.parse(
    await (await import('node:fs/promises')).readFile(await (await download).path(), 'utf8'),
  );
  expect(JSON.stringify(notebook)).toContain('old experiment');
  expect(JSON.stringify(notebook)).toContain('2/3');
  expect(
    notebook.cells
      .filter((c) => c.cell_type === 'code')
      .every((c) => c.execution_count === null && !c.outputs.length),
  ).toBe(true);
  expect(await p.evaluate(() => Object.keys(JSON.parse(localStorage.getItem('engg1001:rover:v7'))))).toEqual([
    'week-8',
  ]);
  expect(errors).toEqual([]);
});
test('Five real datasets run in the notebook, and all new solo pages fit a phone', async ({ page: p }) => {
  test.setTimeout(175000);
  const errors = [];
  p.on('pageerror', (e) => errors.push(e.message));
  await p.goto('./?today=datasets&week=8');
  for (const [i, d] of series.entries()) {
    await p.locator('#dataTrack').selectOption(String(i));
    await write(p, 'dataEditor', d.starter + d.solution);
    await click(p, 'dataRun');
    await expect(p.locator('#dataFeedback')).toContainText('Checks passed', { timeout: 80000 });
    await expect(p.locator('#launchPanel canvas')).toHaveCount(2);
  }
  await p.setViewportSize({ width: 320, height: 740 });
  for (const mode of ['home', 'book', 'datasets', 'showcase', 'recap', 'transfer']) {
    await choose(p, mode);
    expect(
      await p.locator('#launchPanel').evaluate((el) => el.scrollWidth - el.clientWidth),
      mode,
    ).toBeLessThanOrEqual(1);
  }
  expect(errors).toEqual([]);
});
test('semester plans merge rollback changes only once and keep later edits', async ({ page }) => {
  const v5 = 'engg1001:semester:17',
    v6 = semesterKey;
  const old = { schema: 17, goal: 7, records: {}, plans: { 1: { steps: ['vote'], discipline: 0, when: '' } } };
  const edit = async (value) => {
    await page.goto('./?today=home');
    await lecturerTools(page);
    await page.click('#teachSchedule > summary');
    await page.locator('#lectureDiscipline').selectOption(value);
    return page.evaluate((key) => JSON.parse(localStorage.getItem(key)), v6);
  };
  await page.goto('./?today=home');
  await page.evaluate(([key, term]) => localStorage.setItem(key, JSON.stringify(term)), [v5, old]);
  expect((await edit('2')).plans[1]).toEqual({ ...old.plans[1], discipline: 2 });
  old.goal = 12;
  old.plans[3] = { steps: ['race'], discipline: 1, when: '' };
  old.records['1800000000000'] = { units: [3, ...Array(13).fill(0)], lessons: [] };
  await page.evaluate(([key, term]) => localStorage.setItem(key, JSON.stringify(term)), [v5, old]);
  await page.reload();
  await lecturerTools(page);
  await page.click('#teachSchedule > summary');
  await expect(page.locator('#lectureDiscipline')).toHaveValue('2');
  await expect(page.locator('#classTarget')).toHaveValue('12');
  const merged = await edit('3');
  expect(merged.plans[3].steps[0]).toBe('race');
  expect(merged.records['1800000000000'].units[0]).toBe(3);
  expect(merged.plans[1]).toEqual({ ...old.plans[1], discipline: 3 });
  expect(await page.evaluate((key) => JSON.parse(localStorage.getItem(key)), v5)).toEqual(old);
  // A new semester must not revive an earlier rollback copy on the next edit.
  await page.evaluate(term => {
    localStorage.setItem('engg1001:semester:9', JSON.stringify(term));
    localStorage.setItem('engg1001:semester:9:previous', 'old');
  }, old);
  await page.click('#teachReview');
  await page.locator('#planner summary').filter({hasText: 'Semester analytics and backup'}).click();
  await page.click('#clearTerm');
  await page.click('#confirmTerm');
  await expect(page.locator('#confirmTerm')).toHaveCount(0);
  expect(await page.evaluate(() => Object.keys(localStorage).filter(k => /^engg1001:semester:(9|10|11)(:|$)/.test(k)))).toEqual([]);
  const fresh = await edit('4');
  expect(fresh.records).toEqual({});
  expect(fresh.plans[3]).toBeUndefined();
  expect(fresh.plans[1].discipline).toBe(4);
  expect(fresh.plans[1].steps[0]).toBe('brief');
});
