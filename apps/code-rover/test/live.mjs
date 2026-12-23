// Test only with a local Worker or an explicitly selected course deployment.
// Creates an isolated classroom, uses synthetic students, then erases it.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { chromium, expect } from '@playwright/test';
import { missions } from '../src/missions.js';

const base = process.env.COURSE_TEST_URL || 'http://127.0.0.1:49771/';
const browser = await chromium.launch();
const errors = [];
const frames = [], hostFrames = [];
const shot = async (p, name) => {
  if (process.env.RALLY_SHOTS) await p.screenshot({ path: process.env.RALLY_SHOTS + '/' + name + '.png' });
};
async function arrive(url, mobile = false) {
  const p = await browser.newPage({
    viewport: mobile ? { width: 390, height: 844 } : { width: 1366, height: 900 },
    isMobile: mobile, hasTouch: mobile,
  });
  p.on('pageerror', e => errors.push(e.message));
  p.setDefaultTimeout(12000);
  await p.goto(url, { timeout: 40000 });
  await p.locator('#live:visible').waitFor();
  return p;
}
const seen = async (p, id, text) => expect(p.locator('#' + id)).toContainText(text, { timeout: 15000 });
const click = (p, id) => p.locator('#' + id).click();
const vote = (p, n) => p.locator('#voteList button').nth(n).click();

let host;
try {
  host = await arrive(base + '?live=1');
  host.on('websocket', socket => {
    socket.on('framereceived', e => { if (e.payload !== 'pong') hostFrames.push(JSON.parse(e.payload)); });
  });
  await shot(host, 'start');
  await click(host, 'createRoom');
  await seen(host, 'classCode', 'Room ');
  const room = (await host.locator('#classCode').innerText()).split(' ')[1];
  assert.match(room, /^[A-Z2-9]{8}$/);
  await click(host, 'showQr');
  await click(host, 'copyInvite');
  await click(host, 'showQr');
  const keyDownload = host.waitForEvent('download');
  await click(host, 'saveKey');
  const key = await keyDownload;
  const recovery = readFileSync(await key.path());
  assert.ok(!host.url().includes(JSON.parse(recovery).key));
  const a = await arrive(base + '?room=' + room);
  const b = await arrive(base + '?live=1', true);
  a.on('websocket', socket => {
    socket.on('framereceived', e => { if (e.payload !== 'pong') frames.push(JSON.parse(e.payload)); });
  });
  await b.locator('#roomCode').fill(room.toLowerCase());
  await click(a, 'joinRoom');
  await seen(a, 'classIdentity', 'Nova');
  await click(b, 'joinRoom');
  await seen(b, 'classIdentity', 'Comet');
  await seen(host, 'classStats', '2 / 2');
  await click(host, 'joinLock');
  await seen(host, 'joinLock', 'Unlock joining');
  const late = await arrive(base + '?room=' + room);
  await click(late, 'joinRoom');
  await seen(late, 'connection', 'locked');
  await late.close();
  console.log('Lecturer and two separate student sessions connected');
  await click(host, 'roundControl');
  await seen(b, 'roundLabel', 'Class vote');
  await vote(a, 2);
  await seen(a, 'classReason', 'Vote recorded · C');
  await Promise.all([vote(a, 1), vote(b, 0)]);
  await seen(a, 'classReason', 'Vote recorded · B');
  await seen(host, 'classStats', 'Votes2');
  await seen(a, 'classReason', 'Vote recorded');
  assert.equal(frames.at(-1).counts, undefined);
  assert.equal(frames.at(-1).answer, undefined);
  assert.ok(hostFrames.every(frame => !frame.rows && !frame.counts && !frame.hands));
  await expect(host.locator('#voteList progress:visible')).toHaveCount(0);
  await click(host, 'deskLabel');
  await seen(host, 'deskTally', '1 vote');
  await expect(host.locator('#voteList progress:visible')).toHaveCount(0);
  await click(host, 'deskLabel');
  await expect(host.locator('#roster')).toBeEmpty();
  await shot(host, 'poll');
  await shot(b, 'phone');
  await click(host, 'roundControl');
  await expect(host.locator('#roundControl')).toBeDisabled();
  await seen(a, 'myRank', '10 pts');
  await seen(b, 'myRank', '0 pts');
  await click(b, 'raiseHand');
  await click(host, 'deskLabel');
  await host.click('[aria-controls="deskStudents"]');
  await seen(host, 'deskHands', '1 asking');
  await click(host, 'showHelp');
  await seen(host, 'roster', 'Comet');
  await expect(host.locator('#roster')).not.toContainText('Nova');
  await click(host, 'showHelp');
  await host.locator('#findRover').fill('nova');
  await seen(host, 'roster', 'Nova');
  await expect(host.locator('#roster')).not.toContainText('Comet');
  await host.locator('#findRover').fill('');
  await click(a, 'playRound');
  await click(a, 'quickRun');
  await expect(a.locator('#meter')).toHaveText('7 / 12 m', { timeout: 100000 });
  await expect(b.locator('#pythonReady')).toContainText('Python ready', { timeout: 95000 });
  await seen(host, 'roster', '1/2');
  await a.locator('#editor .cm-content').click();
  await a.keyboard.press('ControlOrMeta+a');
  await a.keyboard.insertText(missions[0].solution);
  await a.keyboard.press('Shift+Enter');
  await expect(a.locator('#finishNumber')).toBeVisible({ timeout: 10000 });
  const n = Number((await a.locator('#finishProblem').innerText()).match(/for (\d+) seconds/)[1]);
  await a.locator('#finishNumber').fill(String(4*n));
  await click(a, 'sendAnswer');
  await seen(a, 'finishResult', '+50');
  await seen(b, 'leaders', '60');
  await seen(host, 'roster', 'Passed');
  await host.locator('#desk').scrollIntoViewIfNeeded();
  await shot(host, 'dashboard');
  await shot(a, 'finish');
  assert.ok(frames.length > 0);
  for (const f of frames) {
    assert.ok(!('rows' in f || 'history' in f || 'misses' in f || 'hands' in f || 'key' in f));
  }
  console.log('Voting, help filter, Python checks, personalised finish and private dashboard passed');
  await a.reload();
  await seen(a, 'myRank', '60 pts');
  await host.close();
  host = await arrive(base + '?live=1');
  await host.locator('#lecturerKey').setInputFiles({ name: 'lecturer.json', mimeType: 'application/json', buffer: recovery });
  await seen(host, 'classIdentity', 'Lecturer');
  await seen(host, 'joinLock', 'Unlock joining');
  await click(host, 'joinLock');
  await seen(host, 'joinLock', 'Lock joining');
  await seen(host, 'classStats', '2 / 2');
  await click(host, 'roundControl');
  await seen(b, 'roundLabel', 'Round results');
  await click(host, 'deskLabel');
  const download = host.waitForEvent('download');
  await host.click('[aria-controls="deskReports"]');
  await click(host, 'saveClass');
  const file = await download;
  const csv = readFileSync(await file.path(), 'utf8');
  assert.ok(csv.includes('Nova 01') && csv.includes('Comet 02') && csv.includes('1,1,2,1,1,1'));
  assert.ok(!csv.includes(room) && !csv.includes('print('));
  await host.locator('#liveWeek').selectOption('9');
  await click(host, 'roundControl');
  await seen(a, 'classTitle', 'Week 9');
  await seen(a, 'myRank', '60 pts');
  await expect(a.locator('#finishQuestion')).toBeHidden();
  await click(host, 'leaveRoom');
  await click(host, 'endClass');
  await seen(a, 'connection', 'ended');
  await seen(b, 'connection', 'ended');
  await b.locator('#roomCode').fill(room);
  await click(b, 'joinRoom');
  await seen(b, 'connection', 'Room closed');
  assert.deepEqual(errors, []);
  console.log('Locking, reload, lecturer recovery, export, second round and closed-room rejection passed');
} finally {
  if (host && !host.isClosed() && await host.locator('#arena').isVisible()) {
    await host.evaluate(() => document.getElementById('endClass').click()).catch(() => {});
    await host.waitForTimeout(450);
  }
  await browser.close();
}
