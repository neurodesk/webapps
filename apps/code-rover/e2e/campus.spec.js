import { lecturerTools } from './course-navigation.js';
import { test, expect } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { studios } from '../src/studio-projects.js';
import { paperStage } from '../src/campus-learning.js';
import { progressKey } from '../src/save-keys.js';

test('campus routes, keyboard trace practice and device checklist work on a narrow screen', async ({ page: p }) => {
  const errors = [];
  p.on('pageerror', (e) => errors.push(e.message));
  await p.setViewportSize({ width: 320, height: 720 });
  await p.emulateMedia({ reducedMotion: 'reduce' });
  await p.goto('./?today=campus&week=8');
  const fits = async () =>
    expect(await p.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(321);
  await expect(p.locator('#dailyMission')).toBeVisible();
  await p.click('#turnLeft');
  await p.getByText('Semester finale · flight log').click();
  await p.click('#liftOff');
  await p.click('#stopFilm');
  await fits();
  await expect(p.locator('#enter-mentor, #visitPip, #today-mentor')).toHaveCount(0);
  await p.press('#enter-practice', 'Enter');
  await expect(p.locator('#todayMode')).toHaveValue('practice');
  await expect(p.locator('#todayWeek')).toHaveValue('8');
  await expect(p.locator('#askLocal, #askPip, #localTutor, #todayMode option[value="mentor"]')).toHaveCount(0);
  await p.press('#trainPattern8', 'Enter');
  await p.fill('#patternGuess', 'PRIVATE_GUESS');
  await p.press('#patternGuess', 'Enter');
  await expect(p.locator('#patternFeedback')).toContainText('Expected');
  await p.press('#newPattern', 'Enter');
  await expect(p.locator('#patternGuess')).toHaveValue('');
  await fits();
  await p.addScriptTag({ path: createRequire(import.meta.url).resolve('axe-core/axe.min.js') });
  const tabs = await p.evaluate(async () => {
    const results = await window.axe.run('.nd-view-tabs', {
      runOnly: { type: 'rule', values: ['color-contrast'] },
    });
    return results.violations.flatMap((v) => v.nodes.map((n) => n.target));
  });
  expect(tabs).toEqual([]);
  await p.selectOption('#todayMode', 'ready');
  const [check] = await Promise.all([p.waitForEvent('download'), p.click('#exportRehearsal')]);
  const report = await readFile(await check.path(), 'utf8');
  expect(report).toContain('320 × 720');
  expect(report).not.toContain('PRIVATE_GUESS');
  await fits();
  expect(errors).toEqual([]);
});

test('visiting a notebook or a paper prompt cannot pin a new week to an empty draft', async ({ page: p }) => {
  await p.goto('./?today=studio&week=1');
  const picker = p.locator('#studioSelect');
  await expect(picker).toHaveValue('0');
  await p.selectOption('#todayWeek', '8');
  await expect(picker).toHaveValue('3');
  await p.selectOption('#todayMode', 'papers');
  await expect(p.locator('#inkCopy')).toHaveValue('');
  await p.selectOption('#todayMode', 'studio');
  await p.fill('#studioCell0', 'n = 77');
  const rows = await p.evaluate((key) => JSON.parse(localStorage.getItem(key)), progressKey);
  expect(rows['studio-1']).toBeUndefined();
  expect(rows['cadet-8']?.ink0).toBeUndefined();
  expect(rows['studio-4'].cell0).toBe('n = 77');
  await p.goto('./?today=studio&week=2');
  await expect(picker).toHaveValue('0');
  await p.selectOption('#studioSelect', '2');
  await p.click('[data-view=mission]');
  await p.click('#startDay');
  await expect(picker).toHaveValue('2');
  await p.reload();
  await expect(picker).toHaveValue('2');
  await p.goto('./?today=studio');
  await expect(picker).toHaveValue('3');
  await expect(p.locator('#studioCell0')).toHaveValue('n = 77');
  await p.fill('#studioCell0', 'n = 98');
  await p.click('[data-view=mission]');
  await p.click('#startDay');
  await expect(picker).toHaveValue('3');
  await expect(p.locator('#studioCell0')).toHaveValue('n = 98');
});

test('the solar project generates its figure in a fresh notebook kernel', async ({ page: p }) => {
  test.setTimeout(140000);
  await p.goto('./?today=studio&week=3');
  await expect(p.locator('#studioSelect')).toHaveValue('1');
  for (const [i, cell] of studios[1].stages.entries()) await p.fill('#studioCell' + i, cell.answer);
  await p.click('#studioRun3');
  await expect(p.locator('#studioStatus')).toContainText('Project verified', { timeout: 119000 });
  const chart = p.getByAltText(/Notebook figure for Find gain/);
  await expect(chart).toBeVisible();
  expect(await chart.evaluate(async (image) => {
    await image.decode();
    return image.naturalWidth;
  })).toBeGreaterThan(50);
});

test('run dependent cells from fresh Python, save drafts and export an unexecuted portfolio', async ({
  page: p,
}) => {
  test.setTimeout(175000);
  await p.setViewportSize({ width: 390, height: 820 });
  await p.goto('./?today=studio&week=1');
  await p.click('#studioRun3');
  await expect(p.locator('#studioStatus')).toContainText('Stopped at cell 1', { timeout: 95000 });
  for (let i = 0; i < 4; i++) await p.fill('#studioCell' + i, studios[0].stages[i].answer);
  await p.click('#studioRun3');
  await expect(p.locator('#studioStatus')).toContainText('Project verified', { timeout: 69000 });
  await p.reload();
  await expect(p.locator('#studioCell3')).toHaveValue(studios[0].stages[3].answer);
  await expect(p.locator('#studioStatus')).toHaveText('');
  await expect(p.locator('#todayPanel, #studioSelect').first()).toBeVisible();
  const [file] = await Promise.all([p.waitForEvent('download'), p.click('#studioPortfolio')]);
  const book = JSON.parse(await readFile(await file.path(), 'utf8'));
  const cells = book.cells.filter((c) => c.cell_type === 'code');
  expect(cells).toHaveLength(35); // 7 setup cells and 28 student cells
  expect(cells.every((c) => c.outputs.length === 0 && c.execution_count === null)).toBe(true);
  expect(JSON.stringify(cells)).toContain('spills = np.maximum');
  expect(await p.evaluate((key) => JSON.parse(localStorage.getItem(key))['studio-1'].medals, progressKey)).toBe(
    15,
  );
  expect(await p.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(391);
});

test('first-week paper work uses expressions, preserves a transcription and fades support', async ({
  page: p,
}) => {
  test.setTimeout(110000);
  await p.goto('./?today=papers&week=1');
  await expect(p.locator('#todayMode')).toHaveValue('papers');
  const task = paperStage(1, 0);
  expect(task.other).not.toContain('def ');
  await p.fill('#inkCopy', task.other);
  await p.click('#sealInk');
  await p.click('#inkExecute');
  await expect(p.locator('#inkOutcome')).toContainText('Example passed', { timeout: 93000 });
  for (let i = 0; i < 3; i++) await p.check('#inkMark' + i);
  await p.click('#keepInk');
  await p.click('#lessInk');
  await expect(p.locator('#inkCopy')).toHaveValue('');
  await p.reload();
  await expect(p.locator('#inkLevel')).toHaveValue('1');
  await p.selectOption('#inkLevel', '0');
  await expect(p.locator('#inkCopy')).toHaveValue(task.other);
});

test('launch a weekly class and project only the current animation', async ({ page: p }) => {
  test.setTimeout(75000);
  await p.goto('./?week=8');
  await lecturerTools(p);
  await p.click('#teachTemplates > summary');
  await p.selectOption('#lectureWeek', '8');
  const pending = p.context().waitForEvent('page');
  await p.click('#launchCampusLecture');
  const display = await pending;
  try {
    await expect(display.locator('body')).toContainText('Mars campus', { timeout: 20000 });
    await expect(display.locator('[data-walk]')).toHaveCount(0);
    await p.click('#advancePlan');
    await expect(p.locator('#advancePlan')).toContainText('Close poll and reveal');
    await p.click('#advancePlan');
    await expect(p.locator('#advancePlan')).toContainText('Step 3 /');
    await p.click('#advancePlan');
    await expect(p.locator('#advancePlan')).toContainText('Close check and show results');
    await expect(display.locator('[data-walk]')).toHaveCount(0);
    await p.click('#advancePlan');
    await expect(display.locator('body')).toContainText('Check closed · No responses received.');
    await expect(p.locator('#advancePlan')).toContainText('Step 4 /');
    await expect(display.locator('[data-walk]')).toHaveCount(0);
    await p.click('#advancePlan');
    await expect(p.locator('#advancePlan')).toContainText('Step 5 /');
    await expect(display.locator('[data-walk]')).toContainText('Select the sensor column', { timeout: 16000 });
    await expect(display.locator('body')).not.toContainText('Next teaching move');
  } finally {
    p.on('dialog', (d) => d.accept());
    await p.evaluate(() => document.getElementById('endClass')?.click()).catch(() => {});
    await display.close();
  }
});

test('slow startup never offers the Python controls before their handlers are connected', async ({ page }) => {
  let release;
  const ready = new Promise(resolve => { release = resolve; });
  await page.route('**/assets/main-*.js', async route => {
    await ready;
    await route.continue();
  });
  const main = page.waitForRequest('**/assets/main-*.js');
  try {
    await page.goto('./?week=1', { waitUntil: 'domcontentloaded' });
    await main;
    await expect(page.locator('#taskSection')).toBeHidden();
    await expect(page.locator('#pairs')).toBeHidden();
  } finally {
    release();
  }
  await page.getByRole('button', { name: 'Show hint', exact: true }).click();
  await page.getByRole('button', { name: 'Another hint' }).click();
  await expect(page.locator('#infoDialog')).toContainText('multiplication');
});
