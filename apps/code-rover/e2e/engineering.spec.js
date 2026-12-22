import { lecturerTools } from './course-navigation.js';
import { crossingTask } from '../src/crossing.js';
import { test, expect } from '@playwright/test';
import { previousProgress, progressKey, semesterKey } from '../src/save-keys.js';

test('a returning student schedules a mistake, checks paper code and locates a wrong prediction', async ({
  page: p,
}) => {
  test.setTimeout(145000);
  const old = JSON.stringify({ 'log-8': { issue7: 2 }, 'week-1': { solved: true } });
  await p.setViewportSize({ width: 320, height: 840 });
  await p.emulateMedia({ reducedMotion: 'reduce' });
  await p.goto('./?week=8&today=proof');
  await p.evaluate(
    ([previous, current, old]) => {
      localStorage.setItem(previous, old);
      localStorage.removeItem(current);
    },
    [previousProgress, progressKey, old]
  );
  await p.reload();
  await p.click('#reviewCards > summary');
  await expect(p.locator('#reviewCards')).toContainText('2 matching mistakes');
  await p.fill('#flashPrediction', '-999');
  await p.press('#flashPrediction', 'Enter');
  await expect(p.locator('#flashFeedback')).toContainText('Next review in 1 day');
  await expect(p.locator('#reviewCards')).toBeInViewport();
  expect(await p.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(321);
  await p.reload();
  await p.click('#reviewCards > summary');
  await expect(p.locator('#reviewCards')).toContainText('0 due');
  expect(await p.evaluate((k) => localStorage.getItem(k), previousProgress)).toBe(old);
  await p.goto('./?week=1&today=crossing');
  await p.locator('summary').filter({ hasText: 'test your transcription' }).click();
  await p.fill('#handCopy', 'result = 4 + 4*x');
  await p.click('#handTest');
  await expect(p.locator('#checkHandwriting')).toContainText('Matches the example', { timeout: 90000 });
  await p.goto('./?week=3');
  await p.click('#editor .cm-content');
  await p.keyboard.press('ControlOrMeta+a');
  await p.keyboard.insertText('x = 4\ndef boost(x):\n    x = x + 2\n    return x\nprint(boost(x))');
  await p.click('#codeTools > summary');
  await p.click('#visualise');
  await p.locator('#traceTutor > summary').click({ timeout: 90000 });
  await p.fill('#predictTrace', '3');
  await p.click('#verifyTrace');
  await expect(p.locator('#predictResult')).toContainText('x starts at 4');
  await p.click('#nextPrediction');
  await p.fill('#predictTrace', '4');
  await p.click('#verifyTrace');
  await expect(p.locator('#predictResult')).toContainText('x changes from 4 to 6');
  await p.click('#locateTrace');
  await expect(p.locator('#trace canvas[role="img"]').first()).toHaveAttribute('aria-label', /boost/);
});

test('array transcriptions can rely on the NumPy import printed on the paper', async ({ page: p }) => {
  test.setTimeout(200000);
  for (const week of [8, 9]) {
    await p.goto('./?today=crossing&week=' + week);
    await p.locator('summary').filter({ hasText: 'test your transcription' }).click();
    const code = crossingTask(week).solution.replace(/^import numpy as np\n/, '');
    expect(code).not.toContain('import ');
    await p.fill('#handCopy', code);
    await p.click('#handTest');
    await expect(p.locator('#checkHandwriting')).toContainText('Matches the example', { timeout: 90000 });
  }
});

test('present an edited deck, collect a private ballot and send a Python example only on launch', async ({
  page: p,
  browser,
}) => {
  test.setTimeout(105000);
  const issues = [];
  p.on('pageerror', (e) => issues.push(e.message));
  await p.goto('./?week=8');
  await lecturerTools(p);
  await p.click('#teachPrepare');
  await p.selectOption('#lectureWeek', '8');
  const steps = ['brief', 'opinion', 'demo', 'cascade'];
  for (const [i, id] of steps.entries()) await p.selectOption('#step' + i, id);
  await p.fill('#deckText0-0', 'A pump goes offline. What happens first?');
  await p.fill('#deckText1-0', 'Which service needs backup power?');
  await p.fill('#deckText1-1', 'Cooling');
  const demo = p.locator('#deckText2-0');
  if (!(await demo.isVisible())) await demo.locator('..').locator('summary').click();
  await demo.fill('print(793142)');
  expect(await p.evaluate((k) => JSON.parse(localStorage.getItem(k)).plans[8].pages[2], semesterKey)).toBe(
    'print(793142)'
  );
  await p.locator('summary').filter({ hasText: 'Interactive presentation builder' }).click();
  await p.click('#previewDeck');
  const projected = p.context().waitForEvent('page');
  await p.click('#playDeck');
  const display = await projected;
  const student = await browser.newPage({ serviceWorkers: 'block' });
  try {
    await expect(display.locator('body')).toContainText('A pump goes offline', { timeout: 20000 });
    const code = (await p.locator('#classCode').innerText()).split(' ')[1];
    await student.goto(new URL('?room=' + code, p.url()).href);
    await student.click('#joinRoom');
    await expect(student.locator('#currentSlide')).toContainText('A pump goes offline');
    await expect(display.locator('body')).not.toContainText('793142');
    await p.click('#advancePlan');
    await student.click('#pollAnswer0');
    await expect(student.locator('#currentSlide')).toContainText('Vote recorded · A');
    await student.click('#pollAnswer1');
    await expect(student.locator('#currentSlide')).toContainText('Vote recorded · B');
    await expect(display.locator('body')).toContainText('Cooling');
    await expect(display.locator('body')).not.toContainText('votes');
    await p.click('#revealPoll');
    await expect(display.locator('body')).toContainText('Poll closed · 1 vote');
    await expect(display.locator('progress').nth(1)).toHaveAttribute('value', '1');
    await expect(student.locator('#currentSlide')).toContainText('Your vote');
    await p.click('#advancePlan');
    await expect(display.locator('body')).toContainText('793142');
    await expect(student.locator('#codeAlong')).toBeHidden();
    await student.click('#forkDemo');
    await expect(student.locator('#codeAlong')).toHaveValue('print(793142)');
    expect(issues).toEqual([]);
  } finally {
    p.on('dialog', (dialog) => dialog.accept());
    await p.evaluate(() => document.getElementById('endClass')?.click()).catch(() => {});
    await student.close();
    await display.close();
  }
});
