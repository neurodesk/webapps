// Exercise the real Worker locally with several cohorts. Never target the public site.
import { chromium } from '@playwright/test';
import assert from 'node:assert/strict';

const origin = 'http://127.0.0.1:49771';
const groups = 4, size = 90, total = groups * size;
const browser = await chromium.launch();
const host = await browser.newPage();
try {
  await host.goto(origin + '/?live=1');
  await host.locator('#createRoom').click();
  await host.locator('#arena:visible').waitFor();
  const room = (await host.locator('#classCode').innerText()).split(' ')[1];
  const cohorts = await Promise.all(Array.from({ length: groups }, async () => {
    const p = await browser.newPage();
    await p.goto(origin + '/404.html');
    await p.evaluate(({ room, size }) => {
      window.students = Array.from({ length: size }, (_, i) => {
        const ws = new WebSocket('ws://127.0.0.1:49771/api/class/' + room, ['rover-v1', 'seat-' + crypto.randomUUID()]);
        const info = { joined: false, voted: false, scored: false, lost: false, bytes: 0, patches: 0 };
        ws.onclose = () => { info.lost = true; };
        ws.onmessage = e => {
          const state = JSON.parse(e.data);
          if (state.error || state.rows || state.host || (state.phase === 'vote' && state.counts)) {
            info.lost = true;
            return;
          }
          if (state.patch) {
            info.bytes += e.data.length;
            info.patches++;
          }
          if (state.phase === 'lobby') info.joined = true;
          if (state.phase === 'vote' && !info.sent) {
            info.sent = true;
            ws.send(JSON.stringify({ type: 'vote', round: state.round, phase: 'vote', choice: i % 3 }));
          }
          if (state.phase === 'vote' && state.me?.voted) info.voted = true;
          if (state.phase === 'code') info.scored = state.me.score === (i % 3 === 1 ? 10 : 0);
        };
        return { ws, info };
      });
    }, { room, size });
    return p;
  }));
  const all = field => Promise.all(cohorts.map(p => p.waitForFunction(
    field => window.students.every(({ info }) => info[field] && !info.lost), field, { timeout: 60000 })));
  await all('joined');
  console.log(total, 'student WebSockets connected to the local classroom');
  await host.locator('#roundControl').click();
  await all('voted');
  await host.locator('#deskLabel').click();
  await host.waitForFunction(n => document.getElementById('deskTally').textContent.includes(n + ' votes'), total / 3);
  await host.locator('#roundControl').click();
  await all('scored');
  const students = (await Promise.all(cohorts.map(p => p.evaluate(() => window.students.map(s => s.info))))).flat();
  assert.ok(students.every(s => !s.lost && s.voted && s.scored));
  const count = key => students.reduce((n, s) => n + s[key], 0);
  console.log(total, 'votes acknowledged and scores verified.', count('patches'), 'updates averaging',
    Math.round(count('bytes') / count('patches')), 'characters.');
  await host.evaluate(() => document.getElementById('endClass').click());
  await Promise.all(cohorts.map(p => p.waitForFunction(() => window.students.every(({ ws }) => ws.readyState === 3))));
} finally {
  if (await host.locator('#arena').isVisible()) {
    await host.evaluate(() => document.getElementById('endClass').click());
    await host.locator('#lounge:visible').waitFor({ timeout: 8000 }).catch(() => {});
  }
  await browser.close();
}
