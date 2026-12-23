import { lecturerTools } from './course-navigation.js';
import { test, expect } from '@playwright/test';
import { createRequire } from 'node:module';
import { robots, project } from '../src/engineering.js';

const click = (p, id) => p.locator('#' + id).click();
import { pickActivity as change } from './activity-picker.js';
test('Tutorial worksheets and solutions share a set number without leaking the private solution', async ({
  page: p,
}) => {
  await p.goto('./?week=3');
  await lecturerTools(p);
  await p.click('#teachExtras > summary');
  await p.locator('#teachLinks summary').filter({ hasText: 'Tutorial sheets' }).click();
  await p.locator('#tutorialWeek').selectOption('3');
  await p.locator('#tutorialLength').selectOption('3');
  await p.locator('#tutorialSet').selectOption('11');
  for (const [id, key] of [
    ['tutorialSheet', false],
    ['tutorialGuide', true],
  ]) {
    const result = p.context().waitForEvent('page');
    await p.locator('#' + id).press('Enter');
    const doc = await result;
    await expect(doc.locator('article > section')).toHaveCount(3);
    const body = await doc.locator('body').innerText();
    expect(body).toContain('Set 11');
    expect(body.includes('def cost(packs):')).toBe(key);
    expect(body.includes('One possible answer')).toBe(key);
    expect((await doc.pdf()).length).toBeGreaterThan(4000);
    await doc.close();
  }
});
async function edit(p, where, code) {
  await p
    .locator('#' + where + ' .cm-content')
    .first()
    .click();
  await p.keyboard.press('ControlOrMeta+a');
  await p.keyboard.insertText(code);
}
async function check(p, id, text) {
  await expect(p.locator('#' + id)).toContainText(text, { timeout: 90000 });
}
test('Today prioritises the current week, schedules confident mistakes and recovers a mock after reload', async ({
  page: p,
}) => {
  await p.goto('./?today=home');
  await expect(p.locator('#dayChoices')).toContainText('Start Week 1');
  await change(p,'campus');
  await p.locator('#todayWeek').selectOption('6');
  await expect(p.locator('#todayQuiz')).toContainText('Quiz 4');
  await p.locator('#todayWeek').selectOption('1');
  await change(p, 'daily');
  await click(p, 'dailyStart');
  await p.locator('#dailyConfidence').selectOption('2');
  await p.locator('#dailyGuess').fill('999999');
  await click(p, 'dailySubmit');
  await click(p, 'dailyNext');
  await click(p, 'seeReadiness');
  await expect(p.locator('#today')).toContainText('Confident miss');
  await change(p, 'marker');
  await click(p, 'gradeSample');
  await expect(p.locator('#calibration')).toContainText('Compare');
  await change(p, 'mock');
  await click(p, 'mockStart');
  await p.locator('#mockOutput1').fill('Tentative');
  await p.reload();
  await expect(p.locator('#mockOutput1')).toHaveValue('Tentative');
  p.once('dialog', (d) => d.accept());
  await click(p, 'mockSubmit');
  await p.locator('#selfMark1-0').check();
  await p.reload();
  await expect(p.locator('#selfMark1-0')).toBeChecked();
  await expect(p.locator('#mockOutput1')).toHaveCount(0);
  await expect(p.locator('#today')).toContainText('Tentative');
  await click(p, 'saveMarks');
  await check(p, 'mockMessage', 'Self-rated syntax');
  expect(await p.evaluate(() => sessionStorage.getItem('engg1001:mock:1'))).toBeNull();
  await click(p, 'dayHome');
  await click(p, 'startLesson');
  await p.locator('#choices button').nth(1).click();
  await expect(p.locator('#editor')).toBeVisible();
});
test('Pausing Python and changing both a global and a local value leaves the cell intact', async ({ page: p }) => {
  test.setTimeout(160000);
  await p.goto('./?week=1');
  const code = 'a = 3\nb = a + 2\nprint(b)';
  await edit(p, 'mission', code);
  await p.click('#codeTools > summary');
  await click(p, 'runToLine');
  await check(p, 'traceNote', 'Paused before');
  await p.locator('#changeValue').fill('12');
  await click(p, 'changeTrace');
  await check(p, 'traceNote', 'Value changed');
  await click(p, 'tracePlay');
  await p.locator('#changeValue').focus();
  await expect(p.locator('#tracePlay')).toHaveText('Play');
  await p.locator('#traceSlider').press('End');
  await check(p, 'traceOutput', '14');
  await click(p, 'traceBack');
  await expect(p.locator('#editor')).toContainText('a = 3');
  await edit(p, 'mission', 'def area(w):\n    return w * 3\nprint(area(2))');
  await click(p, 'runToLine');
  await check(p, 'traceNote', 'Paused before');
  await p.locator('#changeName').selectOption({
    index: (await p.locator('#changeName option').allTextContents()).findIndex((t) => t.includes('Local · w')),
  });
  await p.locator('#changeValue').fill('5');
  await click(p, 'changeTrace');
  await check(p, 'traceNote', 'Value changed');
  await p.locator('#traceSlider').press('End');
  await check(p, 'traceOutput', '15');
});
test('Engineering scenes come from real Python. Tycoon commits once and project incidents keep a draft', async ({
  page: p,
}) => {
  test.setTimeout(300000);
  await p.goto('./?today=matrix');
  await p.locator('#matrixOp').selectOption('2');
  await p.locator('#matrix00').selectOption('-3');
  await click(p, 'runToday');
  await check(p, 'matrixResult', 'NumPy matches');
  await change(p, 'race');
  await click(p, 'easySort');
  await expect(p.locator('#compareResults')).toContainText('Bubble · 7 comparisons');
  await change(p, 'robots');
  await edit(p, 'today', robots.starter.replace('self.x += 1', 'self.x += self.step'));
  await click(p, 'runToday');
  await check(p, 'fieldOutput', '16 values match');
  await change(p, 'projects');
  await p.locator('#discipline').selectOption('1');
  await edit(p, 'today', project(1, 0).solution);
  await click(p, 'runToday');
  await check(p, 'fieldOutput', '12 values match');
  await click(p, 'nextIncident');
  await expect(p.locator('#incident')).toHaveValue('1');
  await expect(p.locator('#today .cm-content')).toContainText('rain is None');
  await click(p, 'runToday');
  await check(p, 'fieldOutput', '12 values match');
  await change(p, 'tycoon');
  await click(p, 'runToday');
  await check(p, 'fieldOutput', 'Shift ready');
  await click(p, 'commitTown');
  await check(p, 'today', 'Shift 2');
  await p.reload();
  await check(p, 'today', 'Dust storm');
  await change(p, 'recording');
  await click(p, 'sampleRecording');
  await click(p, 'replayAhead');
  await expect(p.locator('#replayAhead')).toBeDisabled();
  await edit(p, 'today', 'speed = 4\ntime = 3\nprint(speed * time)');
  await click(p, 'runToday');
  await check(p, 'watchResult', 'Checkpoint passed');
  await click(p, 'replayAuto');
  await expect(p.locator('#replayProgress')).toContainText('Step 3');
  await click(p, 'runToday');
  await check(p, 'watchResult', '12');
});
test('Today has accessible form labels and stays in bounds at 320 px with reduced motion', async ({ page: p }) => {
  test.setTimeout(110000);
  await p.setViewportSize({ width: 320, height: 850 });
  await p.emulateMedia({ reducedMotion: 'reduce' });
  await p.goto('./?today=home');
  await p.locator('#dayChoices').waitFor();
  await p.addScriptTag({ path: createRequire(import.meta.url).resolve('axe-core/axe.min.js') });
  for (const mode of [
    'home',
    'story','football','critter','library','graph','crossing','snapshot','time','notes','cup','world','creator','career',
    'friends','valley','visual','journey','follow','playback',
    'marker',
    'daily',
    'readiness',
    'mock',
    'matrix',
    'race',
    'projects',
    'robots',
    'tycoon',
    'recording',
    'book','transfer','recap','datasets','showcase',
  ]) {
    await change(p, mode);
    if (mode === 'daily') await click(p, 'dailyStart');
    const issues = await p.evaluate(async () => {
      const target = document.getElementById('today');
      const scan = await window.axe.run(target, {
        runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'] },
      });
      return [
        target.scrollWidth - target.clientWidth,
        ...scan.violations.flatMap((v) => v.nodes.map((n) => [v.id, n.target])),
      ];
    });
    expect(issues, mode).toEqual([0]);
  }
});
