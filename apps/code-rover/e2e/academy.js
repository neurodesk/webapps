import { lecturerTools, moreAction } from './course-navigation.js';
import {progressKey} from '../src/save-keys.js';
import { test, expect } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { contract } from '../src/academy-data.js';
import { traceCard } from '../src/study-bank.js';
const choose = (p, id) => p.selectOption('#todayMode', id);
test('Academy rover transactions, saved careers, both timelines and Jupyter notes', async ({ page: p }) => {
  test.setTimeout(170000);
  const errors = [];
  p.on('pageerror', (e) => errors.push(e.message));
  await p.emulateMedia({ reducedMotion: 'reduce' });
  await p.goto('./?today=home&week=1');
  await moreAction(p, '[data-view=arcade]');
  await p.click('#exploreMars');
  await p.click('#runToday');
  await expect(p.locator('#worldResult')).toContainText('1 / 10 parts', { timeout: 100000 });
  await p.fill('#builderCell', 'drive(6, 4)\ndrive(7, 4)');
  await p.click('#runToday');
  await expect(p.locator('#worldResult')).toContainText('No changes made');
  await p.reload();
  await expect(p.locator('#today')).toContainText('Rover (2, 2)');
  await p.click('#installSystem');
  await p.selectOption('#careerPath', '3');
  await p.fill('#jobCell', contract(1, 3).solution);
  await p.click('#runToday');
  await expect(p.locator('#jobResult')).toContainText('online', { timeout: 60000 });
  await p.click('#backWorld');
  await expect(p.locator('#today')).toContainText('1/14');
  await choose(p, 'time');
  await p.fill('#timeGuess', '15');
  await p.click('#runToday');
  await expect(p.locator('#timeFeedback')).toContainText('matches');
  await p.fill('#timeValue', '10');
  await p.click('#timeFork');
  await expect(p.locator('#timeFeedback')).toContainText('Different final');
  await p.click('#timeEnd');
  await expect(p.locator('#today')).toContainText('charge = 21');
  await p.click('#timeBack');
  await expect(p.locator('#timeCode')).toHaveValue(traceCard(1, 4).code);
  await choose(p, 'notes');
  await p.fill('#academyNotes', 'The multiplier is not the offset.');
  const dl = p.waitForEvent('download');
  await p.click('#downloadWeek');
  const text = await readFile(await (await dl).path(), 'utf8');
  expect(text).toContain('The multiplier');
  expect(text).toContain('return x * 5');
  expect(JSON.parse(text).nbformat).toBe(4);
  expect(errors).toEqual([]);
});
test('Academy preserves a timed entry, seals on expiry and starts a fresh rematch', async ({ page: p }) => {
  await p.goto('./?today=cup&week=1');
  await p.click('#cupStart');
  await p.fill('#cupDraft', 'multiply by the number of packs');
  await p.fill('#cupAnswer', traceCard(1, 6).answer);
  await p.reload();
  await expect(p.locator('#cupDraft')).toHaveValue('multiply by the number of packs');
  await p.evaluate(() => {
    const now = Date.now();
    Date.now = () => now + 301000;
  });
  await expect(p.locator('#cupDraft')).toHaveCount(0);
  await p.check('#rubric1');
  await p.check('#rubric2');
  await p.click('#saveMedal');
  await expect(p.locator('#medalResult')).toContainText('Silver');
  p.once('dialog', (d) => d.accept());
  await p.click('#cupAgain');
  await p.click('#cupStart');
  await p.fill('#cupDraft', 'another approach');
  await p.reload();
  await expect(p.locator('#cupDraft')).toHaveValue('another approach');
  await expect(p.locator('#medalResult')).toHaveCount(0);
  await expect(p.locator('#today')).not.toContainText('def cost(');
});
test('Academy rehearses the edited plan, a 1000-seat outage and a tutor consultation offline', async ({
  page: p,
}) => {
  const sockets = [];
  p.on('websocket', (ws) => sockets.push(ws.url()));
  await p.goto('./?today=home');
  await lecturerTools(p);
  const expand = (text) => p.locator('#planner summary').filter({ hasText: text }).click();
  await p.click('#teachPrepare');
  await p.click('#teachTemplates > summary');
  await p.selectOption('#lectureWeek', '8');
  await p.selectOption('#step0', 'spaceport');
  await expand('Full lecture rehearsal');
  await p.click('#simAll');
  await expect(p.locator('#planner')).toContainText('750 online');
  await expect(p.locator('#planner')).toContainText('0 min · Build the spacecraft');
  await p.click('#simRepair');
  await p.click('#simAdvance');
  await expect(p.locator('#planner')).toContainText('Step 2 of');
  await expand('Tutor training');
  await p.selectOption('#tutorProbe', '2');
  await p.click('#coachStudent');
  await p.selectOption('#tutorHint', '0');
  await p.fill('#tutorExplain', 'Try a column of zeros.');
  await p.click('#tutorCompare');
  await expect(p.locator('#planner')).toContainText('2/2 decisions');
  expect(sockets).toEqual([]);
});

test('Academy shows earned districts alongside new systems and syncs a fresh paper across tabs', async ({
  page: a,
  context,
}) => {
  await a.goto('./?today=home&week=1');
  await a.evaluate(k => {
    localStorage.setItem(
      k,
      JSON.stringify({ 'district-1': { solved: true }, 'week-3': { solved: true }, 'bug-2': { solved: true } }),
    );
  },progressKey);
  await a.reload();
  await moreAction(a, '[data-view=arcade]');
  await a.click('#exploreCampus');
  for(const mode of ['campus','play']){
    if(mode==='play')await moreAction(a, '[data-view=arcade]');
    await expect(a.locator('#today')).toContainText('3 / 14 districts');
    await expect(a.locator('#today')).toContainText('0 / 14 flight systems');
  }
  const b = await context.newPage();
  for (const tab of [a, b]) {
    tab.on('dialog', (d) => d.accept());
    await tab.goto('./?today=cup&week=3');
    await tab.locator('#cupStart').waitFor();
  }
  await a.click('#cupStart');
  await a.fill('#cupDraft', 'week 3 drafts');
  await expect(b.locator('#cupDraft')).toHaveValue('week 3 drafts');
  await b.click('#cupSeal');
  await expect(a.locator('#saveMedal')).toBeVisible();
  await b.check('#rubric2');
  await b.click('#saveMedal');
  await b.click('#cupAgain');
  await expect(a.locator('#cupStart')).toBeVisible();
  await a.click('#cupStart');
  await b.fill('#cupDraft', 'new attempt');
  await a.reload();
  await expect(a.locator('#cupDraft')).toHaveValue('new attempt');
  await expect(a.locator('#saveMedal')).toHaveCount(0);
});
