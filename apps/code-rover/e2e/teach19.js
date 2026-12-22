import { lecturerTools } from './course-navigation.js';
import { test, expect } from '@playwright/test';
import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
import { progressKey, semesterKey } from '../src/save-keys.js';
import { gamePlan, lecturePlan, lectureDurations } from '../src/lecture-run.js';

const saved = (p) => p.evaluate((key) => localStorage.getItem(key), semesterKey);
const checkWidth = async (p) => {
  expect(await p.evaluate(() => ['tutor', 'planner'].every((name) => {
    const el = document.getElementById(name);
    return el.clientWidth > 0 && el.scrollWidth <= el.clientWidth + 1;
  }) && document.documentElement.scrollWidth <= innerWidth + 1)).toBeTruthy();
};
async function download(p, id) {
  const [file] = await Promise.all([p.waitForEvent('download'), p.click(id)]);
  return readFile(await file.path(), 'utf8');
}

test('Teach 19 · discover, preview and simulate the weekly class without creating a room or a plan', async ({ page: p }) => {
  const rooms = [];
  p.on('request', (r) => { if (r.url().endsWith('/api/class')) rooms.push(r.method()); });
  await p.setViewportSize({ width: 320, height: 800 });
  await p.goto('./?today=course&week=8');
  await p.press('#courseMenu > summary', 'Enter');
  await p.getByRole('button', { name: 'Teach', exact: true }).press('Enter');
  await expect(p).toHaveURL(/teach=present/);
  await expect(p.locator('#teachPreview')).toBeHidden();
  await expect(p.locator('#teachPrepare')).toBeHidden();
  await p.press('#lecturePreview > summary', 'Enter');
  await expect(p.locator('#teachPresent')).toHaveAttribute('aria-pressed', 'true');
  await expect(p.locator('#lectureWeek')).toHaveValue('8');
  await expect(p.locator('#lectureWeek option')).toHaveCount(15);
  await expect(p.locator('#lectureWeek option[value="0"]')).toContainText('Lecture 0');
  await expect(p.locator('#presentFifty')).toContainText('50 min');
  await expect(p.locator('#step0')).toBeHidden();
  await p.locator('#teachStep2').press('Enter');
  await expect(p.locator('#teachPreview pre')).toHaveText(lecturePlan(8).pages[2]);
  await p.click('#teachStep4');
  await expect(p.locator('#teachPreview')).toContainText('Exit ticket');
  await expect(p.locator('#teachStep5')).toHaveCount(0);
  await p.selectOption('#lectureSource', 'games');
  await p.click('#teachStep4');
  await expect(p.locator('#teachPreview')).toContainText('Stage 3');
  await p.click('#lecturePreview > summary');
  await p.selectOption('#lectureSource', 'plan');
  await expect(p.locator('#lectureSource')).toBeFocused();
  await checkWidth(p);
  await p.addScriptTag({ path: createRequire(import.meta.url).resolve('axe-core/axe.min.js') });
  for (const mode of ['Present', 'Prepare', 'Review', 'Rehearse']) {
    if (mode !== 'Present') {
      await lecturerTools(p);
      await p.locator('#teach' + mode).press('Enter');
    }
    await expect(p.locator('#teach' + mode)).toHaveAttribute('aria-pressed', 'true');
    await checkWidth(p);
    // Measure the selected and unselected button colours once the theme transition settles.
    await p.locator('#planner').evaluate((el) =>
      Promise.allSettled(el.getAnimations({ subtree: true }).filter((a) => a instanceof CSSTransition).map((a) => a.finished)));
    const violations = await p.evaluate(async () =>
      (await window.axe.run('#tutor', { runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21aa'] } }))
        .violations.map((v) => [v.id, v.nodes.slice(0, 3).map((n) => n.target)]));
    expect(violations).toEqual([]);
  }
  await p.click('#simulateLecture');
  await expect(p.locator('#teachPreview')).toContainText('Simulation only');
  await expect(p.locator('#teachPreview')).toContainText('5. Check understanding');
  await p.selectOption('#lectureWeek', '12');
  await p.click('#teachExtras > summary');
  await expect(p.locator('#tutorWeek')).toContainText('Week 12');
  await p.getByText('Course links', { exact: true }).click();
  await expect(p.locator('#launchWeek')).toHaveValue('12');
  await expect(p.locator('#teachLinks pre').first()).toContainText('?week=12&today=course');
  await p.selectOption('#slideActivity', 'today=slides');
  await expect(p.locator('#teachLinks pre').first()).toContainText('?week=12&today=slides');
  await expect(p.locator('#teachPreview')).not.toContainText('Simulation only');
  await p.click('#teachPrepare');
  await p.getByText('Teaching materials · standard lecture', { exact: true }).click();
  await p.click('#weeklyGuide > summary');
  await expect(p.locator('#weeklyGuide')).toContainText('42–50 min · Check understanding');
  await p.getByText('Optional copies', { exact: true }).click();
  await expect(p.locator('#exampleSheet')).toBeVisible();
  await expect(p.locator('#exampleBook')).toBeVisible();
  expect(await download(p, '#speakerScript')).toContain('Week 12');
  await p.click('#teachTemplates > summary');
  await p.getByText('Semester designer and classroom digital twin', { exact: true }).click();
  for (const week of [1, 8, 12]) {
    const row = p.locator('#planWeek' + week).locator('..');
    await expect(row.locator('summary')).toContainText('50 min');
  }
  await p.click('#backToCourse');
  await expect(p.locator('#todayWeek')).toHaveValue('12');
  await expect(p.locator('#startLesson')).toHaveText('Start Week 12');
  await expect(p).not.toHaveURL(/teach=/);
  expect(rooms).toEqual([]);
  expect(await saved(p)).toBeNull();
});

test('Teach 19 · switching weeks keeps the preview open and preserves a saved game plan', async ({ page: p }) => {
  await p.goto('./?teach=present&week=8');
  await p.click('#lecturePreview > summary');
  for (let w = 1; w <= 14; w++) {
    await p.selectOption('#lectureWeek', String(w));
    await expect(p.locator('#presentFifty')).toHaveText('Start lecture · Week ' + w + ' · 50 min');
    await expect(p.locator('#teachStep4')).toBeVisible();
    await expect(p.locator('#teachStep4')).toHaveText('42–50 min · Check understanding');
    await expect(p.locator('#teachPreview [data-lesson]')).toHaveAttribute('data-lesson', w + '/0/0');
  }
  expect(await saved(p)).toBeNull();

  const { week, ...prior } = gamePlan(14);
  const backup = JSON.stringify({ schema: Number(semesterKey.split(':').at(-1)), goal: 5, plans: { [week]: prior }, records: {} });
  await p.evaluate(([key, data]) => localStorage.setItem(key, data), [semesterKey, backup]);
  await p.reload();
  await expect(p.locator('#lectureSource')).toHaveValue('plan');
  await p.click('#lecturePreview > summary');
  await expect(p.locator('#teachStep7')).toContainText('45–50 min');
  await p.getByText('Teaching materials · lecture with a game', { exact: true }).click();
  await p.getByText('Optional copies', { exact: true }).click();
  expect(await download(p, '#speakerScript')).toContain('19–34 min');
  await p.selectOption('#lectureSource', 'standard');
  await expect(p.locator('#teachStep7')).toHaveCount(0);
  await p.getByText('Teaching materials · standard lecture', { exact: true }).click();
  await p.getByText('Optional copies', { exact: true }).click();
  expect(await download(p, '#speakerScript')).toContain('42–50 min · Check understanding');
  expect(await saved(p)).toBe(backup);
});

test('Teach 19 · prepare, validate, preview and restore without overwriting a different week', async ({ page: p }) => {
  await p.goto('./?teach=prepare&week=8');
  await expect(p.locator('#step0')).toHaveValue('brief');
  const duration = p.locator('#planWeek8').locator('..').locator('summary');
  await expect(duration).toContainText('50 min');
  await p.fill('#deckText0-0', 'Identify the two sensor columns');
  const edited = lecturePlan(8);
  edited.pages[0] = 'Identify the two sensor columns';
  await expect(duration).toContainText(lectureDurations(edited).reduce((a, b) => a + b) + ' min');
  await p.fill('#deckText2-0', 'print(42)');
  await p.selectOption('#step1', 'opinion');
  await p.fill('#deckText1-0', '');
  await p.click('#teachPresent');
  await p.click('#presentSaved');
  await expect(p.locator('#plannerNote')).toContainText('Complete step 2');
  await expect(p.locator('#deckText1-0')).toBeFocused();
  await p.selectOption('#lectureWeek', '7');
  await expect(p.locator('#plannerNote')).toBeEmpty();
  await p.selectOption('#lectureWeek', '8');
  if (process.env.CODE_ROVER_STAGED === '1') {
    await p.click('#goLive');
    await p.click('#startScheduled');
    await expect(p.locator('#deckText1-0')).toBeFocused();
    await expect(p.locator('#plannerNote')).toContainText('Complete step 2');
  }
  await p.fill('#deckText1-0', 'Which input will you change?');
  await p.click('#teachPresent');
  const original = await saved(p);
  await expect(p.locator('#teachPreview')).toContainText('Identify the two sensor columns');
  await p.selectOption('#lectureSource', 'standard');
  await expect(p.locator('#presentFifty')).toBeVisible();
  await lecturerTools(p);
  await p.click('#teachRehearse');
  await expect(p.locator('#lectureSource')).toHaveValue('standard');
  await p.selectOption('#lectureSource', 'plan');
  await p.click('#teachNext');
  await expect(p.locator('#teachPreview')).toContainText('Which input will you change?');
  await p.click('#teachNext');
  await expect(p.locator('#teachPreview')).toContainText('print(42)');
  await p.reload();
  await expect(p.locator('#rehearseLecture')).toBeVisible();
  await expect(p.locator('#teachPreview')).toContainText('Identify the two sensor columns');
  expect(await saved(p)).toEqual(original);
  await p.click('#teachPrepare');
  await p.selectOption('#lectureWeek', '7');
  await p.fill('#deckText0-0', 'Keep this example');
  await p.selectOption('#lectureWeek', '8');
  await p.click('#teachReset > summary');
  p.once('dialog', (d) => d.accept());
  await p.click('#restoreFifty');
  await expect(duration).toContainText('50 min');
  await p.click('#teachPresent');
  await expect(p.locator('#presentFifty')).toBeVisible();
  const { plans } = JSON.parse(await saved(p));
  expect(plans[7].pages[0]).toBe('Keep this example');
  expect(plans[8].pages).toEqual(lecturePlan(8).pages);
});

test('Teach 19 · review one class at a time and separate private notes from student practice', async ({ page: p }) => {
  await p.addInitScript((key) => {
    const room = (closedChecks) => ({ lessons: [], units: Array(14).fill(0), closedChecks });
    localStorage.setItem(key, JSON.stringify({
      schema: Number(key.split(':').at(-1)), goal: 5, plans: {}, records: {
        1812000000000: room([[8, 0, 5, 1], [8, 1, 4, 3]]),
        1811000000000: room([[8, 2, 7, 6]]),
      },
    }));
  }, semesterKey);
  await p.goto('./?teach=review&week=1');
  await expect(p.locator('#teachResults')).toContainText('No completed checks');
  await p.click('#teachLatest');
  await expect(p.locator('#lectureWeek')).toHaveValue('8');
  await expect(p.locator('#teachResults')).toContainText('Revisit · First prediction');
  expect(await download(p, '#teachDownload')).toContain('First prediction · 1 / 5');
  await p.locator('#teachResults summary').first().click();
  const sheet = await download(p, '#teachpackrevision');
  expect(sheet).toContain('Week 8');
  expect(sheet).not.toMatch(/1 \/ 5|3 \/ 4|Revisit ·|Private|Lecturer|First prediction|Second prediction/);
  expect(sheet.match(/Week 8 ·/g)).toHaveLength(1);
  await p.selectOption('#teachSession', '1');
  await expect(p.locator('#teachResults')).toContainText('6 / 7 correct');
  await expect(p.locator('#teachResults')).not.toContainText('1 / 5');
});

test('Teach 19 · a room without a scheduled plan uses the selected weekly briefing', async ({ page: p }) => {
  test.skip(process.env.CODE_ROVER_STAGED !== '1', 'Requires the course Worker');
  await p.goto('./?teach=present&week=1');
  await p.selectOption('#lectureWeek', '8');
  await lecturerTools(p);
  await p.click('#goLive');
  await expect(p.locator('#startScheduled')).toContainText('Week 8');
  try {
    await p.click('#startScheduled');
    await expect(p.locator('#currentSlide')).toContainText(lecturePlan(8).pages[0], { timeout: 15000 });
    expect(JSON.parse((await saved(p)) || '{}').plans || {}).toEqual({});
  } finally {
    await p.evaluate(() => document.getElementById('endClass')?.click()).catch(() => {});
  }
});

test('Teach 19 · a custom rehearsal shows the edited briefing and excludes a closed three-student check', async ({ page: p, browser }) => {
  test.skip(process.env.CODE_ROVER_STAGED !== '1', 'Requires the course Worker');
  test.setTimeout(60000);
  await p.goto('./?teach=prepare&week=8');
  await p.fill('#deckText0-0', 'Practice only · take a sensor reading');
  await p.click('#teachRehearse');
  const before = await saved(p);
  const [screen] = await Promise.all([p.context().waitForEvent('page'), p.click('#rehearseLecture')]);
  const peers = [];
  try {
    await expect(p.locator('#lessonParticipation')).toContainText('Rehearsal · excluded', { timeout: 15000 });
    await expect(screen.locator('body')).toContainText('Practice only · take a sensor reading');
    await expect(screen.locator('#teachResults, #planner, #lessonPulse')).toHaveCount(0);
    const room = (await p.innerText('#classCode')).split(' ')[1];
    for (let i = 0; i < 3; i++) {
      const student = await browser.newPage({ serviceWorkers: 'block' });
      peers.push(student);
      await student.goto(new URL('?room=' + room, p.url()).href);
      await student.check('#lowData');
      await student.click('#joinRoom');
      await expect(student.locator('#arena')).toBeVisible();
    }
    await p.click('#advancePlan');
    for (const student of peers) {
      await student.fill('#responseCard0', '1');
      await student.click('#answerSlide');
      await expect(student.locator('#currentSlide')).toContainText('Response received');
    }
    await expect(p.locator('#advancePlan')).toContainText('Close check');
    await p.click('#advancePlan');
    await expect(screen.locator('body')).toContainText('Check closed · Class results');
    await p.click('#advancePlan');
    await expect(p.locator('#broadcastDemo')).toBeVisible();
    for (const student of peers)
      expect(await student.evaluate((k) => Object.values(JSON.parse(localStorage.getItem(k) || '{}')).some((r) => r.reviews), progressKey)).toBe(false);
    await p.evaluate(() => document.getElementById('endClass').click());
    await expect(p.locator('#arena')).toBeHidden();
    await lecturerTools(p);
    await p.click('#teachReview');
    await expect(p.locator('#teachResults')).toContainText('No completed checks for Week 8');
    expect(await saved(p)).toBe(before);
  } finally {
    await p.evaluate(() => document.getElementById('endClass')?.click()).catch(() => {});
    for (const page of [...peers, screen]) await page.close();
  }
});
