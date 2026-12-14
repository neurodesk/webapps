// Local simulation only. Exercise the actual seat client, including its
// admission backoff, full rejoin, duplicate prevention and patch merging.
import { chromium } from '@playwright/test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';

const base = 'http://127.0.0.1:49771/';
const total = Number(process.argv[2] || 800);
assert.ok([800, 1000].includes(total));
const source = await build({
  entryPoints: [fileURLToPath(new URL('../src/room-client.js', import.meta.url))],
  format: 'iife', globalName: 'rover', bundle: true, write: false,
});
const browser = await chromium.launch();
const host = await browser.newPage({ serviceWorkers: 'block' });
try {
  await host.goto(base + '?live=1');
  await host.locator('#createRoom').click();
  await host.locator('#arena:visible').waitFor();
  const room = (await host.locator('#classCode').textContent()).split(' ')[1];
  const start = Date.now();
  const cohorts = await Promise.all(Array.from({ length: total / 100 }, async (_, group) => {
    const p = await browser.newPage({ serviceWorkers: 'block' });
    await p.goto(base + '404.html');
    await p.addScriptTag({ content: source.outputFiles[0].text });
    await p.evaluate(({ room, group }) => {
      const Socket = window.WebSocket;
      window.sockets = new Set();
      window.traffic = { bytes: 0, retry: 0, errors: [] };
      window.WebSocket = class extends Socket {
        constructor(...args) {
          super(...args);
          window.sockets.add(this);
          this.addEventListener('message', e => { window.traffic.bytes += e.data.length; });
          this.addEventListener('close', e => {
            if (e.code === 4013) window.traffic.retry++;
            window.sockets.delete(this);
          });
        }
      };
      window.students = Array.from({ length: 100 }, (_, i) => {
        const seat = { choice: (group * 100 + i) % 3 };
        const client = window.rover.roomClient({
          status() {},
          exit(m) { if (!m.includes('ended')) window.traffic.errors.push(m); },
          update(s) {
            if (s.rows || s.pending || s.host || s.term || s.support || (s.phase === 'vote' && (s.counts || s.reason))) {
              window.traffic.errors.push('unexpected disclosure');
            }
            if (s.phase === 'lobby') seat.ready = true;
            if (s.campaign?.kind === 'diagnose' && !s.campaign.closed) {
              if (s.campaign.summary || s.campaign.correct || s.campaignDesk || s.campaign.seed !== undefined) {
                window.traffic.errors.push('diagnostic disclosure');
              }
              if (!seat.preflight) {
                seat.preflight = true;
                client.send({type:'contribute',picks:[0,1,2],step:s.campaign.id,stage:0,round:s.round,phase:s.phase});
              }
              if (s.me.cadet?.sent) seat.assessed = true;
            }
            if (s.colony?.mode==='colony') {
              if (!seat.launched) {
                seat.launched = true;
                client.send({type:'flight',values:[7],variant:0,step:s.colony.step,round:s.round,phase:s.phase});
              }
              if (s.me.flight === 100) seat.built = true;
            }
            if (s.phase === 'vote') {
              if (!s.me.voted && !seat.sent) {
                seat.sent = performance.now();
                client.send({ type: 'vote', choice: seat.choice, round: s.round, phase: s.phase });
              }
              if (s.me.voted && seat.sent && seat.choice === s.me.choice) {
                seat.delay ??= performance.now() - seat.sent;
                seat.voted = true;
                if (window.reconnecting && !s.patch) seat.back = true;
              }
            }
            if (s.phase === 'code' && s.me.score === (seat.choice === s.answer ? 10 : 0)) seat.scored = true;
          },
        });
        client.join(room);
        return seat;
      });
    }, { room, group });
    return p;
  }));
  const all = prop => Promise.all(cohorts.map(page => page.waitForFunction(
    k => window.students.every(seat => seat[k]), prop, { timeout: 165000 })));
  await all('ready');
  console.log(total, 'admitted in', (Date.now() - start) / 1000, 'seconds');
  await host.locator('#campaignSetup summary').click();
  await host.locator('#launchCampaign').click();
  await all('assessed');
  await host.locator('#campaignStage').filter({hasText:total+' submitted'}).waitFor({timeout:45000});
  await host.locator('#sealCampaign').click();
  await host.locator('#campaignStage').filter({hasText:'Answer'}).waitFor({timeout:45000});
  console.log(total,'pre-lecture checks counted without publishing early answers');
  await host.locator('#gameSettings summary').click();
  await host.locator('#launchGame').click();
  await all('built');
  await host.locator('#classPlanet').filter({hasText:total+' contributors'}).waitFor({timeout:45000});
  console.log(total,'unique colony contributions accepted');
  await host.locator('#roundControl').click();
  await all('voted');
  const restart = Date.now();
  await Promise.all(cohorts.map(p => p.evaluate(() => {
    window.reconnecting = true;
    for (const socket of window.sockets) socket.close();
  })));
  await all('back');
  console.log('All ballots preserved across mass reconnect in', (Date.now() - restart) / 1000, 'seconds');
  await host.waitForFunction(n => document.querySelector('#classGoal').textContent.includes(n + ' of ' + n), total);
  await host.locator('#roundControl').click();
  await all('scored');
  const results = await Promise.all(cohorts.map(p => p.evaluate(() =>
    ({ ...window.traffic, times: window.students.map(s => s.delay) }))));
  assert.deepEqual(results.flatMap(r => r.errors), []);
  const times = results.flatMap(r => r.times).sort((a, b) => a - b);
  console.log(total, 'scores verified, no lost votes. p95 vote acknowledgement', Math.round(times[Math.ceil(total * .95) - 1]),
    'ms, admission retries', results.reduce((n, r) => n + r.retry, 0), 'received characters', results.reduce((n, r) => n + r.bytes, 0));
} finally {
  if (await host.locator('#arena').isVisible()) {
    await host.evaluate(() => document.getElementById('endClass').click());
    await host.locator('#lounge:visible').waitFor({ timeout: 10000 }).catch(() => {});
  }
  await browser.close();
}
