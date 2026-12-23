import { readSlides } from './course-navigation.js';
import { test, expect } from '@playwright/test';
import { semesterKey } from '../src/save-keys.js';
import { welcome } from '../src/welcome.js';

const saved = page => page.evaluate(key => localStorage.getItem(key), semesterKey);
test('Lecture 0 · preview and read the guide in Teach without downloads or changes to a week', async ({ page }) => {
  const rooms = [];
  const downloads = [];
  page.on('download', d => downloads.push(d.suggestedFilename()));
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
  await expect(page.locator('#teachPrepare, #deckbrief, [id^=deckText]')).toHaveCount(0);
  await page.click('#introGuide > summary');
  const guide = page.locator('#introGuide');
  await expect(guide).toContainText('47–50 min');
  await guide.locator('details > summary').nth(5).click();
  await expect(guide.getByText(welcome[5].cue, { exact: true })).toBeVisible();
  await expect(page.locator('a[href$=".pptx" i], #introBook, #introPaper')).toHaveCount(0);
  await page.click('#teachReview');
  await expect(page.locator('#tutor')).toContainText('Survey results stay out of semester records');
  await expect(page.locator('#tutor')).toContainText('even for one vote');
  await page.click('#simulateLecture');
  await expect(page.locator('#teachPreview')).toContainText('Simulation only');
  await week.selectOption('8');
  await expect(page.locator('#teachPreview')).toContainText('1 of 5');
  expect(await saved(page)).toBe(before);
  expect(rooms).toEqual([]);
  expect(downloads).toEqual([]);
});

test('Lecture 0 · practise privately on a phone, edit and run Python, then start Week 1', async ({ page }) => {
  test.setTimeout(160000);
  const unexpected = [];
  page.on('websocket', () => unexpected.push('socket'));
  page.on('download', () => unexpected.push('download'));
  page.on('popup', () => unexpected.push('popup'));
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('./?today=home&week=1');
  await page.getByText('Lesson materials', { exact: true }).click();
  await page.click('#openWelcome');
  await expect(page).toHaveURL(/today=welcome/);
  await page.reload();
  const card = page.locator('#launchPanel [data-welcome]');
  const next = page.locator('#welcomeNext');
  const code = page.locator('#studyIntroCode');
  const output = page.locator('#studyIntroOutput');
  async function run(expected) {
    await page.click('#studyIntroRun');
    await expect(output).toHaveText(expected, { timeout: 125000 });
  }
  for (const [i, item] of welcome.entries()) {
    await expect(card).toHaveAttribute('data-welcome', String(i));
    await expect(card).not.toContainText(item.cue);
    expect(await card.evaluate(c => c.scrollWidth <= c.clientWidth + 1)).toBe(true);
    if (item.poll) {
      const choice = card.getByRole('button').first();
      await choice.click();
      await expect(choice).toHaveAttribute('aria-pressed', 'true');
      await expect(card.locator('progress, [id^="pollAnswer"]')).toHaveCount(0);
    }
    if (i < 6) await expect(code).toHaveCount(0);
    if (i === 6) {
      await run('6');
      await code.fill(welcome[7].code);
      await code.press('ArrowLeft');
      await run('360');
    }
    if (i === 7) {
      await page.click('#welcomePrevious');
      await expect(code).toHaveValue(welcome[7].code);
      await page.click('#studyIntroReset');
      await expect(code).toHaveValue(welcome[4].code);
      await next.click();
      await code.fill(item.code.replace('minutes = 3', 'minutes = 0'));
      await run('0');
    }
    if (i === 9) await run('1.0 60.0');
    if (i < welcome.length - 1) await next.click();
  }
  await page.click('#welcomeWeekOne');
  await expect(page.locator('#predictionStep')).toBeVisible();
  expect(unexpected).toEqual([]);
});

test('Lecture 0 · prior course deck link returns to Teach', async ({ request, baseURL }) => {
  test.skip(process.env.CODE_ROVER_STAGED !== '1', 'Requires the course Worker');
  for (const path of ['ENGG1001.pptx', 'engg1001.pptx']) {
    const res = await request.get('./' + path + '?week=3', { maxRedirects: 0 });
    expect(res.status()).toBe(302);
    expect(res.headers().location).toBe(new URL('/?teach=present', baseURL).href);
  }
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
    await expect(student.locator('#listen')).toContainText('Follow the lecturer');
    await page.click('#advancePlan');
    await expect(page.locator('#advancePlan')).toContainText('Close poll and reveal');
    await expect(page.locator('#revealPoll')).toBeHidden();
    await page.evaluate(() => {
      document.getElementById('advancePlan').click();
      document.getElementById('revealPoll').click();
    });
    await expect(page.locator('#currentSlide')).toContainText('No votes received');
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
  test.setTimeout(200000);
  const host = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, serviceWorkers: 'block' });
  const students = await Promise.all([0, 1, 2].map(() => browser.newPage({ serviceWorkers: 'block' })));
  const errors = [];
  for (const p of [host, ...students]) p.on('pageerror', e => errors.push(e.message));
  const display = host.frameLocator('iframe[title="Lecture slides"]');
  const next = display.locator('#slideNext');
  const card = display.locator('[data-welcome]');
  const learner = students[0].locator('#currentSlide');
  const leaked = [];
  students[0].on('websocket', socket => socket.on('framesent', ({ payload }) => {
    if (String(payload).includes('private_rover')) leaked.push('code');
  }));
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
      await readSlides(p);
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
      await expect(display.locator('#roomIntroCode, #roomWeekOne')).toHaveCount(0);
      if (i < 6) await expect(learner.locator('textarea')).toHaveCount(0);
      if (i === 6) {
        await learner.locator('#roomIntroCode').fill('private_rover = 60\nprint(private_rover * 6)');
        await learner.locator('#roomIntroRun').click();
        await expect(learner.locator('#roomIntroOutput')).toHaveText('360', { timeout: 125000 });
        const reader = students[0];
        await reader.click('#classSettings > summary');
        await reader.uncheck('#readSlides');
        await expect(learner.locator('.rover-title')).toBeHidden();
        await expect(learner.locator('#roomIntroCode')).toHaveValue('private_rover = 60\nprint(private_rover * 6)');
        await expect(learner.locator('#roomIntroOutput')).toHaveText('360');
        await reader.check('#readSlides');
        await expect(learner.locator('.rover-title')).toBeVisible();
        await reader.click('#classSettings > summary');
        await expect(students[0].locator('#pythonReady')).toContainText('Python ready');
        await expect(students[1].locator('#roomIntroCode')).toHaveValue(welcome[4].code);
        await expect(students[1].locator('#roomIntroOutput')).toBeEmpty();
        await expect(card).not.toContainText('private_rover');
      }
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
          await expect(p.locator('#currentSlide')).toContainText('Vote recorded');
        }));
        if (i === 2) {
          await host.reload();
          await expect(next).toHaveText('Close poll →', { timeout: 16000 });
          await students[0].reload();
          await readSlides(students[0]);
          await expect(learner).toContainText('Vote recorded');
          await expect(learner.locator('#pollAnswer0')).toHaveAttribute('aria-pressed', 'true');
        }
        await expect(card.locator('progress')).toHaveCount(0);
        await expect(learner.locator('progress')).toHaveCount(0);
        await next.tap();
        for (const view of [card, learner]) {
          await expect(view).toContainText(!voters ? 'No votes received' : voters === 2 ? '2 / 2 · 100%' : '2 / 3 · 67%');
          await expect(view.locator('progress')).toHaveCount(voters ? 3 : 0);
          await expect(view.locator('#pollAnswer0')).toHaveCount(0);
        }
        await expect(display.locator('#slidePrevious')).toBeDisabled();
      }
      if (i < welcome.length - 1) await next.tap();
    }
    await expect(next).toBeDisabled();
    await expect(learner.locator('#roomWeekOne')).toBeVisible();
    expect(leaked).toEqual([]);
    await learner.locator('#roomWeekOne').click();
    await expect(students[0].locator('#predictionStep')).toBeVisible();
    await expect(students[0].locator('#joinLive')).toContainText('Return to class');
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
