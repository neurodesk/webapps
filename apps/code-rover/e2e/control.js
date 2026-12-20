import { lecturerTools, moreAction } from './course-navigation.js';
import {progressKey} from '../src/save-keys.js';
import { test, expect } from '@playwright/test';
import { traceCard } from '../src/study-bank.js';
import { readFile } from 'node:fs/promises';

test('Control · a full weighted paper restores its clock, keeps answers hidden, and scores handwritten logic', async ({
  page: p,
}) => {
  await p.goto('./?today=mock&week=8');
  await p.click('#fullPaper > summary');
  await p.selectOption('#fullMinutes', '180');
  await p.click('#weightMistakes');
  await p.click('#weightAll');
  await p.locator('#fullPaper details summary').click();
  await p.selectOption('#paperWeight1', '3');
  await p.selectOption('#paperWeight14', '0');
  await expect(p.locator('#paperSize')).toContainText('13 topics · 60 marks');
  await p.click('#fullStart');
  await expect(p.locator('#mockOutput14')).toHaveCount(0);
  const read = () => p.evaluate(() => JSON.parse(sessionStorage.getItem('engg1001:mock:1')));
  const session = await read();
  await p.fill('#mockOutput1', traceCard(1, session.items[0].v).answer);
  await p.reload();
  expect((await read()).end).toBe(session.end);
  await expect(p.locator('#today')).not.toContainText('def cost(');
  p.once('dialog', (d) => d.accept());
  await p.click('#mockSubmit');
  await p.check('#selfMark1-1');
  await p.check('#selfMark1-2');
  await p.selectOption('#paperTrace2', 'correct');
  await p.check('#selfMark2-0');
  await p.selectOption('#paperTrace3', 'incorrect');
  await p.check('#paperCode3');
  await p.reload();
  await expect(p.locator('#selfMark1-1')).toBeChecked();
  await expect(p.locator('#paperTrace2')).toHaveValue('correct');
  await expect(p.locator('#paperCode3')).toBeChecked();
  await p.click('#saveMarks');
  await expect(p.locator('#mockMessage')).toContainText('11 / 60');
  const data = await p.evaluate(k=>JSON.parse(localStorage.getItem(k)),progressKey);
  expect(data['academy-2'].needsReview).toBe(false);
  expect(data['academy-3'].needsReview).toBe(true);
  expect(data['academy-4']?.needsReview).toBeUndefined();
  expect(data['cadet-4']?.handScore).toBeUndefined();
  expect(await read()).toBeNull();
  await p.selectOption('#todayMode', 'readiness');
  await expect(p.locator('#today')).toContainText('Logic 2/2');
});
test('Control · pen checkpoints guide retries, Pip evolves and digital twins respond at phone width', async ({
  page: p,
}) => {
  test.setTimeout(155000);
  const errors = [];
  p.on('pageerror', (e) => errors.push(e.message));
  await p.setViewportSize({ width: 320, height: 760 });
  await p.emulateMedia({ reducedMotion: 'reduce' });
  await p.goto('./?today=traceLab&week=1');
  // Complete the dynamic import before reloading with the saved mission.
  await p.locator('#tracePad').waitFor();
  await p.evaluate(k => {
    const d = JSON.parse(localStorage.getItem(k) || '{}');
    d['week-1'] = { solved: true };
    localStorage.setItem(k, JSON.stringify(d));
  },progressKey);
  await p.reload();
  const source = await p.locator('#today pre').first().textContent();
  const n = Number(source.match(/packs = (\d+)/)[1]),
    v = n - 3;
  await p.click('#tracePad');
  await p.click('#traceUndo');
  await p.click('#findFault' + (v % 3));
  await p.fill('#traceNumber', '-54');
  await p.click('#checkStep');
  await expect(p.locator('#traceComment')).toContainText('again');
  for (const value of [n, n * (2 + (v % 4)), traceCard(1, v).answer]) {
    await p.fill('#traceNumber', String(value));
    await p.click('#checkStep');
  }
  await expect(p.locator('#today')).toContainText('Trace repaired');
  await p.click('#dayHome');
  await moreAction(p, '[data-view=arcade]');
  await p.click('#exploreCampus');
  await expect(p.locator('#pipSkills')).toContainText('1 / 14 concepts');
  await p.click('#pipSkills > summary');
  await expect(p.locator('#trainPip')).toBeVisible();
  await p.selectOption('#todayMode', 'sandbox');
  for (const [id, x, y] of [
    [0, 8, 4],
    [1, 2, 9],
    [2, 6, 7],
    [3, 6, 4],
    [4, 5, 7],
    [5, 3, 4],
  ]) {
    await p.selectOption('#scenario', String(id));
    await p.check('#calibrate');
    await expect(p.locator('#today canvas[aria-label^="Reference ·"]')).toBeVisible();
    await p.click('#runModel');
    await expect(p.locator('#modelStatus')).toContainText('Root mean square error', { timeout: 90000 });
    await p.locator('#demandLevel').fill(String(x));
    await p.locator('#designLevel').fill(String(y));
    await p.click('#runModel');
    await expect(p.locator('#modelStatus')).toContainText('Calibrated', { timeout: 90000 });
    await p.locator('#twinTick').fill('10');
    await expect(p.locator('#today')).toContainText('Tick 10 ·');
    expect(await p.locator('#today').evaluate((n) => n.scrollWidth - n.clientWidth)).toBeLessThan(4);
  }
  expect(errors).toEqual([]);
});
test('Control · teaching slides, questions, solutions and a venue plan download separately', async ({
  page: p,
}) => {
  await p.goto('./?today=home');
  await lecturerTools(p);
  await p.click('#teachPrepare');
  await p.click('#teachTemplates > summary');
  await p.selectOption('#lectureWeek', '9');
  await p.locator('#planner summary').filter({ hasText: 'Teaching pack · Week 9' }).click();
  for (const kind of ['slides', 'worksheet', 'key', 'pilot']) {
    const got = p.waitForEvent('download');
    await p.click('#pack-' + kind);
    const file = await got;
    const html = await readFile(await file.path(), 'utf8');
    expect(html).toContain('W9 ·');
    if (kind === 'pilot') expect(html).toContain('Pending physical trial');
    else if (kind === 'key') expect(html).toContain('One possible answer');
    else {
      expect(html).not.toContain('One possible answer');
      expect(html).not.toContain('A · Output');
      expect(html).toContain('week=9');
    }
  }
});
