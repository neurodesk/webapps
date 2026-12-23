import { lecturerTools } from '../e2e/course-navigation.js';
// Positive classroom flow only. Permission rejection and bad inputs are tested locally.
import assert from 'node:assert/strict';
import { chromium, expect } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { titleOf } from '../src/campaign.js';
import { design } from '../src/contests.js';
const url = process.env.COURSE_TEST_URL || 'http://127.0.0.1:49771/';
const browser = await chromium.launch(),
  errors = [],
  student = [],
  staff = [];
async function visit(query, frames) {
  const p = await browser.newPage({ serviceWorkers: 'block', viewport: { width: 1390, height: 945 } });
  p.setDefaultTimeout(27000);
  p.on('pageerror', (e) => errors.push(e.message));
  if (frames)
    p.on('websocket', (ws) =>
      ws.on('framereceived', ({ payload }) => {
        if (payload !== 'pong') frames.push(JSON.parse(payload));
      }),
    );
  await p.goto(url + query);
  return p;
}
const click = (p, id) => p.locator('#' + id).click();
const see = (p, id, s) => expect(p.locator('#' + id)).toContainText(s, { timeout: 26000 });
const host = await visit('?live=1&week=8');
const seal = () => click(host, 'sealCampaign');
async function revealThenAdvance() {
  // Inspect synchronously, before even a loopback server can acknowledge the click.
  const blocked = await host.locator('#sealCampaign').evaluate((button) => {
    button.click();
    return ['sealCampaign', 'advancePlan', 'pilotSuggest', 'launchCampaign'].every(
      (id) => document.getElementById(id).disabled,
    );
  });
  assert(blocked, 'Hold the next activity until the room confirms the reveal');
  await click(host, 'advancePlan');
}
try {
  await lecturerTools(host);
  await host.locator('#lectureWeek').selectOption('8');
  await host.click('#teachTemplates > summary');
  await host.getByText('Preview another activity', { exact: true }).click();
  await host.click('#weeklyRoute');
  await click(host, 'runPlan');
  await see(host, 'pilotPanel', 'telemetry');
  await see(host, 'campaignStage', 'Pre-lecture check');
  const code = (await host.locator('#classCode').innerText()).split(' ')[1];
  const a = await visit('?room=' + code, student);
  await a.locator('#lowData').check();
  await click(a, 'joinRoom');
  await see(a, 'campaignStage', 'Pre-lecture check');
  await click(host, 'deskLabel');
  await host.click('[aria-controls="deskTools"]');
  await host.locator('summary').filter({ hasText: 'Tutor co-hosts' }).click();
  const download = host.waitForEvent('download');
  await click(host, 'inviteTutor');
  const key = await readFile(await (await download).path());
  const t = await visit('?assist=1', staff);
  await t.locator('#tutorKey').setInputFiles({ name: 'invite.json', mimeType: 'application/json', buffer: key });
  await see(t, 'assistStatus', 'Connected');
  await see(host, 'staffStatus', 'private');
  await a.locator('#wallBox summary').click();
  await a.locator('#wallText').fill('Can we trace a column?');
  await click(a, 'askQuestion');
  await see(t, 'approve1', 'Approve');
  assert(!JSON.stringify(student).includes('trace a column'));
  await click(t, 'approve1');
  await see(a, 'questionWall', 'trace a column');
  await revealThenAdvance();
  await see(a, 'campaignStage', 'Code along');
  await click(a, 'forkDemo');
  await a.locator('#codeAlong').fill('print("LOCAL_FORK")');
  await a.reload();
  await see(a, 'campaignStage', 'Recovered');
  await expect(a.locator('#codeAlong')).toHaveValue('print("LOCAL_FORK")');
  await revealThenAdvance();
  await see(a, 'currentSlide', 'First check');
  await host.reload();
  await see(host, 'advancePlan', 'Close check and show results');
  await click(host, 'advancePlan');
  await see(a, 'listen', 'Check closed');
  await see(host, 'currentSlide', 'Check closed · No responses received.');
  await see(host, 'advancePlan', 'Worked example');
  await host.click('#otherActivities > summary');
  await host.locator('#campaignSetup summary').click();
  for (const kind of ['defence', 'mystery', 'hack', 'auction', 'court']) {
    await host.locator('#campaignGame').selectOption(kind);
    await click(host, 'launchCampaign');
    await see(a, 'campaignStage', titleOf(kind));
    if (kind === 'auction' || kind === 'court') {
      if (kind === 'auction') await a.locator('#bid0').selectOption('12');
      else {
        await a.locator('#courtChoice').selectOption('1');
        await a.locator('#courtTest').selectOption('0');
      }
      await click(a, 'sendCampaign');
      await see(a, 'campaignReceipt', 'recorded');
      await seal();
      if (kind === 'auction') await see(a, 'campaignStage', 'Dawn (12)');
      else await see(a, 'campaignStage', 'backs B');
    }
    if (kind === 'court') await a.locator('#courtChoice').selectOption('0');
    else {
      const e = student.findLast((s) => s.campaign?.kind === kind).campaign;
      await a.locator('#campaignPython').fill(design(e, 0).solution);
      await click(a, 'runCampaign');
      await expect(a.locator('#sendCampaign')).toBeEnabled({ timeout: 100000 });
      if (kind === 'defence' || kind === 'hack') await expect(a.locator('#campaignStage canvas')).toBeVisible();
    }
    await click(a, 'sendCampaign');
    await see(a, 'campaignReceipt', 'recorded');
    await seal();
    await see(a, 'campaignStage', 'Supply drop unlocked');
  }
  await click(host, 'slide-paper');
  await see(a, 'currentSlide', 'Handwritten challenge');
  await click(host, 'roundControl');
  await a.locator('#voteList button').first().click();
  await see(host, 'classGoal', '1 of 1');
  await click(host, 'roundControl');
  await see(a, 'roundLabel', 'Coding challenge');
  await click(a, 'raiseHand');
  await click(t, 'assist1');
  await see(a, 'askSupport', 'Tutor 1 assigned');
  await see(t, 'assist1', 'Resolve');
  await click(t, 'assist1');
  await expect(a.locator('#askSupport')).not.toContainText('assigned', { timeout: 12000 });
  if (!(await host.locator('#desk').evaluate((e) => e.open))) await click(host, 'deskLabel');
  await host.click('[aria-controls="deskStudents"]');
  await see(host, 'misses', 'Coding heatmap');
  await host.click('[aria-controls="deskTools"]');
  const summary = host.locator('summary').filter({ hasText: 'Tutor co-hosts' });
  if (!(await host.locator('#revokeTutor').isVisible())) await summary.click();
  await click(host, 'pauseLive');
  await see(host, 'classPauseStatus', 'paused');
  await see(t, 'assistStatus', 'Paused');
  await click(host, 'revokeTutor');
  await see(t, 'assistStatus', 'ended');
  assert(!JSON.stringify(student).includes(JSON.parse(key).key));
  assert(!JSON.stringify(staff).includes('LOCAL_FORK'));
  for (const frame of staff)
    assert(
      Object.keys(frame).every((k) => ['tutor', 'phase', 'round', 'paused', 'requests', 'questions'].includes(k)),
    );
  for (const frame of student) assert(!frame.tutorFile && !frame.staff && !frame.rows && !frame.campaignDesk);
  assert.deepEqual(errors, []);
  await click(host, 'leaveRoom');
  await click(host, 'endClass');
  await a.locator('#lounge:visible').waitFor();
  console.log(
    'Week 8 plan, tutor device and revocation, classroom recovery, five contests, Python, paper and private heatmap passed.',
  );
} finally {
  if (await host.locator('#arena').isVisible())
    await host.evaluate(() => document.querySelector('#endClass').click()).catch(() => {});
  await browser.close();
}
