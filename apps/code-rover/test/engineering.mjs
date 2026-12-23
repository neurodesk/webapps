import {orbitalGames} from '../src/orbit-games.js';
import {lectureGames,stationRule} from '../src/interactive.js';
import {playbook} from '../src/football.js';
import { campusGames } from '../src/campus-games.js';
// Synthetic borrowers on separate browser profiles. Every room is temporary.
import { chromium, expect } from '@playwright/test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import { semesterKey } from '../src/save-keys.js';
import { stages } from '../src/festival.js';
const site = process.env.COURSE_TEST_URL || 'http://127.0.0.1:49771/';
const b = await chromium.launch();
const problems = [];
const latest=new Map();
async function visit(path, privatePage = false) {
  const page = await b.newPage({
    serviceWorkers: 'block',
    reducedMotion: 'reduce',
    viewport: { width: 1000, height: 820 },
  });
  if (privatePage && process.argv.includes('--orbital')) await page.addInitScript(() => {
    window.WebSocket = class extends WebSocket {
      constructor(...args) {
        super(...args);
        window.lectureSocket = this;
      }
    };
  });
  page.setDefaultTimeout(24000);
  page.on('pageerror', (err) => {
    console.error(err.message);
    problems.push(err.message);
  });
  page.on('websocket', (ws) =>
    ws.on('framereceived', ({ payload }) => {
      if (payload === 'pong') return;
      const x = JSON.parse(payload);
      if(x.campaign)latest.set(page,x);
      if (!privatePage && (x.term || x.campaignDesk || x.rows || x.support)) problems.push('private data');
      if (
        x.campaign &&
        /(?:^|\W)"(?:seed|best|roll|results|chosen|answer|teams|pieces|hits|targets|policies|preferences|group|solution|lanes|readings|news|clubs|subsystem|tests)":/.test(
          JSON.stringify(x.campaign),
        )
      )
        problems.push('leaked stage data');
      if (payload.includes('PRIVATE_LAP')) problems.push('shared Python');
    }),
  );
  await page.goto(site + path);
  return page;
}
const host = await visit('?live=1&week=8', true);
const see = (p, q, t, timeout = 25000) => expect(p.locator(q)).toContainText(t, { timeout });
const button = (p, id) => p.click('#' + id);
async function start(kind) {
  await host.selectOption('#campaignGame', kind);
  if (['decathlon','orbitalBuild','fieldMeet'].includes(kind)) await host.selectOption('#tutorialGroup', '5');
  await button(host, 'launchCampaign');
  await see(host, '#campaignStage', stages[kind][0]);
}
const seal = async (kind, i) => {
  await button(host, 'sealCampaign');
  await see(host, '#campaignStage', stages[kind][i + 1] || 'Results');
};
try {
  await button(host, 'createRoom');
  await see(host, '#classCode', 'Room ');
  const code = (await host.locator('#classCode').innerText()).split(' ')[1];
  const open = host.context().waitForEvent('page');
  await button(host, 'openDisplay');
  const projection = await open;
  await host.click('#campaignSetup summary');
  await host.selectOption('#liveWeek', '8');
  await button(host, 'deskLabel');
  await host.click('[aria-controls="deskTools"]');
  await host.click('#touchDesk summary');
  await expect(host.locator('#padPaper')).toBeVisible();
  const join = async () => {
    const p = await visit('?room=' + code);
    await p.check('#lowData');
    await button(p, 'joinRoom');
    await p.locator('#arena:visible').waitFor();
    return p;
  };
  if (process.argv.includes('--campus')) {
    await see(host, '#touchDesk', 'W8 · Next teaching move');
    await host.selectOption('#liveWeek', '6');
    await see(host, '#touchDesk', 'W6 · Next teaching move');
    await host.selectOption('#liveWeek', '8');
    await projection.getByAltText('Join room ' + code).waitFor();
    await projection.evaluate(() => { window.joinButton = document.getElementById('bigStage'); });
  }
  const a = await join(),
    c = await join();
  const d = await join();
  const racers = [a, c, d];
  await a.setViewportSize({ width: 320, height: 720 });
  if (process.argv.includes('--orbital')) {
    await see(projection,'body','3 online');
    projection.on('pageerror',e=>problems.push(e.message));
    await expect(a.locator('#emergencyOffline,#downloadOfflineRecap')).toHaveCount(0);
    await host.context().setOffline(true);
    try {
      await host.evaluate(() => window.lectureSocket.close());
      await host.locator('#arena[inert]').waitFor();
      await host.locator('#emergencyOffline').press('Enter');
      await see(host,'#paperRescue','Week 8');
      await expect(host.locator('#paperRescue')).not.toContainText('Private practice guide');
      await host.evaluate(() => { window.savedOpen = window.open; window.open = () => null; });
      await button(host,'printPaperRescue');
      await see(host,'#paperPrintNotice','Allow pop-ups');
      await host.evaluate(() => { window.open = window.savedOpen; });
      await button(host,'closePaperRescue');
      for (const [id, expected] of [['saveOfflineSheet','Student sheet'], ['downloadOfflineRecap','lecturer recap']]) {
        const [file] = await Promise.all([host.waitForEvent('download'), button(host,id)]);
        const contents = await readFile(await file.path(),'utf8');
        assert(contents.includes(expected) && !contents.includes('Private practice guide'));
      }
    } finally {
      await host.context().setOffline(false);
    }
    await host.locator('#arena:not([inert])').waitFor();
    await expect(host.locator('#emergencyOffline,#downloadOfflineRecap')).toHaveCount(0);
    await see(host,'#pauseLive','Pause');
    await see(projection,'body','3 online');
    console.log('Lecturer disconnected, opened the paper lesson, downloaded both local files and reconnected.');
    await button(host,'localEmergency');
    await see(host,'#paperRescue','No connection required');
    await button(host,'closePaperRescue');
    await see(host,'#pauseLive','Resume');
    await button(host,'pauseLive');
    await see(host,'#pauseLive','Pause');
    for(const [kind] of orbitalGames){
      await start(kind);
      for(let i=0;i<3;i++){
        await see(projection,'body',stages[kind][i]);
        await expect(projection.locator('#touchDesk,#duelFormula,#campaignPython,#downloadClassRecap')).toHaveCount(0);
        const all=['orbitalBuild','fieldMeet'].includes(kind);
        await Promise.all((all?racers:[a]).map(async p=>{
          await see(p,'#campaignStage',stages[kind][i]);
          const {campaign:e,me}=latest.get(p);
          const q=e.prompt;
          const nums=q.code.split('\n')[0].match(/\d+/g)?.map(Number)||[];
          let source;
          if(kind==='duelLive')source='answer = '+[-8,-1,4][i];
          if(kind==='orbitalBuild')source='class Module:\n    def process(self, x):\n        return '+['x + 5','x + 5 if x else 1','min(40, x + 5) if x else 1'][i];
          if(kind==='cpuRelay')source='answer = '+e.registers[(me.id-1)%4]+[' + '+q.demand[0],' * 2',' - '+q.demand[0]][i];
          if(kind==='fieldMeet')source='answer = '+[nums[0]/nums[1],nums[0]+nums[1]*nums[2],nums[0]*nums[1]][i];
          if(kind==='blackBox'){
            const v=Array.from(q.code.matchAll(/→ (\d+)/g),m=>+m[1]);
            source='def machine(x):\n    return '+['x * '+(v[1]-v[0])+' + '+v[0],'x*x + '+v[0],'x % '+v.indexOf(v[0],1)+' + '+v[0]][i];
          }
          if(kind==='toolMarket')source='answer = '+[nums[0]*60,nums[0]*nums[1],nums[0]+nums[1]][i]+'\nbid = 4';
          await p.fill('#campaignPython',source+'\n# PRIVATE_LAP');
          await button(p,'runCampaign');
          await expect(p.locator('#sendCampaign')).toBeEnabled({timeout:65000});
          await button(p,'sendCampaign');
          await see(p,'#campaignReceipt','recorded');
        }));
        await see(host,'#campaignStage',(all?3:1)+' submitted');
        if(all&&i===2)host.once('dialog',d=>d.accept());
        await seal(kind,i);
        await see(a,'#campaignStage','Your last entry · Accepted');
        assert(await a.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),kind+' overflow');
      }
      if (kind==='cpuRelay') await see(a,'#campaignStage','Final bus');
      console.log('Orbit room passed',kind);
    }
    await host.waitForFunction(key=>Object.values(JSON.parse(localStorage.getItem(key)).records).some(r=>r.meet?.[0]?.[1]===5&&r.stationBits===32),semesterKey);
    await expect(host.locator('#downloadClassRecap')).toBeVisible();
  } else if (process.argv.includes('--interactive')) {
    await see(projection,'body','3 online');
    projection.on('pageerror',err=>problems.push(err.message));
    for(const [kind] of lectureGames){
      await start(kind);
      for(let i=0;i<3;i++){
        await see(projection,'body',stages[kind][i]);
        await expect(projection.locator('#campaignPython,#touchDesk,#runCampaign')).toHaveCount(0);
        await Promise.all((kind==='matrixLive'?racers:[a]).map(async student=>{
          await see(student,'#campaignStage',stages[kind][i]);
          await expect(student.locator('#campaignPython')).toBeVisible();
          const {campaign:e,me}=latest.get(student);
          const {demand,starter}=e.prompt;
          const n=me.id-1;
          let solution;
          if(kind==='matrixLive'){
            const [w,c,min,k]=demand;
            solution='col = '+n%w+'\nvalue = '+n%10+'\nanswer = '+['int(col == '+c+')','int(value > '+min+')','value + col + '+k][i];
          }else if(kind==='detectiveLab'){
            solution=starter+'\nfor j, value in enumerate(readings):\n    if value != base + step*j:\n        index = j\n        corrected = base + step*j';
          }else if(kind==='stockBots'){
            solution='def trade(band, rising, holding):\n    return 1 if band == 0 and not holding else -1 if holding and band == 2 else 0';
          }else if(kind==='pitchLeague'){
            solution=playbook.example;
          }else if(kind==='factoryLine'){
            solution='def station(x):\n    return '+stationRule(n%4,i);
          }else{
            await expect(projection.locator('body')).not.toContainText(me.cadet.subsystem.code);
            solution=me.cadet.subsystem.code.replace('print(', 'answer = (');
          }
          await student.fill('#campaignPython',solution+'\n# PRIVATE_LAP');
          await button(student,'runCampaign');
          await expect(student.locator('#sendCampaign')).toBeEnabled({timeout:90000});
          await button(student,'sendCampaign');
          await see(student,'#campaignReceipt','recorded');
        }));
        await see(host,'#campaignStage',(kind==='matrixLive'?3:1)+' submitted');
        await seal(kind,i);
        await see(projection,'body','Replay · '+stages[kind][i]);
        await see(a,'#campaignStage','Replay · '+stages[kind][i]);
        if(kind!=='pitchLeague')await see(a,'#campaignStage','Your last entry · Accepted');
        if(kind==='matrixLive'){
          await see(host,'#touchDesk',stages[kind][i]+' · 3 / 3');
          await expect(projection.locator('body')).not.toContainText('3 / 3 · Extend');
        }
        if(kind==='pitchLeague'&&i===2)await projection.getByRole('button',{name:'Match 2'}).click();
        assert(await a.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),kind+' overflow');
      }
      console.log('Interactive room passed',kind);
    }
  } else if (process.argv.includes('--campus')) {
    await see(projection, 'body', '3 online');
    assert(await projection.evaluate(() => window.joinButton && window.joinButton === document.getElementById('bigStage')));
    for (const [kind] of campusGames) {
      await start(kind);
      for (let i = 0; i < 3; i++) {
        await see(projection, 'body', stages[kind][i]);
        await see(a, '#campaignStage', stages[kind][i]);
        await expect(projection.locator('#campaignPython,#touchDesk,#runCampaign')).toHaveCount(0);
        await expect(projection.locator('body')).not.toContainText('Your system');
        if (kind === 'commandDeck') await see(a, '#campaignStage', 'Your system');
        if (kind === 'breakLab' && i) await see(a, '#campaignStage', 'Rival');
        const cell = a.locator('#campaignPython');
        const starter = await cell.inputValue();
        if (kind === 'commandDeck' && !i) {
          await cell.fill('while True:\n    pass');
          await button(a, 'runCampaign');
          await see(a, '#campaignFeedback', 'Running Python', 90000);
          await cell.fill(starter);
          await see(a, '#campaignFeedback', 'Stopped.', 7000);
          await expect(a.locator('#runCampaign')).toBeEnabled();
        }
        if (kind === 'defenceGrid' && !i) {
          await cell.fill('burst = 13\nbeam = slow = 0');
          await button(a, 'runCampaign');
          await see(a, '#campaignFeedback', '12 tokens', 90000);
          await expect(a.locator('#sendCampaign')).toBeDisabled();
        }
        if (kind === 'heist') {
          const expression = ['packets[0]+packets[3]', '(packets[1]+packets[2]+token)%10', 'token*10+packets[3]%10'][i];
          const solution = starter.replace('result = 0', 'result = ' + expression);
          await Promise.all(racers.map(async (student) => {
            await see(student, '#campaignStage', stages[kind][i]);
            await student.fill('#campaignPython', solution + '\n# PRIVATE_LAP');
            await button(student, 'runCampaign');
            await expect(student.locator('#sendCampaign')).toBeEnabled({ timeout: 90000 });
            await button(student, 'sendCampaign');
            await see(student, '#campaignReceipt', 'recorded');
          }));
          await see(host, '#campaignStage', '3 submitted');
          await seal(kind, i);
          await see(projection, 'body', 'Locks cracked ' + (i + 1) + ' / 3');
          continue;
        }
        await cell.fill(starter + '\n# PRIVATE_LAP');
        await button(a, 'runCampaign');
        await expect(a.locator('#sendCampaign')).toBeEnabled({ timeout: 90000 });
        if (['defenceGrid', 'expo'].includes(kind)) await see(a, '#campaignStage', 'Test score');
        await button(a, 'sendCampaign');
        await see(a, '#campaignReceipt', 'recorded');
        await see(host, '#campaignStage', '1 submitted');
        assert(
          await a.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1),
          kind + ' overflow',
        );
        await seal(kind, i);
      }
      console.log('Campus room passed', kind);
    }
  } else {
    for (const kind of ['cascade', 'exchange', 'bots', 'inspector', 'sabotage', 'decathlon']) {
      await start(kind);
      for (let i = 0; i < 3; i++) {
        await see(projection, 'body', stages[kind][i]);
        await see(a, '#campaignStage', stages[kind][i]);
        await expect(
          projection.locator('#campaignPython, #incidentMode, #incidentNumber, #sensorReading, #tutorialGroup'),
        ).toHaveCount(0);
        if (kind === 'decathlon') await expect(projection.locator('body')).not.toContainText('Tutorial 6');
        if (!i) await a.selectOption('#incidentMode', 'help');
        if (['cascade', 'exchange', 'bots'].includes(kind)) {
          let script = await a.inputValue('#campaignPython');
          if (!i && kind === 'cascade') {
            await a.fill('#campaignPython', 'samples = [-1, 2, 3]');
            await button(a, 'runCampaign');
            await see(a, '#campaignFeedback', 'whole numbers', 90000);
            await expect(a.locator('#sendCampaign')).toBeDisabled();
          }
          if (i === 1 && kind === 'bots') {
            await button(a, 'copyPlan');
            script = await a.inputValue('#campaignPython');
          }
          await a.fill('#campaignPython', script + '\n# PRIVATE_LAP');
          await button(a, 'runCampaign');
          await expect(a.locator('#sendCampaign')).toBeEnabled({ timeout: 90000 });
          await button(a, 'sendCampaign');
        } else if (kind === 'sabotage') {
          if (!i) await a.selectOption('#trapRule', '1');
          else {
            await button(a, 'probe2');
            await see(a, '#sensorReading', 'Probe 2');
            await a.fill('#trueReading', '7');
          }
          await a.fill('#incidentNumber', '2');
          await button(a, 'sendCampaign');
        } else {
          await Promise.all(
            racers.map(async (p) => {
              if (kind === 'inspector' || i === 1) await button(p, 'chooseOption1');
              else await p.fill('#incidentNumber', '3');
              await button(p, 'sendCampaign');
            }),
          );
        }
        await see(a, '#campaignReceipt', 'recorded');
        await see(
          host,
          '#campaignStage',
          (kind === 'decathlon' || kind === 'inspector' ? '3' : '1') + ' submitted',
        );
        if (kind === 'decathlon' && i === 2) host.once('dialog', (dialog) => dialog.accept());
        await seal(kind, i);
        if (kind === 'bots') await see(projection, 'body', 'All four starting corners');
      }
      console.log('Engineering room passed', kind);
    }
    await see(host, '#campaignStage', 'Tutorial score recorded');
    await see(a, '#campaignStage', 'Tutorial score recorded');
    await host.waitForFunction(
      (key) =>
        Object.values(JSON.parse(localStorage.getItem(key)).records).some(
          (r) => r.championship?.[0]?.[1] === 5,
        ),
      semesterKey,
    );
  }
  assert.deepEqual(problems, []);
} finally {
  host.once('dialog', (dialog) => dialog.accept());
  await host.evaluate(() => document.querySelector('#endClass')?.click()).catch(() => {});
  await host
    .locator('#lounge:visible')
    .waitFor({ timeout: 7000 })
    .catch(() => {});
  await b.close();
}
