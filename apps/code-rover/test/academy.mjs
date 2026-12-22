import { semesterKey } from '../src/save-keys.js';
// Run in the classroom suite's existing room to keep the deployment probe small.
import { expect } from '@playwright/test';
import { contract, incident, blueprint } from '../src/academy-data.js';
import assert from 'node:assert/strict';
export async function testAcademy({ a, b, host, display, frames, start, close, click, see }) {
  const check = async (p, t) => {
    await p.fill('#campaignPython', t.solution);
    await click(p, 'testAcademy');
    await expect(p.locator('#campaignFeedback')).toContainText('Four checks passed', { timeout: 70000 });
    await click(p, 'sendCampaign');
    await see(p, 'campaignReceipt', 'recorded');
  };
  if (!await a.locator('#classSettings').evaluate(el => el.open)) await a.click('#classSettings > summary');
  await a.check('#followRoom');
  await a.click('[data-view=mission]');
  await a.click('#activityMenu > summary');
  await a.selectOption('#todayMode', 'notes');
  await a.fill('#academyNotes', 'This is my private draft.');
  if (!await b.locator('#classSettings').evaluate(el => el.open)) await b.click('#classSettings > summary');
  await b.check('#followRoom');
  await b.click('[data-view=mission]');
  await b.click('#activityMenu > summary');
  await b.selectOption('#todayMode', 'cup');
  await b.click('#cupStart');
  await b.fill('#cupDraft', 'keep on paper');
  await start('spaceport');
  await expect(b.locator('#cupDraft')).toBeVisible();
  await expect(b.locator('#cupDraft')).toHaveValue('keep on paper');
  await see(b, 'followHint', 'exercise stayed open');
  await expect(a.locator('#live')).toBeVisible();
  await a.selectOption('#livePath', '1');
  await check(a, contract(1, 1));
  await see(host, 'campaignStage', '1/14 systems');
  await expect(display.locator('body')).toContainText('1/14 systems', { timeout: 15000 });
  await close();
  await a.click('[data-view=mission]');
  await a.click('#activityMenu > summary');
  await a.selectOption('#todayMode', 'notes');
  await expect(a.locator('#academyNotes')).toHaveValue('This is my private draft.');
  await a.click('[data-view="live"]');
  await b.selectOption('#todayMode', 'notes');
  // Hold this single worker message across the transition to remove timing
  // dependencies. Release it unchanged and check the real kernel output.
  await b.evaluate(() => {
    const post = Worker.prototype.postMessage;
    Worker.prototype.postMessage = function (...args) {
      if (args[0]?.code !== 'print(731)') return post.apply(this, args);
      Worker.prototype.postMessage = post;
      window.resumeRun = () => post.apply(this, args);
    };
  });
  await b.fill('#noteCell', 'print(731)');
  await click(b, 'runToday');
  await b.waitForFunction(() => !!window.resumeRun);
  const event = await start('disaster');
  await expect(b.locator('#noteCell')).toBeVisible();
  await b.evaluate(() => window.resumeRun());
  await expect(b.locator('#today pre').filter({ hasText: /^731\s*$/ })).toBeVisible({ timeout: 70000 });
  await b.click('[data-view="live"]');
  await b.uncheck('#followRoom');
  console.log('Follow preserved a timed paper and an in-flight Python notebook cell.');
  for (let i = 0; i < 3; i++) {
    if (i) await see(a, 'campaignStage', 'Shift ' + (i + 1) + '/3');
    const current = frames.get(a).findLast((f) => f.campaign?.id === event.id).campaign;
    const crew = frames.get(a).findLast((f) => f.me?.cadet?.crew != null).me.cadet.crew;
    await check(a, incident(i, crew, event.seed, current.damage[crew]));
    await see(host, 'campaignStage', '1 repairs');
    if (i < 2) await click(host, 'sealCampaign');
    else await close();
  }
  await see(host, 'campaignStage', 'Shelter running');
  await start('makers');
  await click(a, 'openCreator');
  const t = blueprint({ parts: [2, 3, 0, 2, 4] });
  await a.fill('#makerCode', t.solution + '\n# PRIVATE_CREATOR_DRAFT');
  await click(a, 'runToday');
  await see(a, 'creatorResult', 'Tests passed');
  await click(a, 'creatorJoin');
  await expect(a.locator('#offerDesign')).toBeDisabled();
  await a.check('#offerConsent');
  await click(a, 'offerDesign');
  await see(a, 'campaignFeedback', 'Offer received');
  await see(host, 'campaignDesk', t.goal);
  for (const p of [a, b, host]) assert(!JSON.stringify(frames.get(p)).includes('PRIVATE_CREATOR_DRAFT'));
  assert(!JSON.stringify(frames.get(b)).includes('"designs"'));
  await expect(display.locator('body')).not.toContainText(t.goal);
  await click(host, 'publishDesign1');
  await see(b, 'campaignStage', t.goal);
  await check(b, t);
  await see(host, 'campaignStage', '1 solved');
  await close();
  await expect(display.locator('body')).toContainText('Expected ·', { timeout: 18000 });
  await a.uncheck('#followRoom');
  const modules = await host.evaluate(
    (key) => Object.values(JSON.parse(localStorage.getItem(key)).records).at(-1).modules, semesterKey,
  );
  assert(modules[0] > 0);
  console.log(
    'Academy live follow, saved system design, disaster cascade, private moderation and projector passed.',
  );
}
