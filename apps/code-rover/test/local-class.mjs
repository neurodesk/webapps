// Exercise the real Worker locally with several cohorts. Never target the public site.
import { chromium } from '@playwright/test';
import assert from 'node:assert/strict';
import { classroomEdition } from '../src/edition.js';

const origin = 'http://127.0.0.1:49771';
const groups = 4, size = 90, total = groups * size;
const rescue = process.argv.includes('--rescue');
const crews = process.argv.includes('--crews') || rescue;
const browser = await chromium.launch();
const host = await browser.newPage();
try {
  await host.goto(origin + '/?live=1');
  await host.locator('#createRoom').click();
  await host.locator('#arena:visible').waitFor();
  if (crews) await host.locator('#teamCount').selectOption('6');
  if (rescue) {
    await host.locator('#pairMode').check();
    await host.locator('#bossMode').check();
    await host.locator('#roundActivity').selectOption('hunt');
  }
  const room = (await host.locator('#classCode').innerText()).split(' ')[1];
  const cohorts = await Promise.all(Array.from({ length: groups }, async () => {
    const p = await browser.newPage();
    await p.goto(origin + '/404.html');
    await p.evaluate(({ room, size, crews, rescue, total, classroomEdition }) => {
      window.students = Array.from({ length: size }, (_, i) => {
        const ws = new WebSocket('ws://127.0.0.1:49771/api/class/' + room, ['rover-v1', 'seat-' + crypto.randomUUID(), classroomEdition]);
        const info = { joined: false, voted: false, scored: false, lost: false, bytes: 0, patches: 0 };
        ws.onclose = () => { info.lost = true; };
        ws.onmessage = e => {
          const state = JSON.parse(e.data);
          if (state.error || state.rows || state.host || 'pace' in state ||
              (['vote', 'pair', 'revote'].includes(state.phase) &&
                (state.counts || state.comparison || 'answer' in state || state.teams?.some(t => t.score)))) {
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
            if (crews) ws.send(JSON.stringify({ type: 'pace', round: state.round, phase: 'vote', value: i % 3 }));
            ws.send(JSON.stringify({ type: 'vote', round: state.round, phase: 'vote', choice: i % 3 }));
          }
          if (state.phase === 'vote' && state.me?.voted) info.voted = true;
          if (state.phase === 'pair') info.paired = true;
          if (state.phase === 'revote' && !info.second) {
            info.second = true;
            ws.send(JSON.stringify({ type: 'vote', round: state.round, phase: 'revote', choice: i % 3 ? 1 : 2 }));
          }
          if (state.phase === 'revote' && state.me?.voted) info.revoted = true;
          if (state.phase === 'code' && state.solved === total) info.victory = true;
          if (state.phase === 'code' && !state.patch) {
            info.points = state.me.score;
            info.scored = info.points === ((rescue ? i % 3 !== 0 : i % 3 === 1) ? 10 : 0);
            if (rescue) {
              const { n, before, after } = state.comparison;
              if (n !== total || before !== total / 3 || after !== 2 * total / 3 || state.hp !== 216) info.lost = true;
              ws.send(JSON.stringify({ type: 'run', round: state.round, phase: 'code', week: 1, hunt: true, mask: 3, attempt: 1 }));
            }
            if (crews) {
              info.crew = state.me.crew;
              info.board = state.teams;
            }
          }
        };
        return { ws, info };
      });
    }, { room, size, crews, rescue, total, classroomEdition });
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
  if (crews) await host.waitForFunction(n => {
    const bars = [...document.querySelectorAll('#paceTotals progress')];
    return bars.length === 3 && bars.every(b => b.value === n && b.max === 3 * n);
  }, total / 3);
  await host.locator('#roundControl').click();
  if (rescue) {
    await all('paired');
    await host.locator('#roundControl').click();
    await all('revoted');
    await host.locator('#roundControl').click();
    await all('victory');
    await host.waitForFunction(() => document.getElementById('bossHealth').textContent.includes('Defeated'));
    console.log('360 second votes, matched before and after results, 216 HP and a shared victory verified');
  }
  await all('scored');
  const students = (await Promise.all(cohorts.map(p => p.evaluate(() => window.students.map(s => s.info))))).flat();
  assert.ok(students.every(s => !s.lost && s.voted && s.scored));
  if (crews) {
    const board = students[0].board;
    assert.equal(board.length, 6);
    for (const t of board) {
      const members = students.filter(s => s.crew === t.name);
      assert.equal(members.length, total / 6);
      assert.equal(t.size, members.length);
      assert.equal(t.score, Math.round(members.reduce((sum, s) => sum + s.points, 0) * 10 / members.length) / 10);
    }
    for (const s of students) assert.deepEqual(s.board, board);
    console.log('Six equal crews, all leaderboards and three private pace totals verified');
  }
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
