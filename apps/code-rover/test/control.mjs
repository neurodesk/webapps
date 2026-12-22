import { semesterKey } from '../src/save-keys.js';
import { expect } from '@playwright/test';
import { eventTask, branchCard } from '../src/mission-control.js';
import { duel } from '../src/class-challenges.js';
import assert from 'node:assert/strict';

export async function verifyControl({
  a,
  b,
  c,
  host,
  display,
  tablet,
  start,
  close,
  click,
  select,
  see,
  run,
  frames,
}) {
  const previousWeek = await host.locator('#liveWeek').inputValue();
  await select(host, 'liveWeek', 8);
  await start('commons');
  const draft = 'drive(2, 3)\nbuild(2)\nwork()\ntrade(2)\n# PRIVATE_ROVER_IDEAS';
  await a.fill('#campaignPython', draft);
  if (!await a.locator('#classSettings').evaluate(el => el.open)) await a.click('#classSettings > summary');
  await click(a, 'focusClass');
  await expect(a.locator('#leaderTitle')).toBeHidden();
  await expect(a.locator('#leaveRoom')).toBeVisible();
  await expect(a.locator('#askSupport')).toBeVisible();
  await expect(a.locator('#campaignPython')).toHaveValue(draft);
  await click(a, 'jumpTask');
  await expect(a.locator('#campaignPython')).toBeFocused();
  await expect(a.locator('#campaignPython')).toBeInViewport();
  await click(a, 'focusClass');
  await expect(a.locator('#focusClass')).toBeFocused();
  await expect(a.locator('#campaignPython')).toHaveValue(draft);
  await run(a, draft);
  await see(host, 'campaignStage', 'Comet 2');
  await expect(display.locator('body')).toContainText('Aurora (2, 3)',{timeout:20000});
  await expect(display.locator('body')).toContainText('1 structures', { timeout: 20000 });
  await a.reload();
  await see(a, 'campaignReceipt', 'recorded');
  await see(tablet, 'remoteNext', 'Next stage');
  await click(tablet, 'remoteNext');
  await see(b, 'campaignStage', 'and 6 ore');
  await run(b, 'drive(2, 3)\nbuild(2)\nwork()');
  await see(host, 'campaignStage', '1 submitted');
  await click(host, 'sealCampaign');
  await see(host, 'campaignStage', 'Shift 3/3');
  await close();
  const saved = await host.evaluate(
    (key) => Object.values(JSON.parse(localStorage.getItem(key)).records).at(-1).atlas, semesterKey,
  );
  assert.equal(saved[23], '6');
  for (const p of [a, b, host]) assert(!JSON.stringify(frames.get(p)).includes('PRIVATE_ROVER_IDEAS'));
  console.log('Focus, explicit command submission, cargo, rejoin, projector and semester settlement passed.');
  await select(host, 'liveWeek', previousWeek);
  const game = await start('medley');
  for (let stage = 0; stage < 4; stage++) {
    const task = eventTask({ ...game, stage });
    await see(a, 'campaignStage', stage + 1 + '/4');
    if (!stage) {
      await a.fill('#controlAnswer', task.solution);
      await click(a, 'sendCampaign');
      await see(a, 'campaignReceipt', 'recorded');
    } else await run(a, task.solution);
    await see(host, 'campaignStage', '1 submitted');
    if (stage < 3) await click(host, 'sealCampaign');
    else await close();
  }
  await see(a, 'campaignStage', '400 of 400');
  for (const p of [a, b, host]) {
    const sent = frames.get(p).filter((f) => f.campaign?.kind === 'medley' && !f.campaign.closed);
    assert(sent.length && sent.every((f) => !f.campaign.results && !f.campaign.sums));
  }
  await select(host, 'campaignGame', 'duel');
  await select(host, 'duelEdit', 1);
  await start('duel');
  const q = duel(0, 10, 1);
  await a.fill('#duelInput', String(q.minimum));
  await a.fill('#duelAnswer', String(q.correct(q.minimum)));
  await click(a, 'sendCampaign');
  await see(a, 'campaignReceipt', 'recorded');
  await close();
  await see(host, 'campaignStage', '1 distinct counterexample');
  await start('diagnose');
  for (const p of [a, b, c]) {
    for (let i = 0; i < 3; i++) await select(p, 'prePick' + i, 0);
    await click(p, 'sendCampaign');
  }
  await see(host, 'campaignStage', '3 submitted');
  await close();
  await expect(host.locator('#approveBranch')).toBeVisible();
  await expect(display.locator('body')).not.toContainText('Prepared branch');
  const preview = await host
    .locator('#approveBranch')
    .evaluate((button) => button.parentElement.querySelector('pre').textContent);
  await click(host, 'approveBranch');
  await see(a, 'campaignStage', 'Guided teaching branch');
  const e = frames.get(a).findLast((f) => f.campaign?.kind === 'detour').campaign;
  assert.equal(preview, branchCard(e).q.code);
  for (const p of [a, b, c]) {
    await p.fill('#controlAnswer', branchCard(e).q.answer);
    await click(p, 'sendCampaign');
  }
  await see(host, 'campaignStage', '3 submitted');
  await close();
  await see(host, 'campaignDesk', '3 / 3 correct');
  await see(host, 'conceptMap', '3/3');
  for (const p of [a, b, c]) {
    const sent = frames.get(p).filter((f) => f.campaign?.kind === 'detour');
    assert(
      sent.length && sent.every((f) => !f.campaign.summary && !f.campaign.hits && !f.term && !f.campaignDesk),
    );
  }
  await expect(display.locator('body')).not.toContainText('Branch result');
  console.log('Four-event Olympics, edited duel, approved adaptive branch and private results passed.');
}
