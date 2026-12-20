import { lecturerTools, moreAction } from './course-navigation.js';
import { test, expect } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { missions } from '../src/missions.js';
import { hunts } from '../src/bugs.js';
import examples from '../examples.json' with { type: 'json' };

async function openTools(page) {
  await page.locator('#courseMenu > summary').waitFor();
  if(await page.locator('#controls').isHidden())await moreAction(page, '#showTools');
}
const input = page => page.locator('#editor .cm-content');
async function edit(page, code) {
  await input(page).click();
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.insertText(code);
}
async function execute(page) {
  await page.locator('#quickRun').click();
  await expect(page.locator('#runButton')).toBeEnabled({ timeout: 90000 });
}
async function download(page) {
  const result = page.waitForEvent('download');
  await openTools(page);
  await page.locator('#download').click();
  const file = await result;
  expect(file.suggestedFilename()).toMatch(/\.ipynb$/);
  return JSON.parse(readFileSync(await file.path(), 'utf8'));
}

test('mission, XP, paint, hints, persistence, notebook and private reset', async ({ page }) => {
  test.setTimeout(120000);
  await page.goto('./?week=1');
  // The initial placeholder bar is replaced when Code Rover mounts.
  await page.locator('nd-imaging-app-header .nd-app-bar').waitFor();
  await expect(page.locator('.nd-app-bar:visible')).toHaveCount(1);
  expect(await page.evaluate(() => self.crossOriginIsolated)).toBe(true);
  if (await page.locator('#siteOptions').count()) await page.click('#siteOptions > summary');
  await page.getByRole('button', { name: 'About', exact: true }).click();
  await expect(page.getByRole('dialog').filter({hasText:'About Code Rover'})).toBeVisible();
  await page.keyboard.press('Escape');
  await page.locator('#lessonHint').click();
  await page.getByRole('button', { name: 'Another hint' }).click();
  await expect(page.locator('#infoDialog')).toContainText('multiplication');
  await page.keyboard.press('Escape');
  await page.click('#predictionStep > summary');
  await page.locator('#choices button').first().click();
  await expect(page.locator('#reason')).toContainText('Try again');
  await expect(page.locator('#reason')).toBeVisible();
  await expect(page.locator('#lessonExplanation')).toBeHidden();
  await page.locator('#choices button').nth(1).click();
  await expect(page.locator('#xp')).toContainText('10 XP');
  await execute(page);
  await expect(page.locator('#meter')).toHaveText('7 / 12 m');
  await edit(page, missions[0].solution);
  await page.keyboard.press('Shift+Enter');
  await expect(page.locator('#meter')).toHaveText('12 / 12 m');
  await expect(page.locator('#xp')).toContainText('60 XP');
  await page.locator('#feedback button').click();
  await page.getByRole('button', { name: 'Aurora mint' }).click();
  await execute(page);
  await expect(page.locator('#xp')).toContainText('60 XP');
  expect((await download(page)).cells[1].source).toBe(missions[0].solution);
  await page.reload();
  await expect(input(page)).toContainText('4 * 3');
  await expect(page.locator('#xp')).toContainText('60 XP');
  await openTools(page);
  await page.locator('#remember').locator('xpath=ancestor::details').locator('summary').click();
  await page.locator('#forget').click();
  await page.locator('#erase').click();
  await expect(page.locator('#xp')).toContainText('0 XP');
  await expect(input(page)).toContainText('4 + 3');
});

test('all starters and solutions run locally, including NumPy and real Matplotlib output', async ({ page }) => {
  test.setTimeout(180000);
  const hosts = new Set();
  page.on('request', request => hosts.add(new URL(request.url()).hostname));
  await page.goto('./?week=1');
  for (const m of missions) {
    await openTools(page);
    await page.locator('#week').selectOption(m.id);
    await execute(page);
    await expect(page.locator('#checks')).toContainText('↻');
    await edit(page, m.solution);
    await execute(page);
    await expect(page.locator('#reward')).toContainText('Mission complete');
    if (m.week === 2) {
      await page.locator('#stdin').fill('19');
      await execute(page);
      await expect(page.locator('#output')).toContainText('11');
    }
    if (m.week === 9) {
      await expect(page.locator('#plot')).toBeInViewport({ ratio: 0.99 });
      await expect(page.locator('#feedback')).toBeInViewport();
      expect(await page.locator('#plot').evaluate(img => img.naturalWidth)).toBeGreaterThan(100);
    }
  }
  await expect(page.locator('#xp')).toContainText('700 XP · Commander');
  expect([...hosts].filter(h => /pyodide|jsdelivr|pythonhosted|pypi/.test(h))).toEqual([]);
});

test('all 14 Bug Hunts run, require repairs and preserve ordinary drafts and XP', async ({ page }) => {
  test.setTimeout(180000);
  await page.goto('./?week=1');
  await edit(page, 'print("my draft")');
  await page.click('#missionExtras > summary');
  await page.locator('#swapHunt').click();
  for (const m of hunts) {
    await openTools(page);
    await page.locator('#week').selectOption('week-' + m.week);
    await expect(page.locator('#title')).toHaveText(m.title);
    await page.click('#predictionStep > summary');
    await page.locator('#choices button').nth(m.predict[2]).click();
    await execute(page);
    await expect(page.locator('#checks')).toContainText('↻');
    await edit(page, m.solution);
    await execute(page);
    await expect(page.locator('#reward')).toContainText('Bug repaired');
    if (m.week === 10) {
      await edit(page, 'def drift(predicted, actual):\n    return abs(1 - actual / predicted) * 100');
      await execute(page);
      await expect(page.locator('#feedback')).toContainText('All checks passed');
    }
  }
  await execute(page);
  await expect(page.locator('#xp')).toContainText('560 XP');
  await page.reload();
  await expect(page.locator('#title')).toHaveText(hunts[13].title);
  await page.click('[data-view="mission"]');
  await page.click('#activityMenu > summary');
  await page.click('#progressMap');
  await expect(page.locator('#huntTotal')).toContainText('Chief mechanic');
  await expect(page.locator('#total')).toContainText('0 of 14 missions');
  await page.locator('#huntMap button').first().click();
  await expect(input(page)).toContainText('crates + tools');
  await page.click('#missionExtras > summary');
  await page.locator('#swapHunt').click();
  await expect(input(page)).toContainText('my draft');
  await expect(page.locator('#xp')).toContainText('560 XP');
});

test('Visualise replays actual memory, calls, errors and a bounded loop without scoring', async ({ page }) => {
  test.setTimeout(135000);
  await page.goto('./?week=5&hunt=1');
  const trace = async () => {
    if (!await page.locator('#visualise').isVisible()) await page.click('#codeTools > summary');
    await page.locator('#visualise').click();
    await expect(page.locator('#trace')).toBeVisible({ timeout: 95000 });
  };
  const last = () => page.locator('#traceSlider').press('End');
  await trace();
  await expect(page.locator('#traceNext')).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.locator('#traceVars')).toContainText('[2, 5, 8]');
  await page.locator('#tracePlay').click();
  await expect(page.locator('#tracePlay')).toHaveText('Pause');
  await page.locator('#tracePlay').click();
  await last();
  await expect(page.locator('#traceVars .nd-stat-card')).toHaveCount(2);
  await expect(page.locator('#traceVars')).toContainText('#1 [9, 5, 8]');
  await expect(page.locator('#traceOutput')).toContainText('[9, 5, 8] [9, 5, 8]');
  await page.locator('#tracePrev').click();
  await expect(page.locator('#traceOutput')).toHaveText('—');
  await page.locator('#traceBack').click();
  await edit(page, 'def add(x):\n    y = x + 4\n    return y\nresult = add(3)\nprint(result)');
  await trace();
  await page.locator('#traceNext').click();
  await page.locator('#traceNext').click();
  await expect(page.locator('#traceStack')).toContainText('Cell → add');
  await expect(page.locator('#traceVars')).toContainText('Local names');
  await last();
  await expect(page.locator('#traceOutput')).toHaveText('7');
  await edit(page, 'stop = (5,)\nvisited = set()');
  await trace();
  await last();
  await expect(page.locator('#traceVars')).toContainText('(5,)');
  await expect(page.locator('#traceVars')).toContainText('set()');
  await edit(page, 'def speed(t):\n    return 1 / t\nprint(speed(0))');
  await trace();
  await expect(page.locator('#traceNote')).toContainText('Line 2 · ZeroDivisionError');
  await last();
  await expect(page.locator('#traceEvent')).toContainText('ZeroDivisionError from the called function');
  await edit(page, 'power = 3\nwhile power >= 3:\n    print(power)');
  await trace();
  await expect(page.locator('#traceNote')).toContainText('first 200 steps');
  await last();
  await expect(page.locator('#traceCount')).toContainText('Step 200 / 200');
  await expect(page.locator('#traceOutput')).toContainText('3');
  await edit(page, 'x = [1, 2');
  await trace();
  await expect(page.locator('#traceNote')).toContainText('SyntaxError');
  await expect(page.locator('#traceBack')).toBeFocused();
  await expect(page.locator('#xp')).toContainText('0 XP');
  await edit(page, hunts[4].solution);
  await expect(page.locator('#trace')).toBeHidden();
  await execute(page);
  await expect(page.locator('#reward')).toContainText('Bug repaired');
});

test('Python errors, stale names, cancellation and restart', async ({ page }) => {
  test.setTimeout(120000);
  await page.goto('./?week=3');
  await expect(page.locator('#title')).toHaveText(missions[2].title);
  await edit(page, 'print(missing)');
  await execute(page);
  await expect(page.locator('#output')).toContainText('NameError');
  await expect(page.locator('#feedback')).toContainText('spelling');
  await edit(page, 'while True:\n    pass');
  await openTools(page);
  await page.locator('#runButton').click();
  await expect(page.locator('#statusText')).toContainText('Running Python');
  await page.locator('#cancelButton').click();
  await expect(page.locator('#statusText')).toContainText('Run stopped');
  await openTools(page);
  await page.locator('#runButton').click();
  await expect(page.locator('#errorClinic')).toContainText('Loops and stops', { timeout: 50000 });
  await expect(page.locator('#feedback')).toContainText('Time limit');
  await edit(page, missions[2].solution);
  await execute(page);
  await expect(page.locator('#advance')).toBeVisible();
  await edit(page, 'print(area(2, 3))');
  await execute(page);
  await expect(page.locator('#output')).toContainText('NameError');
});

test('tutor can project the starter, reveal the answer and time paired work', async ({ page }) => {
  await page.goto('./?week=8');
  await lecturerTools(page);
  await page.click('#teachExtras > summary');
  await expect(page.locator('#project')).toContainText('np.loadtxt');
  await expect(page.locator('#tutorAnswer')).toBeHidden();
  await page.locator('#debrief > summary').click();
  await expect(page.locator('#tutorAnswer')).toBeVisible();
  await page.locator('#timerButton').click();
  await expect(page.locator('#timer')).toHaveText(/2:00|1:59/);
  await page.locator('#stopTimer').click();
  await expect(page.locator('#timer')).toBeEmpty();
});

test('guided practice, a stretch question and a saved personal recommendation', async ({ page }) => {
  test.setTimeout(120000);
  await page.goto('./?week=1');
  await page.click('#predictionStep > summary');
  await page.locator('#choices button').first().click();
  await expect(page.locator('#coaching')).toContainText('Guided practice');
  await page.locator('#practiceNumber').fill('5');
  await page.locator('#coaching button').first().click();
  await expect(page.locator('#coaching')).toContainText('Add 2 three times');
  await page.locator('#practiceNumber').fill('6');
  await page.locator('#coaching button').first().click();
  await page.getByRole('button', { name: 'Return to the cell' }).click();
  await edit(page, missions[0].solution);
  await execute(page);
  await page.locator('#tryPractice').click();
  await expect(page.locator('#coaching')).toContainText('Stretch question');
  await page.locator('#practiceNumber').fill('23');
  await page.locator('#coaching button').first().click();
  await page.getByRole('button', { name: 'See my next step' }).click();
  await expect(page.locator('#pathway')).toContainText('Week 2');
  await page.reload();
  await page.click('[data-view="mission"]');
  await page.click('#activityMenu > summary');
  await page.click('#progressMap');
  await expect(page.locator('#pathway')).toContainText('Week 2');
  await page.locator('#pathway button').click();
  await expect(page.locator('#week')).toHaveValue('week-2');
  await expect(page.locator('#xp')).toContainText('50 XP');
});

const example = examples[0];
test('verified public example runs and exports coordinates', async ({ page }) => {
  test.setTimeout(120000);
  await page.goto('./?week=1');
  await openTools(page);
  await page.locator('select[data-neurodesk-example]').selectOption(example.id);
  await expect(page.locator('#fileInfo')).toContainText(example.files[0].name, { timeout: 60000 });
  await execute(page);
  await expect(page.locator('#feedback')).toContainText('All checks passed');
  const data = await download(page);
  const points = JSON.parse(data.cells[1].source.slice('points = '.length));
  expect(points.length).toBe(144);
  expect(points[1]).toEqual([100, 0]);
});

test('failed or cancelled route imports are retryable and preserve weekly work', async ({ page }) => {
  let phase = 'fail';
  await page.context().route('**/synthetic-tissue-spots.tsv*', async route => {
    if (phase === 'fail') return route.fulfill({ status: 404, headers: { 'access-control-allow-origin': '*' } });
    if (phase === 'pause') return;
    return route.continue();
  });
  test.setTimeout(90000);
  await page.goto('./?week=1');
  await openTools(page);
  const select = page.locator('select[data-neurodesk-example]');
  const state = page.locator('[data-neurodesk-examples]');
  await select.selectOption(example.id);
  await expect(state).toHaveAttribute('data-example-state', 'error');
  phase = 'pause';
  await select.selectOption(example.id);
  await page.getByRole('button', { name: 'Cancel example download' }).click();
  await expect(state).toHaveAttribute('data-example-state', 'cancelled');
  await expect(page.locator('#title')).toHaveText(missions[0].title);
  phase = 'retry';
  await select.selectOption(example.id);
  await expect(state).toHaveAttribute('data-example-state', 'ready', { timeout: 60000 });
});

test('batch notebook preparation never executes a cell', async ({ page }) => {
  await page.goto('./?week=1');
  await page.locator('#neurodesk-input-transfer').setInputFiles({
    name: 'route.csv', mimeType: 'text/csv', buffer: Buffer.from('x,y\n0,0\n3,4'),
  });
  const state = () => page.evaluate(() => globalThis.neurodeskAutomation.dispatch('snapshot'));
  await page.evaluate(async () => {
    await globalThis.neurodeskAutomation.dispatch('adopt', { role: 'dataset' });
    await globalThis.neurodeskAutomation.dispatch('start', {});
  });
  await expect.poll(async () => (await state()).state).toBe('succeeded');
  expect((await state()).report.provenance.executed).toBe(false);
  await expect(page.locator('#cellNumber')).toHaveText('[ ]');
});
