// Local only. Keep an actual lecturer dashboard busy while a different room fills.
import { chromium, expect } from '@playwright/test';
import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { dispatchRounds } from '../src/dispatch.js';

const url = 'http://127.0.0.1:49771/';
const { outputFiles } = await build({
  entryPoints: [fileURLToPath(new URL('../src/room-client.js', import.meta.url))],
  bundle: true,
  write: false,
  format: 'iife',
  globalName: 'rover',
});
const browser = await chromium.launch();
const owners = [];
const errors = [];
async function room() {
  const p = await browser.newPage({ serviceWorkers: 'block', reducedMotion: 'reduce' });
  p.on('pageerror', (e) => errors.push(e.message));
  await p.goto(url + '?live=1&week=8');
  await p.click('#createRoom');
  await p.locator('#arena:visible').waitFor();
  owners.push(p);
  return [p, (await p.innerText('#classCode')).split(' ')[1]];
}
async function cohort() {
  const p = await browser.newPage({ serviceWorkers: 'block' });
  await p.goto(url + '404.html');
  await p.addScriptTag({ content: outputFiles[0].text });
  return p;
}
try {
  const [small, code] = await room();
  const [large, bulk] = await room();
  const student = await cohort();
  await student.evaluate((id) => {
    const client = window.rover.roomClient({
      status() {},
      exit() {},
      update(s) {
        window.snapshot = s;
      },
    });
    client.join(id);
    window.submit = () => {
      const { round, phase, campaign: e } = window.snapshot;
      return client.send({ type: 'contribute', round, phase, step: e.id, stage: e.stage, values: [1] });
    };
  }, code);
  await student.waitForFunction(() => window.snapshot?.me);
  await small.click('#deskLabel');
  await small.click('#campaignSetup summary');
  await small.selectOption('#liveWeek', '8');
  await small.selectOption('#campaignGame', 'tribunal');
  const seats = await Promise.all(Array.from({ length: 12 }, cohort));
  const dates = [];
  const start = Date.now();
  const admissions = Promise.all(
    seats.map((p) =>
      p.evaluate(
        (id) =>
          new Promise((resolve) => {
            const joined = new Set();
            for (let i = 0; i < 100; i++) {
              const client = window.rover.roomClient({
                status() {},
                exit() {},
                update(s) {
                  if (s.me) joined.add(s.me.id);
                  if (joined.size === 100) resolve([...joined]);
                },
              });
              client.join(id);
            }
          }),
        bulk,
      ),
    ),
  );
  const maxTime = Date.now() + 165000;
  for (let trial = 0; trial < 3; trial++) {
    await small.click('#launchCampaign');
    for (const [stage, title] of dispatchRounds.tribunal.entries()) {
      await expect(small.locator('#campaignStage')).toContainText(title, { timeout: 10000 });
      await student.waitForFunction(
        (i) => window.snapshot?.campaign?.stage === i && !window.snapshot.campaign.closed,
        stage,
      );
      const sent = Date.now();
      assert(await student.evaluate(() => window.submit()));
      await student.waitForFunction(() => window.snapshot.me.cadet?.sent);
      const receipt = Date.now() - sent;
      await expect(small.locator('#campaignStage')).toContainText('1 submitted', { timeout: 10000 });
      dates.push({ stage, receipt, host: Date.now() - sent });
      console.log('Host and receipt (ms)', dates.at(-1));
      await small.click('#sealCampaign');
    }
    await expect(small.locator('#campaignStage')).toContainText('Results', { timeout: 10000 });
  }
  await expect(large.locator('#qrOnline')).toContainText('1200 online', {
    timeout: Math.max(1000, maxTime - Date.now()),
  });
  let timer;
  try {
    const ids = await Promise.race([
      admissions,
      new Promise((_, reject) => {
        timer = setTimeout(
          () => reject(Error('Admissions incomplete')),
          Math.max(1000, maxTime - Date.now()),
        );
      }),
    ]);
    assert.equal(new Set(ids.flat()).size, 1200);
  } finally {
    clearTimeout(timer);
  }
  assert.deepEqual(errors, []);
  assert(
    dates.every((r) => r.host < 5000),
    'Host waited at least five seconds for an accepted entry',
  );
  console.log(
    '1,200 concurrent seats, nine updates, max host latency (ms)',
    Math.max(...dates.map((r) => r.host)),
    'total (s)',
    (Date.now() - start) / 1000,
  );
} finally {
  for (const p of owners) {
    p.once('dialog', (d) => d.accept());
    await p.evaluate(() => document.querySelector('#endClass')?.click()).catch(() => {});
    await p
      .locator('#lounge:visible')
      .waitFor({ timeout: 6000 })
      .catch(() => {});
  }
  await browser.close();
}
