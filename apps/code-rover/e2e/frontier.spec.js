import { lecturerTools, moreAction } from './course-navigation.js';
import {progressKey} from '../src/save-keys.js';
import { semesterKey } from '../src/save-keys.js';
import { pickActivity } from './activity-picker.js';
import './constellation.js';
import './living.js';
import './live3.js';
import './station.js';
import './odyssey.js';
import './control.js';
import './academy.js';
import { brief } from '../src/field-briefs.js';
import { test, expect } from '@playwright/test';
import { projectTask } from '../src/capstone.js';
import { investigation, revisionRoute } from '../src/investigations.js';
import { examTask, revisionCase } from '../src/practice-lab.js';
import { traceCard, today } from '../src/study-bank.js';
import { robotModel } from '../src/traverse.js';
import { scene } from '../src/lenses.js';

test('The games library and friends shortcut lead to the valley, a real programmable scout, and a hidden paint reward', async ({
  page: p,
}) => {
  test.setTimeout(150000);
  await p.emulateMedia({ reducedMotion: 'reduce' });
  await p.goto('./?today=home');
  await expect(p.locator('.nd-view-tab')).toHaveText(['Join class','Learn','Revise']);
  await expect(p.locator('#joinLive')).toBeVisible();
  await moreAction(p, '[data-view=arcade]');
  await p.click('#friends');
  await p.selectOption('#clubPicker', '2');
  await p.click('#friendScout');
  const map = p.locator('#valley');
  await map.focus();
  await map.press('ArrowLeft');
  for (let i = 0; i < 5; i++) await map.press('w');
  await p.getByLabel('Signal lock output').fill(traceCard(4, 2).answer);
  await p.click('#unlockCache');
  await expect(p.locator('#livery')).toHaveValue('1');
  await p.selectOption('#beacon', '7');
  await p.locator('#robotProgram .cm-content').click();
  await p.keyboard.press('ControlOrMeta+a');
  await p.keyboard.insertText(robotModel + '\nsamples = [0, 2] + samples');
  await p.click('#scoutRun');
  await expect(p.locator('#scoutResult')).toContainText('golden scout fins', { timeout: 100000 });
  await p.reload();
  await expect(p.locator('#livery')).toHaveValue('1');
  await expect(p.locator('#proximity')).toContainText('1, 1');
  await p.selectOption('#todayMode', 'friends');
  await expect(p.locator('#clubPicker')).toHaveValue('2');
  await p.click('#dayHome');
  await p.click('[data-view=paper]');
  await p.getByText('More revision options',{exact:true}).click();
  await p.click('#journeyNow');
  await expect(p.locator('#journeyRange')).toBeVisible();
});
test('Visual models respond to input, seven-day recall uses local dates and replay checkpoints stop progression', async ({
  page: p,
}) => {
  await p.goto('./?today=visual');
  for (let id = 0; id < 5; id++) {
    await p.selectOption('#lensMode', String(id));
    await p.selectOption('#lensValue', '3');
    const q = scene(id, 3);
    await p.getByLabel('Expected printed output').fill(q.answer);
    await p.click('#lensCheck');
    await expect(p.locator('#lensResult')).toContainText('Correct');
    await p.click('#lensStep2');
    await expect(p.locator('#lensCaption')).toContainText(q.answer);
  }
  await p.selectOption('#todayMode', 'follow');
  for (const v of [29, 34]) {
    await p.fill('#followPrint', traceCard(1, v).answer);
    await p.click('#followCommit');
    await expect(p.locator('#followResult')).toContainText('Correct');
    await p.click('#followNext');
  }
  await expect(p.locator('#launchPanel')).toContainText('follow-up opens');
  await p.evaluate(([d,k]) => {
    const data = JSON.parse(localStorage.getItem(k));
    data['trail-1'].recall[0] = d;
    localStorage.setItem(k, JSON.stringify(data));
  }, [today() - 7,progressKey]);
  await p.goto('./?today=home');
  await expect(p.locator('#dayChoices').locator('..')).toContainText('Seven-day check');
  await p.click('#startDay');
  await expect(p.locator('#launchPanel')).toContainText('Seven-day recall');
  await p.fill('#followPrint', 'wrong');
  await p.click('#followCommit');
  await p.click('#followNext');
  await expect(p.locator('#launchPanel')).toContainText('After a week · Missed');
  await p.selectOption('#todayMode', 'playback');
  const frames = [
    { kind: 'poll', title: 'What is 1 + 1?', options: ['1', '2', '3'], key: 1, explain: 'Two' },
    { kind: 'checkpoint', week: 2, version: 1 },
    { kind: 'code', code: '<script>throw Error()</script>' },
  ];
  await p.locator('#lectureFile').setInputFiles({
    name: 'test.json',
    mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify({ lecture: 1, frames })),
  });
  await expect(p.locator('#lectureNext')).toBeDisabled();
  await p.click('#lecturePick1');
  await p.click('#lectureNext');
  await expect(p.locator('#lectureNext')).toBeDisabled();
  await p.fill('#lectureGuess', traceCard(2, 1).answer);
  await p.click('#lectureLock');
  await p.click('#lectureNext');
  await expect(p.locator('#launchPanel pre')).toContainText('<script>');
  await p.click('#lectureNext');
  await expect(p.locator('#playbackStatus')).toContainText('2 checkpoints');
});

test('Engineering Capstone runs seven connected stages, supports absence, reloads only reviewed outputs and scales to phone', async ({
  page: p,
}) => {
  test.setTimeout(180000);
  const errors = [];
  p.on('pageerror', (e) => errors.push(e.message));
  await p.emulateMedia({ reducedMotion: 'reduce' });
  await p.goto('./?today=capstone&week=11');
  await expect(p.locator('#launchPanel')).toContainText('0 of 7 systems');
  await p.selectOption('#todayWeek', '8');
  for (let w = 8; w <= 14; w++) {
    const q = projectTask({}, w);
    await p.fill('#baseCode', q.solution);
    await p.click('#baseRun');
    await expect(p.locator('#baseResult')).toContainText(w === 14 ? 'Rescue plan verified' : 'System online', {
      timeout: 80000,
    });
    await expect(p.locator('#launchPanel canvas')).toBeVisible();
    if (w !== 14) await p.click('#nextBase');
  }
  await p.reload();
  await expect(p.locator('#launchPanel')).toContainText('All seven systems verified');
  await p.selectOption('#todayWeek', '10');
  await p.selectOption('#arraySize', '0');
  await expect(p.locator('#launchPanel')).not.toContainText('All seven systems verified');
  await p.setViewportSize({ width: 320, height: 730 });
  for (const key of ['capstone', 'weekly', 'detective', 'beginner', 'written']) {
    await p.selectOption('#todayMode', key);
    expect(
      await p.locator('#launchPanel').evaluate((el) => el.scrollWidth - el.clientWidth),
      key,
    ).toBeLessThanOrEqual(1);
  }
  expect(errors).toEqual([]);
});

test('Beginner steps fade, detective evidence runs in Python, revision responds to mistakes and the paper original survives a repair', async ({
  page: p,
}) => {
  test.setTimeout(150000);
  await p.goto('./?today=beginner&week=1');
  const q = traceCard(1, 6);
  for (const step of q.steps.slice(0, -1)) await p.click('#firstStep');
  await p.fill('#firstPrediction', q.answer);
  await p.click('#firstCheck');
  await p.click('#firstAgain');
  await expect(p.locator('#firstPrediction')).toBeVisible();
  await p.selectOption('#todayMode', 'detective');
  await p.selectOption('#todayWeek', '5');
  await p.click('#inspectCase');
  await p.locator('#suspect' + investigation(5).key).click({ timeout: 80000 });
  await expect(p.locator('#caseStatus')).toContainText('Case solved');
  await p.selectOption('#todayMode', 'weekly');
  const r = revisionRoute({}, 5)[0];
  await p.fill('#revisionAnswer', revisionCase(r.index, r.week, Math.floor((today() + 3) / 7)).answer);
  await p.click('#submitRevision');
  await expect(p.locator('#revisionFeedback')).toContainText('Checkpoint reached');
  await p.selectOption('#todayMode', 'written');
  await p.fill('#paperOriginal', 'def tail(values): return values');
  await p.click('#sealPaper');
  await expect(p.locator('#paperResult')).toContainText('needs attention');
  await p.fill('#paperFix', examTask(5).code);
  await p.click('#runPaper');
  await expect(p.locator('#paperResult')).toContainText('Boundary case passed');
  await p.reload();
  await expect(p.locator('#paperFix')).toHaveValue(examTask(5).code);
  await expect(p.locator('#launchPanel')).toContainText('def tail(values): return values');
  await expect(p.locator('#paperResult')).toBeEmpty();
  p.once('dialog', (d) => d.accept());
  await p.click('#freshPaper');
  await p.fill('#paperOriginal', 'def tail(values):');
  await p.reload();
  await expect(p.locator('#paperOriginal')).toHaveValue('def tail(values):');
  await expect(p.locator('#paperFix')).toHaveCount(0);
  await expect(p.locator('#launchPanel')).not.toContainText(examTask(5).code);
  await p.selectOption('#todayMode', 'capstone');
  await expect(p.locator('#todayWeek')).toHaveValue('8');
  await p.selectOption('#todayMode', 'written');
  await expect(p.locator('#todayWeek')).toHaveValue('5');
  await expect(p.locator('#paperOriginal')).toHaveValue('def tail(values):');
});

test('Simulated students stay local, recover after a dropout and leave the latest class unchanged', async ({
  page: p,
}) => {
  const sockets = [];
  p.on('websocket', (s) => sockets.push(s.url()));
  await p.goto('./?today=home');
  const id = semesterKey;
  await p.evaluate(
    (key) =>
      localStorage.setItem(
        key,
        JSON.stringify({
          schema: 1,
          goal: 5,
          plans: {},
          records: {
            1800000000000: {
              units: Array(14).fill(0),
              lessons: [],
              covered: [8],
              applications: [[8, 6, 5, 2, 1, 3]],
            },
          },
        }),
      ),
    id,
  );
  await p.reload();
  await lecturerTools(p);
  await p.click('#teachPrepare');
  await p.click('#teachTemplates > summary');
  await p.locator('#planner summary').filter({ hasText: 'Simulated classroom' }).click();
  await p.click('#loseWifi');
  await p.click('#simulateNext');
  await expect(p.locator('#planner')).toContainText('18 voted');
  await p.click('#recoverWifi');
  await p.click('#simulateNext');
  await p.click('#simulateNext');
  await expect(p.locator('#planner')).toContainText('8 waiting for help');
  await p.click('#simulateNext');
  await expect(p.locator('#planner')).toContainText('24 passed');
  await p.click('#teachReview');
  await p.locator('#planner summary').filter({ hasText: 'Semester analytics' }).click();
  await expect(p.locator('#teachRecovery')).toBeVisible();
  const download = p.waitForEvent('download');
  await p.click('#saveStudySheet');
  expect((await download).suggestedFilename()).toContain('study-sheet');
  expect(await p.evaluate((k) => Object.keys(JSON.parse(localStorage.getItem(k)).records), id)).toEqual([
    '1800000000000',
  ]);
  expect(sockets).toEqual([]);
});

test('Campus timetable, private replay and runnable slides fit a small screen', async ({ page: p }) => {
  test.setTimeout(120000);
  await p.setViewportSize({ width: 320, height: 760 });
  await p.emulateMedia({ reducedMotion: 'reduce' });
  await p.goto('./?today=home&week=8');
  await moreAction(p, '[data-view=arcade]');
  await p.click('#exploreCampus');
  await expect(p.locator('#todayQuiz')).toContainText('Quiz 6');
  await expect(p.locator('#launchPanel')).toContainText('Dictionaries and debugging');
  await p.click('#weeklySlides');
  await p.selectOption('#slidePick', '1');
  await p.click('#advanceSlide');
  await p.fill('#slideCode', 'print(777211)');
  await p.click('#runSlide');
  await expect(p.locator('#launchPanel')).toContainText('777211', { timeout: 85000 });
  await p.click('#advanceSlide');
  await p.selectOption('#slidePick', '2');
  await p.click('#advanceSlide');
  await expect(p.locator('#slidePath')).toBeVisible();
  await p.selectOption('#todayMode', 'review');
  await expect(p.locator('#launchPanel')).toContainText('private rehearsal');
  for (const mode of ['home', 'slides', 'assignment', 'ai', 'arena', 'memory', 'sandbox']) {
    await pickActivity(p, mode);
    expect(await p.evaluate(() => document.documentElement.scrollWidth), mode).toBeLessThanOrEqual(320);
  }
});
test('Campus memory diagrams track aliases and NumPy buffers and models compare real edits', async ({
  page: p,
}) => {
  test.setTimeout(180000);
  await p.goto('./?today=memory&week=5');
  await p.click('#traceMemory');
  await p.locator('#memoryEnd').click({ timeout: 90000 });
  const graph = p.locator('canvas[aria-label^="Python bindings"]');
  const text = await graph.getAttribute('aria-label');
  expect(text).toMatch(/fuel → (#\d+).*crew → \1 /);
  expect(text).toContain('spare →');
  await p.selectOption('#memoryTopic', '3');
  await p.click('#traceMemory');
  await p.locator('#memoryEnd').click({ timeout: 60000 });
  expect(await graph.getAttribute('aria-label')).toMatch(/a → #\d+ buffer (\d+) .*b → #\d+ buffer \1 /);
  await p.selectOption('#todayMode', 'sandbox');
  for (let i = 0; i < 4; i++) {
    await p.selectOption('#scenario', String(i));
    await p.click('#runModel');
    await expect(p.locator('#modelStatus')).toContainText('Matches the reference', { timeout: 15000 });
  }
  await p.fill('#modelPython', 'def model(*args):\n    return 0');
  await p.click('#runModel');
  await expect(p.locator('#modelStatus')).toContainText('+20 XP');
  await p.click('#runModel');
  await expect(p.locator('#modelStatus')).toContainText('Already earned');
});
test('Campus counterexamples unlock repairs and Exam Arena protects fresh attempts', async ({ page: p }) => {
  test.setTimeout(160000);
  await p.goto('./?today=assignment&week=5');
  await p.selectOption('#witness', '4');
  await p.click('#findWitness');
  await p.locator('#repairCell').fill(brief(5).solutions[1], { timeout: 90000 });
  await p.click('#checkRepair');
  await expect(p.locator('#briefStatus')).toContainText('All checks passed');
  await p.selectOption('#todayWeek', '1');
  await p.selectOption('#todayMode', 'ai');
  await p.selectOption('#witness', '0');
  await p.click('#findWitness');
  await expect(p.locator('#briefStatus')).toContainText('private work');
  await p.selectOption('#ethics', '1');
  await p.click('#findWitness');
  await p.fill('#repairCell', brief(1).solutions[0]);
  await p.click('#checkRepair');
  await expect(p.locator('#briefStatus')).toContainText('All checks passed');
  await p.selectOption('#todayMode', 'arena');
  await expect(p.locator('#testArena')).toHaveCount(0);
  await p.fill('#arenaTrace', traceCard(1, 9).answer);
  await p.fill('#arenaCode', brief(1).solutions[0]);
  await p.fill('#arenaPlan', 'Try zero.');
  await p.click('#submitArena');
  await p.click('#testArena');
  await expect(p.locator('#arenaStatus')).toContainText('Input 4 ✓');
  await p.reload();
  await expect(p.locator('#arenaMarks')).toContainText('1 / 5');
  p.once('dialog', (d) => d.accept());
  await p.click('#resetArena');
  await p.fill('#arenaCode', '# unfinished');
  await p.reload();
  await expect(p.locator('#arenaCode')).toHaveValue('# unfinished');
  await expect(p.locator('#testArena')).toHaveCount(0);
});
