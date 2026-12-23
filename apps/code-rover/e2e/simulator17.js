import { test, expect } from '@playwright/test';
import { simRounds, controller } from '../src/simulator.js';

test('Simulator 17 · keyboard, Python comparisons and photo finish on a phone', async ({ page: p }) => {
  test.setTimeout(165000);
  const errors = [];
  p.on('pageerror', (e) => errors.push(e.message));
  await p.setViewportSize({ width: 320, height: 800 });
  await p.emulateMedia({ reducedMotion: 'reduce' });
  await p.goto('./?today=simulator&week=8');
  await expect(p.locator('#simPython')).toHaveValue(/def dispatch/);
  for (const kind of ['cityGrid', 'pitLane']) {
    await p.selectOption('#simModel', kind);
    const sheet = p.getByText('Use this forecast on paper', { exact: true });
    await sheet.click();
    const [file] = await Promise.all([p.waitForEvent('download'), p.click('#saveFieldSheet')]);
    expect(file.suggestedFilename()).toContain(kind);
    await p.locator('#trySimulation').press('Enter');
    await expect(p.locator('#simStatus')).toContainText('/ 100', { timeout: 95000 });
    await p.click('#simPin');
    await p.click('#simReference');
    await p.click('#trySimulation');
    await expect(p.locator('#simStatus')).toContainText('Target met', { timeout: 25000 });
    await expect(p.getByText('First different decision', { exact: true })).toBeVisible();
    const slider = p.getByRole('slider', { name: 'Replay moment' });
    await slider.press('End');
    const canvas = p.locator('canvas[aria-label]').filter({ visible: true }).last();
    await expect(canvas).toHaveAttribute('aria-label', kind === 'pitLane' ? /Photo finish/ : /Final service/);
    if (kind === 'pitLane') await p.getByRole('button', { name: 'Photo finish', exact: true }).click();
    expect(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 3)).toBeTruthy();
  }
  expect(errors).toEqual([]);
});
test('Simulator 17 · pause, anonymous vote, correction, projector, draft and resume', async ({ browser }) => {
  test.skip(!process.env.CODE_ROVER_STAGED, 'Needs a temporary classroom');
  test.setTimeout(215000);
  const errors = [],
    tabs = [];
  async function visit(path) {
    const p = await browser.newPage({
      viewport: { width: 820, height: 930 },
      reducedMotion: 'reduce',
      serviceWorkers: 'block',
    });
    tabs.push(p);
    p.on('pageerror', (e) => errors.push(e.message));
    p.setDefaultTimeout(18500);
    await p.goto('http://127.0.0.1:49771/' + path);
    return p;
  }
  const host = await visit('?live=1&week=8');
  try {
    await host.click('#createRoom');
    await expect(host.locator('#classCode')).toContainText('Room ');
    const code = (await host.innerText('#classCode')).split(' ')[1];
    const peers = await Promise.all(
      [1, 2, 3].map(async () => {
        const p = await visit('?room=' + code);
        await p.check('#lowData');
        await p.click('#joinRoom');
        await expect(p.locator('#pythonReady')).toContainText('Low bandwidth', { timeout: 19000 });
        return p;
      }),
    );
    const a = peers[0];
    const [display] = await Promise.all([host.context().waitForEvent('page'), host.click('#openDisplay')]);
    display.on('pageerror', (e) => errors.push(e.message));
    await host.click('#deskLabel');
    await host.click('#campaignSetup summary');
    await host.selectOption('#liveWeek', '8');
    for (const [kind, rounds] of Object.entries(simRounds)) {
      await host.selectOption('#campaignGame', kind);
      await host.click('#launchCampaign');
      for (let i = 0; i < 3; i++) {
        for (const p of [host, a, display])
          await expect(p.locator('body')).toContainText(rounds[i], { timeout: 18500 });
        const draft = controller({ kind, week: 8 }, true) + '\nprint("MY_LOCAL_TRIAL")';
        await a.fill('#campaignPython', draft);
        await expect(a.locator('#saveLiveSheet')).toHaveCount(1);
        if (!i) {
          await host.click('[aria-controls="deskTools"]');
          await host.click('#presentPredict');
          await host.click('#predictPause');
          for (const p of [host, a, display]) await expect(p.locator('#livePredictionPanel')).toBeVisible();
          for (const p of [host, a]) await expect(p.locator('#predictionPanel')).toHaveCount(1);
          await expect(host.locator('#predictionStatus')).toHaveText('0 replies');
          await expect(display.locator('#livePredictionPanel')).not.toContainText('Result =');
          await a.click('#predictOption1');
          await expect(a.locator('#predictionStatus')).toContainText('Vote recorded · B');
          await Promise.all(peers.map((p) => p.click('#predictOption0')));
          await expect(a.locator('#predictionStatus')).toContainText('Vote recorded · A');
          await expect(host.locator('#predictionStatus')).toContainText('3 replies', { timeout: 17000 });
          await a.reload();
          await expect(a.locator('#predictionStatus')).toContainText('Vote recorded', { timeout: 15000 });
          await host.click('#closePrediction');
          await expect(display.locator('#livePredictionPanel')).toContainText('3 / 3 · 100%', {
            timeout: 13000,
          });
          await host.click('#runCorrection');
          await expect(display.locator('#livePredictionPanel')).toContainText('Python output', {
            timeout: 95000,
          });
          await host.click('#resumePrediction');
          await expect(display.locator('#livePredictionPanel')).toHaveCount(0);
          await a.fill('#campaignPython', draft);
        }
        await a.click('#runCampaign');
        await expect(a.locator('#liveSimStatus')).toContainText('Target met', { timeout: 95000 });
        if (i === 1) {
          await host.click('#pauseLive');
          await expect(a.locator('#classPauseStatus')).toContainText('paused');
          await host.click('#pauseLive');
          await expect(a.locator('#campaignPython')).toHaveValue(draft);
        }
        await a.click('#sendCampaign');
        await expect(a.locator('#campaignReceipt')).toContainText('recorded', { timeout: 16000 });
        await expect(host.locator('#campaignStage')).toContainText('1 submitted', { timeout: 12000 });
        await expect(display.locator('body')).not.toContainText('MY_LOCAL_TRIAL');
        await host.click('#sealCampaign');
      }
      await expect(host.locator('#campaignStage')).toContainText('Practice only', { timeout: 10000 });
    }
    // Every standard lecture moves from a demo to a slide. With the desk shut,
    // the authenticated lecturer still needs the count, including after reload.
    await host.selectOption('#campaignGame', 'demo');
    await host.click('#launchCampaign');
    await expect(host.locator('#broadcastDemo')).toBeVisible();
    await host.click('#slide-check');
    await expect(a.locator('#responseCard0')).toBeVisible();
    await host.click('#presentPredict');
    await host.click('#deskLabel');
    await expect(host.locator('#desk')).not.toHaveAttribute('open', '');
    await host.click('#predictPause');
    await expect(host.locator('#livePredictionPanel')).toContainText('Change in stock');
    await expect(host.locator('#predictionStatus')).toHaveText('0 replies');
    await Promise.all(peers.map((p) => p.click('#predictOption1')));
    await expect(host.locator('#predictionStatus')).toHaveText('3 replies', { timeout: 16000 });
    await expect(display.locator('#predictionStatus')).toBeEmpty();
    await host.reload();
    await expect(host.locator('#predictionStatus')).toHaveText('3 replies', { timeout: 18000 });
    await host.click('#closePrediction');
    await host.click('#resumePrediction');
    await expect(a.locator('#responseCard0')).toBeVisible();
    expect(errors).toEqual([]);
  } finally {
    host.once('dialog', (d) => d.accept());
    await host.evaluate(() => document.querySelector('#endClass')?.click()).catch(() => {});
    await Promise.all(tabs.map((p) => p.close()));
  }
});
