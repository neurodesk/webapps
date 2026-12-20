import { test, expect } from '@playwright/test';
import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
import { experiment } from '../src/workshops.js';
import { signalCard, stationCard } from '../src/voyage-data.js';
import { traceCard, writing } from '../src/study-bank.js';
const choose = (p, v) => p.locator('#voyageMode').selectOption(v);
const click = (p, id) => p.locator('#' + id).click();
async function write(p, code) {
  const editor = p.locator('#voyage .cm-content');
  await editor.click();
  await p.keyboard.press('ControlOrMeta+a');
  await p.keyboard.insertText(code);
}
async function predict(p, id, value) {
  await p.locator('#' + id).fill(String(value));
  await p.locator('#' + id).press('Enter');
}
const run = async (p, id, text) => {
  await click(p, 'runVoyage');
  await expect(p.locator('#' + id)).toContainText(text, { timeout: 100000 });
};
test('Beginner keyboard, shared references, writing with less help and catch-up', async ({ page: p }) => {
  test.setTimeout(150000);
  await p.goto('./?voyage=begin');
  for (let i = 0; i < 5; i++) await p.locator('#firstNext').press('Enter');
  await predict(p, 'firstGuess', 4);
  await expect(p.locator('#runVoyage')).toBeFocused();
  await run(p, 'voyage', 'Python printed 4.0');
  await choose(p, 'memory');
  for (const [kind, expected] of [
    ['number', '8 4'],
    ['list', '4 4'],
    ['object', '4 4'],
    ['array', '4 4'],
  ]) {
    await p.locator('#memoryType').selectOption(kind);
    await run(p, 'memoryResult', expected);
  }
  await p.locator('#memoryLink').selectOption('1');
  await run(p, 'memoryResult', '8 4');
  await choose(p, 'paper');
  await click(p, 'completeHeader');
  await write(p, writing(1, 1).code);
  await run(p, 'bridgeResult', 'passes');
  await click(p, 'markBridge');
  await click(p, 'bridgeNext');
  await p.locator('#voyage textarea').fill(writing(1, 2).code);
  await run(p, 'bridgeResult', 'passes');
  await expect(p.locator('#runVoyage')).toBeDisabled();
  await click(p, 'markBridge');
  await click(p, 'bridgeNext');
  await expect(p.locator('#runVoyage')).toHaveCount(0);
  await choose(p, 'catchup');
  await click(p, 'startCatchup');
  await expect(p.locator('#voyage')).toContainText('left');
  await click(p, 'catchNext');
  await expect(p.locator('#catchGuess')).toBeVisible();
});
test('All six simulation replays use real Python and the scan opens as a volume', async ({ page: p }) => {
  test.setTimeout(180000);
  const errors = [];
  p.on('pageerror', (e) => errors.push(e.message));
  await p.goto('./?voyage=lab');
  await p.emulateMedia({ reducedMotion: 'reduce' });
  for (let i = 0; i < 6; i++) {
    await p.locator('#experiment').selectOption(String(i));
    await write(p, experiment(i).solution);
    await run(p, 'simResult', 'Design accepted');
    const scrub = p.getByRole('slider', { name: 'Inspect simulation step' });
    await scrub.press('End');
    await expect(scrub).toBeVisible();
    if (i === 3) {
      const saved = p.waitForEvent('download');
      await click(p, 'downloadPhantom');
      const path = await (await saved).path();
      const body = await readFile(path);
      expect(body.readInt32LE()).toBe(348);
      expect([42, 44, 46].map((offset) => body.readInt16LE(offset))).toEqual([24, 24, 9]);
      expect(body.length).toBeGreaterThan(24 * 24 * 9);
    }
  }
  await choose(p, 'duel');
  await run(p, 'simResult', 'fixed policy');
  expect(errors).toEqual([]);
});
test('Branched mystery and Earth repairs survive a reload', async ({ page: p }) => {
  await p.goto('./?voyage=story');
  await click(p, 'route1');
  await click(p, 'chapterNext');
  await expect(p.locator('#voyage')).toContainText('shortcut');
  await predict(p, 'signal', signalCard(2, 2).answer);
  await expect(p.locator('#salvage')).toContainText('1 / 14');
  await choose(p, 'return');
  for (let w = 1; w <= 13; w++) {
    await p.locator('#voyageWeek').selectOption(String(w));
    await predict(p, 'station', stationCard(w, w === 2 ? 2 : 0).answer);
  }
  await expect(p.locator('#voyage')).toContainText('We made it home');
  await p.reload();
  await choose(p, 'return');
  await expect(p.locator('#voyage')).toContainText('We made it home');
});
test('Photo digit recognition needs consent, uses editable output and sends no image', async ({ page: p }) => {
  await p.goto('./?voyage=photo');
  await p.locator('#paperPhoto').waitFor();
  const uploaded = [];
  p.on('request', (r) => {
    if (r.postData() || r.method() !== 'GET') uploaded.push(r.url());
  });
  const bytes = await p.evaluate(() => {
    const canvas = document.createElement('canvas');
    canvas.width = 90;
    canvas.height = 62;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = 'white';
    ctx.fillRect(0, 0, 90, 62);
    ctx.fillStyle = 'black';
    ctx.font = '44px monospace';
    ctx.fillText('13', 8, 45);
    return canvas.toDataURL().split(',')[1];
  });
  await p
    .locator('#paperPhoto')
    .setInputFiles({ name: 'local.png', mimeType: 'image/png', buffer: Buffer.from(bytes, 'base64') });
  await expect(p.locator('#readInk')).toBeVisible();
  await expect(p.locator('#readInk')).toBeDisabled();
  await p.getByLabel('Allow local digit recognition for this sheet').check();
  await p.getByLabel('Your working notes').fill('Why do both lists change?');
  await click(p, 'readInk');
  await expect(p.locator('#photoValue')).toHaveValue('13');
  await p.locator('#photoValue').fill(traceCard(1, 3).answer);
  await click(p, 'comparePhoto');
  await expect(p.locator('#photoFeedback')).toContainText('Output matches');
  await expect(p.locator('#photoFeedback')).not.toContainText('Possible topic');
  await click(p, 'forgetPhoto');
  await expect(p.locator('#photoConsent')).not.toBeChecked();
  await expect(p.getByLabel('Your working notes')).toHaveValue('');
  await expect(p.locator('#photoValue')).toHaveValue('');
  expect(uploaded).toEqual([]);
});
test('All Voyage modes fit at 320 CSS px and expose labelled controls', async ({ page: p }) => {
  await p.setViewportSize({ width: 320, height: 740 });
  await p.emulateMedia({ reducedMotion: 'reduce' });
  await p.goto('./?voyage=story');
  await p.locator('#voyageMode').waitFor();
  await p.addScriptTag({ path: createRequire(import.meta.url).resolve('axe-core/axe.min.js') });
  for (const mode of [
    'story',
    'lab',
    'duel',
    'paper',
    'photo',
    'begin',
    'memory',
    'mistakes',
    'catchup',
    'return',
  ]) {
    await choose(p, mode);
    const root = p.locator('#voyage');
    expect(await root.evaluate((el) => el.scrollWidth - el.clientWidth), mode).toBeLessThanOrEqual(1);
    const issues = await p.evaluate(async () => {
      const results = await window.axe.run('#voyage', {
        runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'] },
      });
      return results.violations.flatMap((v) => v.nodes.map((n) => [v.id, n.target]));
    });
    expect(issues, mode).toEqual([]);
    expect(await root.ariaSnapshot()).toContain('combobox "Voyage"');
  }
});
