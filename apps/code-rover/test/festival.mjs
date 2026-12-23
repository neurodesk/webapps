// Synthetic borrowers on separate browser profiles. Every room is temporary.
import { chromium, expect } from '@playwright/test';
import assert from 'node:assert/strict';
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
        /(?:^|\W)"(?:seed|best|roll|results|chosen|answer|teams|pieces|hits)":/.test(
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
  await host.click('[aria-controls="deskTools"]');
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
  await start('grandTour');
  const last = await join();
  const racers = [a, c, last];
  for (let i = 0; i < 3; i++) {
    await see(projection, 'body', stages.grandTour[i]);
    if (i === 2) {
      // A student who sat out the endurance heat can practise privately and still enter the final.
      await see(last, '#campaignStage', 'Private catch-up');
      await last.fill('#catchUpPrediction', '20');
      await button(last, 'catchUpCheck');
      await see(last, '#catchUpResult', 'Correct');
      await expect(projection.locator('#catchUpResult')).toHaveCount(0);
      await see(host, '#campaignStage', '0 submitted');
    }
    const active = i === 0 ? racers : i === 2 ? [a, last] : [a];
    for (const p of active) {
      if (!i) {
        await button(p, 'runHeat');
        await see(p, '#campaignFeedback', 'Select all ten', 95000);
        await expect(p.locator('#sendCampaign')).toBeDisabled();
        await p.fill('#liveSensor', 'column = track[:,1]\nreading = int(column.sum())');
      }
      await p.fill('#campaignPython', 'samples = [0] + [3] * 10\n# PRIVATE_LAP');
      await button(p, 'runHeat');
      await see(p, '#campaignFeedback', 'points', 92000);
      await button(p, 'sendCampaign');
      await see(p, '#campaignReceipt', 'recorded');
    }
    await see(host, '#campaignStage', active.length + ' submitted');
    if (!i) {
      await button(host, 'padDrill');
      await see(projection, 'body', 'Flash event');
      await button(host, 'padPause');
      await see(a, '#classPauseStatus', 'resumed');
      await button(host, 'padPaper');
      await see(a, '#classPauseStatus', 'Switch to paper');
      await see(projection, 'body', 'Use paper');
      await see(host, '#touchDesk', 'Low bandwidth on');
      await button(host, 'padPause');
      await see(a, '#classPauseStatus', 'resumed');
      await button(host, 'padQuiet');
      await see(host, '#touchDesk', 'Normal bandwidth');
      await a.reload();
      await see(a, '#campaignReceipt', 'recorded');
      await button(host, 'padNext');
      await see(host, '#campaignStage', stages.grandTour[1]);
    } else await seal('grandTour', i);
  }
  await expect(projection.locator('[data-race]')).toBeVisible();
  await see(host, '#touchDesk', '3 / 3');
  assert(!/Misconception map|PRIVATE_LAP/.test(await projection.locator('body').innerText()));
  console.log('Grand Prix, reprojection, private reports, tablet pause, late join and reconnect passed.');
  await start('human');
  for (let stage = 0; stage < 3; stage++) {
    await see(projection, 'body', stages.human[stage]);
    await expect(projection.locator('#signalResult')).toHaveCount(0);
    await Promise.all(
      racers.map(async (p) => {
        await p.fill('#signalResult', '0');
        await button(p, 'sendCampaign');
        await see(p, '#campaignReceipt', 'recorded');
      }),
    );
    await see(host, '#campaignStage', '3 submitted');
    await seal('human', stage);
    if (stage === 0) {
      await a.fill('#catchUpPrediction', '11');
      await button(a, 'catchUpCheck');
      await see(a, '#catchUpResult', 'Correct');
      await expect(projection.locator('#catchUpResult')).toHaveCount(0);
    }
  }
  await see(host, '#campaignStage', 'accumulator prints');
  await expect(host.locator('#flightBoard')).toBeVisible();
  await expect(projection.locator('#flightBoard')).toHaveCount(0);
  console.log('Human Python · three stages, the private participation board and projector passed.');
  if (!process.env.COURSE_TEST_URL) {
    for (const kind of ['metropolis', 'energyBid', 'worldCup', 'universe']) {
      await start(kind);
      for (let i = 0; i < 3; i++) {
        await see(projection, 'body', stages[kind][i]);
        await see(a, '#campaignStage', stages[kind][i]);
        if (kind === 'metropolis') {
          await a.fill('#campaignPython', 'samples = [8, 8, 8]\n# PRIVATE_LAP');
          await button(a, 'runCampaign');
          await see(a, '#campaignFeedback', 'coverage', 90000);
        } else if (kind === 'universe' && i) await a.fill('#signalResult', '0');
        else {
          await button(a, 'chooseOption0');
          if (kind === 'energyBid') await a.fill('#energyOffer', '2');
        }
        await button(a, 'sendCampaign');
        await see(a, '#campaignReceipt', 'recorded');
        await see(host, '#campaignStage', '1 submitted');
        await seal(kind, i);
      }
      console.log(kind, 'stage changes, late results and projector checked');
    }
  }
  await start('cipher');
  await c.close();
  await button(a, 'backupClue');
  await expect(a.locator('#backupClue')).toBeHidden();
  await a.fill('#festivalInput', '0');
  await button(a, 'sendCampaign');
  await see(a, '#campaignReceipt', 'recorded');
  await seal('cipher', 0);
  await see(a, '#campaignStage', 'Private catch-up');
  await start('faculty');
  await last.fill('#festivalInput', '1');
  await last.fill('#festivalOutput', '1');
  await button(last, 'sendCampaign');
  await see(host, '#campaignStage', '1 submitted');
  await seal('faculty', 0);
  await start('survival');
  await button(a, 'runHeat');
  await see(a, '#campaignFeedback', 'Score', 94000);
  await button(a, 'sendCampaign');
  await see(host, '#campaignStage', '1 submitted');
  await seal('survival', 0);
  await start('mayday');
  await button(a, 'selectRoute0');
  await button(a, 'sendCampaign');
  await see(host, '#campaignStage', '1 submitted');
  await seal('mayday', 0);
  await a.fill('#campaignPython', 'def solve(x):\n    return 0');
  await button(a, 'runHeat');
  await see(a, '#campaignFeedback', 'Results ·', 96000);
  await button(a, 'sendCampaign');
  await see(host, '#campaignStage', '1 submitted');
  await seal('mayday', 1);
  await see(a, '#campaignStage', 'Private catch-up');
  for (let i = 2; i < 5; i++) await seal('mayday', i);
  await see(projection, 'body', 'Shelter in place');
  assert.deepEqual(problems, []);
  console.log('Crew backup, catch-up, counterexample, battle and full five-stage Mars rescue passed.');
} finally {
  await host.evaluate(() => document.querySelector('#endClass')?.click()).catch(() => {});
  await host
    .locator('#lounge:visible')
    .waitFor({ timeout: 7000 })
    .catch(() => {});
  await b.close();
}
