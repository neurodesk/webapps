import { moreAction } from '../e2e/course-navigation.js';
// Offline support needs the real site service worker. Never cache a public classroom in CI.
import { chromium, expect } from '@playwright/test';
import assert from 'node:assert/strict';
const url = 'http://127.0.0.1:49771/';
const browser = await chromium.launch();
const context = await browser.newContext({ serviceWorkers: 'allow' });
const page = await context.newPage();
const errors = [];
page.on('pageerror', e => errors.push(e.message));
try {
  await page.goto(url + '?today=home');
  await page.waitForFunction(() => Boolean(navigator.serviceWorker.controller));
  await page.locator('#backupProgress').waitFor({ state: 'attached' });
  await page.evaluate(() => window.coiWillReload);
  if (await page.locator('#controls').isHidden()) await moreAction(page, '#showTools');
  await page.locator('#deviceTools summary').click();
  await expect(page.locator('#offlineInfo')).toContainText('MB', { timeout: 20000 });
  console.log(await page.locator('#offlineInfo').innerText());
  await page.locator('#saveOffline').click();
  await expect(page.locator('#offlineInfo')).toContainText(/ready|incomplete/, { timeout: 145000 });
  console.log(await page.locator('#offlineInfo').innerText());
  await expect(page.locator('#offlineInfo')).toContainText('ready');
  const paths = await page.evaluate(async () => {
    const key = (await caches.keys()).find(name => name.startsWith('engg1001-practice-'));
    const files = await (await caches.open(key)).keys();
    return files.map(r => new URL(r.url).pathname);
  });
  assert.ok(!paths.some(p => p.startsWith('/api/') || p.includes('room=')));
  assert.ok(paths.includes('/') && paths.some(p => p.includes('pyodide.asm.wasm')));
  await context.setOffline(true);
  assert(await page.evaluate(()=>new Promise(resolve=>{
    const ch=new MessageChannel();
    ch.port1.onmessage=e=>resolve(e.data.verified===true);
    navigator.serviceWorker.controller.postMessage({practice:'verify'},[ch.port2]);
  })));
  const cold = await context.newPage();
  cold.on('pageerror', e => errors.push(e.message));
  await cold.goto(url + '?learn=play&week=9');
  await cold.locator('#runLab').click();
  await expect(cold.locator('#labResult')).toContainText('Alarms', { timeout: 100000 });
  await expect(cold.locator('#studyPanel img')).toBeVisible();
  console.log('Cold offline page executed NumPy and plotted a Matplotlib chart.');
  await cold.goto(url + '?today=slides&week=8');
  await cold.locator('summary').filter({ hasText: 'Illustrated examples' }).click();
  await expect(cold.locator('#launchPanel [data-lesson="8/0/0"] svg')).toBeVisible();
  await cold.click('#studyFigureRun');
  await expect(cold.locator('#studyFigureRun + div')).toHaveText('[8, 5, 9]', { timeout: 95000 });
  console.log('Offline Week 8 illustration and Python slice verified.');
  await cold.goto(url + '?today=welcome');
  for (let i = 0; i < 7; i++) await cold.click('#welcomeNext');
  await cold.click('#studyIntroRun');
  await expect(cold.locator('#studyIntroOutput')).toHaveText('360', { timeout: 100000 });
  console.log('Offline Lecture 0 ran the corrected program in the app.');
  await cold.goto(url+'?today=simulator&week=8');
  await cold.click('#simReference');
  await cold.click('#trySimulation');
  await expect(cold.locator('#simStatus')).toContainText('Target met',{timeout:95000});
  console.log('Offline simulator completed a cold Python dispatch.');
  for(const mode of ['home','course','revise','campus','fieldwork','mistakes','memory','practice','after','showcase','clinic','freight','studio','papers','book','proof','confidence','compare','play','track','datasets','story','graph','football','critter','crossing','library','circuit','drill','teach','evidence','debrief']){
    await cold.goto(url+'?today='+mode+'&week=8');
    await expect(cold.locator('#todayMode')).toHaveValue(mode);
    if(mode==='home')await expect(cold.locator('#dayChoices')).toBeVisible();
    if(mode==='campus'){
      await cold.locator('#campusExplore summary').first().click();
      await cold.click('#rideRover');
      await expect(cold.locator('#campusLocation')).toContainText('Driving');
    }
    if(mode==='fieldwork')await expect(cold.locator('#fieldGraph')).toBeVisible();
    if(mode==='mistakes')await expect(cold.locator('#adaptiveBegin')).toBeVisible();
    if(mode==='after')await expect(cold.locator('#freshApplication')).toBeVisible();
    if(mode==='papers')await expect(cold.locator('#paperPhoto')).toHaveAttribute('capture','environment');
    if(mode==='practice'){
      await cold.locator('[id^="trainPattern"]').first().click();
      await expect(cold.locator('#patternGuess')).toBeVisible();
      await expect(cold.locator('#askLocal, #localTutor')).toHaveCount(0);
    }
    if(mode==='proof'){
      await cold.click('#reviewCards > summary');
      await cold.fill('#flashPrediction','17');
      await cold.click('#flipCard');
      await expect(cold.locator('#flashFeedback')).toContainText('Next review');
    }
    if(mode==='track'){
      await cold.click('#practiceLap');
      await expect(cold.locator('#lapStatus')).toContainText('place',{timeout:100000});
    }
    if(mode==='story'){
      await cold.locator('#gameCell').fill('def solve(x):\n    import numpy as np\n    return int(np.array(x)[:, 1].sum()) * 4');
      await cold.click('#runToday');
      await expect(cold.locator('#gameResult')).toContainText('Resolved',{timeout:80000});
    }
  }
  await cold.close();
  await page.evaluate(async () => {
    const key = (await caches.keys()).find(name => name.startsWith('engg1001-practice-'));
    const cache = await caches.open(key);
    await cache.put('/theme.js', new Response('window.changed = true'));
  });
  const fetched = await page.evaluate(() => fetch('/theme.js', { cache: 'no-store' }).then(r => r.ok, () => false));
  assert.equal(fetched, false);
  await context.setOffline(false);
  await page.locator('#removeOffline').click();
  await expect(page.locator('#offlineInfo')).toContainText('removed');
  assert.ok(await page.evaluate(async () => !(await caches.keys()).some(k => k.startsWith('engg1001-practice-'))));
  assert.deepEqual(errors, []);
  console.log('Cached file tampering rejected and the course copy removed.');
} finally { await browser.close(); }
