import { moreAction } from './course-navigation.js';
import { test, expect } from '@playwright/test';
import { puzzles, questions } from '../src/challenges.js';

const click = (p, id) => p.locator('#' + id).click();
const shot = (page, name) => process.env.ARCADE_SHOTS && page.screenshot({ path: process.env.ARCADE_SHOTS + '/' + name + '.png' });

test('Scramble accepts real Python in all 14 weeks, preserves drafts and unlocks garage parts once', async ({ page }) => {
  test.setTimeout(180000);
  await page.goto('./?arcade=scramble');
  const pieces = page.locator('#pieces button');
  const order = () => page.locator('#pieces code').allTextContents();
  await expect(pieces).toHaveCount(4);
  const original = await order();
  await pieces.first().press('ArrowDown');
  expect((await order())[1]).toBe(original[0]);
  await pieces.nth(1).dragTo(pieces.nth(3));
  expect((await order())[3]).toBe(original[0]);
  await click(page, 'pieceHint');
  await expect(page.locator('#puzzleResult')).not.toBeEmpty();
  await shot(page, 'scramble');
  for (const p of puzzles) {
    await page.locator('#puzzleWeek').selectOption(String(p.week));
    const mixed = await order();
    expect(mixed).not.toEqual(p.lines);
    if (p.week === 1) {
      await click(page, 'checkPieces');
      await expect(page.locator('#puzzleResult')).toContainText('Use Hint', { timeout: 95000 });
    }
    for (const [i, line] of p.lines.entries()) {
      const at = (await order()).indexOf(line);
      if (at === i) continue;
      await pieces.nth(at).click();
      await pieces.nth(i).click();
    }
    expect(await order()).toEqual(p.lines);
    await click(page, 'checkPieces');
    await expect(page.locator('#puzzleResult')).toContainText('+20 XP', { timeout: 65000 });
    if (p.week === 1) {
      await click(page, 'checkPieces');
      await expect(page.locator('#puzzleResult')).toContainText('Solved again');
      await expect(page.locator('#xp')).toContainText('20 XP');
    }
  }
  await expect(page.locator('#xp')).toContainText('280 XP');
  await click(page, 'playGarage');
  await page.locator('#gear3').selectOption({ index: 2 });
  await expect(page.locator('#equip')).toBeDisabled();
  await page.locator('#gear3').selectOption({ index: 1 });
  await page.locator('#gear0').selectOption({ index: 2 });
  await page.locator('#gear1').selectOption({ index: 2 });
  await page.locator('#gear2').selectOption({ index: 1 });
  await click(page, 'testDrive');
  await click(page, 'equip');
  await expect(page.locator('#garageMessage')).toContainText('Equipped');
  await expect(page.locator('#achievements')).toContainText('★ Order restored');
  await shot(page, 'garage');
  await page.goto('./?arcade=garage');
  await expect(page.locator('#gear1')).toHaveValue('Deep space dish · Ready');
  await expect(page.locator('#xp')).toContainText('280 XP');
  await page.locator('[data-view="mission"]').click();
  await page.click('#startLesson');
  if (await page.locator('#goCode').isVisible()) await page.click('#goCode');
  await expect(page.locator('#editor')).toContainText('4 + 3');
  if (await page.locator('#controls').isHidden()) await moreAction(page, '#showTools');
  await page.locator('#remember').locator('xpath=ancestor::details').locator('summary').click();
  await click(page, 'forget');
  await click(page, 'erase');
  await expect(page.locator('#xp')).toContainText('0 XP');
  await page.goto('./?arcade=garage');
  await expect(page.locator('#gear1')).toHaveValue('Locator · Ready');
});

test('exam locks execution, submits privately and tests written functions only on request', async ({ page }) => {
  test.setTimeout(150000);
  const workers = [];
  page.on('worker', worker => workers.push(worker.url()));
  await page.goto('./?arcade=exam');
  await page.locator('#paperSelect').selectOption('4');
  await click(page, 'startExam');
  await expect(page.locator('#controls')).toHaveAttribute('inert', '');
  await expect(page.locator('#examItems')).not.toContainText('Worked answer');
  for (const [i, q] of questions.entries()) await page.locator('#response' + (i + 1)).fill(q.answer);
  await click(page, 'handIn');
  await expect(page.locator('#examSummary')).toContainText('8 / 8 correct');
  await expect(page.locator('#examSummary')).toContainText('6 unchecked');
  await expect(page.locator('#response1')).toHaveAttribute('readonly', '');
  expect(workers.filter(s => s.includes('kernel.worker'))).toEqual([]);
  for (const btn of await page.locator('#examItems button').all()) {
    await btn.click();
    await expect(btn.locator('..')).toContainText('All function checks passed', { timeout: 95000 });
  }
  await expect(page.locator('#examSummary')).toContainText('6 / 6 passed');
  await click(page, 'anotherPaper');
  await expect(page.locator('#examItems')).toBeEmpty();
  await click(page, 'playGarage');
  await expect(page.locator('#achievements')).toContainText('★ Paper pilot');
});

test('timed paper freezes when the clock expires and phone layouts fit', async ({ page }) => {
  await page.clock.install();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('./?arcade=exam');
  await page.locator('#examMinutes').selectOption('5');
  if (await page.locator('#controls').isHidden()) await moreAction(page, '#showTools');
  await click(page, 'startExam');
  await expect(page.locator('#examClock')).toBeVisible();
  await expect(page.locator('#showTools')).toBeHidden();
  await expect(page.locator('#examClock')).toHaveText(/^(5:00|4:59) left$/);
  await expect(page.locator('#controls')).toBeHidden();
  await expect(page.locator('#courseMenu > summary')).toBeHidden();
  await page.clock.fastForward(62000);
  await expect(page.locator('#examClock')).toHaveText(/^3:5\d left$/);
  await page.locator('#response1').fill('my answer');
  await shot(page, 'exam-phone');
  await page.clock.fastForward(301000);
  await expect(page.locator('#examClock')).toContainText('Time is up');
  await expect(page.locator('#courseMenu > summary')).toBeVisible();
  await expect(page.locator('#controls')).toBeVisible();
  await expect(page.locator('#response1')).toHaveValue('my answer');
  await expect(page.locator('#response1')).not.toBeEditable();
  await expect(page.locator('#controls')).not.toHaveAttribute('inert', '');
  await expect(page.locator('#examItems')).toContainText('Worked answer');
  for (const tab of ['playScramble', 'playGarage', 'playExam']) {
    await click(page, tab);
    expect(await page.locator('#arcade').evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBeTruthy();
    await shot(page, 'phone-' + tab);
  }
});

test('an unfinished paper resumes after reload with its deadline, supports cancellation and clears on hand-in', async ({ page }) => {
  await page.goto('./?arcade=exam');
  await page.locator('#paperSelect').selectOption('1');
  await click(page, 'startExam');
  await page.locator('#response5').fill('8 7');
  const deadline = () => page.evaluate(() => JSON.parse(sessionStorage.getItem('engg1001:paper:v1'))?.deadline);
  const due = await deadline();
  expect(due).toBeGreaterThan(0);
  page.on('dialog', d => d.accept());
  await page.reload();
  await expect(page.locator('#paperRecovery')).toContainText('Recovered');
  await expect(page.locator('#examClock')).toBeVisible();
  await expect(page.locator('#courseMenu > summary')).toBeHidden();
  await expect(page.locator('#response5')).toHaveValue('8 7');
  expect(await deadline()).toBe(due);
  await click(page, 'handIn');
  await click(page, 'keepWriting');
  await expect(page.locator('#response6')).toBeEditable();
  await expect(page.locator('#examItems')).not.toContainText('Worked answer');
  await click(page, 'handIn');
  await click(page, 'submitNow');
  await expect(page.locator('#examItems')).toContainText('Worked answer');
  expect(await deadline()).toBeUndefined();
  await click(page, 'anotherPaper');
  if (await page.locator('#controls').isHidden()) await moreAction(page, '#showTools');
  await page.locator('#remember').locator('xpath=ancestor::details').locator('summary').click();
  await page.locator('#remember').uncheck();
  await click(page, 'startExam');
  await page.locator('#response5').fill('8 7');
  expect(await deadline()).toBeUndefined();
  await click(page, 'examEnd');
  await click(page, 'submitNow');
});
