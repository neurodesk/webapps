import { test, expect } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { semesterKey } from '../src/save-keys.js';
import { welcome } from '../src/welcome.js';

const saved = page => page.evaluate(key => localStorage.getItem(key), semesterKey);
async function download(page, selector) {
  const [file] = await Promise.all([page.waitForEvent('download'), page.click(selector)]);
  return readFile(await file.path(), 'utf8');
}

test('Lecture 0 · choose the introduction, preview it and take the student materials without changing a week', async ({ page }) => {
  const rooms = [];
  page.on('request', r => { if (r.url().endsWith('/api/class')) rooms.push(r.method()); });
  await page.goto('./?teach=present&week=8');
  const week = page.locator('#lectureWeek');
  await expect(week).toHaveValue('8');
  const before = await saved(page);
  await week.selectOption('0');
  await expect(page).toHaveURL(/week=0/);
  await expect(page.locator('#presentWelcome')).toContainText('50 min');
  await expect(page.locator('#lectureSource')).toHaveCount(0);
  await page.click('#lecturePreview > summary');
  const preview = page.locator('#teachPreview');
  await expect(preview).toContainText(welcome[0].title);
  await page.click('#teachStep5');
  await expect(preview).toContainText('print(speed_m_s * minutes)');
  await expect(preview.locator('button[id^="pollAnswer"]')).toHaveCount(0);
  await page.click('#teachNext');
  await expect(preview).toContainText('360 m');
  await page.click('#teachOptions > summary');
  await page.click('#teachPrepare');
  await page.getByText('Lecture 0 materials', { exact: true }).click();
  const guide = await download(page, '#introGuide');
  expect(guide).toContain('47–50 min');
  expect(guide).toContain(welcome[5].cue);
  const paper = await download(page, '#introPaper');
  expect(paper).not.toContain('360');
  expect(paper).not.toContain(welcome[5].cue);
  await page.click('#teachReview');
  await expect(page.locator('#tutor')).toContainText('No survey results');
  await page.click('#teachRehearse');
  await page.click('#simulateLecture');
  await expect(page.locator('#teachPreview')).toContainText('Simulation only');
  await week.selectOption('8');
  await expect(page.locator('#teachPreview')).toContainText('1 of 5');
  expect(await saved(page)).toBe(before);
  expect(rooms).toEqual([]);
  await page.goto('./?today=home&week=1');
  await page.getByText('Lesson materials', { exact: true }).click();
  await page.locator('summary').filter({ hasText: 'Lecture 0 · Programming in the age of AI' }).click();
  const book = JSON.parse(await download(page, '#welcomeBook'));
  const code = book.cells.filter(c => c.cell_type === 'code');
  expect(code).toHaveLength(4);
  expect(code[0].source).toBe(welcome[4].code);
  expect(code.every(c => c.execution_count === null && !c.outputs.length)).toBe(true);
  expect(JSON.stringify(book)).not.toContain('360');
  expect(await download(page, '#welcomePaper')).toBe(paper);
});

test('Lecture 0 · the private desk closes a poll once and a paused welcome never covers Week 1', async ({ page, browser }) => {
  test.skip(process.env.CODE_ROVER_STAGED !== '1', 'Requires the course Worker');
  test.setTimeout(60000);
  const student = await browser.newPage({ serviceWorkers: 'block' });
  let closes = 0;
  page.on('websocket', ws => ws.on('framesent', ({ payload }) => {
    if (typeof payload === 'string' && payload.includes('"showTotals"')) closes++;
  }));
  try {
    await page.goto('./?teach=&week=0');
    await expect(page.locator('#lectureWeek')).toHaveValue('0');
    const before = await saved(page);
    await page.check('#presentHere');
    await page.click('#presentWelcome');
    await expect(page.frameLocator('iframe[title="Lecture slides"]').locator('[data-welcome]')).toBeVisible({ timeout: 16000 });
    await page.click('#leaveSlides');
    const room = (await page.textContent('#classCode')).split(' ')[1];
    await student.goto(new URL('?room=' + room, page.url()).href);
    await student.click('#joinRoom');
    await expect(student.locator('#currentSlide')).toContainText(welcome[0].title);
    await page.click('#advancePlan');
    await expect(page.locator('#revealPoll')).toBeVisible();
    await page.evaluate(() => {
      document.getElementById('advancePlan').click();
      document.getElementById('revealPoll').click();
    });
    await expect(page.locator('#currentSlide')).toContainText('Results hidden');
    expect(closes).toBe(1);
    await page.click('#pauseLive');
    await expect(page.locator('#pauseLive')).toHaveText('Resume class');
    await page.evaluate(() => document.getElementById('endClass').click());
    await expect(page.locator('#classForms')).toBeVisible();
    expect(await saved(page)).toBe(before);
  } finally {
    await page.evaluate(() => document.getElementById('endClass')?.click()).catch(() => {});
    await student.close();
  }
});

test('Lecture 0 · a mobile lecturer and three learners close optional surveys, recover and finish the welcome', async ({ browser }) => {
  test.skip(process.env.CODE_ROVER_STAGED !== '1', 'Requires the course Worker');
  test.setTimeout(115000);
  const host = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, serviceWorkers: 'block' });
  const students = await Promise.all([0, 1, 2].map(() => browser.newPage({ serviceWorkers: 'block' })));
  const errors = [];
  for (const p of [host, ...students]) p.on('pageerror', e => errors.push(e.message));
  const display = host.frameLocator('iframe[title="Lecture slides"]');
  const next = display.locator('#slideNext');
  const card = display.locator('[data-welcome]');
  const learner = students[0].locator('#currentSlide');
  try {
    await host.goto('./?teach=rehearse&week=0');
    await expect(host.locator('#lectureWeek')).toHaveValue('0');
    const before = await saved(host);
    await host.tap('#rehearseLecture');
    await expect(card).toHaveAttribute('data-welcome', '0', { timeout: 16000 });
    const room = (await host.textContent('#classCode')).split(' ')[1];
    await Promise.all(students.map(async p => {
      await p.goto(new URL('?room=' + room, host.url()).href);
      await p.uncheck('#lowData');
      await p.click('#joinRoom');
      await expect(p.locator('#currentSlide')).toContainText(welcome[0].title);
      await expect(p.locator('#pythonReady')).toContainText('without loading Python');
    }));
    await expect(display.locator('#desk, #introGuide, #liveIntroGuide')).toHaveCount(0);
    await expect(students[0].locator('#slideNext, #revealPoll')).toHaveCount(0);
    for (const [i, s] of welcome.entries()) {
      await expect(card).toHaveAttribute('data-welcome', String(i));
      await expect(learner).toContainText(s.title);
      await expect(card).not.toContainText(s.cue);
      await expect(learner).not.toContainText(s.cue);
      expect(await card.evaluate(c => c.scrollWidth <= c.clientWidth + 1)).toBe(true);
      if (i === 4) {
        await display.locator('#slidePrevious').tap();
        await expect(card).toHaveAttribute('data-welcome', '3');
        await expect(display.locator('#slidePrevious')).toBeDisabled();
        await next.tap();
        await expect(card).toHaveAttribute('data-welcome', '4');
      }
      if (s.poll) {
        await expect(next).toHaveText('Close poll →');
        const voters = i === 1 ? 2 : i === 8 ? 0 : 3;
        await Promise.all(students.slice(0, voters).map(async (p, j) => {
          await p.click(j === 2 ? '#pollAnswer1' : '#pollAnswer0');
          await expect(p.locator('#currentSlide')).toContainText('Vote received');
        }));
        if (i === 2) {
          await host.reload();
          await expect(next).toHaveText('Close poll →', { timeout: 16000 });
          await students[0].reload();
          await expect(learner).toContainText('Vote received');
          await expect(learner.locator('#pollAnswer0')).toHaveCount(0);
        }
        await expect(card.locator('progress')).toHaveCount(0);
        await expect(learner.locator('progress')).toHaveCount(0);
        await next.tap();
        for (const view of [card, learner]) {
          await expect(view).toContainText(voters < 3 ? 'Results hidden' : '2 / 3 · 67%');
          await expect(view.locator('progress')).toHaveCount(voters < 3 ? 0 : 3);
          await expect(view.locator('#pollAnswer0')).toHaveCount(0);
        }
        await expect(display.locator('#slidePrevious')).toBeDisabled();
      }
      if (i < welcome.length - 1) await next.tap();
    }
    await expect(next).toBeDisabled();
    await host.click('#leaveSlides');
    await expect(host.locator('#lessonPulse')).toContainText(welcome.at(-1).cue);
    await host.evaluate(() => document.getElementById('endClass').click());
    await expect(host.locator('#classForms')).toBeVisible();
    expect(await saved(host)).toBe(before);
    expect(errors).toEqual([]);
  } finally {
    await host.evaluate(() => document.getElementById('endClass')?.click()).catch(() => {});
    await Promise.all([host, ...students].map(p => p.close()));
  }
});
