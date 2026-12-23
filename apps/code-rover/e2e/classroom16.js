import { lecturerTools } from './course-navigation.js';
import { test, expect } from '@playwright/test';
import { progressKey, previousProgress } from '../src/save-keys.js';
import { today, traceCard } from '../src/study-bank.js';
import { predictionModel } from '../src/prediction-model.js';

test('Classroom 16 · compare a real edit, practise it with Pip, then step through the checkpoint', async ({
  page: p,
}) => {
  test.setTimeout(140000);
  await p.setViewportSize({ width: 375, height: 800 });
  await p.goto('./?week=3');
  await p.click('#editor .cm-content');
  await p.keyboard.press('ControlOrMeta+a');
  await p.keyboard.insertText('def area(w, h):\n    return w + h\npanel = 6\nprint(panel)');
  await p.click('#quickRun');
  await p.locator('#pipCompare').click({ timeout: 80000 });
  await expect(p.locator('#pipCompared')).toContainText('First different result · 2', { timeout: 55000 });
  await expect(p.locator('#errorClinic')).toContainText('expected · 20');
  await p.fill('#repairPrediction', '0');
  await p.click('#checkRepair');
  await expect(p.locator('#repairFeedback')).toContainText('Expected');
  await p.click('#nextRepair');
  await expect(p.locator('#repairHint')).toBeDisabled();
  await p.click('#traceDifference');
  await p.locator('#runGuide').getByRole('button', { name: 'Checkpoint' }).click({ timeout: 35000 });
  await p.click('#traceBack');
  await expect(p.locator('#editor')).not.toContainText('local checkpoint');
  expect(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 2)).toBe(true);
});
test('Classroom 16 · full paper, first delayed answer, reload and rollback edits', async ({ page: p }) => {
  const day = today();
  await p.setViewportSize({ width: 320, height: 760 });
  await p.goto('./?today=mock&week=2');
  await p.click('#startSemesterExam');
  await expect(p.locator('#mockSubmit')).toBeDisabled();
  const exam = await p.evaluate(() => JSON.parse(sessionStorage.getItem('engg1001:mock:1')));
  expect(exam.items).toHaveLength(14);
  expect(exam.minutes).toBe(150);
  const prior = JSON.stringify({ 'week-1': { code: 'print(12)' } });
  await p.evaluate(
    ([key, before, v, d]) => {
      localStorage.setItem(before, v);
      localStorage.setItem(
        key,
        JSON.stringify({
          'lens-3': { follow: [[d - 7, 1, 0, 0]] },
          'lens-12': { follow: [[d - 28, 2, 0, 0]] },
        }),
      );
    },
    [progressKey, previousProgress, prior, day],
  );
  await p.goto('./?today=mistakes&week=2');
  const calendar = p
    .locator('details')
    .filter({ has: p.locator('#retention') })
    .last();
  if (!(await p.locator('#retention').isVisible())) await calendar.locator('summary').first().click();
  await expect(p.locator('#retention > summary')).toContainText('2 due');
  await expect(p.locator('#retention summary').filter({hasText:'Patterns across both practice windows'})).toBeVisible();
  await expect(p.locator('#retention input')).toHaveCount(2);
  await p.getByLabel('Week 3 · predict the printed integer').fill('-999');
  await p
    .locator('#retention .rover-cell')
    .filter({ hasText: 'Week 3 ·' })
    .getByRole('button', { name: 'Save first answer' })
    .click();
  await expect(p.locator('#retention')).toContainText('7 days · missed');
  expect(await p.evaluate((k) => localStorage.getItem(k), previousProgress)).toBe(prior);
  await p.evaluate(
    (k) => localStorage.setItem(k, JSON.stringify({ 'week-1': { code: 'print(13)' } })),
    previousProgress,
  );
  await p.reload();
  const data = await p.evaluate((k) => JSON.parse(localStorage.getItem(k)), progressKey);
  expect(data['week-1'].code).toBe('print(13)');
  expect(data['lens-3'].follow[0][2]).toBe(-day);
  await expect(p.locator('#retention input')).toHaveCount(1);
  await expect(p.getByLabel('Week 12 · predict the printed integer')).toBeVisible();
});
test('Classroom 16 · present a plan, identify a shared prediction privately and publish an edited example', async ({
  page: p,
  browser,
}) => {
  test.skip(process.env.CODE_ROVER_STAGED !== '1', 'Requires the course Worker');
  test.setTimeout(115000);
  const errors = [];
  p.on('pageerror', (e) => errors.push(e.message));
  await p.goto('./?today=home');
  await lecturerTools(p);
  await p.click('#teachOptions > summary');
  await p.selectOption('#lectureWeek', '8');
  const [screen] = await Promise.all([p.context().waitForEvent('page'), p.click('#presentFifty')]);
  const peers = [];
  try {
    await expect(p.locator('#lessonPulse')).toContainText('50-minute lecture', { timeout: 18000 });
    const room = (await p.innerText('#classCode')).split(' ')[1];
    await expect(screen.locator('body')).toContainText(room);
    for (let i = 0; i < 3; i++) {
      const a = await browser.newPage({ serviceWorkers: 'block' });
      peers.push(a);
      await a.goto(new URL('?room=' + room, p.url()).href);
      await a.check('#lowData');
      if (!i) {
        await a.getByText('Prepare Python before class', { exact: true }).click();
        await a.selectOption('#prepareLibraries', 'arrays');
        await a.click('#prepareEarly');
      }
      await a.click('#joinRoom');
      await a.locator('#arena:visible').waitFor();
    }
    await expect(p.locator('#lessonParticipation')).toContainText('3 online', { timeout: 12000 });
    await p.click('#advancePlan');
    const model = predictionModel(8, 5);
    for (const student of peers) {
      await student.fill('#responseCard0', String(model.value));
      await student.click('#answerSlide');
      await expect(student.locator('#currentSlide')).toContainText('Response received', { timeout: 10000 });
    }
    await expect(p.locator('#lessonReports')).not.toContainText(model.label);
    await p.click('#advancePlan');
    await expect(screen.locator('body')).toContainText('Check closed · Class results');
    await p.click('#advancePlan');
    await expect(p.locator('#lessonReports')).toContainText(model.label, { timeout: 15000 });
    for (const a of [...peers, screen]) await expect(a.locator('body')).not.toContainText(model.label);
    await expect(peers[0].locator('#pythonReady')).toContainText('Python ready', { timeout: 70000 });
    await p
      .getByText(/Try another input ·/)
      .first()
      .click();
    await p.click('#trySlide10');
    await p.click('#broadcastDemo');
    await expect(screen.locator('body')).toContainText(traceCard(8, 10).code.split('\n')[1]);
    await p.click('[aria-controls="deskReports"]');
    await p.getByText('Completed checks · anonymous responses', { exact: true }).click();
    await expect(
      p
        .locator('#lessonReports details')
        .filter({ hasText: 'Completed checks · anonymous responses' })
        .locator('#patternDemo')
        .first(),
    ).toBeVisible();
    await expect(p.locator('#saveLecturePatterns')).toHaveCount(1);
    const [file] = await Promise.all([p.waitForEvent('download'), p.click('#saveLecturePatterns')]);
    expect(file.suggestedFilename()).toBe('ENGG1001-teaching-notes.txt');
    await p.evaluate(() => document.getElementById('endClass').click());
    await expect(p.locator('#arena')).toBeHidden();
    await lecturerTools(p);
    await p.click('#teachReview');
    await expect(p.locator('#teachResults')).toContainText('First prediction · 0 / 3 correct');
    expect(errors).toEqual([]);
  } finally {
    p.once('dialog', (d) => d.accept());
    await p.evaluate(() => document.getElementById('endClass')?.click()).catch(() => {});
    for (const page of [...peers, screen]) await page.close();
  }
});

test('Classroom 16 · course offers require fresh consent and lecturer approval', async ({
  page: p,
  browser,
}) => {
  test.skip(process.env.CODE_ROVER_STAGED !== '1', 'Requires the course Worker');
  test.setTimeout(116000);
  const a = await browser.newPage({ serviceWorkers: 'block', viewport: { width: 375, height: 760 } });
  await a.addInitScript(() => {
    window.offered = 0;
    window.WebSocket = class extends WebSocket {
      send(data) {
        if (data !== 'ping' && JSON.parse(data).gates && ++window.offered === 1) {
          this.close();
          return;
        }
        return super.send(data);
      }
    };
  });
  try {
    await p.goto('./?live=1');
    await p.click('#createRoom');
    await p.locator('#arena:visible').waitFor();
    const code = (await p.innerText('#classCode')).split(' ')[1];
    await a.goto(new URL('?room=' + code, p.url()).href);
    await a.check('#lowData');
    await a.click('#joinRoom');
    await a.locator('#arena:visible').waitFor();
    await p.click('#campaignSetup summary');
    await p.selectOption('#liveWeek', '14');
    await p.selectOption('#campaignGame', 'roverConvoy');
    await p.click('#launchCampaign');
    await a.getByText('Design the obstacle course · optional', { exact: true }).click();
    await a.check('#offerCourse');
    await a.selectOption('#gate0', { value: '5' });
    await expect(a.locator('#offerCourse')).not.toBeChecked();
    await expect(a.locator('#offerCourse')).toBeDisabled();
    await a.selectOption('#gate0', { value: '1' });
    await a.check('#offerCourse');
    await a.fill('#campaignPython', 'def drive(slope, load, dust):\n    return max(1, 4-slope-load-dust)');
    await a.click('#runCampaign');
    await expect(a.locator('#connectedResult')).toContainText('Target met', { timeout: 80000 });
    await a.click('#sendCampaign');
    await expect(a.locator('#campaignFeedback')).toContainText('tick the course offer again', {
      timeout: 15000,
    });
    await expect(a.locator('#arena')).not.toHaveAttribute('inert', '', { timeout: 20000 });
    await expect(a.locator('#offerCourse')).not.toBeChecked();
    expect(await a.evaluate(() => window.offered)).toBe(1);
    await a.check('#offerCourse');
    await a.click('#sendCampaign');
    await p.click('#deskLabel');
    await p.selectOption('#desk #reviewCircuit', '0');
    await expect(a.locator('#reviewCircuit')).toHaveCount(0);
    await p.click('#deskLabel');
    await expect(p.locator('#reviewCircuit')).toHaveCount(0);
    await p.click('#sealCampaign');
    await expect(a.locator('#campaignStage')).toContainText('Approved obstacles', { timeout: 10000 });
    await expect(a.locator('#offerCourse')).toHaveCount(0);
  } finally {
    p.once('dialog', (d) => d.accept());
    await p.evaluate(() => document.getElementById('endClass')?.click()).catch(() => {});
    await a.close();
  }
});
