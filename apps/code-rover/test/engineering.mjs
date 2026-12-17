import { campusGames } from '../src/campus-games.js';
// Synthetic borrowers on separate browser profiles. Every room is temporary.
import { chromium, expect } from '@playwright/test';
import assert from 'node:assert/strict';
import { semesterKey } from '../src/save-keys.js';
import { stages } from '../src/festival.js';
const site = process.env.COURSE_TEST_URL || 'http://127.0.0.1:49771/';
const b = await chromium.launch();
const problems = [];
async function visit(path, privatePage = false) {
  const page = await b.newPage({
    serviceWorkers: 'block',
    reducedMotion: 'reduce',
    viewport: { width: 1000, height: 820 },
  });
  page.setDefaultTimeout(24000);
  page.on('pageerror', (err) => {
    console.error(err.message);
    problems.push(err.message);
  });
  page.on('websocket', (ws) =>
    ws.on('framereceived', ({ payload }) => {
      if (payload === 'pong') return;
      const x = JSON.parse(payload);
      if (!privatePage && (x.term || x.campaignDesk || x.rows || x.support)) problems.push('private data');
      if (
        x.campaign &&
        /(?:^|\W)"(?:seed|best|roll|results|chosen|answer|teams|pieces|hits|targets|policies|preferences|group|solution|lanes|readings)":/.test(
          JSON.stringify(x.campaign),
        )
      )
        problems.push('leaked stage data');
      if (payload.includes('PRIVATE_LAP')) problems.push('shared Python');
    }),
  );
  await page.goto(site + path);
  return page;
}
const host = await visit('?live=1&week=8', true);
const see = (p, q, t, timeout = 25000) => expect(p.locator(q)).toContainText(t, { timeout });
const button = (p, id) => p.click('#' + id);
async function start(kind) {
  await host.selectOption('#campaignGame', kind);
  if (kind === 'decathlon') await host.selectOption('#tutorialGroup', '5');
  await button(host, 'launchCampaign');
  await see(host, '#campaignStage', stages[kind][0]);
}
const seal = async (kind, i) => {
  await button(host, 'sealCampaign');
  await see(host, '#campaignStage', stages[kind][i + 1] || 'Results');
};
try {
  await button(host, 'createRoom');
  await see(host, '#classCode', 'Room ');
  const code = (await host.locator('#classCode').innerText()).split(' ')[1];
  const open = host.context().waitForEvent('page');
  await button(host, 'openDisplay');
  const projection = await open;
  await host.click('#campaignSetup summary');
  await host.selectOption('#liveWeek', '8');
  await button(host, 'deskLabel');
  await host.click('#touchDesk summary');
  await expect(host.locator('#padPaper')).toBeVisible();
  const join = async () => {
    const p = await visit('?room=' + code);
    await p.check('#lowData');
    await button(p, 'joinRoom');
    await p.locator('#arena:visible').waitFor();
    return p;
  };
  const a = await join(),
    c = await join();
  const d = await join();
  const racers = [a, c, d];
  await a.setViewportSize({ width: 320, height: 720 });
  if (process.argv.includes('--campus')) {
    for (const [kind] of campusGames) {
      await start(kind);
      for (let i = 0; i < 3; i++) {
        await see(projection, 'body', stages[kind][i]);
        await see(a, '#campaignStage', stages[kind][i]);
        await expect(projection.locator('#campaignPython,#touchDesk,#runCampaign')).toHaveCount(0);
        await expect(projection.locator('body')).not.toContainText('Your system');
        if (kind === 'commandDeck') await see(a, '#campaignStage', 'Your system');
        if (kind === 'breakLab' && i) await see(a, '#campaignStage', 'Rival');
        const cell = a.locator('#campaignPython');
        const starter = await cell.inputValue();
        if (kind === 'defenceGrid' && !i) {
          await cell.fill('burst = 13\nbeam = slow = 0');
          await button(a, 'runCampaign');
          await see(a, '#campaignFeedback', '12 tokens', 90000);
          await expect(a.locator('#sendCampaign')).toBeDisabled();
        }
        await cell.fill(starter + '\n# PRIVATE_LAP');
        await button(a, 'runCampaign');
        await expect(a.locator('#sendCampaign')).toBeEnabled({ timeout: 90000 });
        if (['defenceGrid', 'expo'].includes(kind)) await see(a, '#campaignStage', 'Test score');
        await button(a, 'sendCampaign');
        await see(a, '#campaignReceipt', 'recorded');
        await see(host, '#campaignStage', '1 submitted');
        assert(
          await a.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1),
          kind + ' overflow',
        );
        await seal(kind, i);
      }
      console.log('Campus room passed', kind);
    }
  } else {
    for (const kind of ['cascade', 'exchange', 'bots', 'inspector', 'sabotage', 'decathlon']) {
      await start(kind);
      for (let i = 0; i < 3; i++) {
        await see(projection, 'body', stages[kind][i]);
        await see(a, '#campaignStage', stages[kind][i]);
        await expect(
          projection.locator('#campaignPython, #incidentMode, #incidentNumber, #sensorReading, #tutorialGroup'),
        ).toHaveCount(0);
        if (kind === 'decathlon') await expect(projection.locator('body')).not.toContainText('Tutorial 6');
        if (!i) await a.selectOption('#incidentMode', 'help');
        if (['cascade', 'exchange', 'bots'].includes(kind)) {
          let script = await a.inputValue('#campaignPython');
          if (!i && kind === 'cascade') {
            await a.fill('#campaignPython', 'samples = [-1, 2, 3]');
            await button(a, 'runCampaign');
            await see(a, '#campaignFeedback', 'whole numbers', 90000);
            await expect(a.locator('#sendCampaign')).toBeDisabled();
          }
          if (i === 1 && kind === 'bots') {
            await button(a, 'copyPlan');
            script = await a.inputValue('#campaignPython');
          }
          await a.fill('#campaignPython', script + '\n# PRIVATE_LAP');
          await button(a, 'runCampaign');
          await expect(a.locator('#sendCampaign')).toBeEnabled({ timeout: 90000 });
          await button(a, 'sendCampaign');
        } else if (kind === 'sabotage') {
          if (!i) await a.selectOption('#trapRule', '1');
          else {
            await button(a, 'probe2');
            await see(a, '#sensorReading', 'Probe 2');
            await a.fill('#trueReading', '7');
          }
          await a.fill('#incidentNumber', '2');
          await button(a, 'sendCampaign');
        } else {
          await Promise.all(
            racers.map(async (p) => {
              if (kind === 'inspector' || i === 1) await button(p, 'chooseOption1');
              else await p.fill('#incidentNumber', '3');
              await button(p, 'sendCampaign');
            }),
          );
        }
        await see(a, '#campaignReceipt', 'recorded');
        await see(
          host,
          '#campaignStage',
          (kind === 'decathlon' || kind === 'inspector' ? '3' : '1') + ' submitted',
        );
        if (kind === 'decathlon' && i === 2) host.once('dialog', (dialog) => dialog.accept());
        await seal(kind, i);
        if (kind === 'bots') await see(projection, 'body', 'All four starting corners');
      }
      console.log('Engineering room passed', kind);
    }
    await see(host, '#campaignStage', 'Tutorial score recorded');
    await see(a, '#campaignStage', 'Tutorial score recorded');
    await host.waitForFunction(
      (key) =>
        Object.values(JSON.parse(localStorage.getItem(key)).records).some(
          (r) => r.championship?.[0]?.[1] === 5,
        ),
      semesterKey,
    );
  }
  assert.deepEqual(problems, []);
} finally {
  host.once('dialog', (dialog) => dialog.accept());
  await host.evaluate(() => document.querySelector('#endClass')?.click()).catch(() => {});
  await host
    .locator('#lounge:visible')
    .waitFor({ timeout: 7000 })
    .catch(() => {});
  await b.close();
}
