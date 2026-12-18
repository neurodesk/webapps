import { test, expect } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { progressKey, previousProgress } from '../src/save-keys.js';
import { traceProblem } from '../src/trace-clinic.js';

async function accessibility(p) {
  expect(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
  await p.addScriptTag({ path: createRequire(import.meta.url).resolve('axe-core/axe.min.js') });
  const findings = await p.evaluate(async () =>
    (
      await window.axe.run('#today', { runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21aa'] } })
    ).violations.map((v) => [v.id, v.nodes.map((n) => n.target)]),
  );
  expect(findings).toEqual([]);
}
test('paper rescue, first divergence, local explanations and editable NumPy answer survive a reload', async ({
  page: p,
}) => {
  test.setTimeout(120000);
  p.setDefaultTimeout(15000);
  const errors = [];
  p.on('pageerror', (e) => errors.push(e.message));
  await p.setViewportSize({ width: 320, height: 740 });
  await p.emulateMedia({ reducedMotion: 'reduce' });
  await p.addInitScript(
    ([v, k]) => {
      Object.defineProperty(window, 'LanguageModel', { value: undefined, configurable: true });
      if (!localStorage.getItem(k))
        localStorage.setItem(v, JSON.stringify({ 'week-8': { code: 'PRIVATE_NOTE' } }));
    },
    [previousProgress, progressKey],
  );
  await p.goto('./?today=clinic&week=8');
  await p.click('#beginRescue');
  const seed = Number((await p.getByText(/^Practice set \d+/).innerText()).split(' ').pop());
  const q = traceProblem(8, seed);
  for (let i = 0; i < 3; i++) await p.fill('#traceGuess' + i, String(i === 1 ? -5 : q.values[i]));
  await p.press('#checkTrace', 'Enter');
  await expect(p.locator('#replayMessage')).toContainText('First difference at b');
  await p.click('#nextTrace');
  await p.selectOption('#pipStyle', '2');
  await p.fill('#foundationGuess', '-1');
  await p.click('#answerFoundation');
  await expect(p.locator('#foundationReply')).toContainText('Pip');
  await p.getByText('Optional local AI', { exact: true }).click();
  await p.click('#explainLocal');
  await expect(p.locator('#localExplanation')).toContainText('No ready local model');
  await p.evaluate(() =>
    Object.defineProperty(window, 'LanguageModel', {
      value: {
        availability: async () => 'available',
        create: async () => ({ destroy() {}, prompt: async (cue) => cue }),
      },
    }),
  );
  await p.click('#explainLocal');
  await expect(p.locator('#localExplanation')).toContainText('On-device AI');
  await expect(p.locator('#localExplanation')).not.toContainText('PRIVATE_NOTE');
  await accessibility(p);
  await p.fill('#repairSource', q.body);
  await p.reload();
  await expect(p.locator('#repairSource')).toHaveValue(q.body);
  await p.click('#markRepair');
  await expect(p.locator('#paperScore')).toContainText('3 / 6', { timeout: 75000 });
  await p.selectOption('#logicMarks', '2');
  await p.selectOption('#structureMarks', '1');
  await expect(p.locator('#paperScore')).toContainText('6 / 6');
  await p.selectOption('#moderateScore', '5');
  await expect(p.locator('#moderationResult')).toContainText('difference of 1');
  const [dl] = await Promise.all([p.waitForEvent('download'), p.click('#saveRepairs')]);
  const cells = JSON.parse(await readFile(await dl.path(), 'utf8')).cells;
  expect(cells.some((c) => c.source.join('').includes('My prediction was -5'))).toBe(true);
  expect(
    cells.filter((c) => c.cell_type === 'code').every((c) => !c.outputs.length && c.execution_count === null),
  ).toBe(true);
  expect(await p.evaluate((k) => localStorage.getItem(k), previousProgress)).toBe(
    JSON.stringify({ 'week-8': { code: 'PRIVATE_NOTE' } }),
  );
  expect(errors).toEqual([]);
});
test('a programmed pair can hand over the cargo and collect equipment with motion disabled', async ({
  page: p,
}) => {
  test.setTimeout(100000);
  p.setDefaultTimeout(15000);
  await p.setViewportSize({ width: 320, height: 720 });
  await p.emulateMedia({ reducedMotion: 'reduce' });
  await p.goto('./?today=freight&week=8');
  await expect(p.locator('#cargoPause')).toContainText('Play motion');
  await p.click('#cargoReplay');
  await p.click('#cargoPause');
  const fault = Number((await p.locator('#today').innerText()).match(/on tick (\d+)/)[1]);
  const moves = [1, 1, 1, 1, 1, 1, 2, 2, 3, 2, 2];
  moves.splice(fault - 1, 0, 0);
  await p.fill('#cargoCode', 'orders = ' + JSON.stringify(moves));
  await p.click('#cargoRun');
  await expect(p.locator('#cargoResult')).toContainText('collected', { timeout: 75000 });
  await p.selectOption('#cargoPart', '3');
  await p.reload();
  await expect(p.locator('#cargoPart')).toHaveValue('3');
  await accessibility(p);
});
