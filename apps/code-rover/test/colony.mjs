import { lecturerTools } from '../e2e/course-navigation.js';
import { semesterKey } from '../src/save-keys.js';
// Exercise public paths in temporary rooms, using only synthetic answers.
import { chromium, expect } from '@playwright/test';
import assert from 'node:assert/strict';
import { assignment } from '../src/orbit-data.js';

const site = process.env.COURSE_TEST_URL || 'http://127.0.0.1:49771/';
const browser = await chromium.launch();
const errors = [],
  frames = [];
async function visit(query) {
  const page = await browser.newPage({ serviceWorkers: 'block', viewport: { width: 1390, height: 920 } });
  page.on('pageerror', (e) => errors.push(e.message));
  page.setDefaultTimeout(18000);
  await page.goto(site + query);
  await page.locator('#lectureWeek').waitFor({ state: 'attached' });
  return page;
}
const click = (p, id) => p.locator('#' + id).click();
const see = (p, id, text) => expect(p.locator('#' + id)).toContainText(text, { timeout: 20000 });
const host = await visit('?week=1');
const closeRoom = async () => {
  if (await host.locator('#arena').isVisible()) {
    await host.evaluate(() => document.querySelector('#endClass').click());
    await host.locator('#lounge:visible').waitFor();
  }
};
const join = async () => {
  const room = (await host.locator('#classCode').innerText()).split(' ')[1];
  const p = await visit('?room=' + room);
  p.on('websocket', (ws) =>
    ws.on('framereceived', (e) => {
      if (e.payload !== 'pong') frames.push(JSON.parse(e.payload));
    }),
  );
  await click(p, 'joinRoom');
  await p.locator('#arena:visible').waitFor();
  return p;
};
const play = async (p, mode, k = 0) => {
  if (mode === 'escape') await see(p, 'joinColony', 'Open lock ' + (k + 1));
  await click(p, 'joinColony');
  const editor = p.locator('#marsEditor .cm-content');
  const starter = await editor.innerText();
  await editor.click();
  await p.keyboard.press('ControlOrMeta+a');
  const solution = assignment(mode, 1, 1001, k).solution;
  await p.keyboard.insertText(
    mode === 'escape' ? starter.split('\n')[0] + '\n' + solution.split('\n')[1] : solution,
  );
  await click(p, 'marsRun');
  await expect(p.locator('#sendFlight')).toBeVisible({ timeout: 100000 });
  await click(p, 'sendFlight');
  if (mode === 'escape') await see(p, 'classPlanet', k === 2 ? 'All clear!' : k + 1 + ' / 3 locks');
};
try {
  await lecturerTools(host);
  await host.click('#teachPrepare');
  await host.click('#teachSchedule > summary');
  await host.locator('#classTarget').fill('1');
  await host.locator('#classTarget').blur();
  for (const [i, id] of ['colony', 'race', 'escape', 'vote', 'exit'].entries())
    await host.locator('#step' + i).selectOption(id);
  await click(host, 'runPlan');
  await see(host, 'classPlanet', 'Landing pad');
  const opened = host.context().waitForEvent('page');
  await click(host, 'openDisplay');
  const display = await opened;
  await expect(display.locator('body')).toContainText('Landing pad', { timeout: 20000 });
  const [a, b, c] = await Promise.all([join(), join(), join()]);
  await play(a, 'colony');
  await see(b, 'classPlanet', 'Landing pad online');
  await expect(display.locator('body')).toContainText('1 / 14 systems online', { timeout: 12000 });
  await click(host, 'advancePlan');
  await see(a, 'classPlanet', 'Weekly tournament');
  await see(b, 'classPlanet', 'Weekly tournament');
  await expect(display.locator('body')).toContainText('Weekly tournament', { timeout: 12000 });
  const canvas = await display.locator('canvas').first().elementHandle();
  await b.locator('#joinColony').focus();
  await play(a, 'race');
  await see(b, 'classPlanet', '1 contributor');
  await expect(b.locator('#joinColony')).toBeFocused();
  assert.ok(await canvas.evaluate((el) => el.isConnected));
  await see(host, 'classPlanet', '1 / 1');
  await Promise.all([play(b, 'race'), play(c, 'race')]);
  await see(host, 'classPlanet', '3 contributors');
  assert.ok(frames.every((f) => !f.colony?.paceCar));
  let warning = '';
  host.once('dialog', async (dialog) => {
    warning = dialog.message();
    await dialog.dismiss();
  });
  await click(host, 'advancePlan');
  assert.match(warning, /without awarding pennants/);
  await see(host, 'classPlanet', '3 contributors');
  await click(a, 'joinColony');
  await expect(a.locator('#marsMode')).toBeDisabled();
  await click(host, 'sealRace');
  await see(host, 'semesterBoard', 'Pennants');
  await expect(a.locator('#marsMode')).toBeEnabled({ timeout: 12000 });
  await a.locator('[data-view="live"]').click();
  await expect(display.locator('body')).toContainText('Entries closed', { timeout: 12000 });
  assert.ok(await canvas.evaluate((el) => el.isConnected));
  await click(host, 'advancePlan');
  await see(b, 'classPlanet', '0 / 3 locks');
  for (const [i, p] of [a, b, a].entries()) {
    await play(p, 'escape', i);
    await see(c, 'classPlanet', i === 2 ? 'All clear!' : i + 1 + ' / 3 locks');
    await see(i === 0 ? a : b, 'classPlanet', i === 2 ? 'All clear!' : i + 1 + ' / 3 locks');
  }
  console.log('Published board, scored race, cooperative locks and contribution deduplication passed.');
  await click(host, 'advancePlan');
  for (const p of [a, b, c]) await p.locator('#voteList button').first().click();
  await see(host, 'classGoal', '3 of 3');
  await click(host, 'roundControl');
  await see(a, 'roundLabel', 'Coding challenge');
  await click(host, 'deskLabel');
  for (const p of [a, b]) await click(p, 'confused');
  await click(a, 'raiseHand');
  await see(host, 'supportDesk', '2 students requested');
  await click(c, 'confused');
  await see(host, 'supportDesk', '3 students requested');
  await host.locator('#assignTutor').selectOption('2');
  await host.locator('#supportDesk button').filter({ hasText: 'Assign' }).first().click();
  await see(a, 'askSupport', 'Tutor 2 assigned');
  await host.locator('#supportDesk button').filter({ hasText: 'Resolved' }).first().click();
  await expect(a.locator('#askSupport')).not.toContainText('assigned');
  await expect(display.locator('body')).not.toContainText('Tutor 2');
  assert.ok(frames.every((f) => !('support' in f || 'term' in f || 'rows' in f)));
  await click(host, 'roundControl');
  await see(host, 'roundLabel', 'Round results');
  await click(host, 'advancePlan');
  await see(b, 'currentSlide', 'Exit ticket');
  await closeRoom();
  await expect(display.locator('body')).toContainText('Waiting for');
  await host.reload();
  await lecturerTools(host);
  await click(host, 'goLive');
  await click(host, 'startScheduled');
  await see(host, 'classPlanet', 'Landing pad online');
  await see(host, 'semesterBoard', 'Pennants');
  await see(host, 'classPlanet', '3 / 1');
  const stored = await host.evaluate((key) => JSON.parse(localStorage.getItem(key)),semesterKey);
  assert.equal(Object.values(stored.records).length, 1);
  assert.equal(Object.values(stored.records)[0].lessons[0].votes, 3);
  assert.ok(!JSON.stringify(stored).includes('rover'));
  assert.deepEqual(errors, []);
  console.log('Thresholds, private tutor dispatch, lecture plan, saved totals and carry-over passed.');
} finally {
  await closeRoom().catch(() => {});
  await browser.close();
}
