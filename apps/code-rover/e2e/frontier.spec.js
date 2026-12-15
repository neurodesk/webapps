import { test, expect } from '@playwright/test';
import { traceCard, today } from '../src/study-bank.js';
import { robotModel } from '../src/traverse.js';
import { scene } from '../src/lenses.js';

test('Four Today choices lead to the valley, a real programmable scout, and a hidden paint reward', async ({
  page: p,
}) => {
  test.setTimeout(150000);
  await p.emulateMedia({ reducedMotion: 'reduce' });
  await p.goto('./?today=home');
  for (const id of ['startDay', 'todayJoin', 'friends', 'prepare'])
    await expect(p.locator('#' + id)).toBeVisible();
  await p.click('#friends');
  await p.selectOption('#clubPicker', '2');
  await p.click('#friendScout');
  const map = p.locator('#valley');
  await map.focus();
  await map.press('ArrowLeft');
  for (let i = 0; i < 5; i++) await map.press('w');
  await p.getByLabel('Signal lock output').fill(traceCard(4, 2).answer);
  await p.click('#unlockCache');
  await expect(p.locator('#livery')).toHaveValue('1');
  await p.selectOption('#beacon', '7');
  await p.locator('#robotProgram .cm-content').click();
  await p.keyboard.press('ControlOrMeta+a');
  await p.keyboard.insertText(robotModel + '\nsamples = [0, 2] + samples');
  await p.click('#scoutRun');
  await expect(p.locator('#scoutResult')).toContainText('golden scout fins', { timeout: 100000 });
  await p.reload();
  await expect(p.locator('#livery')).toHaveValue('1');
  await expect(p.locator('#proximity')).toContainText('1, 1');
  await p.selectOption('#todayMode', 'friends');
  await expect(p.locator('#clubPicker')).toHaveValue('2');
  await p.click('#dayHome');
  await p.click('#prepare');
  await expect(p.locator('#journeyRange')).toBeVisible();
});
test('Visual models respond to input, seven-day recall uses local dates and replay checkpoints stop progression', async ({
  page: p,
}) => {
  await p.goto('./?today=visual');
  for (let id = 0; id < 5; id++) {
    await p.selectOption('#lensMode', String(id));
    await p.selectOption('#lensValue', '3');
    const q = scene(id, 3);
    await p.getByLabel('Expected printed output').fill(q.answer);
    await p.click('#lensCheck');
    await expect(p.locator('#lensResult')).toContainText('Correct');
    await p.click('#lensStep2');
    await expect(p.locator('#lensCaption')).toContainText(q.answer);
  }
  await p.selectOption('#todayMode', 'follow');
  for (const v of [3, 10]) {
    await p.fill('#followPrint', traceCard(1, v).answer);
    await p.click('#followCommit');
    await expect(p.locator('#followResult')).toContainText('Correct');
    await p.click('#followNext');
  }
  await expect(p.locator('#launchPanel')).toContainText('unseen check opens');
  await p.evaluate((d) => {
    const k = 'engg1001:rover:v8',
      data = JSON.parse(localStorage.getItem(k));
    data['trail-1'].recall[0] = d;
    localStorage.setItem(k, JSON.stringify(data));
  }, today() - 7);
  await p.goto('./?today=home');
  await p.click('#dueFollow');
  await expect(p.locator('#launchPanel')).toContainText('Seven-day recall');
  await p.fill('#followPrint', 'wrong');
  await p.click('#followCommit');
  await p.click('#followNext');
  await expect(p.locator('#launchPanel')).toContainText('After a week · Missed');
  await p.selectOption('#todayMode', 'playback');
  const frames = [
    { kind: 'poll', title: 'What is 1 + 1?', options: ['1', '2', '3'], key: 1, explain: 'Two' },
    { kind: 'checkpoint', week: 2, version: 1 },
    { kind: 'code', code: '<script>throw Error()</script>' },
  ];
  await p.locator('#lectureFile').setInputFiles({
    name: 'test.json',
    mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify({ lecture: 1, frames })),
  });
  await expect(p.locator('#lectureNext')).toBeDisabled();
  await p.click('#lecturePick1');
  await p.click('#lectureNext');
  await expect(p.locator('#lectureNext')).toBeDisabled();
  await p.fill('#lectureGuess', traceCard(2, 1).answer);
  await p.click('#lectureLock');
  await p.click('#lectureNext');
  await expect(p.locator('#launchPanel pre')).toContainText('<script>');
  await p.click('#lectureNext');
  await expect(p.locator('#playbackStatus')).toContainText('2 checkpoints');
});
