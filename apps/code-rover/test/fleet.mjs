import { semesterKey } from '../src/save-keys.js';
import {verifyOdyssey} from './odyssey.mjs';
import {verifyControl} from './control.mjs';
import { chromium, expect } from '@playwright/test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { titleOf } from '../src/campaign.js';
import { task, cityGoal, golf } from '../src/fleet.js';
const root = process.env.COURSE_TEST_URL || 'http://127.0.0.1:49771/';
const browser = await chromium.launch(),
  errors = [],
  frames = new Map();
async function visit(query) {
  const p = await browser.newPage({ serviceWorkers: 'block', viewport: { width: 1120, height: 850 } });
  p.setDefaultTimeout(24000);
  frames.set(p, []);
  p.on('pageerror', (err) => {
    errors.push(err.message);
    console.error('Page error', err.message);
  });
  p.on('websocket', (ws) =>
    ws.on('framereceived', ({ payload }) => {
      if (payload !== 'pong') frames.get(p).push(JSON.parse(payload));
    }),
  );
  await p.goto(root + query);
  return p;
}
const click = (p, id) => p.locator('#' + id).click();
const see = (p, id, text) => expect(p.locator('#' + id)).toContainText(text, { timeout: 25000 });
const select = (p, id, value) => p.locator('#' + id).selectOption({ value: String(value) });
const host = await visit('?live=1&week=8');
try {
  await click(host, 'createRoom');
  await see(host, 'classCode', 'Room ');
  const code = (await host.locator('#classCode').innerText()).split(' ')[1];
  const started = host.context().waitForEvent('page');
  await click(host, 'openDisplay');
  const display = await started;
  display.on('pageerror', (e) => errors.push(e.message));
  const students = [];
  for (let i = 0; i < 3; i++) {
    const p = await visit('?room=' + code);
    await p.locator('#lowData').check();
    await click(p, 'joinRoom');
    await p.locator('#arena:visible').waitFor();
    students.push(p);
  }
  const [a, b, c] = students;
  await click(host, 'deskLabel');
  await host.click('[aria-controls="deskTools"]');
  await host.locator('summary').filter({ hasText: 'Lecturer remote' }).click();
  const download = host.waitForEvent('download');
  await click(host, 'inviteRemote');
  const buffer = await readFile(await (await download).path());
  const tablet = await visit('?remote=1');
  await tablet.setViewportSize({ width: 768, height: 1024 });
  await tablet.locator('#remoteKey').setInputFiles({ name: 'clicker.json', mimeType: 'application/json', buffer });
  await see(host, 'remoteStatus', 'connected');
  await click(tablet, 'remotePause');
  await see(host, 'classPauseStatus', 'paused');
  await see(tablet, 'remotePause', 'Resume');
  await click(tablet, 'remotePause');
  await see(host, 'classPauseStatus', 'resumed');
  await host.locator('#campaignSetup summary').click();
  const start = async (kind) => {
    await select(host, 'campaignGame', kind);
    await click(host, 'launchCampaign');
    await Promise.all([host, ...students].map((p) => see(p, 'campaignStage', titleOf(kind))));
    return frames.get(a).findLast((f) => f.campaign?.kind === kind).campaign;
  };
  const close = async () => {
    await click(host, 'sealCampaign');
    await see(host, 'campaignStage', 'closed');
  };
  const run = async (p, source, confirm = true) => {
    await p.locator('#campaignPython').fill(source);
    await click(p, 'runCampaign');
    await expect(p.locator('#sendCampaign')).toBeEnabled({ timeout: 90000 });
    await click(p, 'sendCampaign');
    if (confirm) await see(p, 'campaignReceipt', 'recorded');
  };
  await start('gallery');
  const share = async (p, excerpt) => {
    await p.locator('#galleryText').fill(excerpt);
    await p.locator('#shareConsent').check();
    await click(p, 'sendCampaign');
    await see(p, 'campaignFeedback', 'Waiting for lecturer');
  };
  await share(a, 'print("AURORA_ONE")');
  await share(b, 'print("AURORA_TWO")');
  await share(c, 'print("PRIVATE_REVIEW_ONLY")');
  await see(host, 'campaignDesk', 'PRIVATE_REVIEW_ONLY');
  await host.click('[aria-controls="deskLive"]');
  await click(host, 'approveExcerpt1');
  await host.locator('#approveExcerpt1').waitFor({ state: 'detached' });
  await click(host, 'approveExcerpt2');
  await host.locator('#approveExcerpt2').waitFor({ state: 'detached' });
  assert(!JSON.stringify(frames.get(b)).includes('AURORA_ONE'));
  await click(c, 'withdrawExample');
  await see(c, 'campaignFeedback', 'submit again');
  await click(host, 'sealCampaign');
  await see(c, 'campaignStage', 'AURORA_TWO');
  await expect(display.locator('body')).toContainText('AURORA_ONE', { timeout: 18000 });
  for (const [i, p] of students.entries()) {
    await select(p, 'galleryVote0', i === 0 ? 2 : 1);
    await select(p, 'galleryVote1', i === 1 ? 1 : 2);
    await click(p, 'sendCampaign');
    await see(p, 'campaignReceipt', 'recorded');
  }
  await see(host, 'campaignStage', '3 submitted');
  await close();
  await see(a, 'campaignStage', 'Readability · 2');
  for (const p of students) assert(!JSON.stringify(frames.get(p)).includes('PRIVATE_REVIEW_ONLY'));
  assert(!(await display.locator('body').innerText()).includes('PRIVATE_REVIEW_ONLY'));
  console.log('Private moderation, withdrawal, voting, approved text and projector passed.');
  await start('signal');
  await see(a, 'campaignStage', 'Navigator');
  await see(b, 'campaignStage', 'Pilot');
  const signal = async (nav, pilot) => {
    const data = (await nav.locator('#campaignStage pre').last().innerText()).match(/\d+/g).map(Number);
    const source = await pilot.locator('#campaignPython').inputValue();
    await run(
      pilot,
      source
        .replace('[]', JSON.stringify(data))
        .replace('samples = readings', 'samples = [n*gain-1 for n in readings]'),
    );
  };
  await signal(a, b);
  await see(tablet, 'remoteNext', 'Next stage');
  await click(tablet, 'remoteNext');
  await see(a, 'campaignStage', 'Pilot');
  await signal(b, a);
  await close();
  await see(a, 'campaignStage', '2 transmissions');
  const city = await start('blocks');
  await run(a, 'budget = ' + cityGoal(city).cap + '\n' + cityGoal(city).solution);
  await see(b, 'campaignStage', 'Habitat 2');
  await expect(display.locator('body')).toContainText('Habitat 2', { timeout: 18000 });
  await close();
  const course = await start('shortest');
  await run(a, golf(course).solution);
  await close();
  await see(a, 'campaignStage', 'operations');
  const event = await start('orbit');
  for (let stage = 0; stage < 3; stage++) {
    await see(a, 'campaignStage', 'Wave ' + (stage + 1) + ' / 3');
    const q = task({ ...event, stage });
    await run(a, q.prefix + q.solution);
    await click(host, 'sealCampaign');
  }
  await see(a, 'campaignStage', '3 points');
  const rescue = await start('rescue');
  const stationList = b.locator('#campaignStage details').first();
  await stationList.locator('summary').click();
  await stationList.locator('summary').focus();
  await select(a, 'repairSystem', '7');
  const q = task(rescue, 8);
  await run(a, q.prefix + q.solution, false);
  await see(a, 'campaignFeedback', 'Repair recorded');
  await see(b, 'campaignStage', '1 / 14 systems');
  await expect(stationList).toHaveJSProperty('open', true);
  await expect(stationList.locator('summary')).toBeFocused();
  await close();
  console.log('Two-way radio, tablet advance, shared city, Code Golf, three waves and repair passed.');
  await start('detective');
  await select(c, 'quickPick0', 0);
  await click(c, 'sendCampaign');
  await see(c, 'campaignReceipt', 'recorded');
  await close();
  await see(a, 'campaignStage', 'Answer ·');
  await start('pulse');
  for (const p of students) {
    for (let i = 0; i < 3; i++) await select(p, 'quickPick' + i, i);
    await click(p, 'sendCampaign');
    await see(p, 'campaignReceipt', 'recorded');
  }
  await see(host, 'campaignStage', '3 submitted');
  await close();
  await see(host, 'campaignDesk', 'Clarity 1.0/5');
  const term = await host.evaluate((key) =>
    Object.values(JSON.parse(localStorage.getItem(key)).records).at(-1), semesterKey,
  );
  assert.deepEqual(term.pulses[0].slice(1), [3, 3, 6, 9]);
  await verifyControl({a,b,c,host,display,tablet,start,close,click,select,see,run,frames});
  await verifyOdyssey({host,display,tablet,students,start,close,click,see,select,frames});
  await start('makers');
  await see(tablet, 'remoteNext', 'Close without publishing');
  await click(a, 'openCreator');
  await a.fill('#makerCode', 'def solve(x):\n    return x*3+2');
  await click(a, 'runToday');
  await see(a, 'creatorResult', 'Tests passed');
  await click(a, 'creatorJoin');
  await a.check('#offerConsent');
  await click(a, 'offerDesign');
  await see(tablet, 'remoteNext', 'Review designs');
  await expect(tablet.locator('#remoteNext')).toBeDisabled();
  await expect(host.locator('#sealCampaign')).toBeDisabled();
  await click(host, 'publishDesign1');
  await click(b,'saveDesign');await see(b,'saveDesign','Added');
  await see(tablet, 'remoteNext', 'Close and reveal');
  await click(tablet, 'remoteNext');
  await see(host, 'campaignStage', 'Expected ·');
  const before = await host.locator('#liveWeek').inputValue();
  await select(host, 'liveWeek', 14);
  await start('spaceport');
  await see(tablet, 'remoteNext', 'Waiting for flight systems');
  await expect(tablet.locator('#remoteNext')).toBeDisabled();
  await expect(host.locator('#sealCampaign')).toBeDisabled();
  await select(host, 'liveWeek', before);
  console.log('Tablet protects offers awaiting review and blocks early launches.');
  await host.click('[aria-controls="deskTools"]');
  await click(host, 'revokeRemote');
  await see(tablet, 'remoteConnection', 'ended');
  for (const f of frames.get(tablet)) assert(f.remote && !f.questions && !f.rows && !f.campaign);
  for (const p of students) assert(!JSON.stringify(frames.get(p)).includes(JSON.parse(buffer).key));
  await click(host, 'roundControl');
  await a.locator('#voteList button').first().click();
  await see(host, 'classGoal', '1 of 3');
  await click(host, 'roundControl');
  await see(a, 'livePathway', 'Private practice');
  const suggestion = (await a.locator('#livePathway strong').first().innerText()).startsWith('Guided')
    ? 'laneguided'
    : 'lanecore';
  await click(a, suggestion);
  await expect(a.locator('#' + suggestion)).toHaveAttribute('aria-pressed', 'true');
  await expect(a.locator('#laneauto')).toHaveAttribute('aria-pressed', 'false');
  await click(a, 'laneauto');
  await expect(a.locator('#laneauto')).toHaveAttribute('aria-pressed', 'true');
  await click(a, 'laneguided');
  await a.locator('#livePathway summary').filter({ hasText: 'Catch up' }).click();
  await see(a, 'livePathway', '20–40 s');
  await click(a, 'lanestretch');
  await a.locator('#checkStretch').waitFor();
  await click(host, 'roundControl');
  await click(a, 'liveRecap');
  await see(a, 'launchPanel', 'Your three next steps');
  assert.deepEqual(errors, []);
  console.log(
    'Feedback privacy, tablet controls and revocation, private learning paths and three-task recap passed.',
  );
} finally {
  if (await host.locator('#arena').isVisible())
    await host.evaluate(() => document.querySelector('#endClass').click()).catch(() => {});
  await browser.close();
}
