import { moreAction } from './course-navigation.js';
import { test, expect } from '@playwright/test';
import { pickActivity } from './activity-picker.js';
import { enquiries } from '../src/measurements.js';
test('Grand Tour · three engines, student navigation, recorded NumPy difference and a private confidence result', async ({
  page: p,
}) => {
  test.setTimeout(185000);
  await p.goto('./?today=home&week=8');
  await expect(p.locator('.nd-view-tab')).toHaveText(['Join class','Learn','Revise']);
  await p.click('[data-view=mission]');
  await p.getByText('Activity library',{exact:true}).click();
  await p.click('#compareToday');
  await p.fill('#predictSide0', '11');
  await p.fill('#predictSide1', '99');
  await p.selectOption('#pairCertainty', '3');
  await p.click('#pairCommit');
  await expect(p.locator('#today')).toContainText('Check B');
  await p.click('#runPair');
  await expect(p.locator('#pairPosition')).toContainText('Event 1', { timeout: 145000 });
  await p.click('#pairDiff');
  await expect(p.locator('#pairPosition')).toContainText('Different · s');
  await p.click('#pairBack');
  await expect(p.locator('#pairPosition')).toContainText('Same visible');
  await p.fill('#compare0', 'a = 3');
  await expect(p.locator('#pairPosition')).toHaveCount(0);
  await p.reload();
  await expect(p.locator('#compare0')).toHaveValue('a = 3');
  await p.click('#reviewCertainty');
  await expect(p.locator('#today')).toContainText('0 / 1 pairs');
  await p.setViewportSize({ width: 320, height: 700 });
  for (const mode of ['play', 'track', 'compare', 'confidence', 'book', 'datasets']) {
    await pickActivity(p, mode);
    expect(await p.evaluate(() => document.documentElement.scrollWidth), mode).toBeLessThanOrEqual(320);
  }
});
test('Grand Tour · first lap and new engineering design brief preserve the original analysis', async ({
  page: p,
}) => {
  test.setTimeout(160000);
  await p.emulateMedia({ reducedMotion: 'reduce' });
  await p.goto('./?today=home&week=8');
  await moreAction(p, '[data-view=arcade]');
  await p.getByText('Engineering games',{exact:true}).click();
  await p.click('#testTrack');
  await p.click('#practiceLap');
  await expect(p.locator('#lapStatus')).toContainText('Cobalt · place', { timeout: 100000 });
  await expect(p.locator('[data-race]')).toHaveCount(1);
  await p.selectOption('#todayMode', 'datasets');
  await p.click('#switchEnquiry');
  const editor = p.locator('#dataEditor .cm-content');
  await editor.click();
  await p.keyboard.press('ControlOrMeta+a');
  await p.keyboard.insertText(enquiries[0].starter + '\n' + enquiries[0].solution);
  await p.click('#dataRun');
  await expect(p.locator('#dataFeedback')).toContainText('Checks passed', { timeout: 30000 });
  await p.click('#switchEnquiry');
  await expect(editor).not.toContainText('round(a-b');
  await p.click('#switchEnquiry');
  await expect(editor).toContainText('round(a-b');
});
