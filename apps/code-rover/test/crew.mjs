// Three independent students, one lecturer. Exercise the real generated QR.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { chromium, expect } from '@playwright/test';
import jsQR from 'jsqr';
import { hunts } from '../src/bugs.js';

const base = process.env.COURSE_TEST_URL || 'http://127.0.0.1:49771/';
const browser = await chromium.launch();
const errors = [];
const frames = [];
const shot = async (p, name) => {
  if (process.env.RALLY_SHOTS) await p.screenshot({ path: process.env.RALLY_SHOTS + '/' + name + '.png' });
};
const wait = (p, id, value) => expect(p.locator('#' + id)).toContainText(value, { timeout: 18000 });
const click = (p, id) => p.locator('#' + id).click();
const signal = (p, i) => p.locator('#paceButtons button').nth(i).click();
async function page(url, phone = false) {
  const p = await browser.newPage({
    viewport: phone ? { width: 390, height: 844 } : { width: 1440, height: 940 },
    isMobile: phone, hasTouch: phone,
  });
  p.setDefaultTimeout(25000);
  p.on('pageerror', e => errors.push(e.message));
  await p.goto(url, { timeout: 50000 });
  if (url.includes('?room=')) {
    p.on('websocket', ws => ws.on('framereceived', e => {
      if (e.payload !== 'pong') frames.push(JSON.parse(e.payload));
    }));
    await click(p, 'joinRoom');
    await p.locator('#arena:visible').waitFor();
  }
  return p;
}
const host = await page(base + '?live=1');
try {
  await click(host, 'createRoom');
  await wait(host, 'classCode', 'Room ');
  await expect(host.locator('#roundScores')).toBeHidden();
  const code = (await host.locator('#classCode').textContent()).slice(5);
  await click(host, 'showQr');
  await expect(host.locator('#joinQr')).toBeVisible();
  const qr = await host.locator('#joinQr').evaluate(async img => {
    await img.decode();
    const canvas = document.createElement('canvas');
    const w = canvas.width = img.naturalWidth, h = canvas.height = img.naturalHeight;
    const ctx = canvas.getContext('2d');
    ctx.drawImage(img, 0, 0);
    return { w, h, pixels: Array.from(ctx.getImageData(0, 0, w, h).data) };
  });
  const decoded = jsQR(Uint8ClampedArray.from(qr.pixels), qr.w, qr.h);
  assert.equal(decoded?.data, base + '?room=' + code);
  await shot(host, 'project');
  const a = await page(decoded.data), b = await page(decoded.data, true), c = await page(decoded.data);
  await wait(host, 'qrOnline', '3 online');
  await click(host, 'showQr');
  await host.locator('#teamCount').selectOption('2');
  await host.locator('#roundActivity').selectOption('hunt');
  await host.locator('#liveWeek').selectOption('5');
  await click(host, 'roundControl');
  await wait(a, 'classIdentity', 'Crew Aurora');
  await wait(b, 'classIdentity', 'Crew Phobos');
  await wait(c, 'classIdentity', 'Crew Aurora');
  await wait(c, 'classTitle', 'Bug Hunt');
  for (const p of [a, b, c]) {
    await p.locator('#voteList button').first().click();
    await wait(p, 'classReason', 'Vote recorded');
    await click(p, 'paceLabel');
  }
  const pace = (...counts) => expect(host.locator('#paceTotals strong')).toHaveText(counts.map(String), { timeout: 18000 });
  await signal(a, 0);
  await pace(1, 0, 0);
  await signal(b, 1);
  await wait(b, 'paceNote', 'Signal sent');
  await click(host, 'deskLabel');
  await pace(1, 1, 0);
  await signal(c, 1);
  await pace(1, 2, 0);
  await signal(c, 2);
  await pace(1, 1, 1);
  await shot(host, 'pace');
  await signal(b, 1);
  await pace(1, 0, 1);
  await signal(b, 0);
  await pace(2, 0, 1);
  await host.click('[aria-controls="deskStudents"]');
  await expect(host.locator('#roster')).not.toContainText('Slow down');
  await click(host, 'deskLabel');
  await click(host, 'roundControl');
  await wait(a, 'leaders', '10 pts');
  await wait(a, 'playRound', 'Bug Hunt');
  await shot(b, 'phone');
  console.log('QR decoded, balanced assignments, grouped feedback, withdrawal and crew vote totals passed');
  await click(a, 'playRound');
  await expect(a.locator('#title')).toHaveText(hunts[4].title);
  await a.click('#codeTools > summary');
  await click(a, 'visualise');
  await expect(a.locator('#trace')).toBeVisible({ timeout: 110000 });
  await expect(a.locator('#traceCount')).toContainText('Step 1');
  await click(a, 'traceBack');
  await click(host, 'deskLabel');
  await host.click('[aria-controls="deskStudents"]');
  await wait(host, 'roster', 'Nova');
  await expect(host.locator('#roster tbody tr').first().locator('td').nth(4)).toHaveText('0');
  await a.locator('#editor .cm-content').click();
  await a.keyboard.press('ControlOrMeta+a');
  await a.keyboard.insertText(hunts[4].solution);
  await click(a, 'quickRun');
  await a.locator('#finishNumber:visible').waitFor();
  const n = Number((await a.locator('#finishProblem').innerText()).match(/\[3, (\d+),/)[1]);
  await a.locator('#finishNumber').fill(String(n));
  await click(a, 'sendAnswer');
  await wait(a, 'finishResult', '+50');
  await wait(b, 'leaders', '35 pts');
  await wait(host, 'roster', 'Passed');
  await click(host, 'roundControl');
  await wait(c, 'roundLabel', 'Round results');
  await wait(c, 'leaders', '35 pts');
  await shot(c, 'crews');
  await host.click('[aria-controls="deskReports"]');
  const download = host.waitForEvent('download');
  await click(host, 'saveClass');
  const csv = readFileSync(await (await download).path(), 'utf8');
  assert.ok(csv.includes('Aurora') && csv.includes('Bug Hunt'));
  assert.doesNotMatch(csv, /Slow down|Ready for more|Following along|pace|signal/i);
  await host.locator('#roundActivity').selectOption('mission');
  await host.locator('#liveWeek').selectOption('5');
  await click(host, 'roundControl');
  await wait(c, 'classIdentity', 'Round 2');
  await pace(0, 0, 0);
  await host.click('[aria-controls="deskStudents"]');
  await expect(c.locator('#paceButtons [aria-pressed=true]')).toHaveCount(0);
  await wait(c, 'leaders', '35 pts');
  await c.locator('#voteList button').first().click();
  await wait(c, 'classReason', 'Vote recorded');
  await click(host, 'roundControl');
  await wait(c, 'leaders', '40 pts');
  await a.locator('[data-view="live"]').click();
  await click(a, 'playRound');
  await click(a, 'quickRun');
  await expect(a.locator('#checks')).toContainText('↻');
  await expect(host.locator('#roster tbody tr').first().locator('td').nth(4)).toHaveText('1', { timeout: 18000 });
  await wait(host, 'leaders', '40 pts');
  assert.ok(frames.length);
  for (const f of frames) assert.ok(!('pace' in f || 'rows' in f || 'history' in f || 'signal' in f));
  assert.deepEqual(errors, []);
  console.log('Private trace, Bug Hunt, CSV, round reset and penalty-free first attempt passed');
} finally {
  if (await host.locator('#arena').isVisible()) {
    await host.evaluate(() => document.getElementById('endClass').click());
    await host.locator('#lounge:visible').waitFor({ timeout: 12000 }).catch(() => {});
  }
  await browser.close();
}
