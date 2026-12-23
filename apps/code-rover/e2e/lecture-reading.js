// Reading a lecture alone: moving between steps, trying again and finishing.
// Also a class that closes while its lecturer's program is running.
// lecture-reading.spec.js runs these on the app build and lectures.spec.js on the
// staged course site.
import { expect, test } from '@playwright/test';
import week from '../src/lectures/week01.js';

const [lecture, following] = week.lectures;
const last = lecture.blocks.length - 1;
const questions = lecture.blocks.flatMap((block, i) => (block.type === 'question' ? [i] : []));
const graded = questions.find(i => lecture.blocks[i].answer !== null);
const survey = questions.find(i => lecture.blocks[i].answer === null);
const program = lecture.blocks.findIndex(block => block.type === 'code');
const right = lecture.blocks[graded].answer;
const wrong = right === 0 ? 1 : 0;

const position = (page, index) => expect(page.locator('[data-position]')).toHaveText('step ' + (index + 1) + ' of ' + (last + 1));
const steps = page => page.getByLabel('Go to step');
const openSteps = async page => {
  if (!await steps(page).isVisible()) await page.locator('summary').filter({ hasText: 'Jump to step' }).click();
};
const jump = async (page, index) => {
  await openSteps(page);
  await steps(page).selectOption(String(index));
  await position(page, index);
};
const options = page => page.getByRole('group', { name: 'Answers' }).getByRole('button');
const button = (page, name) => page.getByRole('button', { name, exact: true });
const stored = page => page.evaluate(id => JSON.parse(localStorage.getItem('engg1001.lectures'))[id], lecture.id);

// A room that shows its lecturer one step and closes when told to.
async function fakeRoom(page, code, view) {
  let socket;
  await page.addInitScript(([key, id]) => {
    localStorage.setItem('engg1001.rooms', JSON.stringify({ [key]: { key: 'k', lecture: id, created: Date.now() } }));
  }, [code, lecture.id]);
  await page.routeWebSocket('**/api/lecture/' + code + '*', ws => {
    socket = ws;
    ws.send(JSON.stringify({
      lecture: lecture.id, index: 0, revealed: [], totals: {}, online: 0, lost: 0, ran: {}, asked: [], muted: [], pace: [0, 0, 0], ...view,
    }));
  });
  return { close: reason => socket.close({ code: 4404, reason }) };
}

export function lectureReadingTests() {
  test.describe('reading alone', () => {
    test.beforeEach(({ page }) => page.goto('./?lecture=' + lecture.id));

    test('a question can be tried again without losing the answer or the code', async ({ page }) => {
      await expect(page.locator('#player').getByRole('heading', { name: lecture.title })).toHaveCount(1);
      await jump(page, program);
      await page.locator('[data-editor] .cm-content').click();
      await page.keyboard.press('ControlOrMeta+a');
      await page.keyboard.insertText('print("mine")');

      await jump(page, graded);
      await expect(button(page, 'Try again')).toBeHidden();
      await options(page).nth(wrong).click();
      await expect(page.locator('[data-block] h2')).toBeFocused();
      await expect(steps(page).locator('option').nth(graded)).toContainText('answered');

      await button(page, 'Try again').click();
      await expect(options(page).first()).toBeFocused();
      await expect(page.locator('[data-why]')).toHaveCount(0);
      expect((await stored(page)).answers[graded]).toBe(wrong);
      await page.reload();
      await expect(options(page).nth(wrong)).toHaveAttribute('aria-pressed', 'true');

      await button(page, 'Try again').click();
      await options(page).nth(right).click();
      await expect(page.locator('[data-verdict]')).toHaveText('Correct.');
      expect((await stored(page)).answers[graded]).toBe(right);

      await jump(page, survey);
      await options(page).first().click();
      await expect(button(page, 'Change answer')).toBeVisible();
      await jump(page, program);
      await expect(page.locator('[data-editor] .cm-content')).toHaveText('print("mine")');
    });

    test('the last step leads on, and jumping to it does not finish the lecture', async ({ page }) => {
      const end = page.getByRole('region', { name: 'End of lecture' });
      await expect(end).toBeHidden();
      await jump(page, last);
      await expect(button(page, 'Next')).toBeHidden();
      await expect(end).toContainText('Questions still to answer: ' + questions.length + '.');
      await expect(page.locator('#player').getByRole('link', { name: 'All lectures' })).toHaveCount(1);
      expect((await stored(page)).done).toBe(false);

      // The end leads to each question that was passed over.
      for (const index of questions) {
        await jump(page, last);
        await button(end, 'Go to first unanswered question').click();
        await position(page, index);
        await expect(page.locator('[data-block] h2')).toBeFocused();
        await options(page).first().click();
      }
      await jump(page, last - 1);
      await button(page, 'Next').press('Enter');
      await position(page, last);
      await expect(page.locator('[data-block] h2')).toBeFocused();
      await expect(end).toContainText('You have finished this lecture.');
      await expect(button(end, 'Go to first unanswered question')).toBeHidden();
      expect((await stored(page)).done).toBe(true);
      await expect(end.getByRole('link', { name: 'All lectures' })).toHaveAttribute('href', './');
      await end.getByRole('link', { name: 'Next lecture: ' + following.title }).click();
      await expect(page.locator('#player').getByRole('heading', { level: 1 })).toHaveText(following.title);
    });

    test('arrow keys turn pages but stay with editors, the step list and dialogs', async ({ page }) => {
      await position(page, 0);
      await page.keyboard.press('ArrowRight');
      await position(page, 1);
      await page.keyboard.press('ArrowLeft');
      await position(page, 0);

      await jump(page, program);
      await page.locator('[data-editor] .cm-content').click();
      await page.keyboard.press('ArrowRight');
      await position(page, program);
      await page.evaluate(() => document.getElementById('aboutBtn').click());
      await expect(page.locator('dialog[open]')).toBeVisible();
      await page.keyboard.press('ArrowRight');
      await position(page, program);
    });

    test('the step list folds away on a phone and the step count keeps to one line', async ({ page }) => {
      await page.setViewportSize({ width: 320, height: 640 });
      await expect(steps(page)).toBeHidden();
      await jump(page, graded);
      await expect(steps(page)).toBeHidden();
      await openSteps(page);
      await expect(steps(page)).toHaveValue(String(graded));
      await expect(steps(page).locator('option')).toHaveCount(last + 1);
      await expect(steps(page).locator('option:checked')).toContainText('Question: ');
      await button(page, 'Next').click();
      await position(page, graded + 1);
      await expect(steps(page)).toBeHidden();
      expect(await page.locator('[data-position]').evaluate(node => node.getClientRects().length)).toBe(1);
      expect(await page.locator('#player').evaluate(node => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1);
    });
  });

  test('a class that closes while the desk runs Python leaves no error behind', async ({ page }) => {
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    const room = await fakeRoom(page, 'ABCDEFGH', { index: program });
    await page.goto('./?host=ABCDEFGH');
    await position(page, program);
    await page.locator('[data-editor] .cm-content').click();
    await page.keyboard.press('ControlOrMeta+a');
    await page.keyboard.insertText('while True:\n    pass');
    await button(page, 'Run').click();
    await expect(button(page, 'Running…')).toBeVisible();
    await room.close('The class has ended.');
    await expect(page.locator('#player')).toContainText('The class has ended.');
    // The stopped program settles only after the desk has gone.
    await expect(page.locator('#status')).toContainText('Cancelled');
    expect(errors).toEqual([]);
  });
}
