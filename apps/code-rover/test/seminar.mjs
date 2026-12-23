import { chromium, expect } from '@playwright/test';
import assert from 'node:assert/strict';
import { prompts } from '../live/seminar.js';
const base = process.env.COURSE_TEST_URL || 'http://127.0.0.1:49771/';
const browser = await chromium.launch();
const errors = [], frames = new Map();
const get = async query => {
  const page = await browser.newPage({ serviceWorkers: 'block' });
  if (query === '?live=1') await page.addInitScript(() => {
    window.WebSocket = class extends WebSocket {
      constructor(...args) {
        super(...args);
        window.lectureSocket = this;
      }
    };
  });
  page.setDefaultTimeout(18000);
  frames.set(page, []);
  page.on('pageerror', error => errors.push(error.message));
  page.on('websocket', ws => ws.on('framereceived', e => {
    if (e.payload !== 'pong') frames.get(page).push(JSON.parse(e.payload));
  }));
  await page.goto(base + query);
  return page;
};
const click = (p, id) => p.locator('#' + id).click();
const see = (p, id, text) => expect(p.locator('#' + id)).toContainText(text, { timeout: 20000 });
const host = await get('?live=1');
try {
  await click(host, 'createRoom');
  await see(host, 'classCode', 'Room ');
  const room = (await host.locator('#classCode').innerText()).split(' ')[1];
  const opened = host.context().waitForEvent('page');
  await click(host, 'openDisplay');
  const screen = await opened;
  await expect(screen.locator('body')).toContainText(room, { timeout: 12000 });
  await expect(host.locator('#autoQuestions')).toBeChecked();
  assert.equal(await screen.evaluate(() => sessionStorage.getItem('engg1001:rally:v1')), null);
  await host.evaluate(() => window.lectureSocket.close());
  await expect(screen.locator('body')).toContainText('Waiting for the lecturer');
  await expect(screen.locator('body')).toContainText(room, { timeout: 25000 });
  const students = await Promise.all(Array.from({ length: 3 }, async () => {
    const p = await get('?room=' + room);
    await click(p, 'joinRoom');
    await p.locator('#arena:visible').waitFor();
    return p;
  }));
  const [a, b, c] = students;
  await click(host, 'deskLabel');
  await a.locator('#wallBox summary').click();
  await a.locator('#wallText').fill('Private marker before moderation');
  await click(a, 'askQuestion');
  await see(host, 'reviewQueue', '1 question');
  await expect(host.locator('#questionTray')).toBeInViewport();
  await expect(host.locator('#autoQuestions')).toBeChecked();
  await see(host, 'questionTray', 'Private marker');
  assert.ok(students.every(p => !JSON.stringify(frames.get(p)).includes('Private marker')));
  await expect(screen.locator('body')).not.toContainText('Private marker');
  await click(host, 'remove-1');
  await a.locator('#wallText').fill('Why multiply first?');
  await click(a, 'askQuestion');
  await click(host, 'approve-2');
  await see(a, 'questionStatus', 'Published to the class');
  await click(host, 'closeQuestions');
  await a.locator('#wallText').fill('Why multiply first?');
  await click(a, 'askQuestion');
  await see(a, 'questionStatus', 'unconfirmed');
  await expect(a.locator('#wallText')).toHaveValue('Why multiply first?');
  await b.locator('#wallBox summary').click();
  await click(b, 'star-2');
  await see(a, 'questionWall', 'Upvote · 1');
  await click(host, 'reviewQueue');
  await see(host, 'questionTray', 'Published · #2 · 1 upvote');
  await click(host, 'closeQuestions');
  await expect(screen.locator('body')).toContainText('Why multiply first?', { timeout: 10000 });
  await host.locator('#liveWeek').selectOption('1');
  for (const [part, mark] of [['check', 1], ['retry', 3], ['exit', 3]]) {
    await click(host, 'slide-' + part);
    const cards = prompts({ week: 1, part });
    await Promise.all(students.map(async (p, i) => {
      // The previous form now stays editable until the next slide arrives.
      await see(p, 'currentSlide', { check: 'First check', retry: 'Second check', exit: 'Exit ticket' }[part]);
      for (const [j, q] of cards.entries()) await p.locator('#responseCard' + j).fill(i < mark ? q.answer : '-999');
      await click(p, 'answerSlide');
      await see(p, 'currentSlide', 'Response received');
    }));
    await see(host, 'privateLesson', mark + ' / 3 correct');
    if (part === 'check') {
      await click(host, 'intervene');
      await see(a, 'currentSlide', 'Follow the lecturer');
      await expect(screen.locator('body')).toContainText('Explain again', { timeout: 10000 });
    }
    if (part === 'retry') await see(host, 'privateLesson', '1 / 3 before → 3 / 3 after');
  }
  assert.equal(await host.locator('#privateLesson progress').count(), 3);
  await host.locator('#fieldWeek').selectOption('4');
  await click(host, 'openField');
  await click(a, 'joinField');
  await a.locator('#labEditor .cm-content').click();
  await a.keyboard.press('ControlOrMeta+a');
  await a.keyboard.insertText('samples = [1,1,1,0,0,0,0]');
  await click(a, 'runLab');
  await expect(a.locator('#labResult')).toContainText('+40 XP', { timeout: 95000 });
  await click(a, 'submitField');
  await see(c, 'currentSlide', '93 pts');
  await click(host, 'roundControl');
  await see(a, 'roundLabel', 'Class vote');
  await a.locator('#voteList button').first().click();
  await see(host, 'classGoal', '1 of 3');
  await expect(screen.locator('body')).toContainText('1 voted', { timeout: 10000 });
  await expect(screen.locator('body')).not.toContainText('votes');
  await click(host, 'roundControl');
  await see(a, 'roundLabel', 'Coding challenge');
  for (const p of [a,b]) await p.locator('#pairCell summary').click();
  await click(a, 'offerPair');
  await see(a, 'pairCell', 'Tell your partner');
  const pin = (await a.locator('#pairCell strong').textContent()).split(' · ')[1];
  await b.locator('#pairCode').fill(pin);
  await click(b, 'requestPair');
  await click(a, 'acceptPair');
  await see(b, 'pairCell', 'Navigator');
  const marker = 'print("Private pair marker")';
  await a.locator('#sharedCode').fill('x'.repeat(6500));
  await see(a, 'sharedResult', 'Over 6 KB');
  await a.locator('#sharedCode').fill(marker);
  await expect(b.locator('#sharedCode')).toHaveValue(marker);
  await expect(b.locator('#sharedCode')).not.toBeEditable();
  await b.reload();
  await expect(b.locator('#sharedCode')).toHaveValue(marker, { timeout: 18000 });
  await a.reload();
  await expect(a.locator('#sharedCode')).toHaveValue(marker, { timeout: 18000 });
  const transferred = marker + '\n# pass on the latest edit';
  await a.locator('#sharedCode').fill(transferred);
  await click(a, 'passDriver');
  await expect(b.locator('#sharedCode')).toBeEditable();
  await expect(b.locator('#sharedCode')).toHaveValue(transferred);
  await expect(a.locator('#sharedCode')).not.toBeEditable();
  await click(b, 'leavePair');
  await expect(a.locator('#offerPair')).toBeVisible();
  await a.locator('#pairCopy summary').click();
  await expect(a.locator('#lastPairCode')).toHaveValue(transferred);
  await expect(a.locator('#lastPairCode')).not.toBeEditable();
  await click(a, 'discardPair');
  await expect(a.locator('#lastPairCode')).toHaveCount(0);
  for (const p of [host, c]) assert.ok(!JSON.stringify(frames.get(p)).includes('Private pair marker'));
  for (const p of students) assert.ok(frames.get(p).every(f => !('pending' in f || 'responses' in f || 'rows' in f)));
  await expect(screen.locator('body')).not.toContainText('Private pair marker');
  await click(host, 'closeDisplay');
  await expect(host.locator('#autoQuestions')).not.toBeChecked();
  await expect(host.locator('#questionTray')).toBeHidden();
  await expect(screen.locator('body')).toContainText('Waiting for the lecturer');
  assert.deepEqual(errors, []);
  console.log('Projector, moderation, check-ins, intervention, matched responses, exit ticket, private pair resync and handover passed.');
} finally {
  if (await host.locator('#arena').isVisible()) {
    await host.evaluate(() => document.getElementById('endClass').click());
    await host.locator('#lounge:visible').waitFor({ timeout: 12000 }).catch(() => {});
  }
  await browser.close();
}
