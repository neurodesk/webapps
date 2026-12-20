import { lecturerTools, moreAction } from './course-navigation.js';
import { test, expect } from '@playwright/test';
import { fieldwork } from '../src/fieldwork.js';
import { traceCard, quiz } from '../src/study-bank.js';
import { readFile } from 'node:fs/promises';

const click = (page, id) => page.locator('#' + id).click();
async function replace(page, source) {
  await page.locator('#labEditor .cm-content').click();
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.insertText(source);
}
async function shot(page, name) {
  if (process.env.FIELD_SHOTS) await page.screenshot({ path: process.env.FIELD_SHOTS + '/' + name + '.png' });
}

test('guide fades, practice tracks earlier quiz topics and the challenge needs a valid counterexample', async ({ page }) => {
  test.setTimeout(130000);
  await page.goto('./?learn=guide&week=3');
  await expect(page.locator('#studyPanel')).toContainText('Line 1');
  for (const v of [1, 2, 3]) {
    await page.locator('#guideAnswer').fill(traceCard(3, v).answer);
    await click(page, 'checkGuide');
    await expect(page.locator('#guideResult')).toContainText('Python printed', { timeout: 90000 });
    if (v < 3) await click(page, 'continueGuide');
  }
  await page.locator('#studyMode').selectOption('quiz');
  await page.locator('#quizNumber').selectOption('6');
  for (const [i, q] of quiz(6, 1).entries()) await page.locator('#guess' + i).fill(i ? q.answer : '9999');
  await click(page, 'markPractice');
  await expect(page.locator('#practiceMark')).toContainText('4 / 5');
  await page.locator('#studyMode').selectOption('revise');
  await expect(page.locator('#studyPanel')).toContainText('Recent quiz');
  await page.locator('#studyMode').selectOption('tests');
  await page.locator('#assertion').fill('assert False');
  await click(page, 'testClaim');
  await expect(page.locator('#testResult')).toContainText('ValueError');
  await page.locator('#assertion').fill('assert solve(10) == True');
  await click(page, 'testClaim');
  await expect(page.locator('#testResult')).toContainText('Caught it');
  await lecturerTools(page);
  await page.click('#teachExtras > summary');
  await page.locator('#teachingPlan summary').last().click();
  await page.locator('#demoSize').selectOption('1000');
  await click(page, 'demo-check');
  await click(page, 'demo-retry');
  await expect(page.locator('#teachingPlan')).toContainText('500 / 1000 before → 800 / 1000 after');
});

test('all 14 stops execute Python, unlock one sample each and travel with a validated backup', async ({ page }) => {
  test.setTimeout(200000);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto('./?learn=play');
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  for (const lab of fieldwork) {
    await page.locator('#studyWeek').selectOption(String(lab.week));
    await click(page, 'runLab');
    await expect(page.locator('#labResult')).toContainText('Try again', { timeout: 98000 });
    await replace(page, lab.solution);
    await click(page, 'runLab');
    await expect(page.locator('#labResult')).toContainText('+40 XP', { timeout: 25000 });
    await expect(page.locator('#studyPanel input[type=range]')).toHaveValue('100');
    if ([4, 8, 9, 12, 13, 14].includes(lab.week)) await shot(page, 'field-' + lab.week);
  }
  await click(page, 'runLab');
  await expect(page.locator('#labResult')).toContainText('Complete');
  await expect(page.locator('#xp')).toContainText('560 XP');
  if (await page.locator('#controls').isHidden()) await moreAction(page, '#showTools');
  await page.locator('#deviceTools summary').click();
  const file = page.waitForEvent('download');
  await click(page, 'backupProgress');
  const buffer = await readFile(await (await file).path());
  expect(buffer.toString()).not.toMatch(/roomCode|hostKey|sessionStorage/);
  await click(page, 'forget');
  await click(page, 'erase');
  await expect(page.locator('#xp')).toContainText('0 XP');
  const restore = data => page.locator('#restoreProgress').setInputFiles({ name: 'backup.json', mimeType: 'application/json', buffer: data });
  await restore(Buffer.from('{"format":"engg1001-progress-2","work":{"host":"key"}}'));
  await expect(page.locator('#backupNote')).toContainText('valid');
  await restore(buffer);
  await click(page, 'applyRestore');
  await page.click('[data-view=mission]');
  await page.click('#activityMenu > summary');
  await page.click('#progressMap');
  await expect(page.locator('#expeditionCount')).toContainText('14 / 14');
  await page.reload();
  await expect(page.locator('#xp')).toContainText('560 XP');
  expect(errors).toEqual([]);
});

test('narrow screens, keyboard navigation and separate printable keys', async ({ page }) => {
  test.setTimeout(65000);
  await page.setViewportSize({ width: 320, height: 677 });
  await page.goto('./?learn=play&week=4');
  await page.locator('#runLab').waitFor();
  await page.locator('#viewer').evaluate(el => el.scrollIntoView());
  await shot(page, 'phone');
  for (const mode of ['play', 'guide', 'quiz', 'tests', 'revise', 'bank']) {
    await page.locator('#studyMode').selectOption(mode);
    expect(await page.locator('#study').evaluate(el => el.scrollWidth <= el.clientWidth + 1), mode).toBeTruthy();
  }
  await page.locator('#bankPaper').selectOption('4');
  for (const [button, answer] of [['printQuestions', false], ['printKey', true]]) {
    const pending = page.context().waitForEvent('page');
    await page.locator('#' + button).press('Enter');
    const tab = await pending;
    await expect(tab.locator('article > section')).toHaveCount(14);
    const text = await tab.locator('body').innerText();
    expect(text.includes('def cost(packs):')).toBe(answer);
    expect(text.includes('One possible answer')).toBe(answer);
    expect((await tab.pdf()).length).toBeGreaterThan(4000);
    await tab.close();
  }
});
