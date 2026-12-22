import { lecturerTools } from './course-navigation.js';
import { test, expect } from '@playwright/test';
import { progressKey, semesterKey, previousSemester } from '../src/save-keys.js';
import { labAnswer } from '../test/field-answers.js';
import { createRequire } from 'node:module';

test('Network lab · trace a wrong result, transfer a design, try assertions and mark a mock', async ({
  page: p,
}) => {
  test.setTimeout(150000);
  const errors = [];
  p.on('pageerror', (e) => errors.push(e.message));
  await p.setViewportSize({ width: 320, height: 800 });
  await p.goto('./?today=fieldwork&week=8');
  await p.click('#runField');
  await p.locator('#explainField').click({ timeout: 63000 });
  await expect(p.locator('#divergenceLine')).toContainText('produced the differing value', {
    timeout: 25000,
  });
  await p.click('#previousWrite');
  await p.fill('#fieldPython', labAnswer(3));
  await p.click('#runField');
  const expand = async (text) => p.locator('summary').filter({ hasText: text }).first().click();
  await expand('Test these levels');
  await p.selectOption('#labWorld', 'smartCity');
  await p.selectOption('#labRole', '1');
  await p.selectOption('#rewindHour', { value: '2' });
  await p.selectOption('#rewindLevel', '0');
  await expect(p.locator('#launchPanel')).toContainText('Alternative · Hour 3');
  await expand('Test my code');
  await p.fill('#myAssertions', 'assert measure(0) == 5\nassert measure(3) == 8');
  await p.click('#checkTests');
  await expect(p.locator('#testVerdict')).toContainText('3/3', { timeout: 50000 });
  await expect(p.locator('summary').filter({ hasText: 'Test my code' })).toContainText('best 3/3');
  await p.addScriptTag({ path: createRequire(import.meta.url).resolve('axe-core/axe.min.js') });
  const violations = await p.evaluate(async () =>
    (
      await window.axe.run('#today', { runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21aa'] } })
    ).violations.map((v) => v.id),
  );
  expect(violations).toEqual([]);
  expect(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBeTruthy();
  if (process.env.ROVER_SCREENSHOTS) {
    await p.locator('#rewindLevel').scrollIntoViewIfNeeded();
    await p.screenshot({ path: process.env.ROVER_SCREENSHOTS + '/eng12-phone.png' });
    await p.setViewportSize({ width: 1460, height: 960 });
    await p.locator('#rewindLevel').evaluate((el) => el.scrollIntoView({ block: 'center' }));
    await p.screenshot({ path: process.env.ROVER_SCREENSHOTS + '/eng12-lab.png' });
  }
  await p.goto('./?today=mistakes&week=8');
  await expand('Revision calendar');
  await p.selectOption('#studyLength', '28');
  await p.click('#createStudyPlan');
  await p.click('#studyDone0');
  await p.reload();
  await expand('Revision calendar');
  await expect(p.locator('#studyDone0')).toBeDisabled();
  await p.click('#networkMock');
  await expect(p.locator('#paperTotal')).toHaveCount(0);
  await p.click('#markNetwork');
  await p.locator('[id^=revealLine]').first().click();
  await p.locator('#launchPanel label').filter({ hasText: 'Correct prediction' }).first().click();
  await expect(p.locator('#paperTotal')).toContainText('1 / 16');
  const stored = await p.evaluate((key) => JSON.parse(localStorage.getItem(key)), progressKey);
  expect(stored['lens-4'].schedule).toHaveLength(8);
  expect(stored['lens-8'].caught).toBe(3);
  expect(errors).toEqual([]);
});
test('Network preview preserves earlier dates and plans and rehearses without writing evidence', async ({
  page: p,
}) => {
  const prior = JSON.stringify({
    schema: Number(previousSemester.split(':').at(-1)),
    records: {},
    plans: {
      1: { steps: ['check', 'demo'], when: '', discipline: 0 },
      8: { steps: ['operations'], when: '2027-05-12T08:15', discipline: 1 },
    },
    goal: 20,
  });
  await p.addInitScript(([k, v]) => localStorage.setItem(k, v), [previousSemester, prior]);
  await p.goto('./?today=home');
  await lecturerTools(p);
  const expand = async (text) => p.locator('#planner summary').filter({ hasText: text }).first().click();
  await p.click('#teachTemplates > summary');
  await expand('Preview another activity');
  await p.click('#networkSequence');
  await expect(p.locator('#swapWeeks, #targetWeek, #sourceWeek')).toHaveCount(0);
  await expect(p.locator('#teachStep0')).toBeVisible();
  await expand('Simulate a class');
  await p.selectOption('#simSize', '1200');
  await p.click('#simulateSession');
  await expect(p.locator('#semesterMessage')).toContainText('Rehearsal complete');
  await expect(p.locator('#planner')).toContainText('backup desks');
  expect(await p.evaluate(k => localStorage.getItem(k), semesterKey)).toBeNull();
  await p.click('#teachSchedule > summary');
  await p.selectOption('#lectureDiscipline', '1');
  const [raw, stored] = await p.evaluate(
    ([old, key]) => [localStorage.getItem(old), JSON.parse(localStorage.getItem(key))],
    [previousSemester, semesterKey],
  );
  expect(raw).toBe(prior);
  expect(stored.plans[8].when).toBe('2027-05-12T08:15');
  expect(stored.plans[1].steps).toEqual(['check', 'demo']);
  expect(stored.plans[8].steps).toEqual(['operations']);
  expect(stored.records).toEqual({});
});
