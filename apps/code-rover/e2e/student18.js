import { lecturerTools, moreAction } from './course-navigation.js';
import { test, expect } from '@playwright/test';
import { createRequire } from 'node:module';
import { progressKey } from '../src/save-keys.js';
import { missions } from '../src/missions.js';

test('A first prediction leads to a working Python edit, explanation and next lesson', async ({ page }) => {
  test.setTimeout(160000);
  await page.setViewportSize({ width: 375, height: 740 });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  let downloads = 0;
  page.on('request', (request) => {
    if (request.url().includes('/kernel/')) downloads++;
  });
  const start = Date.now();
  await page.goto('./?today=home');
  await expect(page.locator('.nd-view-tab')).toHaveText(['Join class', 'Learn', 'Revise']);
  await expect(page.locator('#dayChoices button')).toHaveText(['Start Week 1']);
  await expect(page.locator('#choices')).toBeHidden();
  await expect(page.locator('#teach')).toBeHidden();
  await expect(page.locator('[data-view=arcade]')).toBeHidden();
  await expect(page.locator('#todayMode')).toBeHidden();
  await expect(page.locator('#createRoom')).toBeHidden();
  await expect(page.locator('#startLesson')).toBeInViewport();
  await page.press('#startLesson', 'Enter');
  await expect(page.locator('#choices button')).toHaveText(['12', '7', '43']);
  await expect(page.locator('#questionStarter')).toHaveText('distance = 4 + 3\nprint(distance)');
  await page.locator('#choices button').nth(1).press('Enter');
  await expect(page.locator('#lessonExplanation')).toContainText('5 m short');
  await expect(page.locator('#meter')).toHaveText('7 / 12 m');
  await expect(page.locator('#visualise')).toBeHidden();
  await expect(page.locator('#lessonDownload')).toBeHidden();
  expect(downloads).toBe(0);
  console.log('Automated first prediction, ms', Date.now() - start);
  const input = page.locator('#editor .cm-content');
  await input.click();
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.insertText(missions[0].solution);
  await page.press('#quickRun', 'Enter');
  await expect(page.locator('#advance')).toBeVisible({ timeout: 135000 });
  await expect(page.locator('#output')).toHaveText('12');
  await expect(page.locator('#meter')).toHaveText('12 / 12 m');
  await expect(page.locator('#feedback')).toContainText(missions[0].why);
  await page.click('#predictionStep > summary');
  await page.locator('#choices button').nth(1).click();
  await expect(page.locator('#meter')).toHaveText('12 / 12 m');
  await page.click('#advance');
  await expect(page.locator('#title')).toHaveText(missions[1].title);
  await expect(page.locator('#predictionStep > summary')).toBeFocused();
  await expect(page.locator('#codeStep')).toBeHidden();
  await expect(page.locator('#choices button')).toHaveCount(3);
  await page.press('#goCode', 'Enter');
  await expect(input).toBeVisible();
  expect(errors).toEqual([]);
});

test('Study mode keeps the draft through navigation and staff controls have a separate entrance', async ({
  page,
}) => {
  await page.goto('./?today=home&week=3');
  await page.getByText('Lesson materials', { exact: true }).click();
  await page.click('#quietStudy');
  await expect(page.locator('#startLandscape')).toBeHidden();
  await page.click('#startLesson');
  await page.locator('#choices button').nth(missions[2].predict[2]).click();
  await expect(page.locator('#landscape')).toBeHidden();
  const input = page.locator('#editor .cm-content');
  await input.click();
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.insertText('print(31)');
  await page.click('[data-view=mission]');
  await expect(page.locator('#startLesson')).toHaveText('Continue Week 3');
  await page.reload();
  await page.click('#startLesson');
  await expect(input).toContainText('print(31)');
  await page.click('#joinLive');
  await expect(page.locator('#joinClass')).toBeVisible();
  await expect(page.locator('#staffRoom')).toBeHidden();
  await lecturerTools(page);
  await page.click('#goLive');
  await expect(page.locator('#createRoom')).toBeVisible();
  await page.click('#joinLive');
  await expect(page.locator('#staffRoom')).toBeHidden();
  await page.goto('./?room=ABCD2345');
  await expect(page.locator('#roomCode')).toHaveValue('ABCD2345');
  await expect(page.locator('#staffRoom')).toBeHidden();
  await page.goto('./?today=book&week=8');
  await expect(page.locator('#todayWeek')).toHaveValue('8');
  await page.click('[data-view=mission]');
  await page.click('#startDay');
  await expect(page.locator('#todayMode')).toHaveValue('book');
  await moreAction(page, '#showTools');
  await page.click('#deviceTools > summary');
  await page.uncheck('#remember');
  expect(await page.evaluate(() => localStorage.getItem('engg1001:rover:place'))).toBeNull();
  expect(await page.evaluate((key) => localStorage.getItem(key), progressKey)).toBe('off');
});

test('The recent class shortcut focuses the fresh practice question for that week', async ({ page }) => {
  await page.addInitScript(key => {
    const d = new Date();
    const day = Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) / 86400000;
    localStorage.setItem(key, JSON.stringify({ 'lens-8': { reviews: [[52, day, 0, []]] } }));
  }, progressKey);
  await page.goto('./?today=home&week=2');
  await page.press('#startDay', 'Enter');
  await expect(page.locator('#todayWeek')).toHaveValue('8');
  await expect(page.locator('#freshApplication')).toBeFocused();
});

test('Three destinations at 320 px, keyboard activity search and all-week access', async ({ page }) => {
  test.setTimeout(55000);
  await page.setViewportSize({ width: 320, height: 710 });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto('./?today=home');
  await page.locator('#dayChoices').waitFor();
  if (process.env.CODE_ROVER_STAGED === '1') {
    const links = page.locator('#siteOptions');
    const about = links.locator('[data-neurodesk-shell-control="about"]');
    await expect(links).toBeVisible();
    await expect(about).toBeHidden();
    await links.locator('summary').press('Enter');
    await expect(about).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(321);
    await about.press('Enter');
    const aboutPanel = page.getByRole('dialog').filter({ hasText: 'About Code Rover' });
    await expect(aboutPanel).toBeVisible();
    await expect(aboutPanel).toContainText('Choose Learn');
    await expect(aboutPanel).not.toContainText('prediction on Home');
    await page.keyboard.press('Escape');
    await links.locator('summary').press('Enter');
  }
  await page.addScriptTag({ path: createRequire(import.meta.url).resolve('axe-core/axe.min.js') });
  await page.press('#joinLive', 'Enter');
  await expect(page.locator('#roomCode')).toBeFocused();
  await expect(page.locator('#staffRoom')).toBeHidden();
  await expect(page.locator('#joinLive')).toHaveAttribute('aria-pressed', 'true');
  for (const tab of ['mission', 'paper']) {
    await page.press('[data-view=' + tab + ']', 'Enter');
    await expect(page.locator('[data-view=' + tab + ']')).toHaveAttribute('aria-pressed', 'true');
    await expect(page.locator('#joinLive')).toBeInViewport();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(321);
    const issues = await page.evaluate(async () =>
      (
        await window.axe.run('#today', {
          runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21aa'] },
        })
      ).violations.map((v) => [v.id, v.nodes.map((n) => n.target)]),
    );
    expect(issues, tab).toEqual([]);
    if (tab === 'mission') {
      await expect(page.locator('#todayWeek option')).toHaveCount(14);
      await page.selectOption('#todayWeek', '8');
      await expect(page.locator('#launchPanel')).toContainText(missions[7].title);
    }
  }
  await page.press('#activityMenu > summary', 'Enter');
  await page.fill('#activitySearch', 'engineering notebooks');
  await page.press('#activitySearch', 'Enter');
  await expect(page.locator('#todayMode')).toHaveValue('studio');
  await expect(page.locator('#todayWeek')).toHaveValue('8');
  await page.click('[data-view=paper]');
  await page.click('#prepare');
  await expect(page.locator('#todayMode')).toHaveValue('mix');
});

test('Week 8 shows the NumPy data before answering, keeps a retry open and numbers Bug Hunt lines', async ({
  page,
}) => {
  await page.setViewportSize({ width: 320, height: 730 });
  const m = missions[7];
  await page.goto('./?today=home&week=8');
  await expect(page.locator('#startLesson')).toHaveText('Start Week 8');
  await page.press('#startLesson', 'Enter');
  await expect(page.locator('#questionStarter')).toHaveText(m.starter);
  await page.locator('#choices button').nth(1).press('Enter');
  const starter = page.locator('#questionStarter');
  await expect(starter).toBeVisible();
  await expect(starter).toHaveText(m.starter);
  await expect(page.locator('#reason')).toContainText('Try again');
  await expect(page.locator('#choices button').nth(1)).toBeFocused();
  await expect(page.locator('#lessonExplanation')).toBeHidden();
  await expect(page.locator('#codeStep')).toBeHidden();
  await page.locator('#choices button').nth(m.predict[2]).press('Enter');
  await expect(page.locator('#lessonExplanation')).toContainText(m.predict[3]);
  await expect(page.locator('#editor')).toBeVisible();
  await page.click('[data-view=mission]');
  await page.getByText('Activity library', { exact: true }).click();
  await page.click('#practiceBug');
  await expect(starter).toBeVisible();
  await expect(starter).toContainText('1 | ');
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(321);
  await page.goto('./?today=course&week=12');
  await page.click('#startLesson');
  await expect(starter).toBeVisible();
  await expect(starter).toHaveText(missions[11].starter);
  await expect(page.locator('#codeStep')).toBeHidden();
});
