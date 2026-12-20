import { lecturerTools } from './course-navigation.js';
import { test, expect } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { semesterKey, progressKey, previousProgress } from '../src/save-keys.js';
import { today } from '../src/study-bank.js';

test('After class · a first answer survives retries and only selected weekly drafts enter the notebook', async ({
  page: p,
}) => {
  const old = JSON.stringify({ 'week-8': { code: 'print(3)' }, 'week-7': { code: 'print("PRIVATE")' } });
  await p.setViewportSize({ width: 320, height: 800 });
  await p.addInitScript(([k, v]) => localStorage.setItem(k, v), [previousProgress, old]);
  await p.goto('./?today=showcase&week=8');
  await p.locator('summary').filter({ hasText: 'Build a portfolio' }).click();
  await expect(p.locator('#portfolioWeek8')).not.toBeChecked();
  await p.check('#portfolioWeek8');
  const [file] = await Promise.all([p.waitForEvent('download'), p.click('#exportExhibits')]);
  const book = JSON.parse(await readFile(await file.path(), 'utf8'));
  expect(book.cells.at(-1)).toMatchObject({ source: 'print(3)', execution_count: null, outputs: [] });
  expect(JSON.stringify(book)).not.toContain('PRIVATE');
  await p.evaluate(
    ([key, day]) => {
      const data = JSON.parse(localStorage.getItem(key) || '{}');
      data['lens-8'] = { returns: [[day - 8, 0, 1, 4, 1, 0, 0]] };
      localStorage.setItem(key, JSON.stringify(data));
    },
    [progressKey, today()],
  );
  await p.goto('./?today=after&week=8');
  await p.click('#delayedRules summary');
  await p.locator('#delayedRules input').fill('0');
  await p.getByRole('button', { name: 'Keep my first prediction' }).click();
  await expect(p.locator('#delayedRules')).toContainText('miss on day 8');
  await p.reload();
  await expect(p.locator('#delayedRules')).toContainText('miss on day 8');
  await expect(p.locator('#delayedRules input:visible')).toHaveCount(0);
  expect(await p.evaluate((k) => localStorage.getItem(k), previousProgress)).toBe(old);
});
test('Attempted topics adjust the next paper and the weekly worksheet excludes other weeks', async ({
  page: p,
}) => {
  await p.goto('./?today=mistakes&week=8');
  await p.locator('summary').filter({ hasText: 'Revision calendar' }).first().click();
  await p.click('#networkMock');
  await p.click('#markNetwork');
  const first = p.locator('[id^=attemptPaper]').first();
  const w = (await first.getAttribute('id')).replace('attemptPaper', '');
  await first.check();
  await p.click('#keepPaperMarks');
  const marked = await p.evaluate(
    (k) => Object.entries(JSON.parse(localStorage.getItem(k))).filter(([, r]) => r.papers),
    progressKey,
  );
  expect(marked.length).toBe(1);
  expect(marked[0][0]).toEqual('lens-' + w);
  expect(marked[0][1].papers[0][1]).toEqual(0);
  await p.evaluate(
    (key) =>
      localStorage.setItem(
        key,
        JSON.stringify({
          schema: Number(key.split(':').at(-1)),
          goal: 10,
          plans: {},
          records: {
            1800000000000: {
              lessons: [],
              units: Array(14).fill(0),
              signals: [
                [8, 0, 0, 12, 3],
                [7, 0, 0, 11, 3],
              ],
            },
          },
        }),
      ),
    semesterKey,
  );
  await p.goto('./?today=home');
  await lecturerTools(p);
  await p.click('#teachReview');
  for (const text of ['Semester analytics', 'Initial, follow-up and delayed recall'])
    await p.locator('#planner summary').filter({ hasText: text }).first().click();
  await p.selectOption('#packWeek', '8');
  const [file] = await Promise.all([p.waitForEvent('download'), p.click('#weekSheet')]);
  const practice = await readFile(await file.path(), 'utf8');
  expect(practice).toContain('Week 8');
  expect(practice).not.toMatch(/Week 7|Output ·|3\/12|PRIVATE/);
});
test('Staged Week 8 rehearsal · projector, timer, paused cue, reload and isolation', async ({ page: p }) => {
  test.skip(process.env.CODE_ROVER_STAGED !== '1', 'Needs the course Worker');
  test.setTimeout(70000);
  const errors = [];
  p.on('pageerror', (e) => errors.push(e.message));
  await p.goto('./?today=home');
  await lecturerTools(p);
  await p.click('#teachRehearse');
  await p.click('#venuePilot > summary');
  const [screen] = await Promise.all([p.context().waitForEvent('page'), p.click('#startRehearsal')]);
  try {
    await expect(p.locator('#cueTime')).toBeVisible({ timeout: 15000 });
    await expect(p.locator('#lessonParticipation')).toContainText('Rehearsal · excluded');
    await expect(screen.locator('.rover-header')).toContainText('Rehearsal · Room');
    await expect(screen.locator('#lessonPulse,#cueTime')).toHaveCount(0);
    const code = (await p.innerText('#classCode')).split(' ')[1];
    const student = await p.context().browser().newPage({ serviceWorkers: 'block' });
    try {
      await student.goto(new URL('?room=' + code, p.url()).href);
      await student.check('#lowData');
      await student.click('#joinRoom');
      await expect(p.locator('#lessonParticipation')).toContainText('1 online');
      await p.click('#extendStep');
      await p.click('#pauseLive');
      await expect(p.locator('#cueTime')).toContainText('Paused');
      const before = await p.innerText('#cueTime');
      await p.waitForTimeout(1200);
      expect(await p.innerText('#cueTime')).toBe(before);
      await p.click('#pauseLive');
      await expect(p.locator('#cueTime')).not.toContainText('Paused');
      await p.reload();
      await expect(p.locator('#cueTime')).toBeVisible({ timeout: 15000 });
      await expect(p.locator('#lessonParticipation')).toContainText('Rehearsal · excluded');
      await p.click('#advancePlan');
      await expect(student.locator('#currentSlide')).toContainText('First check');
      await expect(student.locator('#lessonPulse')).toHaveCount(0);
      expect(
        await p.evaluate((k) => JSON.parse(localStorage.getItem(k) || '{}').records || {}, semesterKey),
      ).toEqual({});
      expect(
        await student.evaluate(
          (k) => Object.values(JSON.parse(localStorage.getItem(k) || '{}')).some((r) => r.reviews),
          progressKey,
        ),
      ).toBe(false);
      expect(errors).toEqual([]);
    } finally {
      await student.close();
    }
  } finally {
    p.once('dialog', (d) => d.accept());
    await p.evaluate(() => document.getElementById('endClass')?.click()).catch(() => {});
    await screen.close();
  }
});
