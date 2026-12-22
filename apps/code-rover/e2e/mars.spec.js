import { lecturerTools, moreAction } from './course-navigation.js';
import {progressKey} from '../src/save-keys.js';
import { semesterKey } from '../src/save-keys.js';
import { test, expect } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { assignment } from '../src/orbit-data.js';
import { definition, reviews } from '../src/critical.js';

const click = (p, id) => p.locator('#' + id).click();
async function go(p, tab) {
  if (tab === 'tutor') return lecturerTools(p);
  if (tab === 'arcade') return moreAction(p, '[data-view=arcade]');
  await p.click('[data-view='+ (tab==='map'?'mission':tab) +']');
  if (tab === 'map') {
    await p.click('#activityMenu > summary');
    await p.click('#progressMap');
  }
  if(tab==='mission'){
    await p.click('#startLesson');
    if(await p.locator('#goCode').isVisible()) await p.click('#goCode');
  }
  if(tab==='paper'){
    await p.getByText('More revision options',{exact:true}).click();
    await p.click('#openPaper');
  }
}
test('a second lecturer tab keeps other plans and recorded sessions when editing', async ({ page, context }) => {
  const other = await context.newPage();
  for (const p of [page, other]) {
    await p.goto('./?week=1');
    await go(p, 'tutor');
    await p.click('#teachSchedule > summary');
  }
  await page.locator('#classTarget').fill('7');
  await page.locator('#classTarget').blur();
  await page.locator('#lectureDiscipline').selectOption('3');
  await page.locator('#lectureDate').evaluate((input) => {
    input.value = '20270-03-01T10:00';
    input.dispatchEvent(new Event('change'));
  });
  await expect(page.locator('#plannerNote')).toContainText('four-digit year');
  await other.locator('#lectureWeek').selectOption('3');
  // Simulate a room closing just before an old tab receives the storage event.
  const saved = await other.evaluate((k) => {
    const term = JSON.parse(localStorage.getItem(k));
    term.plans[3] = { steps: ['golf'], discipline: 0, when: '' };
    term.records['1800000000000'] = { units: [2, ...Array(13).fill(0)], lessons: [] };
    localStorage.setItem(k, JSON.stringify(term));
    const select = document.querySelector('#lectureDiscipline');
    select.value = '2';
    select.dispatchEvent(new Event('change'));
    return JSON.parse(localStorage.getItem(k));
  },semesterKey);
  expect(saved.goal).toBe(7);
  expect(saved.plans['1'].steps[0]).toBe('brief');
  expect(saved.plans['1'].discipline).toBe(3);
  expect(saved.plans['3'].discipline).toBe(2);
  expect(saved.plans['1'].when).toBe('');
  expect(saved.plans['3'].steps[0]).toBe('golf');
  expect(saved.records['1800000000000'].units[0]).toBe(2);
  await expect(page.locator('#planner')).toContainText('2 contributions');
  await other.evaluate((key) => localStorage.setItem(key, 'broken'),semesterKey);
  await other.reload();
  await go(other, 'tutor');
  await expect(other.locator('#plannerNote')).toContainText('could not be opened');
});
async function code(p, editor, text) {
  await p.locator('#' + editor + ' .cm-content').click();
  await p.keyboard.press('ControlOrMeta+a');
  await p.keyboard.insertText(text);
}
async function run(page, mode, w, k = 0) {
  await code(page, 'marsEditor', assignment(mode, w, 1001, k).solution);
  await click(page, 'marsRun');
  await expect(page.locator('#marsResult')).toContainText('+25 XP', { timeout: 90000 });
}
test('build all systems, unlock a biome and certificate, race the ghost, export a notebook', async ({ page }) => {
  test.setTimeout(160000);
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto('./?mars=colony');
  for (let w = 1; w <= 14; w++) {
    await page.locator('#marsWeek').selectOption(String(w));
    await run(page, 'colony', w);
  }
  await expect(page.locator('#xp')).toContainText('350 XP');
  await page.locator('#marsPanel summary').filter({ hasText: 'Station log' }).click();
  await page.locator('#marsRegion').selectOption('2');
  await click(page, 'marsSignal');
  await run(page, 'vault', 14);
  await page.locator('#marsMode').selectOption('race');
  await run(page, 'race', 14);
  await click(page, 'marsRun');
  await expect(page.locator('#marsPanel')).toContainText('previous best');
  await page.locator('#marsMode').selectOption('escape');
  for (let k = 0; k < 3; k++) {
    await run(page, 'escape', 14, k);
    if (k < 2) await click(page, 'nextFlight');
  }
  await expect(page.locator('#marsResult')).toContainText('Crew evacuated');
  await page.locator('#marsMode').selectOption('project');
  await page.locator('#projectTrack').selectOption('0');
  await run(page, 'project', 14);
  await go(page, 'map');
  await expect(page.locator('#certificate')).toBeEnabled();
  const download = page.waitForEvent('download');
  await click(page, 'portfolio');
  const nb = JSON.parse(await readFile(await (await download).path(), 'utf8'));
  expect(nb.cells.filter((c) => c.cell_type === 'code').length).toBeGreaterThanOrEqual(20);
  expect(nb.cells.every((c) => !c.execution_count)).toBeTruthy();
  const opened = page.context().waitForEvent('page');
  await click(page, 'certificate');
  const print = await opened;
  await expect(print.locator('body')).toContainText('14 colony systems');
  await print.close();
  expect(errors).toEqual([]);
});
test('pen, self marking, keyboard fallback, AI reasoning gate and written error hints', async ({ page }) => {
  test.setTimeout(130000);
  await page.goto('./?learn=ink&week=3');
  const pad = page.locator('#writingPad');
  await pad.waitFor();
  await pad.scrollIntoViewIfNeeded();
  const empty = await pad.evaluate((c) => c.toDataURL());
  const { x, y } = await pad.boundingBox();
  await page.mouse.move(x + 50, y + 25);
  await page.mouse.down();
  await page.mouse.move(x + 120, y + 72, { steps: 8 });
  await page.mouse.up();
  expect(await pad.evaluate((c) => c.toDataURL())).not.toEqual(empty);
  await click(page, 'penUndo');
  expect(await pad.evaluate((c) => c.toDataURL())).toEqual(empty);
  await page.locator('#paperWorking').fill('draft on paper');
  await click(page, 'showRubric');
  await click(page, 'showWritten');
  await page.locator('#studyPanel input[type="checkbox"]').first().check();
  await click(page, 'handMark');
  await expect(page.locator('#handTotal')).toContainText('1 / 4');
  await page.locator('#studyMode').selectOption('audit');
  await page.locator('#auditCode').fill(definition(reviews[0][3]));
  await click(page, 'auditRun');
  await expect(page.locator('#auditReport')).toContainText('Explain');
  await page.locator('#reasonChoice').selectOption('1');
  await click(page, 'auditRun');
  await expect(page.locator('#auditReport')).toContainText('Reviewed and repaired', { timeout: 90000 });
  await go(page, 'mission');
  await expect(page.locator('#localTutor, #hintQuery, #askHint')).toHaveCount(0);
  await expect(page.locator('#lessonHint')).toHaveText('Show hint');
  await code(page, 'editor', 'a = [1]\nb = a\nprint(b[4])');
  await click(page, 'quickRun');
  await page.locator('#errorClinic summary').click();
  await expect(page.locator('#errorClinic')).toContainText('Indexing and slices');
  await click(page, 'explainSmall');
  await expect(page.locator('#errorClinic')).toContainText('compare your index');
  await click(page, 'clinicTrace');
  await expect(page.locator('#traceSlider')).toBeVisible({ timeout: 25000 });
  await page.locator('#traceSlider').evaluate((el) => {
    el.value = el.max;
    el.dispatchEvent(new Event('input'));
  });
  const diagrams = page.locator('#traceVars');
  await expect(diagrams.getByRole('img', { name: /IndexError.*first values 1/ })).toBeVisible();
  await expect(diagrams.getByRole('img', { name: /a → #1.*b → #1/ })).toBeVisible();
  expect(await page.evaluate(k=>localStorage.getItem(k),progressKey)).not.toContain('draft on paper');
});
test('Mars activities, tablet writing and knowledge map fit 320px with reduced motion', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 700 });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto('./?mars=colony');
  for (const mode of ['colony', 'race', 'golf', 'storm', 'project', 'escape']) {
    await page.locator('#marsMode').selectOption(mode);
    expect(await page.locator('#mars').evaluate((el) => el.scrollWidth <= el.clientWidth + 1), mode).toBeTruthy();
  }
  await go(page, 'map');
  await page.locator('#skillMap summary').click();
  await expect(page.locator('#skill14')).toBeVisible();
  await go(page, 'paper');
  await click(page, 'handPractice');
  await expect(page.locator('#writingPad')).toBeVisible();
  expect(await page.locator('#study').evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBeTruthy();
});
