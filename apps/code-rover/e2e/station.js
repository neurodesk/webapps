import { earlierLecture, lecturerTools } from './course-navigation.js';
import { test, expect } from '@playwright/test';
import { specimen, checkpoint } from '../src/rescue-cases.js';
import { routeExample } from '../src/circuit.js';
import { semesterKey, progressKey } from '../src/save-keys.js';
const click = (p, id) => p.locator('#' + id).click();
const fit = async (p) =>
  expect(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBeTruthy();
test('Aster · solve the Week 8 NumPy incident, use evidence and teach Pip on a phone', async ({ page: p }) => {
  test.setTimeout(120000);
  await p.setViewportSize({ width: 320, height: 720 });
  await p.emulateMedia({ reducedMotion: 'reduce' });
  await p.goto('./?today=drill&week=8');
  const seed = 157 * 8;
  await expect(p.locator('#today')).toContainText('Incident 8');
  await fit(p);
  await p.fill('#paperReading', String(checkpoint(8, seed + 71, 2).key));
  await click(p, 'markReading');
  await expect(p.locator('#paperEvidence')).toContainText('Correct');
  await p.fill('#drillCode', specimen(8, seed, 0, 1).solution);
  await click(p, 'runDrill');
  await expect(p.locator('#drillResult')).toContainText('All readings matched', { timeout: 76000 });
  await p.selectOption('#suspect', String(Math.floor(seed / 3) % 2));
  await click(p, 'diagnoseIncident');
  await expect(p.locator('#incidentFeedback')).toContainText('Fault isolated');
  await click(p, 'explainDrill');
  await p.fill('#explainPip', 'Use only column one and sum down its rows.');
  await p.selectOption('#pipRule', '0');
  await click(p, 'teachPip');
  await p.fill('#pipNumber', String(checkpoint(8, 17 * 8 + 5, 2).key));
  await click(p, 'pipAnswer');
  await expect(p.locator('#today')).toContainText('Pip can explain');
  await p.selectOption('#todayMode', 'evidence');
  await expect(p.locator('#today')).toContainText('Paper ✓ · code —');
  await fit(p);
  await p.goto('./?today=drill&week=8');
  await expect(p.locator('#markReading')).toBeDisabled();
  await expect(p.locator('#paperEvidence')).toContainText('Already checked');
});
test('Aster · a rover uses Python, opens a module and saves a valid course with keyboard controls', async ({
  page: p,
}) => {
  test.setTimeout(100000);
  await p.goto('./?today=circuit&week=1');
  await p.fill('#steerBot', routeExample);
  await click(p, 'driveBot');
  await expect(p.locator('#trialLog')).toContainText('Docked', { timeout: 60000 });
  await p.selectOption('#loadout', '1');
  await p.getByText('Design a course', { exact: true }).click();
  await p.selectOption('#courseSquare', '1');
  await p.locator('#tile3').press('Enter');
  await expect(p.locator('#courseCheck')).toContainText('4 crystals');
  await p.reload();
  await expect(p.locator('#steerBot')).toHaveValue(routeExample);
  await expect(p.locator('#loadout')).toHaveValue('1');
  expect(
    await p.evaluate((k) => JSON.parse(localStorage.getItem(k))['circuit-1'].track[1], progressKey),
  ).toEqual('*');
});
test('Aster · change a shared list value and inspect an alias without editing the source', async ({
  page: p,
}) => {
  test.setTimeout(100000);
  await p.goto('./?today=memory&week=1');
  const text = 'a = [1, 2]\nb = a\nprint(b[0])';
  await p.fill('#memoryCode', text);
  await click(p, 'traceMemory');
  await expect(p.locator('#memoryCell')).toBeVisible({ timeout: 65000 });
  await click(p, 'memoryForward');
  await expect(p.locator('#memoryCell')).toContainText('a[0]');
  await p.fill('#memoryValue', '82');
  await click(p, 'applyMemory');
  await expect(p.locator('#memoryStatus')).toContainText('Applied before line 3', { timeout: 20000 });
  await expect(p.locator('#memoryCell')).toContainText('b[0] = 82');
  await click(p, 'memoryEnd');
  await expect(p.locator('#memoryCode')).toHaveValue(text);
});
test('Aster · preview a branch without changing an earlier plan or opening an editor', async ({ page: p }) => {
  await p.goto('./?week=8');
  await earlierLecture(p, 8, {
    steps: ['lifeline', 'demo', 'fork', 'grandprix', 'exit', 'example'],
    forks: [null, null, ['example', 'paper'], null, null, null],
  });
  const before = await p.evaluate(k => localStorage.getItem(k), semesterKey);
  await p.click('#teachStep2');
  await expect(p.locator('#teachPreview')).toContainText('Extend · Handwritten');
  await lecturerTools(p);
  await p.click('#teachTemplates > summary');
  await p.getByText('Preview another activity', { exact: true }).click();
  await click(p, 'rescuePlan');
  await p.click('#teachStep1');
  await expect(p.locator('#teachPreview')).toContainText('Extend');
  await expect(p.locator('#branch1-1, #addStep')).toHaveCount(0);
  await p.reload();
  await lecturerTools(p);
  await p.click('#previewSaved');
  await p.click('#teachStep2');
  await expect(p.locator('#teachPreview')).toContainText('Extend · Handwritten');
  expect(await p.evaluate(k => localStorage.getItem(k), semesterKey)).toBe(before);
});
