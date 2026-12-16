import { test, expect } from '@playwright/test';
import { previousProgress, progressKey } from '../src/save-keys.js';
import { application } from '../src/field-test.js';
import { today } from '../src/study-bank.js';

test('Living World · older work, a seven-day challenge, handwritten support and a personal ghost', async ({
  page: p,
}) => {
  test.setTimeout(200000);
  const errors = [];
  p.on('pageerror', (e) => errors.push(e.message));
  await p.emulateMedia({ reducedMotion: 'reduce' });
  await p.addInitScript(
    ({ current, old }) => {
      if (!localStorage.getItem(current)) {
        localStorage.setItem(
          old,
          JSON.stringify({ 'circuit-8': { labCode: 'samples = [1] + [3]*10' }, 'week-8': { solved: true } }),
        );
      }
    },
    { current: progressKey, old: previousProgress },
  );
  await p.goto('./?today=track&week=8');
  await expect(p.locator('#lapEditor')).toHaveValue('samples = [1] + [3]*10');
  await p.click('#pitTest');
  await expect(p.locator('#pitStatus')).toContainText('Select all ten', { timeout: 120000 });
  await p.fill('#pitEditor', 'column = track[:, 1]\nreading = column.sum().item()');
  await p.click('#pitTest');
  await expect(p.locator('#pitStatus')).toContainText('Telemetry verified', { timeout: 30000 });
  await p.locator('summary').filter({ hasText: 'Customise my rover' }).click();
  const cab = p.getByLabel('Cab', { exact: true });
  await cab.scrollIntoViewIfNeeded();
  await expect(cab).toBeVisible();
  await cab.selectOption({ label: 'Survey dome' });
  await expect(p.getByRole('img', { name: /Rover fitted with .*Survey dome/ })).toBeVisible();
  await p.click('#practiceLap');
  await expect(p.locator('#today')).toContainText('New personal best', { timeout: 25000 });
  await p.click('#practiceLap');
  await expect(p.locator('#today')).toContainText('Change in points');
  await p.evaluate(
    ({ key, day }) => {
      const work = JSON.parse(localStorage.getItem(key));
      work['flight-8'] = { application: [day - 7, 14, 0, 0] };
      localStorage.setItem(key, JSON.stringify(work));
    },
    { key: progressKey, day: today() },
  );
  await p.goto('./?today=mix&week=8');
  await p.getByLabel('Week 8 predicted output').fill(application(8, 14).answer);
  await p.getByText('Record first prediction', { exact: true }).click();
  await expect(p.locator('#today')).toContainText('Correct.');
  await p.reload();
  await expect(p.locator('#today')).toContainText('Correct on first prediction');
  await p.selectOption('#todayMode', 'written');
  await p.selectOption('#examSupport', '3');
  await expect(p.locator('#tryPaper')).toBeVisible();
  await p.selectOption('#examSupport', '0');
  await expect(p.locator('#tryPaper')).toHaveCount(0);
  await p.getByText('Write with pen or touch', { exact: true }).click();
  await expect(p.locator('#paperProInk')).toBeVisible();
  await p.fill('#paperOriginal', 'pass');
  await p.click('#sealPaper');
  await expect(p.locator('#paperMark')).toContainText('Supported');
  expect(errors).toEqual([]);
});

test('Living World · the 3D bench and recorded line inspection respond to changes', async ({ page: p }) => {
  test.setTimeout(135000);
  await p.emulateMedia({ reducedMotion: 'reduce' });
  await p.goto('./?today=sandbox&week=2');
  await p.selectOption('#scenario', '4');
  const rig = p.locator('#modelBench');
  await expect(rig).toHaveAttribute('aria-label', /Reference · Water tower/);
  await p.click('#runModel');
  await expect(rig).toHaveAttribute('aria-label', /Python · Water tower/, { timeout: 95000 });
  await p.check('#followModel');
  await p.locator('#designLevel').fill('9');
  await expect(rig).toHaveAttribute('aria-label', /Python · Water tower/, { timeout: 15000 });
  await p.uncheck('#followModel');
  await p.locator('#twinTick').press('Home');
  await expect(rig).toHaveAttribute('aria-label', /tick 0 /);
  await p.selectOption('#todayMode', 'book');
  await p.click('#chapterRun');
  await p.click('#traceMyChapter');
  await expect(p.getByLabel('Recorded step', { exact: true })).toBeVisible();
  await p.setViewportSize({ width: 320, height: 700 });
  for (const m of ['written', 'mix', 'sandbox', 'beginner']) {
    await p.selectOption('#todayMode', m);
    expect(await p.evaluate(() => document.documentElement.scrollWidth), m).toBeLessThanOrEqual(320);
  }
});
