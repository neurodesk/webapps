import { test, expect } from '@playwright/test';
import { progressKey } from '../src/save-keys.js';

test('Living 15 · recurring mistakes, keyboard prediction and a guided trace on a phone', async ({
  page: p,
}) => {
  test.setTimeout(125000);
  await p.setViewportSize({ width: 320, height: 740 });
  await p.addInitScript(
    (k) => localStorage.setItem(k, JSON.stringify({ 'log-5': { issue3: 4 }, 'log-6': { issue3: 2 } })),
    progressKey,
  );
  // A bookmarked practice session still works after removal of the question box.
  await p.goto('./?today=mentor&week=8');
  await expect(p.locator('#todayMode')).toHaveValue('practice');
  await expect(p.locator('#todayWeek')).toHaveValue('8');
  await expect(p).toHaveURL(/today=practice&week=8/);
  await expect(p.locator('#askLocal, #pipTry, #askPip')).toHaveCount(0);
  await p.locator('#trainPattern5').press('Enter');
  const lesson = p.locator('#patternGuess').locator('..');
  await expect(lesson).toContainText('readings = [2,');
  const last = (await lesson.locator('pre').first().innerText()).match(/, (\d+)\]/)[1];
  await p.fill('#patternGuess', last);
  await p.press('#patternGuess', 'Enter');
  await expect(p.locator('#patternFeedback')).toContainText('guided practice');
  await p.click('#showPattern');
  await p.locator('#pipForward').click({ timeout: 100000 });
  await p.click('#pipEnd');
  await expect(lesson).toContainText('Printed so far');
  const data = await p.evaluate((k) => JSON.parse(localStorage.getItem(k)), progressKey);
  expect(data['log-5'].retry3).toBe(4);
  expect(data['cadet-5']?.evidence).toBeUndefined();
  expect(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 2)).toBe(true);
});
test('Living 15 · reading, writing, expiry, a restored rubric and a separate semester record', async ({
  page: p,
}) => {
  const key = 'engg1001:mock:1';
  await p.goto('./?today=mock&week=8');
  await p.click('#startHandwriting');
  await expect(p.locator('#mockSubmit')).toBeDisabled();
  const draft = await p.evaluate((k) => JSON.parse(sessionStorage.getItem(k)), key);
  const w = draft.items[0].w;
  expect(draft.items).toHaveLength(6);
  await expect(p.locator('#saveMarks')).toHaveCount(0);
  const restore = async (left) => {
    await p.evaluate(
      ([k, left]) => {
        const d = JSON.parse(sessionStorage.getItem(k));
        d.end = Date.now() + left;
        sessionStorage.setItem(k, JSON.stringify(d));
      },
      [key, left],
    );
    await p.reload();
  };
  await restore(180000);
  await expect(p.locator('#mockSubmit')).toBeEnabled();
  await expect(p.locator('#saveMarks')).toHaveCount(0);
  await restore(-2000);
  await p.selectOption('#paperTrace' + w, 'correct');
  await p
    .locator('[id^="selfMark' + w + '-"]')
    .first()
    .check();
  await expect(p.locator('#sectionMark' + w)).toContainText('2 / 4');
  await p.reload();
  await expect(p.locator('#sectionMark' + w)).toContainText('2 / 4');
  await p.click('#saveMarks');
  await p.click('#afterWriting');
  await p.getByText('Semester record · independent', { exact: false }).first().click();
  await expect(p.getByText(/Paper · .*2\/4 · no cues/).first()).toBeVisible();
  const data = await p.evaluate((k) => JSON.parse(localStorage.getItem(k)), progressKey);
  expect(data['lens-' + w].papers[0].slice(1)).toEqual([2, 0]);
  expect(data['cadet-' + w]?.evidence).toBeUndefined();
  expect(await p.evaluate((k) => sessionStorage.getItem(k), key)).toBeNull();
});

test('Living 15 · presenter advances classic rounds after each double-tap guard without another vote', async ({
  page: p,
}) => {
  test.skip(process.env.CODE_ROVER_STAGED !== '1', 'Requires the staged Worker');
  await p.goto('./?live=1');
  await p.click('#createRoom');
  try {
    await p.check('#pairMode');
    await p.click('#deskLabel');
    await p.click('#roundControl');
    const button = p.locator('#presentNext');
    for (const label of [
      'Start pair discussion',
      'Open second vote',
      'Reveal both votes and start coding',
      'Finish round',
    ]) {
      await expect(button).toHaveText(label);
      await expect(button).toBeEnabled();
      await button.click();
    }
    await expect(p.locator('#roundLabel')).toHaveText('Round results');
  } finally {
    p.once('dialog', (d) => d.accept());
    await p.evaluate(() => document.querySelector('#endClass')?.click()).catch(() => {});
  }
});
