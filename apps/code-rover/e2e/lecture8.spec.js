import { lecturerTools, moreAction } from './course-navigation.js';
import { test, expect } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { progressKey } from '../src/save-keys.js';
import { paperStage } from '../src/campus-learning.js';

test('a narrow keyboard journey through the campus and one recommended step', async ({ page: p }) => {
  const errors = [];
  p.on('pageerror', (e) => errors.push(e.message));
  await p.setViewportSize({ width: 320, height: 720 });
  await p.emulateMedia({ reducedMotion: 'reduce' });
  await p.goto('./?today=home&week=8');
  await moreAction(p, '[data-view=arcade]');
  await p.click('#exploreCampus');
  await p.getByText('Explore on foot or drive a rover', { exact: true }).click();
  await p.locator('#walkRight').focus();
  await p.keyboard.press('ArrowRight');
  await expect(p.locator('#campusLocation')).toContainText('0.5');
  await p.click('#rideRover');
  await expect(p.locator('#campusLocation')).toContainText('Driving');
  await p.selectOption('#campusPaint', '2');
  await p.selectOption('#campusHelmet', '1');
  await p.selectOption('#campusSuit', '3');
  expect(await p.evaluate((k) => JSON.parse(localStorage.getItem(k)).avatar, progressKey)).toBe(39);
  expect(await p.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(321);
  await p.click('#dayHome');
  await expect(p.locator('#startLesson')).toHaveText('Start Week 8');
  await p.reload();
  await expect(p.locator('#startLesson')).toHaveText('Start Week 8');
  await p.press('#startLesson','Enter');
  await p.locator('#choices button').nth(1).press('Enter');
  await expect(p.locator('#week')).toHaveValue('week-8');
  await p.click('[data-view=mission]');
  await expect(p.locator('#startLesson')).toBeVisible();
  await p.click('#activityMenu > summary');
  await expect(p.locator('#todayMode')).toBeVisible();
  expect(errors).toEqual([]);
});

test('paper comparison stays in memory and tests the typed Week 8 transcription', async ({ page: p }) => {
  test.setTimeout(110000);
  await p.goto('./?today=papers&week=8');
  const file = p.locator('#paperPhoto');
  await expect(file).toHaveAttribute('capture', 'environment');
  const stored = p.locator('#storedPhoto');
  await expect(stored).not.toHaveAttribute('capture', /.*/);
  const sample = await p.locator('#inkCopy').screenshot();
  await stored.setInputFiles({ name: 'handwritten-canary.png', mimeType: 'image/png', buffer: sample });
  await expect(p.locator('#paperPhotoStatus')).toContainText('Photo ready');
  await p.click('#clearPhoto');
  await file.setInputFiles({ name: 'handwritten-canary.png', mimeType: 'image/png', buffer: sample });
  await expect(p.locator('#paperPhotoStatus')).toContainText('Photo ready');
  const figure = p.getByRole('img', { name: /My handwritten working/ });
  const width = await figure.getAttribute('width');
  await p.click('#rotatePhoto');
  await expect(figure).toHaveAttribute('height', width);
  await p.fill('#inkCopy', paperStage(8, 0).other);
  await p.click('#sealInk');
  await expect(figure).toBeVisible();
  await p.click('#inkExecute');
  await expect(p.locator('#inkOutcome')).toContainText('Example passed', { timeout: 93000 });
  await expect(p.locator('#launchPanel')).toContainText('Syntax · Python accepted');
  await expect(p.locator('#launchPanel')).toContainText('Correctness · the reference example passed');
  await p.click('#lessInk');
  await expect(figure).toHaveCount(0);
  expect(await p.evaluate(() => JSON.stringify(localStorage) + JSON.stringify(sessionStorage))).not.toMatch(
    /handwritten-canary|data:image\/png/,
  );
  await p.setViewportSize({ width: 320, height: 720 });
  expect(await p.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(321);
});

test('the Week 8 paper fallback separates student questions from the lecturer key', async ({ page: p }) => {
  await p.goto('./?week=8');
  await lecturerTools(p);
  await p.click('#teachPrepare');
  await p.click('#teachTemplates > summary');
  await p.selectOption('#lectureWeek', '8');
  await p.getByText('Week 8 · Human NumPy pilot for 20–30 students', { exact: true }).click();
  for (const id of ['pilotStudent', 'pilotGuide']) {
    const opened = p.context().waitForEvent('page');
    await p.click('#' + id);
    const sheet = await opened;
    const body = sheet.locator('article');
    if (id === 'pilotStudent') {
      await expect(body).toContainText('a[:, 1].tolist()');
      await expect(body).not.toContainText('[8, 5, 7]');
      await expect(body).not.toContainText('[4, 9, 6]');
    } else {
      await expect(body).toContainText('[8, 5, 7]');
      await expect(body).toContainText('[4, 9, 6]');
    }
    await sheet.close();
  }
});

test('Week 9 Friday plots render in local demos, forks and lecture notes only', async ({
  page: p,
  browser,
}) => {
  test.setTimeout(190000);
  await p.goto('./?week=9');
  await lecturerTools(p);
  await p.click('#teachPrepare');
  await p.click('#teachTemplates > summary');
  await p.selectOption('#lectureWeek', '9');
  await p.selectOption('#sessionStream', '1');
  const pending = p.context().waitForEvent('page');
  await p.click('#startSession');
  const display = await pending;
  const student = await browser.newPage({ serviceWorkers: 'block' });
  try {
    await expect(p.locator('#classCode')).toContainText('Room ', { timeout: 18000 });
    const code = (await p.locator('#classCode').innerText()).split(' ')[1];
    await student.goto(new URL('?room=' + code, p.url()).href);
    await student.click('#joinRoom');
    await expect(student.locator('#currentSlide')).toContainText('Friday lecture');
    await p.click('#advancePlan');
    await expect(display.locator('body')).toContainText('plt.plot');
    await student.click('#forkDemo');
    await Promise.all([p.click('#runDemo'), student.click('#runFork')]);
    const verify = async (target) => {
      await expect(target).toContainText('Distance: [0, 1, 4, 9]', { timeout: 75000 });
      const plot = target.locator('img.rover-plot');
      await expect(plot).toBeVisible();
      await expect.poll(() => plot.evaluate((el) => el.naturalWidth)).toBeGreaterThan(100);
    };
    await Promise.all([verify(p.locator('#campaignFeedback')), verify(student.locator('#campaignFeedback'))]);
    await expect(display.locator('img.rover-plot')).toHaveCount(0);
    await student.click('[data-view=mission]');
    await student.click('#activityMenu > summary');
    await student.selectOption('#todayMode', 'notes');
    const example = student.locator('#launchPanel summary').filter({ hasText: 'Python example' });
    await example.click();
    await student.click('#clipRun1');
    await verify(example.locator('..'));
    await student.fill('#clipCode1', 'print(42)');
    await expect(example.locator('..').locator('img.rover-plot')).toHaveCount(0);
  } finally {
    p.on('dialog', (d) => d.accept());
    await p.evaluate(() => document.getElementById('endClass')?.click()).catch(() => {});
    await display.close();
    await student.close();
  }
});

test('Friday launch, projected demo and downloadable learner notebook', async ({ page: p, browser }) => {
  test.setTimeout(95000);
  await p.goto('./?week=8');
  await lecturerTools(p);
  await p.click('#teachPrepare');
  await p.click('#teachTemplates > summary');
  await p.selectOption('#lectureWeek', '5');
  await p.selectOption('#sessionStream', '1');
  await expect(p.locator('#startSession')).toHaveCount(0);
  await p.selectOption('#lectureWeek', '8');
  await p.selectOption('#sessionStream', '1');
  const pending = p.context().waitForEvent('page');
  await p.click('#startSession');
  const display = await pending;
  const student = await browser.newPage({ serviceWorkers: 'block' });
  try {
    await expect(display.locator('body')).toContainText('Friday lecture · Engineering data', {
      timeout: 22000,
    });
    const code = (await p.locator('#classCode').innerText()).split(' ')[1];
    await student.goto(new URL('?room=' + code, p.url()).href);
    await student.click('#joinRoom');
    await expect(student.locator('#currentSlide')).toContainText('Friday lecture');
    await p.click('#advancePlan');
    await expect(display.locator('body')).toContainText('volts');
    await expect(student.locator('#forkDemo')).toBeVisible();
    await student.click('[data-view=mission]');
    await student.click('#activityMenu > summary');
    await student.selectOption('#todayMode', 'notes');
    await student.locator('#launchPanel summary').filter({ hasText: 'Python example' }).click();
    await p.check('#syncDemo');
    await p.fill('#codeAlong', 'print(1357)');
    await expect(student.locator('#clipCode1')).toHaveValue('print(1357)', { timeout: 12000 });
    await student.fill('#clipNote1', 'PRIVATE_NOTE');
    await student.fill('#clipCode1', 'print(9876)');
    await p.fill('#codeAlong', 'print(2468)');
    await expect(student.locator('#launchPanel')).toContainText('print(2468)', { timeout: 12000 });
    await expect(student.locator('#clipCode1')).toHaveValue('print(9876)');
    await expect(student.locator('#clipNote1')).toHaveValue('PRIVATE_NOTE');
    const wait = student.waitForEvent('download');
    await student.click('#saveClips');
    const book = JSON.parse(await readFile(await (await wait).path(), 'utf8'));
    expect(book.cells.filter((c) => c.cell_type === 'code')).toHaveLength(1);
    expect(book.cells.at(-1).source[0]).toBe('print(9876)');
    expect(book.cells.at(-1).execution_count).toBe(null);
    expect(JSON.stringify(book)).toContain('PRIVATE_NOTE');
    await expect(display.locator('body')).not.toContainText('PRIVATE_NOTE');
    await expect(display.locator('body')).not.toContainText('9876');
  } finally {
    p.on('dialog', (d) => d.accept());
    await p.evaluate(() => document.getElementById('endClass')?.click()).catch(() => {});
    await display.close();
    await student.close();
  }
});
