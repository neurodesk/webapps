// One temporary, ungraded room. Only the synthetic checks below are submitted.
import { chromium, expect } from '@playwright/test';
import assert from 'node:assert/strict';
import { systemsGames, systemsRounds } from '../src/systems-lab.js';
import { progressKey } from '../src/save-keys.js';
const base = process.env.COURSE_TEST_URL || 'http://127.0.0.1:49771/';
const started = Date.now(),
  errors = [],
  frames = new Map();
const browser = await chromium.launch();
async function visit(path, lecturer = false) {
  const page = await browser.newPage({
    serviceWorkers: 'block',
    reducedMotion: 'reduce',
    viewport: { width: lecturer ? 1100 : 375, height: 800 },
  });
  page.setDefaultTimeout(18000);
  page.on('pageerror', (e) => {
    console.error(e.message);
    errors.push(e.message);
  });
  page.on('websocket', (ws) =>
    ws.on('framereceived', ({ payload }) => {
      if (payload === 'pong') return;
      const s = JSON.parse(payload);
      if (s.campaign) frames.set(page, s);
      if (!lecturer && (s.rows || s.term || s.campaignDesk || s.support)) errors.push('private report');
      if (
        payload.includes('LOCAL_CONTROLLER') ||
        /"(?:solution|roles|incident|group|lanes|results|seed|hits|baton|exam)":/.test(
          JSON.stringify(s.campaign),
        )
      )
        errors.push('campaign leak');
    }),
  );
  await page.goto(base + path);
  return page;
}
const see = (p, id, text, timeout = 18000) => expect(p.locator(id)).toContainText(text, { timeout });
const host = await visit('?live=1&week=8', true);
try {
  await host.click('#createRoom');
  await see(host, '#classCode', 'Room ');
  const room = (await host.innerText('#classCode')).split(' ')[1];
  if (!process.env.COURSE_TEST_URL) {
    const status = await host.evaluate(
      (code) =>
        new Promise((resolve) => {
          const ws = new WebSocket('ws://' + location.host + '/api/class/' + code, [
            'rover-v1',
            'seat-' + crypto.randomUUID(),
          ]);
          const timer = setTimeout(() => {
            ws.close();
            resolve(0);
          }, 8000);
          ws.onclose = (e) => {
            clearTimeout(timer);
            resolve(e.code);
          };
        }),
      room,
    );
    assert.equal(status, 4410, 'a stale participant should get the reload prompt before receiving a seat');
  }
  const a = await visit('?room=' + room);
  await a.route('**/api/edition', (route) => route.fulfill({ json: { edition: 'course-11' } }));
  await a.click('#joinRoom');
  await see(a, '#connection', 'reload');
  await a.unroute('**/api/edition');
  await a.check('#lowData');
  await a.click('#joinRoom');
  await a.locator('#arena:visible').waitFor();
  if (!process.env.COURSE_TEST_URL) {
    await host.click('#deskLabel');
    await host.locator('summary').filter({ hasText: 'Lecture theatre pilot' }).click();
    await host.getByLabel('Expected seats').fill('23');
    host.once('dialog', (d) => d.accept());
    await host.reload();
    await host.locator('#arena:visible').waitFor();
    await expect(host.getByLabel('Expected seats')).toHaveValue('23');
    await see(host, '#classCode', room);
  }
  const [display] = await Promise.all([host.context().waitForEvent('page'), host.click('#testVenue')]);
  await see(host, '#venueCheck0', 'Display connected');
  await see(host, '#venueCheck2', 'No offline worker');
  await see(host, '#venueCheck3', 'NumPy ran correctly', 65000);
  await expect(host.locator('#venueCheck1')).not.toContainText('checking…');
  await host.click('#campaignSetup summary');
  await host.selectOption('#liveWeek', '8');
  console.log('Compatibility, projector, service and cold Python checks completed.');
  for (const [kind] of systemsGames) {
    await host.selectOption('#campaignGame', kind);
    if (kind === 'districts') await host.selectOption('#tutorialGroup', '5');
    await host.click('#launchCampaign');
    for (let stage = 0; stage < 3; stage++) {
      const title = systemsRounds[kind][stage];
      await Promise.all([
        see(host, '#campaignStage', title),
        see(a, '#campaignStage', title),
        see(display, 'body', title),
      ]);
      await expect(
        display.locator('#testVenue,#campaignPython,#downloadEvaluation,#saveAdaptiveGuide'),
      ).toHaveCount(0);
      const e = frames.get(a).campaign;
      assert.equal(e.kind, kind);
      assert.equal(e.stage, stage);
      if (kind === 'examCrew') {
        for (let k = 0; k < 3; k++) await a.click('#examClue');
        await expect(a.locator('#examClue')).toBeDisabled();
      }
      const code =
        kind === 'autoRover'
          ? 'def drive(surface, low):\n    return max(0, 2 - (surface + ' +
            e.prompt.demand[0] +
            ') % 3 - low)'
          : kind === 'refute'
            ? 'answer = ' + [e.prompt.code.match(/>= (\d+)/)?.[1], -1, 1][stage]
            : 'answer = -999';
      await a.fill('#campaignPython', code + '\n# LOCAL_CONTROLLER');
      await a.click('#runCampaign');
      await expect(a.locator('#sendCampaign')).toBeEnabled({ timeout: 50000 });
      await a.click('#sendCampaign');
      await see(a, '#campaignReceipt', 'recorded');
      await see(host, '#campaignStage', '1 submitted');
      if (kind === 'districts' && stage === 2) host.once('dialog', (d) => d.accept());
      await host.click('#sealCampaign');
      await see(
        a,
        '#campaignStage',
        kind === 'autoRover' || kind === 'refute'
          ? 'Your last entry · Accepted'
          : 'Review the last challenge',
      );
      if (stage === 2) await see(host, '#campaignStage', 'Results');
      assert(
        await a.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1),
        kind + ' phone overflow',
      );
    }
    console.log(kind + ' completed after ' + Math.round((Date.now() - started) / 1000) + ' seconds.');
  }
  const work = await a.evaluate((key) => JSON.parse(localStorage.getItem(key)), progressKey);
  assert.equal(work['lens-8'].reviews.length, 1);
  const errorsToRepair = work['lens-8'].reviews[0][3];
  assert.equal(errorsToRepair.length, 18);
  assert.deepEqual(
    errorsToRepair.filter(([n]) => n > 1000).map(([id]) => id - 1000),
    [1, 7, 13],
  );
  assert(!JSON.stringify(work).includes('LOCAL_CONTROLLER'));
  assert.deepEqual(errors, []);
} finally {
  host.once('dialog', (d) => d.accept());
  await host.evaluate(() => document.querySelector('#endClass')?.click()).catch(() => {});
  await host
    .locator('#lounge:visible')
    .waitFor({ timeout: 6000 })
    .catch(() => {});
  await browser.close();
}
