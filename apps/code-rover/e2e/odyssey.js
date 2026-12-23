import { lecturerTools, moreAction } from './course-navigation.js';
import { test, expect } from '@playwright/test';
import { emergency } from '../src/odyssey.js';
import { playbook, petBook } from '../src/football.js';
import { previousSemester, semesterKey, progressKey } from '../src/save-keys.js';
import { pickActivity as mode } from './activity-picker.js';
test('Odyssey · the first exercise and course tools remain accessible at phone and desktop widths', async ({
  page: p,
}) => {
  await p.setViewportSize({ width: 320, height: 740 });
  await p.goto('./?today=home');
  await expect(p.locator('#dayChoices button')).toHaveCount(1);
  if (await p.locator('#controls').isVisible()) await moreAction(p, '#showTools');
  await expect(p.locator('#startLesson')).toBeInViewport();
  await moreAction(p, '#showTools');
  await expect(p.locator('select[data-neurodesk-example]')).toBeVisible();
  await moreAction(p, '#showTools');
  await p.setViewportSize({ width: 1260, height: 820 });
  await expect(p.locator('#today #dayChoices')).toBeVisible();
  await p.setViewportSize({ width: 390, height: 830 });
  await expect(p.locator('#today #dayChoices')).toBeVisible();
  await p.click('[data-view=paper]');
  await expect(p.locator('#dayChoices')).toHaveCount(0);
  await p.getByText('More revision options',{exact:true}).click();
  await p.click('#journeyNow');
  await expect(p.locator('#todayMode')).toHaveValue('journey');
});
test('Odyssey · students can type a date one digit at a time without losing a saved deadline', async ({
  page: p,
}) => {
  await p.goto('./?today=revision');
  const date = p.locator('#assessment5');
  const textOnly = await date.evaluate((el) => el.type === 'text');
  await date.focus();
  await date.pressSequentially(textOnly ? '2030-02-02' : '02022030');
  await date.blur();
  await expect(date).toHaveValue('2030-02-02');
  await expect(p.locator('#calendar5')).toBeVisible();
  if (textOnly) {
    await date.fill('2030-02-30');
    await date.blur();
    await expect(date).toHaveValue('2030-02-30');
    await expect(p.locator('#today')).toContainText('saved plan is unchanged');
  }
  await p.reload();
  await expect(date).toHaveValue('2030-02-02');
  await date.fill('');
  await date.blur();
  await expect(p.locator('#calendar5')).toHaveCount(0);
});
test('Odyssey · real games, branching emergency, snapshot isolation and an unfamiliar paper', async ({
  page: p,
}) => {
  test.setTimeout(180000);
  const errors = [];
  p.on('pageerror', (e) => errors.push(e.message));
  await p.emulateMedia({ reducedMotion: 'reduce' });
  await p.goto('./?today=football&week=1');
  for (const [key, source, expected] of [
    ['football', playbook.example, 'Points on the board'],
    ['critter', petBook.example, 'Your fox'],
    ['story', emergency(1, 2).solution, 'Resolved'],
  ]) {
    if (key !== 'football') await mode(p, key);
    if (key === 'story') await p.selectOption('#incidentRoute', '2');
    await p.fill('#gameCell', source);
    await p.click('#runToday');
    await expect(p.locator('#gameResult')).toContainText(expected, { timeout: 95000 });
    await expect(p.locator('#gameResult')).toContainText('+20 XP');
    if (key !== 'story') await p.getByLabel('Scrub replay').press('Home');
  }
  await p.reload();
  await expect(p.locator('#incidentRoute')).toHaveValue('2');
  await expect(p.locator('#gameCell')).toHaveValue(emergency(1, 2).solution);
  await mode(p, 'graph');
  await p.click('#concept8');
  await expect(p.locator('#today')).toContainText('Review prerequisite W5');
  await mode(p, 'crossing');
  await p.fill('#writtenCrossing', 'handwritten approach');
  await expect(p.locator('#today')).not.toContainText('def adapt(x):');
  await p.click('#revealCrossing');
  for (let i = 0; i < 3; i++) await p.check('#crossMark' + i);
  await p.click('#scoreCrossing');
  await expect(p.locator('#transferScore')).toContainText('3 / 3');
  await mode(p, 'revision');
  const nextYear = String(new Date().getFullYear() + 1) + '-02-22';
  await p.fill('#assessment5', nextYear);
  await expect(p.locator('#calendar5')).toBeVisible();
  await p.reload();
  await expect(p.locator('#assessment5')).toHaveValue(nextYear);
  const before = await p.evaluate((k) => JSON.parse(localStorage.getItem(k))['academy-1']?.world, progressKey);
  await p.goto('./?today=snapshot#map=' + 'a'.repeat(35) + '&taken=2026-12-16');
  const view = p.locator('#today canvas');
  await expect(view).toHaveAttribute('aria-label', /35 buildings/);
  await view.press('ArrowRight');
  await expect(view).toHaveAttribute('aria-label', /\(1, 2\)/);
  expect(await p.evaluate((k) => JSON.parse(localStorage.getItem(k))['academy-1']?.world, progressKey)).toEqual(
    before,
  );
  await p.goto('./?today=snapshot#map=bad&taken=2026-12-16');
  await expect(p.locator('#today')).toContainText('Open a snapshot link');
  await p.setViewportSize({ width: 320, height: 780 });
  for (const key of ['home', 'football', 'critter', 'story', 'graph', 'crossing', 'library']) {
    await mode(p, key);
    expect(await p.locator('#today').evaluate((n) => n.scrollWidth - n.clientWidth), key).toBeLessThan(3);
  }
  expect(errors).toEqual([]);
});

test('Odyssey · tutorial results merge and plans survive a semester rollback', async ({ page: p }) => {
  await p.goto('./?today=home');
  const visit = async () => {
    await lecturerTools(p);
    await p.click('#teachReview');
    await p.locator('#planner summary').filter({ hasText: 'Semester analytics and backup' }).click();
  };
  const prior = {
    schema: 1,
    goal: 15,
    plans: { 2: { steps: ['example'], when: '', discipline: 0 } },
    records: {},
  };
  await p.evaluate(([k, d]) => localStorage.setItem(k, JSON.stringify(d)), [previousSemester, prior]);
  await p.reload();
  await visit();
  const cup = { format: 'ENGG1001-friendly-cup-1', rooms: { 1800000000000: [[1, 3, 5, 250]] } };
  for (let n = 0; n < 2; n++) {
    await p.locator('#planner summary').filter({ hasText: 'Travelling trophy' }).click();
    p.once('dialog', (d) => d.accept());
    await p.locator('#importCup').setInputFiles({
      name: 'results.json',
      mimeType: 'application/json',
      buffer: Buffer.from(JSON.stringify(cup)),
    });
    await expect(p.locator('#planner')).toContainText('Tutorial 4 · 50 points');
    await expect(p.locator('#importCup')).toBeHidden();
  }
  prior.plans[1] = { steps: ['paper'], when: '', discipline: 1 };
  await p.evaluate(([k, d]) => localStorage.setItem(k, JSON.stringify(d)), [previousSemester, prior]);
  await p.reload();
  await visit();
  await p.click('#teachSchedule > summary');
  await p.selectOption('#lectureDiscipline', '2');
  const saved = await p.evaluate((k) => JSON.parse(localStorage.getItem(k)), semesterKey);
  expect(saved.imported).toEqual(cup.rooms);
  expect(saved.plans[1].steps[0]).toBe('paper');
});

test('Odyssey · lecturer launch opens a separate display and private resources', async ({
  page: p,
  browserName,
}) => {
  test.skip(browserName !== 'chromium', 'Staged Worker integration');
  await p.goto('./?today=home');
  await lecturerTools(p);
  await p.click('#teachTemplates > summary');
  await p.getByText('Preview another activity', { exact: true }).click();
  await p.click('#weeklyRoute');
  const projected = p.context().waitForEvent('page');
  await p.click('#presentSaved');
  const display = await projected;
  try {
    await expect(p.locator('#displayStatus')).toContainText('connected', { timeout: 18000 });
    await expect(p.locator('#live-pack-slides')).toBeHidden();
    await p.click('[aria-controls="deskTools"]');
    await p.locator('#desk summary').filter({ hasText: 'Teaching pack · Week 1' }).click();
    await expect(p.locator('#live-pack-slides')).toBeVisible();
    await expect(display.locator('body')).toContainText('Pre-lecture check');
    await expect(display.locator('body')).not.toContainText('Solutions · private');
  } finally {
    await p.evaluate(() => document.querySelector('#endClass').click());
    await display.close();
  }
});
test('Odyssey · blocked display and failed room do not strand the next launch', async ({
  page: p,
  browserName,
}) => {
  test.skip(browserName !== 'chromium', 'Staged Worker integration');
  await p.addInitScript(() => {
    window.open = () => null;
  });
  await p.route('**/api/class', (route) => route.fulfill({ status: 503 }));
  await p.goto('./?today=home');
  await lecturerTools(p);
  await p.click('#presentFifty');
  await expect(p.locator('#createRoom')).toBeEnabled();
  await p.unroute('**/api/class');
  await lecturerTools(p);
  await p.click('#presentFifty');
  try {
    await expect(p.locator('#displayStatus')).toContainText('Allow pop-ups', { timeout: 18000 });
    await expect(p.locator('#openDisplay')).toBeEnabled();
  } finally {
    await p.evaluate(() => document.querySelector('#endClass').click());
  }
});

test('Odyssey · a planned match needs a deliberate tutorial choice and keeps it on reload', async ({
  page: p,
  browserName,
}) => {
  test.skip(browserName !== 'chromium', 'Staged Worker integration');
  await p.goto('./?today=home');
  const prior = {
    schema: 1,
    goal: 5,
    records: {},
    plans: { 1: { steps: ['football'], when: '', discipline: 0 } },
  };
  await p.evaluate(([k, d]) => localStorage.setItem(k, JSON.stringify(d)), [semesterKey, prior]);
  await p.reload();
  await lecturerTools(p);
  await p.click('#previewSaved');
  await p.click('#runPlan');
  try {
    await expect(p.locator('#cupNotice')).toContainText('Choose a tutorial');
    await expect(p.locator('#cupNotice')).toBeVisible();
    await expect(p.locator('#tutorialGroup')).toBeVisible();
    await expect(p.locator('#tutorialGroup')).toHaveValue('');
    await expect(p.locator('#campaignStage')).toBeHidden();
    await p.selectOption('#tutorialGroup', '0');
    await p.click('#advancePlan');
    await expect(p.locator('#sealCampaign')).toBeVisible();
    await p.reload();
    await expect(p.locator('#arena')).toBeVisible();
    if (!(await p.locator('#otherActivities').evaluate(e => e.open))) await p.click('#otherActivities > summary');
    if (!(await p.locator('#campaignSetup').evaluate((e) => e.open)))
      await p.locator('#campaignSetup > summary').click();
    await p.selectOption('#campaignGame', 'football');
    await expect(p.locator('#tutorialGroup')).toHaveValue('0');
    if (!(await p.locator('#desk').evaluate((e) => e.open))) await p.click('#deskLabel');
    await expect(p.locator('#campaignDesk')).toContainText('Tutorial 1');
    const question = p.waitForEvent('dialog');
    p.once('dialog', (d) => d.accept());
    await p.click('#sealCampaign');
    expect((await question).message()).toContain('Tutorial 1');
    await expect(p.locator('#campaignStage')).toContainText('Too few submissions');
  } finally {
    await p.evaluate(() => document.querySelector('#endClass')?.click());
  }
});
