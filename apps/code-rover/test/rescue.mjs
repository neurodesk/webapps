import { lecturerTools, moreAction } from '../e2e/course-navigation.js';
// Exercise one private, short-lived classroom against the staged Worker or
// the course release. All students are independent browser contexts.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { chromium, expect } from '@playwright/test';

const base = process.env.COURSE_TEST_URL || 'http://127.0.0.1:49771/';
const browser = await chromium.launch();
const errors = [], incoming = [], outgoing = [];
const click = (page, id) => page.locator('#' + id).click();
const see = (page, id, message) => expect(page.locator('#' + id)).toContainText(message, { timeout: 20000 });
async function capture(page, name) {
  if (process.env.ARCADE_SHOTS) await page.screenshot({ path: process.env.ARCADE_SHOTS + '/' + name + '.png' });
}
async function visit(query, phone = false) {
  const p = await browser.newPage({
    viewport: phone ? { width: 390, height: 844 } : { width: 1440, height: 940 },
    isMobile: phone, hasTouch: phone,
  });
  p.setDefaultTimeout(22000);
  p.on('pageerror', error => errors.push(error.message));
  p.on('websocket', socket => {
    socket.on('framereceived', e => { if (e.payload !== 'pong') incoming.push(JSON.parse(e.payload)); });
    socket.on('framesent', e => { if (e.payload !== 'ping') outgoing.push(JSON.parse(e.payload)); });
  });
  await p.goto(base + query, { timeout: 50000 });
  if (query.startsWith('?room')) {
    await click(p, 'joinRoom');
    await p.locator('#arena:visible').waitFor();
  }
  return p;
}
async function vote(p, n) {
  await p.locator('#voteList button').nth(n).click();
  await see(p, 'classReason', 'Vote recorded');
}
async function solve(p) {
  await click(p, 'playRound');
  await see(p, 'title', 'Solar sprint');
  await expect(p.locator('#answerButton')).toBeDisabled();
  await expect(p.locator('#editor')).toContainText('x + 4 - 2');
  await p.locator('#editor .cm-content').click();
  await p.keyboard.press('ControlOrMeta+a');
  await p.keyboard.insertText('def solve(x):\n    return x * 4 - 2\n# private draft');
  await click(p, 'quickRun');
  await expect(p.locator('#finishNumber')).toBeVisible({ timeout: 110000 });
}
const host = await visit('?builder=1');
try {
  await expect(host.locator('#task-solution')).toBeHidden();
  await click(host, 'showEditor');
  await host.locator('#task-title').fill('Solar sprint');
  await host.locator('#task-solution').fill('x + 3');
  await click(host, 'checkLesson');
  await expect(host.locator('#builderResult')).toContainText('case 1', { timeout: 110000 });
  await expect(host.locator('#useLesson')).toBeDisabled();
  await host.locator('#task-solution').fill('4 * x - 2');
  const download = host.waitForEvent('download');
  await click(host, 'saveLesson');
  const file = await (await download).path();
  const data = readFileSync(file);
  assert.equal(JSON.parse(data).lesson.title, 'Solar sprint');
  await host.locator('#task-title').fill('Unpublished draft');
  await host.locator('#importLesson').setInputFiles({ name: 'lesson.json', mimeType: 'application/json', buffer: data });
  await see(host, 'builderResult', 'Loaded');
  await expect(host.locator('#task-title')).toHaveValue('Solar sprint');
  await expect(host.locator('#useLesson')).toBeDisabled();
  await click(host, 'checkLesson');
  await see(host, 'builderResult', 'Ready');
  await host.locator('#builder').evaluate(el => el.scrollIntoView());
  await capture(host, 'builder');
  await click(host, 'previewLesson');
  await see(host, 'title', 'Solar sprint');
  await expect(host.locator('#answerButton')).toBeDisabled();
  await lecturerTools(host);
  await click(host, 'buildLabel');
  await expect(host.locator('#task-correct')).toBeHidden();
  await click(host, 'useLesson');
  await click(host, 'createRoom');
  await see(host, 'classCode', 'Room ');
  const code = (await host.locator('#classCode').innerText()).split(' ')[1];
  const a = await visit('?room=' + code);
  const b = await visit('?room=' + code, true);
  const c = await visit('?room=' + code);
  await host.locator('#teamCount').selectOption('2');
  await host.locator('#liveMinutes').selectOption('0');
  await host.locator('#pairMode').check();
  await host.locator('#bossMode').check();
  await expect(host.locator('#roundActivity')).toHaveValue('custom');
  await click(host, 'roundControl');
  await see(a, 'classTitle', 'Solar sprint');
  await vote(a, 2);
  await vote(b, 0);
  await vote(c, 1);
  await see(host, 'classGoal', '3 of 3');
  await click(host, 'roundControl');
  await see(c, 'roundLabel', 'Pair discussion');
  await b.reload();
  await see(b, 'roundLabel', 'Pair discussion');
  await expect(b.locator('#voteList button').first()).toHaveAttribute('aria-pressed', 'true');
  await expect(b.locator('#voteList button').first()).toBeDisabled();
  await expect(host.locator('#voteList progress:visible')).toHaveCount(0);
  await capture(c, 'discuss');
  await click(host, 'roundControl');
  await see(b, 'roundLabel', 'Second vote');
  await vote(a, 0);
  await vote(b, 0);
  await vote(c, 1);
  await see(host, 'classGoal', '3 of 3');
  for (const f of incoming) {
    assert.ok(!('answer' in f || 'reason' in f || 'comparison' in f || 'counts' in f || 'assignment' in f || 'rows' in f));
    if (f.teams) assert.ok(f.teams.every(t => t.score === 0));
  }
  await click(host, 'roundControl');
  await see(c, 'comparison', '1 / 3');
  await see(c, 'comparison', '2 / 3');
  await see(host, 'bossHealth', '2 / 2 HP');
  await see(b, 'myRank', '10 pts');
  await capture(host, 'reveal');
  await click(b, 'locateBoss');
  await capture(b, 'boss-phone');
  console.log('Lecturer JSON, numerical checks, private first vote, discussion, revote and matched results passed');
  await solve(a);
  await see(host, 'bossHealth', '1 / 2 HP');
  await moreAction(a, '[data-view=arcade]');
  await a.click('#arcadeNow');
  await expect(a.locator('#answerButton')).toBeEnabled();
  await click(a, 'puzzleMission');
  await a.locator('[data-view="live"]').click();
  await click(a, 'playRound');
  await expect(a.locator('#editor')).toContainText('private draft');
  await click(a, 'quickRun');
  await see(a, 'bossStrip', 'Your hit landed');
  await a.locator('#finishNumber').fill('34');
  await click(a, 'sendAnswer');
  await see(a, 'finishResult', '+50');
  await see(c, 'leaders', '30 pts');
  await see(c, 'bossHealth', '1 / 2 HP');
  await solve(b);
  await see(host, 'bossHealth', 'Defeated');
  await see(a, 'bossStrip', 'Class victory');
  await capture(c, 'victory');
  await click(host, 'roundControl');
  await see(c, 'roundLabel', 'Round results');
  await click(host, 'deskLabel');
  await see(host, 'historyTable', 'Lecturer mission');
  const csvDownload = host.waitForEvent('download');
  await host.click('[aria-controls="deskReports"]');
  await click(host, 'saveClass');
  const text = readFileSync(await (await csvDownload).path(), 'utf8');
  assert.ok(text.includes('Lecturer mission,3,1,2,2'));
  assert.doesNotMatch(text, /Solar sprint|private draft/);
  await moreAction(a, '[data-view=arcade]');
  await a.click('#arcadeNow');
  await click(a, 'playGarage');
  await see(a, 'achievements', '★ Rescue crew');
  await see(a, 'achievements', '★ Second opinion');
  await expect(a.locator('#xp')).toContainText('0 XP');
  await host.locator('#roundActivity').selectOption('mission');
  await host.locator('#pairMode').uncheck();
  await host.locator('#bossMode').uncheck();
  await click(host, 'roundControl');
  await see(c, 'roundLabel', 'Class vote');
  await expect(c.locator('#bossPanel')).toBeHidden();
  await expect(c.locator('#comparison')).toBeHidden();
  assert.doesNotMatch(JSON.stringify(outgoing), /private draft|"solution"/);
  assert.deepEqual(errors, []);
  console.log('Distinct boss hits, class victory, badges, private code, finish, CSV and ordinary next round passed');
} catch (error) {
  console.error('Page errors', errors);
  await capture(host, 'rescue-failure');
  throw error;
} finally {
  if (await host.locator('#arena').isVisible()) {
    await host.evaluate(() => document.getElementById('endClass').click());
    await host.locator('#lounge:visible').waitFor({ timeout: 12000 }).catch(() => {});
  }
  await browser.close();
}
