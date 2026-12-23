import { test, expect } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { previousSemester, progressKey } from '../src/save-keys.js';

async function download(p, id) {
  const [file] = await Promise.all([p.waitForEvent('download'), p.click(id)]);
  return readFile(await file.path(), 'utf8');
}
test('Personal workbook · keyboard search, matching private guide and phone layout', async ({ page: p }) => {
  const old = { 'log-2': { issue2: 4 }, 'week-2': { code: 'PRIVATE_PAPER' }, 'log-9': { issue3: 5 } };
  await p.setViewportSize({ width: 320, height: 800 });
  await p.addInitScript(([key, data]) => localStorage.setItem(key, JSON.stringify(data)), [progressKey, old]);
  await p.goto('./?today=home&week=8');
  await p.click('#activityMenu > summary');
  await p.fill('#activitySearch', 'workbook');
  await p.press('#activitySearch', 'Enter');
  await expect(p.locator('#networkMock')).toBeFocused();
  await p.selectOption('#paperLength', '2');
  await p.click('#networkMock');
  const questions = await download(p, '#savePersonalWorkbook');
  expect(questions).toContain('1 · W2');
  expect(questions).toMatch(/8 marks/);
  expect(questions).not.toMatch(/Answer ·|PRIVATE_PAPER|W9|One possible solution/);
  await expect(p.locator('#savePersonalGuide')).toHaveCount(0);
  await p.click('#markNetwork');
  const key = await download(p, '#savePersonalGuide');
  expect(key.match(/Set \d+/)?.[0]).toBe(questions.match(/Set \d+/)?.[0]);
  expect(key).toContain('Answer ·');
  expect(key).toContain('One possible solution');
  expect(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
});
test('Run guide · a failed check, a raised exception and editing the source', async ({ page: p }) => {
  test.setTimeout(105000);
  await p.goto('./?week=3');
  async function edit(code) {
    await p.click('#editor .cm-content');
    await p.keyboard.press('ControlOrMeta+a');
    await p.keyboard.insertText(code);
  }
  await edit('x = 3\nx += 1\nprint(x)');
  await p.click('#quickRun');
  await p.locator('#explainRun').click({ timeout: 80000 });
  await p.locator('#runGuide').getByText('First output').click();
  await expect(p.locator('#traceOutput')).toHaveText('4');
  await p.click('#traceBack');
  await edit('a = [1]\nprint(a[5])');
  await expect(p.locator('#explainRun')).toHaveCount(0);
  await p.click('#quickRun');
  await p.click('#errorClinic summary');
  await p.click('#clinicTrace');
  await p.locator('#runGuide').getByText('First exception').click();
  await expect(p.locator('#runGuide')).toContainText('Line 2 raised IndexError');
  await p.click('#traceBack');
  await expect(p.locator('#runGuide')).toHaveCount(0);
});
test('Lecturer map · prior teaching evidence stays private, approved recovery and independent QR visibility', async ({
  page: p,
}) => {
  test.skip(process.env.CODE_ROVER_STAGED !== '1', 'Requires the staged Worker');
  test.setTimeout(65000);
  const errors = [];
  p.on('pageerror', (e) => errors.push(e.message));
  const term = JSON.stringify({
    schema: Number(previousSemester.split(':').at(-1)),
    goal: 14,
    plans: {},
    records: { 1800000000000: { lessons: [], units: Array(14).fill(0), surveys: [[8, 8, 2, 5, 7]] } },
  });
  await p.addInitScript(([key, v]) => localStorage.setItem(key, v), [previousSemester, term]);
  await p.goto('./?live=1&week=8');
  await p.click('#createRoom');
  try {
    await expect(p.locator('#classCode')).toContainText('Room ');
    const [projector] = await Promise.all([p.context().waitForEvent('page'), p.click('#openDisplay')]);
    await expect(projector.locator('#cinema, #displaySize')).toHaveCount(0);
    await expect(projector.locator('#joinPanel')).toBeVisible();
    await projector.getByRole('button', { name: 'Hide QR code' }).click();
    await expect(projector.locator('#joinPanel')).toBeHidden();
    await p.click('#deskLabel');
    await p.click('[aria-controls="deskReports"]');
    await p.locator('#lessonReports summary').filter({ hasText: 'Misconception map' }).click();
    await p.click('#signalWeek8');
    await expect(p.locator('#signalWeek8')).toContainText('2/8');
    await expect(p.locator('#codeAlong')).toHaveCount(0);
    const map = p.locator('#lessonReports details').filter({ has: p.locator('#signalWeek8') });
    const code = await map.locator('pre').textContent();
    expect(code).toContain('import numpy as np');
    await p.click('#recoverDemo');
    await expect(p.locator('#codeAlong')).toHaveValue(code);
    await expect(p.locator('#recoverCheck')).toBeDisabled();
    await expect(projector.locator('[data-demo]')).toHaveText(code);
    await expect(projector.locator('#joinPanel')).toBeHidden();
    await projector.getByRole('button', { name: 'Show QR code' }).click();
    await expect(projector.locator('#joinPanel')).toBeVisible();
    await expect(projector.locator('body')).not.toContainText('Lecturer key');
    await expect(
      projector.locator('#lessonPulse,#saveImprovement,#signalWeek8,#quickExplain,#packguide'),
    ).toHaveCount(0);
    await p.click('[aria-controls="deskTools"]');
    await p.locator('summary').filter({ hasText: 'Venue checklist' }).click();
    const output = await download(p, '#saveImprovement');
    expect(output).toContain('Teaching review');
    expect(output).not.toContain('Lecturer key');
    expect(await p.evaluate((k) => localStorage.getItem(k), previousSemester)).toBe(term);
    expect(errors).toEqual([]);
  } finally {
    p.once('dialog', (d) => d.accept());
    await p.evaluate(() => document.querySelector('#endClass')?.click()).catch(() => {});
  }
});
