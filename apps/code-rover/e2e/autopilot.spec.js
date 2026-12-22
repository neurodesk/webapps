import { lecturerTools } from './course-navigation.js';
import {progressKey, semesterKey} from '../src/save-keys.js';
import { test, expect } from '@playwright/test';
import { writing } from '../src/study-bank.js';
import { route } from '../src/autopilot.js';
import { diagnostic } from '../src/voyage-data.js';
const click = (p, id) => p.locator('#' + id).click();
const choose = (p, mode) => p.locator('#todayMode').selectOption(mode);
test('All 14 weekly activity previews are read-only and leave the standard lectures intact', async ({ page: p }) => {
  test.setTimeout(60000);
  await p.goto('./?week=8');
  await lecturerTools(p);
  await p.click('#teachTemplates > summary');
  for (let w = 1; w <= 14; w++) {
    await p.selectOption('#lectureWeek', String(w));
    await expect(p.locator('#presentFifty')).toBeVisible();
    await expect(p.locator('#teachStep0')).toContainText('Explain');
    await p.getByText('Preview another activity', { exact: true }).click();
    await p.click('#weeklyRoute');
    await expect(p.locator('#presentSaved')).toContainText('Weekly activities');
    await expect(p.locator('button[id^=teachStep]')).toHaveCount(route(w).length);
    await expect(p.locator('#teachStep0')).toContainText('Pre-lecture');
  }
  await p.click('#backToWeekly');
  await expect(p.locator('#teachStep0')).toContainText('Explain');
  expect(await p.evaluate(k => localStorage.getItem(k), semesterKey)).toBeNull();
});
test('Device check, three explanation views, countdown and four levels of paper practice', async ({ page: p }) => {
  test.setTimeout(135000);
  await p.goto('./?today=ready&week=8');
  await click(p, 'preflightRun');
  await expect(p.locator('#preflightPython')).toContainText('Matplotlib ready', { timeout: 95000 });
  await choose(p, 'examples');
  await click(p, 'predictModel' + diagnostic(8).trap);
  await expect(p.locator('#exampleReason')).toContainText('second row');
  for (const n of [1, 2, 0]) await click(p, 'lens' + n);
  await click(p, 'modelPaper');
  const editor = p.locator('#fadeEditor .cm-content');
  await editor.click();
  await p.keyboard.press('ControlOrMeta+a');
  await p.keyboard.insertText(writing(8, 3).code);
  await click(p, 'fadeRun');
  await expect(p.locator('#fadeStatus')).toContainText('Example passes', { timeout: 30000 });
  await click(p, 'fadeNext');
  await expect(p.locator('#fadeRun')).toHaveCount(0);
  await editor.click();
  await p.keyboard.insertText('de');
  await click(p, 'completeWord');
  await expect(editor).toContainText('def');
  await click(p, 'fadeNext');
  await expect(p.locator('#completeWord')).toHaveCount(0);
  await click(p, 'fadeNext');
  await expect(editor).toHaveCount(0);
  await p.reload();
  await click(p, 'markFade');
  await p.locator('#launchPanel [type=checkbox]').first().check();
  await click(p, 'saveFade');
  await choose(p, 'revision');
  await expect(p.locator('#launchPanel')).toContainText('paper 1/3');
  await p.locator('#assessment14').fill('2038-06-15');
  await p.locator('#assessment14').blur();
  await expect(p.locator('#launchPanel')).toContainText('days left');
  await p.reload();
  await expect(p.locator('#assessment14')).toHaveValue('2038-06-15');
});
test('Mars expedition supports keyboard exploration, saved custom parts and reduced motion graduation', async ({
  page: p,
}) => {
  await p.emulateMedia({ reducedMotion: 'reduce' });
  await p.setViewportSize({ width: 360, height: 800 });
  await p.goto('./?today=survey&week=8');
  await expect(p.locator('#graduate')).toBeDisabled();
  const pos = await p.locator('#surveyText').innerText();
  await p.locator('#survey').press('ArrowUp');
  await expect(p.locator('#surveyText')).not.toHaveText(pos);
  await click(p, 'visit4');
  await p.locator('#launchPanel summary').first().click();
  await p.locator('#build0').selectOption('2');
  const key=progressKey;
  await p.evaluate((k) => {
    const data = JSON.parse(localStorage.getItem(k));
    for (let w = 1; w <= 14; w++) data['week-' + w] = { solved: true };
    localStorage.setItem(k, JSON.stringify(data));
  }, key);
  await p.reload();
  await expect(p.locator('#build0')).toHaveValue('2');
  await click(p, 'graduate');
  await expect(p.locator('#surveyText')).toContainText('launches home');
  for (const mode of ['survey', 'revision', 'paper', 'examples', 'ready']) {
    await choose(p, mode);
    expect(await p.locator('#launchPanel').evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(
      1,
    );
  }
});
