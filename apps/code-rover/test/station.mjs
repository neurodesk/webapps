import { lecturerTools } from '../e2e/course-navigation.js';
// A complete teaching rehearsal using only temporary rooms and synthetic answers.
import { chromium, expect } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import assert from 'node:assert/strict';
import { specimen } from '../src/rescue-cases.js';
import { progressKey } from '../src/save-keys.js';
const base = process.env.COURSE_TEST_URL || 'http://127.0.0.1:49771/';
const browser = await chromium.launch();
const errors = [],
  frames = new Map();
async function visit(q) {
  const page = await browser.newPage({ serviceWorkers: 'block' });
  page.setDefaultTimeout(18000);
  frames.set(page, []);
  page.on('pageerror', (err) => {
    console.error(err.stack);
    errors.push(err.message);
  });
  page.on('websocket', (ws) =>
    ws.on('framereceived', ({ payload }) => {
      if (payload !== 'pong') frames.get(page).push(JSON.parse(payload));
    }),
  );
  await page.goto(base + q);
  return page;
}
const click = (page, id) => page.locator('#' + id).click();
const see = (page, id, text) =>
  expect(page.locator(id === 'body' ? id : '#' + id)).toContainText(text, { timeout: 20000 });
const select = (page, id, v) => page.selectOption('#' + id, String(v));
const host = await visit('?week=8');
const accept = () => host.once('dialog', (d) => d.accept());
const next = () => click(host, 'sealCampaign');
try {
  await lecturerTools(host);
  await host.click('#teachTemplates > summary');
  await select(host, 'lectureWeek', 8);
  await host.getByText('Preview another activity', { exact: true }).click();
  await click(host, 'rescuePlan');
  await click(host, 'runPlan');
  await see(host, 'campaignStage', 'Predict and vote');
  console.log('Aster plan started');
  const code = (await host.locator('#classCode').innerText()).split(' ')[1];
  const students = [];
  for (let i = 0; i < 3; i++) {
    const p = await visit('?room=' + code);
    await p.locator('#lowData').check();
    await click(p, 'joinRoom');
    await select(p, 'rescueVote', 1);
    await p.fill('#fieldAnswer', '-1');
    await click(p, 'sendCampaign');
    await see(p, 'campaignReceipt', 'recorded');
    students.push(p);
  }
  await see(host, 'campaignStage', '3 submitted');
  await host.reload({ waitUntil: 'domcontentloaded' });
  await see(host, 'campaignStage', '3 submitted');
  const opened = host.context().waitForEvent('page');
  await click(host, 'openDisplay');
  const display = await opened;
  display.on('pageerror', (e) => {
    console.log(e.stack);
    errors.push(e.message);
  });
  await click(display, 'bigStage');
  await expect(display.locator('img')).toBeHidden();
  await expect(host.locator('#desk')).toHaveAttribute('open', '');
  await host.click('[aria-controls="deskTools"]');
  await host.locator('summary').filter({ hasText: 'Tutor co-hosts' }).click();
  const download = host.waitForEvent('download');
  await click(host, 'inviteTutor');
  const buffer = await readFile(await (await download).path());
  const tutor = await visit('?assist=1');
  await tutor.locator('#tutorKey').setInputFiles({ name: 'tutor.json', mimeType: 'application/json', buffer });
  await next();
  const [a, b] = students;
  await see(host, 'campaignDesk', 'First prediction · 0 / 3');
  await select(a, 'roomZone', 4);
  await click(a, 'callTutor');
  await see(host, 'tutorZones', 'Middle centre');
  await see(tutor, 'assist1', 'Claim');
  await host.click('[aria-controls="deskStudents"]');
  await click(host, 'visit1');
  await see(a, 'myZone', 'Tutor 1 coming');
  await see(tutor, 'assist1', 'Resolve');
  await click(tutor, 'assist1');
  await expect(a.locator('#myZone')).toHaveText('', { timeout: 16000 });
  console.log('Private visit assigned and cleared');
  const e = frames
    .get(a)
    .map((x) => x.campaign)
    .find((x) => x?.kind === 'lifeline' && x.stage === 1);
  assert(e?.route === 1);
  await Promise.all(
    students.map(async (p, i) => {
      const solution = specimen(8, e.caseId, i, 1).solution + '\n# PRIVATE_STUDENT_TEXT';
      if (i === 1) {
        await select(p, 'myLane', 2);
        await p.fill('#campaignPython', '# saved project');
        await select(p, 'myLane', 0);
        await p.fill('#campaignPython', '# saved outline');
      }
      await select(p, 'myLane', i);
      await p.fill('#campaignPython', solution);
      if (i === 1) {
        await p.reload();
        await expect(p.locator('#campaignPython')).toHaveValue(solution, { timeout: 20000 });
        await expect(p.locator('#myLane')).toHaveValue('1');
        for (const [v, text] of [
          [0, '# saved outline'],
          [2, '# saved project'],
          [1, solution],
        ]) {
          await select(p, 'myLane', v);
          await expect(p.locator('#campaignPython')).toHaveValue(text);
        }
      }
      await click(p, 'runRescue');
      await expect(p.locator('#campaignFeedback')).toContainText('All readings matched', { timeout: 85000 });
      await click(p, 'sendCampaign');
      await see(p, 'campaignReceipt', 'recorded');
    }),
  );
  await see(host, 'campaignStage', '3 submitted');
  await next();
  await see(host, 'campaignDesk', 'Coding · 3 / 3');
  await see(display, 'body', 'Paper checkpoint');
  for (const p of students) {
    await p.fill('#fieldAnswer', '0');
    await click(p, 'sendCampaign');
    await see(p, 'campaignReceipt', 'recorded');
  }
  await see(host, 'campaignStage', '3 submitted');
  await next();
  await see(display, 'body', 'Paper answer');
  await see(host, 'campaignDesk', 'Paper · 0 / 3');
  await see(b, 'campaignStage', 'Paper answer');
  const record = await b.evaluate((k) => JSON.parse(localStorage.getItem(k))['sortie-8'], progressKey);
  assert.deepEqual(record.log.slice(3, 8), [1, 1, 2, 1, 1]);
  console.log('Three NumPy pathways, reload, common paper and recap passed');
  await click(host, 'advancePlan');
  await click(host, 'takeBranch0');
  await expect(a.locator('#campaignStage')).toBeHidden();
  await click(host, 'advancePlan');
  await host.locator('#syncDemo').check();
  await host.fill('#codeAlong', 'n = 83\nprint(n + 2)');
  await see(display, 'body', 'n = 83');
  await click(display, 'nextCode');
  await expect(display.locator('mark')).toHaveText('n = 83');
  await next();
  await expect(host.locator('#sealCampaign')).toBeHidden();
  await click(host, 'advancePlan');
  await see(a, 'campaignStage', 'Design the qualifier');
  await click(a, 'tile3');
  await a.locator('#mapConsent').check();
  await click(a, 'sendCampaign');
  await see(a, 'campaignStage', 'Pending lecturer review');
  await expect(host.locator('#sealCampaign')).toBeDisabled();
  await expect(host.locator('#campaignDesk canvas')).toBeVisible();
  accept();
  await click(host, 'publishTrack1');
  await see(display, 'body', 'Qualifying');
  console.log('Plan branch, projected code and map approval passed');
  const rover = `def steer(x, y, grid):
    queue = [(7,4)]
    move = {(7,4): 0}
    for a,b in queue:
        for d,(u,v) in enumerate([(a-1,b),(a,b-1),(a+1,b),(a,b+1)]):
            if 0<=u<8 and 0<=v<5 and grid[v][u]!='#' and (u,v) not in move:
                move[u,v] = d
                queue.append((u,v))
    return move.get((x,y),0)`;
  await Promise.all(
    students.map(async (p, i) => {
      await select(p, 'raceGear', i);
      await p.fill('#campaignPython', rover);
      await click(p, 'runHeats');
      await expect(p.locator('#campaignFeedback')).toContainText('Qualified for entry', { timeout: 50000 });
      await p.locator('#raceConsent').check();
      await click(p, 'sendCampaign');
      await see(p, 'campaignReceipt', 'recorded');
    }),
  );
  await see(host, 'campaignStage', '3 submitted');
  await next();
  await see(display, 'body', 'Circuit champion');
  await click(display, 'raceHeat0');
  await expect(display.locator('canvas')).toBeVisible();
  for (const p of [host, ...students, tutor])
    for (const f of frames.get(p)) {
      const text = JSON.stringify(f);
      assert(!text.includes('PRIVATE_STUDENT_TEXT'));
      if (p !== host) assert(!f.campaignDesk && !f.support && !f.term && !f.rows);
      if (p === tutor) assert(!f.campaign && !f.me);
      const c = f.campaign;
      if (!c) continue;
      assert(!('seed' in c || c.leaders || c.policies || c.reports || c.offers || c.aid || c.question?.key));
      if (!c.closed) assert(!c.result && !('lastAnswer' in c));
    }
  assert.deepEqual(errors, []);
  console.log('Projected championship, audience frames and consent passed.');
} finally {
  if (await host.locator('#arena').isVisible()) {
    host.on('dialog', (d) => d.accept());
    await host.evaluate(() => document.querySelector('#endClass').click()).catch(() => {});
    await host
      .locator('#lounge:visible')
      .waitFor({ timeout: 8000 })
      .catch(() => {});
  }
  await browser.close();
}
