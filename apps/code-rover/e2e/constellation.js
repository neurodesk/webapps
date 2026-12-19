import { test, expect } from '@playwright/test';
import { previousProgress, progressKey } from '../src/save-keys.js';

test('Constellation · phone, keyboard, retained Python and voluntary local partner feedback', async ({
  page: p,
}) => {
  test.setTimeout(180000);
  const errors = [];
  p.on('pageerror', (e) => errors.push(e.message));
  await p.emulateMedia({ reducedMotion: 'reduce' });
  await p.setViewportSize({ width: 320, height: 700 });
  await p.addInitScript(
    ({ key, old }) => {
      if (!localStorage.getItem(key))
        localStorage.setItem(old, JSON.stringify({ 'week-4': { solved: true } }));
    },
    { key: progressKey, old: previousProgress },
  );
  const saved = () => p.evaluate((key) => JSON.parse(localStorage.getItem(key)), progressKey);
  await p.goto('./?week=8&today=campus');
  await p.getByText('Outfit the crew', { exact: true }).click();
  await p.selectOption('#pilotKit0', '2');
  expect((await saved())['orbit-1'].suit[0]).toBe(2);
  expect((await saved())['week-4'].solved).toBeTruthy();
  await p.getByText(/Choose a planet · 14/).click();
  await p.focus('#planet8');
  await p.keyboard.press('Enter');
  await expect(p.locator('#planet8')).toBeFocused();
  await p.click('#manipulate');
  await expect(p.locator('#labTopic')).toHaveValue('3');
  const pos = await Promise.all([0, 1, 2, 3].map((i) => p.locator('#tile' + i).boundingBox()));
  expect(pos.every((v) => v.y === pos[0].y && v.width >= 40)).toBe(true);
  for (const j of [1, 5, 9]) await p.locator('#tile' + j).press('Space');
  await expect(p.locator('#labSource')).toHaveValue(/a\[:, 1\]/);
  await p.click('#runDesign');
  await expect(p.locator('#labFeedback')).toContainText('Design verified', { timeout: 95000 });
  expect((await saved())['orbit-8'].medals).toBe(1);
  await p.fill('#labSource', 'print(23)');
  await p.selectOption('#labTopic', '6');
  await p.selectOption('#labTopic', '3');
  await expect(p.locator('#labSource')).toHaveValue('print(23)');
  expect(await p.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);
  await p.click('#handsReview');
  await p.fill('#paperOriginal', 'def convert(a): return a');
  await expect(p.locator('#allowReview')).toHaveCount(0);
  await p.click('#sealPaper');
  await p.getByText('Mark with a partner', { exact: true }).click();
  await p.check('#allowReview');
  for (const j of [0, 1, 2]) await p.selectOption('#criterion' + j, '1');
  await p.click('#compareMarks');
  await expect(p.locator('#peerFeedback')).toContainText('boundary case');
  await p.uncheck('#allowReview');
  await expect(p.locator('#peerFeedback')).toHaveCount(0);
  expect(errors).toEqual([]);
});
