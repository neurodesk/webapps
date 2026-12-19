import { semesterKey } from '../src/save-keys.js';
// Temporary classroom with a separate display. A real Python cell powers each leg.
import assert from 'node:assert/strict';
import { chromium, expect } from '@playwright/test';
import { createRequire } from 'node:module';
import { faulty, relayTask, olympics, titleOf } from '../src/campaign.js';
import { readRecording } from '../src/studio.js';
import { readFile } from 'node:fs/promises';

const url = process.env.COURSE_TEST_URL || 'http://127.0.0.1:49771/';
const browser = await chromium.launch(),
  frames = [],
  errors = [];
async function visit(query, student = false) {
  const p = await browser.newPage({ serviceWorkers: 'block', viewport: { width: 1370, height: 966 } });
  p.setDefaultTimeout(26000);
  p.on('pageerror', (e) => errors.push(e.message));
  if (student)
    p.on('websocket', (ws) =>
      ws.on('framereceived', ({ payload }) => {
        if (payload !== 'pong') frames.push(JSON.parse(payload));
      }),
    );
  await p.goto(url + query);
  await p.locator('#lectureWeek').waitFor({ state: 'attached' });
  return p;
}
const click = (p, id) => p.locator('#' + id).click();
const see = (p, id, label) => expect(p.locator('#' + id)).toContainText(label, { timeout: 27000 });
const teacher = await visit('?live=1&week=14');
const launch = async (kind) => {
  await teacher.locator('#campaignGame').selectOption(kind);
  await click(teacher, 'launchCampaign');
  await see(teacher, 'campaignStage', titleOf(kind));
};
const latest = (kind) => frames.findLast((r) => r.campaign?.kind === kind).campaign;
const submit = async (p) => {
  await click(p, 'sendCampaign');
  await see(p, 'campaignReceipt', 'recorded');
};
async function audit(p) {
  if (!url.startsWith('http://127.0.0.1')) return;
  if (!(await p.evaluate(() => !!window.axe)))
    await p.addScriptTag({ path: createRequire(import.meta.url).resolve('axe-core/axe.min.js') });
  const violations = await p.evaluate(async () =>
    (
      await window.axe.run('#campaignStage', {
        runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'] },
      })
    ).violations.map((v) => [v.id, v.nodes.map((n) => n.target)]),
  );
  assert.deepEqual(violations, []);
}
try {
  await click(teacher, 'createRoom');
  await see(teacher, 'classCode', 'Room ');
  const code = (await teacher.locator('#classCode').innerText()).split(' ')[1];
  const opening = teacher.context().waitForEvent('page');
  await click(teacher, 'openDisplay');
  const screen = await opening;
  screen.on('pageerror', (e) => errors.push(e.message));
  await teacher.locator('#campaignSetup summary').click();
  const students = [];
  for (let i = 0; i < 3; i++) {
    const p = await visit('?room=' + code, true);
    await p.locator('#lowData').check();
    await click(p, 'joinRoom');
    await p.locator('#arena:visible').waitFor();
    students.push(p);
  }
  const [a, b, c] = students;
  await teacher.locator('#liveWeek').selectOption('14');
  await launch('diagnose');
  await click(teacher, 'deskLabel');
  await audit(teacher);
  await audit(a);
  for (const p of students) {
    for (let i = 0; i < 3; i++) await p.locator('#prePick' + i).selectOption('0');
    await submit(p);
    if (p !== c) assert.ok(!(await teacher.locator('#campaignDesk').innerText()));
  }
  await see(teacher, 'campaignDesk', 'correct by question');
  await click(teacher, 'sealCampaign');
  await see(a, 'campaignStage', 'Answer');
  await expect(screen.locator('body')).toContainText('Answer', { timeout: 20000 });
  await launch('demo');
  await see(a, 'campaignStage', 'Code along');
  const demo = teacher.locator('#campaignStage');
  await expect(demo.locator('summary').filter({ hasText: 'Try another input' })).toBeVisible();
  await demo.getByText('Record a coding replay · private screen', { exact: true }).click();
  await click(teacher, 'recordDemo');
  await teacher.locator('#codeAlong').fill('print(759)');
  await click(teacher, 'broadcastDemo');
  await see(a, 'campaignStage', 'print(759)');
  await click(a, 'forkDemo');
  await a.locator('#codeAlong').fill('print("MY_LOCAL_ONLY")');
  await teacher.locator('#recordPrompt').fill('Change the total');
  await teacher.locator('#recordTarget').fill('927364');
  await click(teacher, 'recordCheckpoint');
  await teacher.locator('#syncDemo').check();
  await teacher.locator('#codeAlong').fill('print(800)');
  await see(a, 'campaignStage', 'print(800)');
  await expect(a.locator('#codeAlong')).toHaveValue('print("MY_LOCAL_ONLY")');
  const wait = teacher.waitForEvent('download');
  await click(teacher, 'recordExport');
  const recording = readRecording(await readFile(await (await wait).path(), 'utf8'));
  assert.ok(recording.some((f) => f.output === '927364'));
  assert.equal(recording.at(-1).code, 'print(800)');
  await expect(screen.locator('body')).toContainText('print(800)', { timeout: 20000 });
  await teacher.locator('#codeAlong').fill('print(801)');
  await see(a, 'campaignStage', 'print(801)');
  await click(teacher, 'buildTheatre');
  await expect(teacher.locator('#revealLine')).toBeEnabled({timeout:90000});
  await click(teacher,'revealLine');
  await see(a,'campaignStage','Predict line 1');
  await a.fill('#myLineGuess','PREDICTION_PRIVATE');
  assert(!(await screen.locator('body').innerText()).includes('PREDICTION_PRIVATE'));
  await expect(teacher.locator('#revealLine')).toBeEnabled();
  await click(teacher,'revealLine');
  await see(a,'campaignStage','Trace complete');
  await see(a,'campaignStage','PREDICTION_PRIVATE');
  await expect(screen.locator('body')).toContainText('Output so far · 801');
  await click(teacher, 'sealCampaign');
  await see(a, 'campaignStage', 'closed');
  await expect(a.locator('#campaignCopies')).toContainText('MY_LOCAL_ONLY');
  await teacher.locator('#campaignCopies > summary').click();
  const saved = teacher.waitForEvent('download');
  await teacher.locator('#campaignCopies button').filter({ hasText: 'Download replay' }).click();
  const archived = readRecording(await readFile(await (await saved).path(), 'utf8'));
  assert.equal(archived.at(-1).code, 'print(801)');
  await launch('market');
  await expect(a.locator('#campaignCopies')).toContainText('MY_LOCAL_ONLY');
  await a.locator('#offerExpr').fill('x + 817362');
  await submit(a);
  await see(teacher, 'campaignDesk', '817362');
  await expect(screen.locator('body')).not.toContainText('817362');
  assert.ok(!JSON.stringify(frames).includes('817362'));
  await click(teacher, 'rejectTool1');
  await see(a, 'campaignReceipt', 'declined');
  await b.locator('#offerExpr').fill('x + 38');
  await submit(b);
  await click(teacher, 'approveTool2');
  await click(a, 'copyTool2');
  await expect(a.locator('#tradeCell')).toHaveValue(/tool_2/);
  await click(a, 'testTools');
  await expect(a.locator('#campaignFeedback')).toContainText('43', { timeout: 90000 });
  await click(teacher, 'sealCampaign');
  await expect(a.locator('#offerExpr')).toHaveCount(0);
  await expect(a.locator('#tradeCell')).toHaveValue(/tool_2/);
  await launch('breakCode');
  await expect(a.locator('#campaignCopies')).toContainText('tool_2');
  await see(c, 'campaignStage', 'Break My Code');
  const q = faulty(latest('breakCode'));
  await c.locator('#testX').fill(String(q.example));
  await c.locator('#testY').fill(String(q.correct(q.example)));
  await submit(c);
  await see(teacher, 'campaignStage', '1 submitted');
  await click(teacher, 'sealCampaign');
  await see(a, 'campaignStage', '#1');
  await launch('olympics');
  await see(a, 'campaignStage', 'Rover Olympics');
  const race = olympics(latest('olympics'));
  await a.locator('#campaignPython').fill(race.solution);
  await click(a, 'runCampaign');
  await expect(a.locator('#campaignFeedback')).toContainText('Accuracy 100', { timeout: 90000 });
  await submit(a);
  await see(teacher, 'campaignStage', '1 submitted');
  await click(teacher, 'sealCampaign');
  await see(a, 'campaignStage', 'points');
  await launch('relay');
  await see(teacher, 'campaignDesk', '3 still to contribute');
  await b.locator('#campaignPython').fill('# UNFINISHED_WORK');
  for (const [i, p] of students.entries()) {
    await see(p, 'campaignStage', 'Leg ' + (i + 1));
    const e = latest('relay');
    assert.equal(e.week, 14);
    assert.equal(e.stage, i);
    const task = relayTask(e);
    await p.locator('#campaignPython').fill(task.solution + '\n# LOCAL_ONLY_CODE');
    await click(p, 'runCampaign');
    await expect(p.locator('#campaignFeedback')).toContainText('Ready for handoff', { timeout: 90000 });
    await submit(p);
    await see(teacher, 'campaignStage', i + 1 + ' contributors');
    await click(teacher, 'sealCampaign');
    if (i === 0) await expect(b.locator('#campaignCopies')).toContainText('UNFINISHED_WORK');
    await expect(p.locator('#campaignCopies')).toContainText('LOCAL_ONLY_CODE');
  }
  await see(a, 'campaignStage', 'Liftoff');
  await expect(screen.locator('body')).toContainText('Liftoff', { timeout: 20000 });
  for (const marker of [
    'MY_LOCAL_ONLY',
    'UNFINISHED_WORK',
    '"waiting":[',
    'LOCAL_ONLY_CODE',
    '927364',
    '817362',
    '"term":',
    '"campaignDesk":',
    '"picks":',
    '"offers":',
    '"rates":',
    '"earlier":',
  ])
    assert.ok(!JSON.stringify(frames).includes(marker), marker);
  // me.correct belongs to the older scored rounds. The diagnostic never shares correct counts.
  for (const f of frames) {
    assert.equal(f.campaign?.correct, undefined);
    assert.equal(f.correct, undefined);
    if (f.me?.correct !== undefined) assert.equal(f.me.correct, 0);
  }
  for (const { campaign: e } of frames) if (e && !e.closed) assert.ok(!e.winners && !e.handoff && !e.summary);
  assert.deepEqual(errors, []);
  await click(teacher, 'leaveRoom');
  await click(teacher, 'endClass');
  await a.locator('#lounge:visible').waitFor();
  assert.equal(await a.locator('#campaignCopies pre').count(), 0);
  const record = await teacher.evaluate(
    (key) => Object.values(JSON.parse(localStorage.getItem(key)).records)[0], semesterKey,
  );
  assert.equal(record.relays, 8192);
  assert.equal(record.surveys[0][1], 3);
  console.log(
    'Campaign verified · 6 activities, 3 students, projector, recorded demo, sealed rankings, moderated functions, Python relay, semester report and ' +
      frames.length +
      ' student frames.',
  );
} finally {
  if (await teacher.locator('#arena').isVisible())
    await teacher.evaluate(() => document.querySelector('#endClass').click()).catch(() => {});
  await browser.close();
}
