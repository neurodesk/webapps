import { earlierLecture, lecturerTools } from './course-navigation.js';
import { test, expect } from '@playwright/test';
import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
import { progressKey, semesterKey } from '../src/save-keys.js';
import { gamePlan, lecturePlan } from '../src/lecture-run.js';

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
  await expect(p.locator('#teachPrepare, #teachPresent, #lectureSource, #teachRehearse')).toHaveCount(0);
  await expect(p.locator('#technicalLog')).toBeHidden();
  await expect(p.locator('#engine')).toBeHidden();
  await expect(p.locator('#planner button:visible')).toHaveCount(1);
  await p.press('#lecturePreview > summary', 'Enter');
  await expect(p.locator('#rehearseLecture')).toBeVisible();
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
  await lecturerTools(p);
  await p.click('#teachTemplates > summary');
  await p.getByText('Preview another activity', { exact: true }).click();
  await p.click('#previewGame');
  await p.click('#teachStep4');
  await expect(p.locator('#teachPreview')).toContainText('Stage 3');
  await p.click('#backToWeekly');
  await expect(p.locator('#presentFifty')).toBeFocused();
  await checkWidth(p);
  await p.addScriptTag({ path: createRequire(import.meta.url).resolve('axe-core/axe.min.js') });
  for (const toggle of ['#teachTemplates > summary', '#teachReview', '#teachOptions > summary', '#lecturePreview > summary']) {
    await p.locator(toggle).press('Enter');
    await checkWidth(p);
    // Measure the selected and unselected button colours once the theme transition settles.
    await p.locator('#planner').evaluate((el) =>
      Promise.allSettled(el.getAnimations({ subtree: true }).filter((a) => a instanceof CSSTransition).map((a) => a.finished)));
    const violations = await p.evaluate(async () =>
      (await window.axe.run('#tutor', { runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21aa'] } }))
        .violations.map((v) => [v.id, v.nodes.slice(0, 3).map((n) => n.target)]));
    expect(violations).toEqual([]);
  }
  await p.click('#lecturePreview > summary');
  await p.click('#simulateLecture');
  await expect(p.locator('#teachPreview')).toContainText('Simulation only');
  await expect(p.locator('#teachPreview')).toContainText('5. Check understanding');
  await p.selectOption('#lectureWeek', '12');
  await lecturerTools(p);
  await p.click('#teachExtras > summary');
  await expect(p.locator('#tutorWeek')).toContainText('Week 12');
  await p.getByText('Course links', { exact: true }).click();
  await expect(p.locator('#launchWeek')).toHaveValue('12');
  await expect(p.locator('#teachLinks pre').first()).toContainText('?week=12&today=course');
  await p.selectOption('#slideActivity', 'today=slides');
  await expect(p.locator('#teachLinks pre').first()).toContainText('?week=12&today=slides');
  await expect(p.locator('#teachPreview')).not.toContainText('Simulation only');
  await p.getByText('Teaching materials · standard lecture', { exact: true }).click();
  await p.click('#weeklyGuide > summary');
  await expect(p.locator('#weeklyGuide')).toContainText('42–50 min · Check understanding');
  await p.getByText('Optional copies', { exact: true }).click();
  await expect(p.locator('#exampleSheet')).toBeVisible();
  await expect(p.locator('#exampleBook')).toBeVisible();
  expect(await download(p, '#speakerScript')).toContain('Week 12');
  await p.click('#backToCourse');
  await expect(p.locator('#todayWeek')).toHaveValue('12');
  await expect(p.locator('#technicalLog')).toBeVisible();
  await expect(p.locator('#engine')).toBeVisible();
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
    await expect(p.locator('#presentFifty')).toHaveText('Start lecture · 50 min');
    await expect(p.locator('#teachStep4')).toBeVisible();
    await expect(p.locator('#teachStep4')).toHaveText('42–50 min · Check understanding');
    await expect(p.locator('#teachPreview [data-lesson]')).toHaveAttribute('data-lesson', w + '/0/0');
  }
  expect(await saved(p)).toBeNull();

  const { week, ...prior } = gamePlan(14);
  const backup = JSON.stringify({ schema: Number(semesterKey.split(':').at(-1)), goal: 5, plans: { [week]: prior }, records: {} });
  await p.evaluate(([key, data]) => localStorage.setItem(key, data), [semesterKey, backup]);
  await p.reload();
  await expect(p.locator('#teachStep7')).toHaveCount(0);
  await lecturerTools(p);
  await p.click('#previewSaved');
  await expect(p.locator('#teachStep7')).toContainText('45–50 min');
  await p.getByText('Teaching materials · lecture with a game', { exact: true }).click();
  await p.getByText('Optional copies', { exact: true }).click();
  expect(await download(p, '#speakerScript')).toContain('19–34 min');
  await p.click('#backToWeekly');
  await expect(p.locator('#teachStep7')).toHaveCount(0);
  await p.getByText('Teaching materials · standard lecture', { exact: true }).click();
  await p.getByText('Optional copies', { exact: true }).click();
  expect(await download(p, '#speakerScript')).toContain('42–50 min · Check understanding');
  expect(await saved(p)).toBe(backup);
});

test('Teach · old editing links open the weekly lecture and never overwrite incomplete backups', async ({ page: p }) => {
  const savedWeek = { ...lecturePlan(8), steps: ['brief', 'opinion'], pages: ['Earlier example', ['Why?', '', 'B', 'C']] };
  const earlier = JSON.stringify({ schema: 1, goal: 5, plans: { 7: lecturePlan(7), 8: savedWeek }, records: {} });
  await p.addInitScript(([key, value]) => localStorage.setItem(key, value), [semesterKey, earlier]);
  await p.goto('./?teach=prepare&week=8');
  await expect(p).toHaveURL(/teach=present&week=8/);
  await expect(p.locator('#lectureWeek')).toHaveValue('8');
  await expect(p.locator('#presentFifty')).toBeVisible();
  await expect(p.locator('#teachPrepare, #teachReset, #addStep, #step0, #deckText0-0, #swapWeeks, #previewSaved')).toHaveCount(0);
  await lecturerTools(p);
  await expect(p.locator('#teachOptions')).toContainText('saved lecture is incomplete');
  if (process.env.CODE_ROVER_STAGED === '1') {
    await p.click('#goLive');
    await p.click('#startScheduled');
    await expect(p.locator('#plannerNote')).toContainText('Incomplete saved lecture at step 2');
    await expect(p.locator('#arena')).toBeHidden();
  }
  await p.selectOption('#lectureWeek', '7');
  await expect(p.locator('#plannerNote')).toBeEmpty();
  await p.selectOption('#lectureWeek', '0');
  await expect(p.locator('#presentWelcome')).toBeVisible();
  expect(await saved(p)).toBe(earlier);
});

test('Teach · rehearsal and results links keep their week, including Lecture 0 across semester changes', async ({ page: p }) => {
  await p.goto('./?teach=rehearse&week=1');
  await p.selectOption('#lectureWeek', '8');
  await expect(p).toHaveURL(/teach=rehearse&week=8/);
  await p.reload();
  await expect(p.locator('#rehearseLecture')).toBeVisible();
  await p.goto('./?teach=review&week=8');
  await p.selectOption('#lectureWeek', '0');
  await expect(p).toHaveURL(/teach=review&week=0/);
  await p.reload();
  await expect(p.locator('#teachResults')).toBeVisible();
  await p.getByText('Semester analytics and backup', { exact: true }).click();
  const data = JSON.stringify({ schema: 1, goal: 5, records: {}, plans: { 8: lecturePlan(8) } });
  await p.setInputFiles('#semesterImport', { name: 'semester.json', mimeType: 'application/json', buffer: Buffer.from(data) });
  await p.click('#confirmTerm');
  expect(JSON.parse(await saved(p)).plans[8].steps).toEqual(lecturePlan(8).steps);
  await expect(p.locator('#lectureWeek')).toHaveValue('0');
  await p.click('#clearTerm');
  await p.click('#confirmTerm');
  expect(JSON.parse(await saved(p)).plans).toEqual({});
  await expect(p.locator('#presentWelcome')).toBeVisible();
  await expect(p).toHaveURL(/teach=review&week=0/);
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
  await p.goto('./?week=8');
  const previous = lecturePlan(8);
  previous.pages[0] = 'Practice only · take a sensor reading';
  await earlierLecture(p, 8, previous);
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
