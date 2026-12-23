import { semesterKey } from '../src/save-keys.js';
// Synthetic temporary classroom. Capture every public frame, including patches.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { chromium, expect } from '@playwright/test';
import { component, stationCard, showdown } from '../src/voyage-data.js';

const site = process.env.COURSE_TEST_URL || 'http://127.0.0.1:49771/';
const browser = await chromium.launch(),
  errors = [],
  publicFrames = [];
async function accessible(p, selectors) {
  if (!site.startsWith('http://127.0.0.1')) return;
  await p.addScriptTag({ path: createRequire(import.meta.url).resolve('axe-core/axe.min.js') });
  const issues = await p.evaluate(async (context) => {
    const results = await window.axe.run(context, {
      runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'] },
    });
    return results.violations.flatMap((v) => v.nodes.map((n) => [v.id, n.target]));
  }, selectors);
  assert.deepEqual(issues, []);
}
async function visit(query, student = false) {
  const p = await browser.newPage({ serviceWorkers: 'block', viewport: { width: 1350, height: 900 } });
  p.setDefaultTimeout(23000);
  p.on('pageerror', (e) => errors.push(e.message));
  if (student)
    p.on('websocket', (socket) =>
      socket.on('framereceived', ({ payload }) => {
        if (payload !== 'pong') publicFrames.push(JSON.parse(payload));
      }),
    );
  await p.goto(site + query);
  await p.locator('#lectureWeek').waitFor({ state: 'attached' });
  return p;
}
const host = await visit('?live=1&week=1');
const click = (p, s) => p.locator('#' + s).click();
const see = (p, s, text) => expect(p.locator('#' + s)).toContainText(text, { timeout: 24000 });
const launch = async (kind, title) => {
  await host.locator('#liveActivity').selectOption(kind);
  await click(host, 'launchVoyage');
  await see(host, 'voyageStage', title);
};
const seal = async () => {
  await see(host, 'voyageStage', '3 contributors');
  await click(host, 'sealVoyage');
  await see(host, 'voyageStage', 'closed');
};
try {
  await click(host, 'createRoom');
  await see(host, 'classCode', 'Room ');
  const code = (await host.locator('#classCode').innerText()).split(' ')[1];
  const opened = host.context().waitForEvent('page');
  await click(host, 'openDisplay');
  const display = await opened;
  await host.locator('#activityLaunchers summary').filter({ hasText: 'Voyage activities' }).click();
  await launch('council', 'Crew decision');
  assert.equal(
    await host.evaluate(
      (key) => Object.keys(JSON.parse(localStorage.getItem(key))?.records || {}).length, semesterKey,
    ),
    0,
    'Solo rehearsal does not count as a lecture',
  );
  const people = [];
  for (let i = 0; i < 3; i++) {
    const p = await visit('?room=' + code, true);
    await p.locator('#lowData').check();
    await click(p, 'joinRoom');
    await p.locator('#arena:visible').waitFor();
    people.push(p);
  }
  const [a, b] = people;
  await see(host, 'readySummary', '3 on demand');
  await click(a, 'cast1');
  await see(a, 'voyagerNote', 'Vote recorded · B');
  for (const [i, p] of people.entries()) await click(p, 'cast' + (i ? 1 : 0));
  await see(a, 'voyagerNote', 'Vote recorded · A');
  await seal();
  await see(a, 'voyageStage', 'Course set');
  await see(a, 'voyageStage', 'Your vote');
  await see(a, 'voyageStage', '1 / 3 · 33%');
  await expect(display.locator('body')).toContainText('Course set', { timeout: 15000 });
  await expect(display.locator('body')).not.toContainText('Your vote');
  await host.locator('#liveWeek').selectOption('2');
  await launch('assembly', 'Build a rover');
  await Promise.all(people.map((p) => see(p, 'voyageStage', 'shortcut')));
  await click(host, 'paperLive');
  await Promise.all(people.map((p) => see(p, 'classPauseStatus', 'Switch to paper')));
  await see(a, 'voyageControl', 'Use paper');
  await expect(display.locator('body')).toContainText('Use paper', { timeout: 15000 });
  await click(host, 'pauseLive');
  await Promise.all(people.map(async (p) => {
    await see(p, 'classPauseStatus', 'resumed');
    await expect(p.locator('#crewPart')).toBeVisible({ timeout: 15000 });
  }));
  for (let i = 0; i < 4; i++) {
    const p = people[i % 3];
    const task = component(2, 2, i);
    const code = task.solution + '\n# LOCAL_ONLY_CODE';
    const editor = p.locator('#voyageStage textarea');
    await p.locator('#crewPart').selectOption(String(i));
    await expect(p.locator('#crewPart')).toHaveValue(String(i));
    await see(p, 'voyageStage', task.goal);
    await editor.fill(code);
    await expect(editor).toHaveValue(code);
    await click(p, 'runSystem');
    // Check the actual Python result before the submission control. On failure
    // the report now contains the selected part and visible status.
    const note = p.locator('#voyagerNote');
    await expect(note, task.title + ' run started').not.toBeEmpty({ timeout: 12000 });
    await expect(note, task.title + ' run completed').not.toHaveText(/^(Preparing|Running) Python/, { timeout: 100000 });
    await expect(note, task.title).toHaveText('Output · ' + task.expected.join(', ') + ' · Ready to submit.');
    await expect(p.locator('#sendSystem')).toBeEnabled();
    console.log('Verified rover system', task.title, task.expected);
    await click(p, 'sendSystem');
    await see(p, 'voyagerNote', 'System fitted');
  }
  await see(host, 'voyageStage', '1 complete rovers');
  await host.locator('#deskLabel').click();
  await launch('probe', 'Concept check');
  for (const p of people) await click(p, 'cast0');
  await see(host, 'privateVoyage', 'Possible misconception');
  await seal();
  await launch('again', 'Follow-up check');
  for (const p of people) await click(p, 'cast0');
  await seal();
  if (!await a.locator('#classSettings').evaluate(el => el.open)) await a.click('#classSettings > summary');
  await a.getByText('Write a student challenge', { exact: true }).click();
  for (const [i, text] of ['PENDING_SAMPLE 6 * 3', '9', '18', '63', 'SOLUTION_SAMPLE repeated addition'].entries())
    await a.locator('#puzzleText' + i).fill(text);
  await a.locator('#puzzleKey').selectOption('1');
  await a.locator('#allowReuse').check();
  await click(a, 'submitPuzzle');
  await see(host, 'privateVoyage', 'PENDING_SAMPLE');
  await host.locator('#publishPuzzle1').focus();
  if (!await b.locator('#classSettings').evaluate(el => el.open)) await b.click('#classSettings > summary');
  await b.getByText('Write a student challenge', { exact: true }).click();
  for (const [i, text] of ['SECOND_SAMPLE 2 * 3', '6', '5', '23', 'Repeated addition'].entries())
    await b.locator('#puzzleText' + i).fill(text);
  await click(b, 'submitPuzzle');
  await see(host, 'privateVoyage', 'SECOND_SAMPLE');
  await expect(host.locator('#publishPuzzle1')).toBeFocused();
  await accessible(host, '#privateVoyage, #voyageStage, #voyageControl, #activityLaunchers');
  await accessible(a, '#voyageStage, #voyageControl');
  await expect(host.locator('#savePuzzle2')).toHaveCount(0);
  await click(host,'savePuzzle1');
  await see(host,'bankStatus','saved');
  await click(host, 'dismissPuzzle2');
  await expect(host.locator('#dismissPuzzle2')).toHaveCount(0, { timeout: 15000 });
  assert.ok(!JSON.stringify(publicFrames).includes('PENDING_SAMPLE'));
  await expect(display.locator('body')).not.toContainText('PENDING_SAMPLE');
  await click(host, 'publishPuzzle1');
  await see(b, 'voyageStage', 'PENDING_SAMPLE');
  assert.ok(!JSON.stringify(publicFrames).includes('SOLUTION_SAMPLE'));
  for (const p of people) await click(p, 'cast1');
  await seal();
  await see(b, 'voyageStage', 'SOLUTION_SAMPLE');
  for (const p of people) await click(p, 'ratePuzzle4');
  await see(host, 'voyageStage', '4.0 / 5');
  await host.click('[aria-controls="deskTools"]');
  await host.locator('#voyageTools summary').filter({hasText:'PENDING_SAMPLE'}).click();
  await click(host,'playBank0');
  await expect(b.locator('#cast0')).toBeVisible({timeout:12000});
  await expect(b.locator('#voyageStage')).not.toContainText('SOLUTION_SAMPLE');
  for(const p of people)await click(p,'cast0');
  await seal();
  await launch('duel', 'Algorithm showdown');
  for (const [i, p] of people.entries()) {
    await p.locator('#voyageStage textarea').fill(i === 0 ? showdown.solution : 'samples = [' + (i + 2) + ']*4');
    await click(p, 'runSystem');
    await expect(p.locator('#sendSystem')).toBeEnabled({ timeout: 100000 });
    await click(p, 'sendSystem');
    await see(p, 'voyagerNote', 'Policy recorded');
  }
  assert.ok(!JSON.stringify(publicFrames).includes('"waves"'));
  await seal();
  await see(a, 'voyageStage', 'Your policy');
  await expect(display.locator('body')).toContainText('Reveal the three', { timeout: 15000 });
  await launch('return', 'Return to Earth');
  for (const [i, p] of people.entries())
    await expect(p.locator('#earthStation')).toHaveValue(String(i), { timeout: 18000 });
  for (let i = 0; i < 13; i++) {
    const p = people[i % 3];
    await p.locator('#earthStation').selectOption(String(i));
    await p.locator('#stationValue').fill(stationCard(i + 1, i === 1 ? 2 : 0).answer);
    await click(p, 'sendStation');
    await see(p, 'voyagerNote', 'repair counted');
  }
  await see(host, 'voyageStage', 'Touchdown');
  await click(host, 'slowLive');
  await expect(host.locator('#slowLive')).toHaveAttribute('aria-pressed', 'true');
  await click(host, 'pauseLive');
  await see(a, 'voyageControl', 'paused');
  await click(host, 'pauseLive');
  await see(a, 'voyageStage', 'Touchdown');
  const serialized = JSON.stringify(publicFrames);
  for (const key of [
    '"term":',
    '"insight":',
    '"readiness":',
    '"puzzles":',
    'LOCAL_ONLY_CODE',
    '"policy":',
    '"secret":',
  ])
    assert.ok(!serialized.includes(key), key);
  assert.deepEqual(errors, []);
  await click(host, 'leaveRoom');
  await click(host, 'endClass');
  await a.locator('#lounge:visible').waitFor();
  const term = await host.evaluate((key) => JSON.parse(localStorage.getItem(key)),semesterKey);
  const [sample] = Object.values(term.records);
  assert.deepEqual(
    sample.insights.map((q) => q.correct),
    [0, 3],
  );
  assert.equal(sample.decisions[0], 2);
  console.log(
    'Homeward verified · 3 students, projection, readiness, pause, crew, 2 concept checks, moderation, sealed algorithms and 13 return systems. Public frames inspected · ' +
      publicFrames.length,
  );
} finally {
  if (await host.locator('#arena').isVisible())
    await host.evaluate(() => document.querySelector('#endClass').click()).catch(() => {});
  await browser.close();
}
