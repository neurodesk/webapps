// One disposable class, three control desks, an investigation and the semester return.
import assert from 'node:assert/strict';
import { chromium, expect } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { connectedRounds } from '../src/connected-games.js';
import { worldStages } from '../src/world.js';
import { dispatchRounds } from '../src/dispatch.js';
import { semesterKey } from '../src/save-keys.js';
import { systemsRounds } from '../src/systems-lab.js';
const url = process.env.COURSE_TEST_URL || 'http://127.0.0.1:49771/';
const start = Date.now(),
  errors = [];
const browser = await chromium.launch();
const see = (p, id, text) => expect(p.locator(id)).toContainText(text, { timeout: 20000 });
async function visit(path, host = false) {
  const p = await browser.newPage({
    viewport: { width: host ? 1200 : 320, height: 800 },
    serviceWorkers: 'block',
    reducedMotion: 'reduce',
  });
  p.setDefaultTimeout(18000);
  if (host)
    await p.addInitScript(
      (key) =>
        localStorage.setItem(
          key,
          JSON.stringify({
            schema: Number(key.split(':').at(-1)),
            goal: 14,
            plans: {},
            records: { 1800000000000: { lessons: [], units: Array(14).fill(0), relays: 1023 } },
          }),
        ),
      semesterKey,
    );
  p.on('pageerror', (e) => {
    console.error(e.message);
    errors.push(e.message);
  });
  p.on('websocket', (ws) => {
    ws.on('framereceived', ({ payload }) => {
      if (payload === 'pong') return;
      const f = JSON.parse(payload);
      if (!host && (f.term || f.rows || f.campaignDesk || f.support)) errors.push('private data');
      if (
        /"(?:desks|report|solution|fault|reason|seed|roles|reserve|lanes|hits|loads|nextFault|bug|results)":/.test(
          JSON.stringify(f.campaign),
        )
      )
        errors.push('answer leak');
      if (f.campaign) p.round = f.campaign;
    });
    if (!host)
      ws.on('framesent', ({ payload }) => {
        if (String(payload).includes('PRIVATE_LAB')) errors.push('source left browser');
      });
  });
  await p.goto(url + path);
  return p;
}
const host = await visit('?live=1&week=8', true);
try {
  await host.click('#createRoom');
  await see(host, '#classCode', 'Room ');
  const code = (await host.innerText('#classCode')).split(' ')[1];
  const student = await visit('?room=' + code);
  await student.check('#lowData');
  await student.click('#joinRoom');
  await see(student, '#pythonReady', 'Low bandwidth');
  if (!process.env.COURSE_TEST_URL) {
    // Hold the first preload before the interpreter responds. Returning from
    // low bandwidth while that worker exists must not imply a successful boot.
    const statuses = [];
    await student.evaluate(() => {
      const original = Worker.prototype.postMessage;
      Worker.prototype.postMessage = function (message, ...args) {
        if (!message?.preload) return original.call(this, message, ...args);
        const fail = () =>
          this.dispatchEvent(
            new MessageEvent('message', { data: { type: 'startupError', message: 'Test offline' } }),
          );
        if (window.failLoads) queueMicrotask(fail);
        else window.breakColdStart = fail;
      };
      const send = WebSocket.prototype.send;
      window.preparationReports = [];
      WebSocket.prototype.send = function (value) {
        if (String(value).includes('"type":"ready"')) window.preparationReports.push(JSON.parse(value).value);
        return send.call(this, value);
      };
      document.getElementById('lowData').click();
    });
    await student.waitForFunction(() => !!window.breakColdStart);
    await student.evaluate(() => {
      const input = document.getElementById('lowData');
      input.click();
      input.click();
    });
    await see(student, '#pythonReady', 'Preparing Python');
    await student.evaluate(() => {
      window.failLoads = true;
      window.breakColdStart();
    });
    await see(student, '#pythonReady', 'Start Python with Run');
    statuses.push(...(await student.evaluate(() => window.preparationReports)));
    assert(statuses.includes('waiting') && statuses.includes('failed') && !statuses.includes('ready'));
    await student.evaluate(() => document.getElementById('lowData').click());
    await see(student, '#pythonReady', 'Low bandwidth');
  }
  const [display] = await Promise.all([host.context().waitForEvent('page'), host.click('#openDisplay')]);
  display.on('pageerror', (e) => errors.push(e.message));
  await host.click('#deskLabel');
  await host.click('[aria-controls="deskTools"]');
  await host.locator('summary').filter({ hasText: 'Venue checklist' }).click();
  await host.click('#pilotNext');
  assert(await host.evaluate(() => document.activeElement.type === 'checkbox'));
  await host.keyboard.press('Space');
  await see(host, '#pilotProgress', '1 of ');
  const [file] = await Promise.all([host.waitForEvent('download'), host.click('#pilotExport')]);
  const report = await readFile(await file.path(), 'utf8');
  assert(
    report.includes('Venue rehearsal pending') && report.includes('[ ]') && !report.includes('PRIVATE_LAB'),
  );
  await host.locator('summary').filter({ hasText: 'Venue checklist' }).click();
  await host.click('[aria-controls="deskLive"]');
  await host.click('#campaignSetup summary');
  await host.selectOption('#liveWeek', '8');
  for (const kind of ['operations', 'proveLab', 'tribunal', 'allSystems']) {
    await host.selectOption('#campaignGame', kind);
    if (kind === 'operations') await host.selectOption('#operationsPlant', '1');
    if (kind === 'proveLab') await host.selectOption('#lecturerBug', '0');
    await host.click('#launchCampaign');
    for (let i = 0; i < 3; i++) {
      const title = (dispatchRounds[kind] || systemsRounds[kind])[i];
      await Promise.all([
        see(host, '#campaignStage', title),
        see(student, '#campaignStage', title),
        see(display, 'body', title),
      ]);
      const e = student.round;
      assert.equal(e.kind, kind);
      assert.equal(e.stage, i);
      await expect(
        display.locator('#nextFault,#lecturerBug,#controlAdvice,#pilotProgress,#campaignPython'),
      ).toHaveCount(0);
      let answer = 'answer = 1';
      if (kind === 'operations') {
        await see(display, 'body', ['routine operation', 'platform closure', 'bus breakdown'][i]);
        if (i < 2) await host.selectOption('#nextFault', String(2 - i));
        const desk = await student
          .locator('#campaignStage strong')
          .filter({ hasText: 'Your task' })
          .innerText();
        answer =
          e.prompt.starter +
          '\nanswer = ' +
          (desk.includes('Depot')
            ? 'demand + loss'
            : desk.includes('Transfer')
              ? 'supply - loss'
              : 'max(0, demand - supply + loss - reserve)');
      }
      if (kind === 'proveLab') {
        const [, spec, actual] = e.prompt.code.split('\n').map((s) => s.split(' · ')[1]);
        assert([spec, actual].every((s) => /^[ xint()0-9+/>=*-]+$/.test(s)));
        answer =
          'for x in range(-12,13):\n    expected = ' +
          spec +
          '\n    if expected != ' +
          actual +
          ':\n        break';
      }
      if (kind === 'tribunal') {
        const rows = e.prompt.code
          .split('\n')
          .slice(1, 4)
          .map((s) => Number(s.split(' · ')[1].split(' ')[0]));
        const mid = [...rows].sort((a, b) => a - b)[1],
          index = rows.findIndex((v) => v !== mid);
        answer =
          'answer = ' +
          [index + 1, mid - rows[index], Number(e.prompt.code.match(/(\d) · Two channels/)?.[1])][i];
      }
      await student.fill('#campaignPython', answer + '\nprint("PRIVATE_LAB")');
      await student.click('#runCampaign');
      await expect(student.locator('#sendCampaign')).toBeEnabled({ timeout: 65000 });
      await see(student, '#campaignFeedback', 'PRIVATE_LAB');
      await student.click('#sendCampaign');
      await see(student, '#campaignReceipt', 'recorded');
      await see(host, '#campaignStage', '1 submitted');
      if (kind === 'operations' && i === 1) {
        await student.reload();
        await see(student, '#campaignReceipt', 'recorded');
      }
      await host.click('#sealCampaign');
      if (kind !== 'allSystems') await see(student, '#campaignStage', 'Your last entry · Accepted');
      if (i === 2) await see(host, '#campaignStage', 'Results');
      assert(
        await student.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1),
        kind + ' overflow',
      );
    }
    if (kind === 'operations')
      await see(display, 'body', 'Operations complete · 0 of 3 shifts fully supplied.');
    if (kind === 'allSystems') {
      await see(display, 'body', 'Reserve-assisted docking');
      await see(display, 'body', '0 live repairs · 10 semester spares · 4 reserve systems.');
      await see(student, '#campaignStage', '10 semester spares engaged · 4 reserve systems.');
    }
    console.log(kind, 'verified in', Math.round((Date.now() - start) / 1000), 's');
  }
  for(const kind of ['relayRescue','roverConvoy']){
    await host.selectOption('#campaignGame',kind);
    await host.click('#launchCampaign');
    for(let i=0;i<3;i++){
      await Promise.all([student,host,display].map(p=>see(p,'body',connectedRounds[kind][i])));
      await expect(display.locator('#campaignPython,#connectedResult,#lessonPulse')).toHaveCount(0);
      if(!i){
        await student.click('#runCampaign');
        await see(student,'#connectedResult','Return');
      }
      await student.fill('#campaignPython',kind==='relayRescue'?
        '# PRIVATE_LAB\ndef control(load):\n    return min(9,load+2)':
        '# PRIVATE_LAB\ndef drive(slope,load,dust):\n    return max(1,4-slope-load*'+(i===1?2:1)+'-dust*'+(i===2?2:1)+')');
      await student.click('#runCampaign');
      await see(student,'#campaignStage','Every decision matches');
      await student.click('#sendCampaign');
      await see(host,'#campaignStage','1 submitted');
      await host.click('#sealCampaign');
    }
    await see(student,'#campaignStage',kind==='relayRescue'?'Final reserve':'Practice race');
    await see(display,'body',kind==='relayRescue'?'Final reserve':'Practice race');
    if(kind==='relayRescue'){
      await student.getByRole('slider',{name:'Replay settled shifts'}).press('Home');
      await see(student,'#campaignStage','hour 1');
      await student.locator('#campaignStage canvas').first().press('ArrowRight');
    }else{
      await expect(student.locator('#campaignStage canvas').first()).toHaveAttribute('aria-label',/Cobalt.*Amber.*Jade.*Coral/);
    }
    assert(await student.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),kind+' overflow');
    console.log(kind,'settled with private Python and projector in',Math.round((Date.now()-start)/1000),'s');
  }
  for (const kind of ['floodWatch', 'designStorm']) {
    await host.selectOption('#campaignGame', kind);
    await host.click('#launchCampaign');
    for (let i = 0; i < 3; i++) {
      const title = worldStages[kind][i];
      await Promise.all([see(student, '#campaignStage', title), see(display, 'body', title)]);
      assert.equal(await display.locator('#networkEvent,#campaignPython,#approveStorm23').count(), 0);
      if (kind === 'designStorm' && i < 2) {
        if (!i) {
          await student.selectOption('#stormChoice', '3');
          await student.selectOption('#stormTraffic', { value: '2' });
          await student.check('#consentStorm');
        } else await see(student, '#campaignStage', 'Pump breakdown');
      } else {
        await student.fill(
          '#campaignPython',
          'import numpy as np\n# PRIVATE_LAB\nplan = np.array([1,2,3,4,4,3,2,1])',
        );
        await student.click('#runCampaign');
        await see(student, '#controllerSummary', 'reliable hours');
        await see(student, '#pythonReady', 'Python ready');
        if (kind === 'designStorm')
          await see(student, '#controllerSummary', 'Pump breakdown · late peak · +2 arrivals/h');
        if (kind === 'floodWatch') await host.selectOption('#networkEvent', String(i));
      }
      await student.click('#sendCampaign');
      await see(host, '#campaignStage', '1 submitted');
      if (kind === 'designStorm' && !i) {
        await host.check('#campaignDesk #approveStorm23');
        await host.click('#deskLabel');
        await expect(host.locator('#approveStorm23')).toHaveCount(0);
        await host.click('#deskLabel');
        await expect(host.locator('#campaignDesk #approveStorm23')).toBeChecked();
        await expect(student.locator('#approveStorm23')).toHaveCount(0);
      }
      await host.click('#sealCampaign');
    }
    await see(display, 'body', 'Network closed');
    await see(student, '#campaignStage', 'Network closed');
    await host.selectOption('#rewindHour', { value: '3' });
    await see(display, 'body', 'Alternative · Hour 4');
    if (kind === 'floodWatch') {
      await host.click('#pauseLive');
      await see(display, 'body', 'Class paused');
      await see(student, '#pythonReady', 'Room paused');
      await host.click('#pauseLive');
      await see(display, 'body', 'Alternative · Hour 4');
      await see(student, '#pythonReady', 'Python ready');
    }
    if (kind === 'designStorm') {
      const [reopened] = await Promise.all([host.context().waitForEvent('page'), host.click('#openDisplay')]);
      await see(reopened, 'body', 'Alternative · Hour 4');
    }
    await student.selectOption('#rewindHour', { value: '1' });
    await see(student, '#campaignStage', 'Alternative · Hour 2');
    assert(
      await student.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1),
      kind + ' overflow',
    );
    console.log(kind, 'verified with projector in', Math.round((Date.now() - start) / 1000), 's');
  }
  // A warm NumPy kernel remains usable on demand after leaving a network game.
  await student.evaluate(() => {
    const low = document.getElementById('lowData');
    if (!low.checked) low.click();
  });
  await host.selectOption('#campaignGame', 'operations');
  await host.click('#launchCampaign');
  await see(student, '#campaignStage', dispatchRounds.operations[0]);
  await see(student, '#pythonReady', 'Python ready');
  assert.deepEqual(errors, []);
} finally {
  host.once('dialog', (d) => d.accept());
  await host.evaluate(() => document.querySelector('#endClass')?.click()).catch(() => {});
  await host
    .locator('#lounge:visible')
    .waitFor({ timeout: 6000 })
    .catch(() => {});
  await browser.close();
}
