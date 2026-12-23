import { semesterKey,progressKey } from '../src/save-keys.js';
import {testAcademy} from './academy.mjs';
import { brief } from '../src/field-briefs.js';
import { traceCard } from '../src/study-bank.js';
import { chromium, expect } from '@playwright/test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { stormTask } from '../src/class-challenges.js';
import { titleOf } from '../src/campaign.js';
import { lectureProblem, jobFor } from '../src/league.js';
import { readLecture } from '../src/lesson-bank.js';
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
const host = await visit('?live=1&week=1');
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
  const [a, b] = students;
  await click(host, 'deskLabel');
  await host.click('[aria-controls="deskTools"]');
  await host.locator('summary').filter({ hasText: 'Record a lecture' }).click();
  await click(host, 'tapeToggle');
  await host.fill('#tapeNote', 'Try tracing the expression');
  await click(host, 'tapeAdd');
  await click(host, 'tapeCheck');
  await host.click('#campaignSetup summary');
  await select(host, 'liveWeek', 1);
  const start = async (kind) => {
    await select(host, 'campaignGame', kind);
    await click(host, 'launchCampaign');
    await Promise.all([host, ...students].map((p) => see(p, 'campaignStage', titleOf(kind))));
    return frames.get(a).findLast((f) => f.campaign?.kind === kind).campaign;
  };
  const close = async () => {
    await click(host, 'sealCampaign');
    await host.locator('#sealCampaign').waitFor({ state: 'detached' });
  };
  await start('demo');
  await host.fill('#codeAlong', 'print(19 + 4)');
  await click(host, 'broadcastDemo');
  await see(a, 'campaignStage', '19 + 4');
  await close();
  await start('clinic');
  await expect(display.locator('canvas').first()).toBeVisible({ timeout: 15000 });
  await close();
  const blind = await start('blackout');
  assert(!Object.hasOwn(blind.question, 'answer'));
  await a.locator('[data-view="mission"]').click();
  await a.click('#startLesson');
  if (await a.locator('#goCode').isVisible()) await a.click('#goCode');
  await click(a, 'quickRun');
  await expect(a.locator('#feedback')).toContainText('paused');
  await a.locator('[data-view="live"]').click();
  const respond = async (answer) => {
    await Promise.all(
      students.map(async (p) => {
        await p.fill('#campaignPython', 'PRIVATE_WRITTEN');
        await p.fill('#blindAnswer', answer);
        await click(p, 'sendCampaign');
        await see(p, 'campaignReceipt', 'recorded');
      }),
    );
    await see(host, 'campaignStage', '3 submitted');
  };
  await respond(lectureProblem(1, 0).answer);
  await click(host, 'sealCampaign');
  await see(a, 'campaignReceipt', 'First · Correct');
  await see(b, 'campaignStage', 'Walk through');
  await click(host, 'sealCampaign');
  await see(a, 'campaignStage', 'fresh problem');
  await respond('no');
  await close();
  await see(host, 'campaignDesk', '3 matched attempts');
  await see(a, 'campaignReceipt', 'Second · Missed');
  for (const p of students) await click(p, 'react2');
  await see(host, 'campaignDesk', 'Ready for more 3');
  assert(!JSON.stringify(frames.get(host)).includes('PRIVATE_WRITTEN'));
  for (const p of students) assert(!JSON.stringify(frames.get(p)).includes('"trend"'));
  await start('later');
  await expect(a.locator('#matchLater')).toHaveCount(0);
  await respond(lectureProblem(1, 2).answer);
  await close();
  await expect(host.locator('#campaignDesk')).not.toContainText('matched follow-ups');
  assert(await a.evaluate(k => JSON.parse(localStorage.getItem(k))['trail-1'].previewed,progressKey));
  for (const kind of ['industry', 'outbreak', 'finale']) {
    await start(kind);
    for (let stage = 0; stage < 3; stage++) {
      await see(a, 'campaignStage', 'Shift ' + (stage + 1) + ' of 3');
      const e = frames.get(a).findLast((f) => f.campaign?.kind === kind).campaign;
      assert.equal(e.stage, stage);
      assert(!e.points && !e.totals);
      if (kind !== 'industry') {
        const q = jobFor(e);
        await a.fill('#campaignPython', q.prefix + q.solution);
      }
      await click(a, 'testLeague');
      await expect(a.locator('#sendCampaign')).toBeEnabled({ timeout: 90000 });
      await click(a, 'sendCampaign');
      await see(a, 'campaignReceipt', 'recorded');
      await see(host, 'campaignStage', '1 submitted');
      await click(host, 'sealCampaign');
    }
    await see(a, 'campaignStage', 'Event results');
    await see(host, 'campaignStage', 'Semester championship');
    console.log(kind, 'verified in real Python');
  }
  const duel = await start('duel');
  assert(!('podium' in duel));
  await a.fill('#duelInput', '12');
  await a.fill('#duelAnswer', '10');
  await click(a, 'tryLecturer');
  await see(a, 'campaignFeedback', '11');
  await click(a, 'sendCampaign');
  await see(a, 'campaignReceipt', 'recorded');
  await close();
  await see(a, 'campaignStage', 'Smallest reported input 12');
  const explain = await start('reasons');
  assert(!('key' in explain.card));
  await a.fill('#defendOutput', '15');
  await select(a, 'classPick', '1');
  await click(a, 'sendCampaign');
  await see(a, 'campaignReceipt', 'recorded');
  await close();
  await see(a, 'campaignStage', 'Crew points');
  const first = await start('apply');
  assert(!('key' in first.card));
  for (let stage = 0; stage <= 1; stage++) {
    await Promise.all(
      students.map(async (p) => {
        await select(p, 'classPick', stage ? '1' : '0');
        await click(p, 'sendCampaign');
        await see(p, 'campaignReceipt', 'recorded');
      }),
    );
    await see(host, 'campaignStage', '3 submitted');
    if (!stage) {
      await click(host, 'sealCampaign');
      await see(a, 'campaignStage', 'new setting');
      await students[2].reload();
      await see(students[2], 'campaignStage', 'new setting');
      await expect(display.locator('body')).not.toContainText('matched responses');
    } else await close();
  }
  await see(host, 'campaignDesk', '3 matched responses');
  for (const p of students) assert(!JSON.stringify(frames.get(p)).includes('"matched"'));
  await expect(display.locator('body')).not.toContainText('matched responses');
  const storm = await start('tempest');
  const q = stormTask(storm);
  await a.fill('#campaignPython', q.prefix + q.solution);
  await click(a, 'testStorm');
  await see(a, 'campaignFeedback', 'Shield ready');
  await click(a, 'sendCampaign');
  await see(a, 'campaignReceipt', 'recorded');
  await see(host, 'campaignStage', '1 submitted');
  await close();
  await see(a, 'campaignStage', '50% best');
  await expect(display.locator('body')).toContainText('50% best', { timeout: 15000 });
  const sample = await host.evaluate(
    (key) => Object.values(JSON.parse(localStorage.getItem(key)).records)[0], semesterKey,
  );
  assert.equal(sample.league[14][0], 300);
  assert.equal(sample.shields[0], 50);
  assert.equal(sample.applications[0][1], 3);
  assert.deepEqual(sample.trends, [[1, 3, 3, 0, -1]]);
  const slides = await start('lecture');
  assert.equal(slides.card.key, undefined);
  const ballot = async (p, i) => {
    await click(p, 'lectureVote' + i);
    await see(p, 'lectureReceipt', 'Vote recorded · ' + 'ABC'[i]);
  };
  await ballot(a, 2);
  await Promise.all([ballot(a, 0), ballot(b, 1)]);
  await see(host, 'campaignStage', '2 submitted');
  await expect(host.locator('#teachRadar')).toHaveCount(0);
  await ballot(students[2], 0);
  await see(host, 'campaignDesk', 'Misconception radar');
  await click(host, 'sealCampaign');
  await see(a, 'lectureResult', 'Poll closed · 3 votes');
  await see(a, 'campaignReceipt', 'Your vote · A');
  await expect(a.locator('#runSlide')).toBeVisible({ timeout: 15000 });
  await a.fill('#slideCode', 'print(7721)');
  await click(a, 'runSlide');
  await see(a, 'campaignStage', '7721');
  await click(host, 'sealCampaign');
  await Promise.all(students.map(ballot));
  await see(host, 'campaignStage', '3 submitted');
  await close();
  await see(a, 'campaignStage', 'Shared city');
  const choices = await a.evaluate(k => JSON.parse(localStorage.getItem(k))['district-1'],progressKey);
  assert.equal(choices.solved, true);
  assert.deepEqual(choices.lecture.slice(3), [1, 1]);
  await start('labEscape');
  let carry = 0;
  for (let j = 0; j < 3; j++) {
    await Promise.all(students.map((p) => see(p, 'campaignStage', j + ' / 3 locks')));
    const values = students.map((p) => {
      const c = frames.get(p).findLast((f) => f.me?.cadet?.lock === j).me.cadet;
      assert.equal(c.clues.filter(Boolean).length, 1);
      return Number(traceCard(1, c.clues[c.role]).answer);
    });
    const [x, y, z] = values;
    carry = [x + y + z, carry + 2 * x + y - z, carry + Math.max(...values) - Math.min(...values)][j];
    await students[j].fill('#escapeGuess', String(carry));
    await click(students[j], 'sendCampaign');
  }
  await see(host, 'campaignStage', '1 team out');
  await close();
  await start('battle');
  await click(a, 'inviteBattle');
  await see(a, 'campaignStage', 'private invitation');
  const pin = (await a.locator('#campaignStage').innerText()).match(/invitation to your opponent · (\d{6})/)[1];
  await b.fill('#battlePin', pin);
  await click(b, 'joinBattle');
  const marker = 'test_shared_by_A_only';
  for (const [i, p] of [a, b].entries()) {
    await p.fill('#campaignPython', brief(1).solutions[i] + (i ? '' : '\n# ' + marker));
    await click(p, 'runBattle');
    await see(p, 'campaignFeedback', 'Ready to compete');
    if (!i) await p.getByLabel('Share this solution').check();
    await click(p, 'sendCampaign');
    await see(p, 'campaignReceipt', 'recorded');
    if (!i) assert(!JSON.stringify(frames.get(b)).includes(marker));
  }
  await see(b, 'campaignStage', marker);
  await see(a, 'campaignStage', 'Code kept private');
  await expect(display.locator('body')).toContainText('1 finished', { timeout: 15000 });
  for (const p of [host, students[2]]) assert(!JSON.stringify(frames.get(p)).includes(marker));
  await expect(display.locator('body')).not.toContainText(marker);
  await close();
  console.log(
    'Private radar, interactive slides, all three locks and consent-based opponent comparison passed.',
  );
  await host.click('[aria-controls="deskLive"]');
  await testAcademy({a,b,host,display,frames,start,close,click,see});
  await host.click('[aria-controls="deskTools"]');
  await host.locator('summary').filter({ hasText: 'Tutor co-hosts' }).click();
  const file = host.waitForEvent('download');
  await click(host, 'inviteTutor');
  const key = await readFile(await (await file).path());
  const tutor = await visit('?assist=1');
  await tutor
    .locator('#tutorKey')
    .setInputFiles({ name: 'key.json', mimeType: 'application/json', buffer: key });
  await see(tutor, 'assistStatus', 'Connected');
  await click(host, 'roundControl');
  await a.locator('#voteList button').first().click();
  await see(host, 'classGoal', '1 of 3');
  await click(host, 'roundControl');
  await see(a, 'roundLabel', 'Coding challenge');
  await click(a, 'playRound');
  await click(a, 'quickRun');
  await expect(a.locator('#meter')).toHaveText('7 / 12 m', { timeout: 90000 });
  await a.locator('[data-view="live"]').click();
  await click(a, 'raiseHand');
  await click(tutor, 'assist1');
  await see(a, 'askSupport', 'Tutor 1 assigned');
  await a.locator('summary').filter({ hasText: 'Private help' }).click();
  await a.fill('#consultText', 'print("TUTOR_ONLY")');
  await click(a, 'sendConsult');
  await see(a, 'consultStatus', 'consent');
  await a.check('#consultConsent');
  await click(a, 'sendConsult');
  await see(a, 'consultStatus', 'Sent once');
  await expect(tutor.locator('[data-consult]')).toContainText('TUTOR_ONLY');
  for (const p of [host, ...students]) assert(!JSON.stringify(frames.get(p)).includes('TUTOR_ONLY'));
  await click(a, 'withdrawConsult');
  await expect(tutor.locator('[data-consult]')).toHaveCount(0);
  await click(a, 'playRound');
  await a.locator('#editor .cm-content').click();
  await a.keyboard.press('ControlOrMeta+a');
  await a.keyboard.insertText('print(NAME_ERROR_LOCAL)');
  await click(a, 'quickRun');
  await expect(a.locator('#output')).toContainText('NameError', { timeout: 18000 });
  await a.locator('[data-view="live"]').click();
  const privateHelp = a.locator('summary').filter({ hasText: 'Private help' });
  await expect(privateHelp.locator('..')).toContainText('Python stopped before checking', { timeout: 18000 });
  await privateHelp.click();
  assert(!JSON.stringify(frames.get(tutor)).includes('NAME_ERROR_LOCAL'));
  await a.fill('#consultText', 'print(NAME_ERROR_REDACTED)');
  await a.check('#consultConsent');
  await click(a, 'sendConsult');
  await expect(tutor.locator('[data-consult]')).toContainText('NAME_ERROR_REDACTED');
  for (const p of [host, ...students]) assert(!JSON.stringify(frames.get(p)).includes('NAME_ERROR_REDACTED'));
  await click(tutor, 'assist1');
  await expect(tutor.locator('[data-consult]')).toHaveCount(0, { timeout: 18000 });
  await click(host, 'leaveRoom');
  await click(host, 'endClass');
  await a.locator('#lounge:visible').waitFor();
  const tape = host.waitForEvent('download');
  await click(host, 'recoverTape1');
  const raw = await readFile(await (await tape).path(), 'utf8'),
    recording = readLecture(raw);
  for (const hidden of ['PRIVATE_WRITTEN', 'TUTOR_ONLY', 'NAME_ERROR_REDACTED', JSON.parse(key).key])
    assert(!raw.includes(hidden));
  assert(recording.some((f) => f.code === 'print(19 + 4)'));
  for (const kind of ['poll', 'code', 'note', 'checkpoint']) assert(recording.some((f) => f.kind === kind));
  assert.deepEqual(errors, []);
  console.log(
    'Club league, blackout privacy, instant feedback, projector, tutor sharing and recording passed.',
  );
} finally {
  if (await host.locator('#arena').isVisible())
    await host.evaluate(() => document.querySelector('#endClass').click()).catch(() => {});
  await browser.close();
}
