// The lecture pages on the staged course site, where the live room Worker runs.
import { expect, test } from '@playwright/test';
import week from '../src/lectures/week01.js';
import { lectureReadingTests } from './lecture-reading.js';

const lecture = week.lectures.find(entry => entry.id === 'w01a');
const count = lecture.blocks.length;
const questionIndex = lecture.blocks.findIndex(block => block.type === 'question' && block.answer !== null);
const codeIndex = lecture.blocks.findIndex(block => block.type === 'code' && block.stdin === undefined && !block.error && !block.plot);
const question = lecture.blocks[questionIndex];
const program = lecture.blocks[codeIndex];
const wrong = question.answer === 0 ? 1 : 0;
const python = { timeout: 90_000 };

const position = (page, index) => expect(page.locator('[data-position]')).toHaveText('step ' + (index + 1) + ' of ' + count);
const option = (page, i) => page.getByRole('group', { name: 'Answers' }).getByRole('button').nth(i);
const why = page => page.locator('[data-why]');
const stat = (page, name) => page.locator('[data-stat="' + name + '"] .nd-stat-value');
const next = page => page.getByRole('button', { name: 'Next', exact: true });
const previous = page => page.getByRole('button', { name: 'Previous', exact: true });

// Walks to a block with the page's own buttons.
async function walk(page, index) {
  const current = async () => Number((await page.locator('[data-position]').textContent()).match(/step (\d+)/)[1]) - 1;
  for (let at = await current(); at !== index; at += Math.sign(index - at)) {
    await (at < index ? next(page) : previous(page)).click();
    await position(page, at + Math.sign(index - at));
  }
}

async function replaceCode(page, code) {
  await page.locator('[data-editor] .cm-content').click();
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.insertText(code);
  await page.getByRole('button', { name: 'Run', exact: true }).click();
}

async function addLine(page, line) {
  await page.locator('[data-editor] .cm-content').click();
  await page.keyboard.press('Control+End');
  await page.keyboard.press('Enter');
  await page.keyboard.type(line);
}

test('a student reads a lecture, answers, runs code and returns to the same place', async ({ page }) => {
  test.setTimeout(150_000);
  await page.goto('./');
  await expect(page.locator('[data-week="1"]')).toContainText('Not started');
  await page.getByRole('link', { name: lecture.title }).click();
  await position(page, 0);
  await expect(page.locator('#player')).not.toContainText(lecture.blocks[0].notes);

  await walk(page, questionIndex);
  await expect(why(page)).toHaveCount(0);
  await option(page, wrong).click();
  await expect(page.locator('[data-verdict]')).toHaveText('The answer is ' + 'ABCD'[question.answer] + '.');
  await expect(why(page)).toBeVisible();

  await walk(page, codeIndex);
  await page.getByRole('button', { name: 'Run', exact: true }).click();
  await expect(page.locator('[data-output]')).toHaveText(program.output, python);
  await addLine(page, 'print("changed by me")');
  await page.keyboard.press('Shift+Enter');
  await expect(page.locator('[data-output]')).toContainText('changed by me', python);

  await page.reload();
  await position(page, codeIndex);
  await expect(page.locator('[data-editor] .cm-content')).toContainText('changed by me');
  await walk(page, questionIndex);
  await expect(option(page, wrong)).toHaveAttribute('aria-pressed', 'true');
  await page.getByRole('link', { name: 'All lectures' }).click();
  await expect(page.locator('[data-week="1"]')).toContainText('In progress');
});

test('a lecture program behaves like a Python file', async ({ page }) => {
  test.setTimeout(240_000);
  const output = page.locator('[data-output]');
  const error = page.locator('#player [role=alert]');
  const plot = page.getByRole('img', { name: 'Plot drawn by the program' });
  await page.goto('./?lecture=w01a');
  await walk(page, codeIndex);

  await replaceCode(page, 'print("shown")\n2 + 3');
  await expect(output).toHaveText('shown', python);

  await replaceCode(page, 'print("Name?")\nname = input()\nprint("Hello", name)');
  await page.locator('#player').getByLabel(/Python input/).fill('Ada');
  await page.getByRole('button', { name: 'Run', exact: true }).click();
  await expect(output).toHaveText('Name?\nHello Ada', python);

  await replaceCode(page, 'while True:\n    pass');
  await expect(error).toHaveText('Time limit reached. Check that your loop can finish.', python);

  const plotting = 'import matplotlib.pyplot as plt\nplt.plot([1, 2], VALUES)\nplt.show()';
  await replaceCode(page, plotting.replace('VALUES', '[3]'));
  await expect(error).toContainText('ValueError', python);
  await expect(plot).toBeHidden();
  await replaceCode(page, plotting.replace('VALUES', '[3, 4]'));
  await expect(plot).toBeVisible(python);
  await expect(error).toBeHidden();
});

test('the lecturer sees the first pace choice, changes and departures while questions stay private', async ({ browser }) => {
  test.setTimeout(120_000);
  const desk = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  const screen = await browser.newPage();
  const learners = [];
  const counts = desk.locator('#paceTotals strong');
  const join = async () => {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
    learners.push(page);
    await page.goto('./?join=' + await desk.locator('[data-code-text]').textContent());
    await page.locator('#player summary').filter({ hasText: 'Class pace' }).click();
    await expect(page.locator('#paceTotals')).toHaveCount(0);
    return page;
  };
  const choose = (page, label) => page.getByRole('button', { name: label, exact: true }).click();
  try {
    await desk.goto('./?lecturer');
    await desk.locator('tr[data-lecture="w01a"]').getByRole('button', { name: 'Start' }).click();
    await expect(counts).toHaveText(['0', '0', '0']);
    await screen.goto('./?screen=' + await desk.locator('[data-code-text]').textContent());
    await expect(screen.locator('[data-code-text]')).toBeVisible();
    const a = await join();
    await choose(a, 'Slow down');
    await expect(counts).toHaveText(['1', '0', '0']);
    await expect(desk.locator('#paceTotals')).toBeInViewport({ ratio: 1 });
    await expect(next(desk)).toBeInViewport({ ratio: 1 });
    await expect(a.getByText('Sent · Slow down', { exact: true })).toBeVisible();
    await choose(a, 'Following along');
    await expect(counts).toHaveText(['0', '1', '0']);
    await choose(a, 'Following along');
    await expect(counts).toHaveText(['0', '0', '0']);
    const b = await join();
    const c = await join();
    await Promise.all([choose(a, 'Slow down'), choose(b, 'Following along'), choose(c, 'Ready for more')]);
    await expect(counts).toHaveText(['1', '1', '1']);
    await desk.reload();
    await expect(counts).toHaveText(['1', '1', '1']);
    await choose(b, 'Please explain again');
    await expect(stat(desk, 'Explain again')).toHaveText('1');
    await a.getByLabel('Ask a question').fill('Can we revisit conversion?');
    await choose(a, 'Ask');
    await expect(desk.locator('[data-question]')).toContainText('Can we revisit conversion?');
    await desk.getByRole('button', { name: 'Done', exact: true }).focus();
    await b.getByLabel('Ask a question').fill('Could you explain the units?');
    await choose(b, 'Ask');
    await expect(desk.getByText(/1 more waiting/)).toBeVisible();
    await expect(desk.getByRole('button', { name: 'Done', exact: true })).toBeFocused();
    await a.getByLabel('Ask a question').fill('Unsent draft');
    await expect(screen.locator('#paceTotals, [data-stat], [data-question]')).toHaveCount(0);
    await expect(b.getByText('Can we revisit conversion?')).toHaveCount(0);
    await choose(desk, 'Mute sender');
    await expect(a.getByLabel('Ask a question')).toBeDisabled();
    await expect(a.getByText('Questions muted by lecturer', { exact: true })).toBeVisible();
    await expect(desk.locator('[data-question]')).toContainText('Could you explain the units?');
    await choose(desk, 'Done');
    await expect(b.getByLabel('Ask a question')).toBeEnabled();
    await desk.locator('summary').filter({ hasText: 'Muted senders' }).click();
    await choose(desk, 'Unmute sender of question 1');
    await expect(a.getByLabel('Ask a question')).toBeEnabled();
    await expect(a.getByLabel('Ask a question')).toHaveValue('Unsent draft');
    await c.close();
    await expect(counts).toHaveText(['1', '1', '0'], { timeout: 15000 });
    for (const [width, height] of [[390, 844], [844, 390], [320, 640]]) {
      await desk.setViewportSize({ width, height });
      await expect(desk.locator('#paceTotals')).toBeInViewport();
      expect(await desk.locator('#player').evaluate(node => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1);
    }
  } finally {
    if (await desk.getByRole('button', { name: 'End class', exact: true }).isVisible()) {
      await choose(desk, 'End class');
      await choose(desk, 'End for everyone');
      await expect(desk.getByText('The class has ended.', { exact: true }).first()).toBeVisible();
    }
    await Promise.all([desk, screen, ...learners].map(page => page.close()));
  }
});

test('a lecturer runs a class that a student follows from a phone', async ({ browser }) => {
  test.setTimeout(240_000);
  const desktop = await browser.newContext({ viewport: { width: 1366, height: 800 } });
  const phone = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  const desk = await desktop.newPage();
  const student = await phone.newPage();

  await desk.goto('./?lecturer');
  await desk.locator('tr[data-lecture="w01a"]').getByRole('button', { name: 'Start' }).click();
  await expect(desk.locator('[data-code-text]')).toHaveText(/^[A-Z2-9]{8}$/);
  const code = await desk.locator('[data-code-text]').textContent();
  await position(desk, 0);
  await expect(desk.getByRole('complementary', { name: 'Lecturer notes' })).toBeVisible();

  await student.goto('./');
  await student.getByLabel('Class code').fill(code.toLowerCase());
  await student.getByRole('button', { name: 'Join' }).click();
  await position(student, 0);
  await expect(stat(desk, 'Online')).toHaveText('1');
  await expect(next(student)).toBeDisabled();

  await next(desk).click();
  await position(student, 1);
  await option(student, 0).click();
  await expect(student.locator('[data-answer]')).toContainText('Vote received · A');
  await option(student, 1).click();
  await expect(student.locator('[data-answer]')).toContainText('Vote received · B');
  await expect(stat(desk, 'Answered')).toHaveText('1');
  await expect(desk.locator('[data-live-totals] progress').nth(0)).toHaveAttribute('value', '0');
  await expect(desk.locator('[data-live-totals] progress').nth(1)).toHaveAttribute('value', '1');
  await desk.getByRole('button', { name: 'Show results' }).click();
  await expect(option(student, 0)).toBeDisabled();
  await expect(student.locator('[data-totals] progress').nth(1)).toHaveAttribute('value', '1');
  await expect(desk.locator('[data-live-totals]')).toBeHidden();
  // The arrow keys drive the desk too.
  await desk.locator('#player header').click();
  for (let i = 1; i < questionIndex; i++) await desk.keyboard.press('ArrowRight');
  await position(desk, questionIndex);
  await position(student, questionIndex);

  await option(student, wrong).click();
  await expect(stat(desk, 'Answered')).toHaveText('1');
  await expect(desk.locator('[data-live-totals] progress').nth(wrong)).toHaveAttribute('value', '1');
  await expect(option(student, wrong)).toHaveAttribute('aria-pressed', 'true');
  await expect(why(student)).toHaveCount(0);
  await expect(student.locator('[data-totals]')).toHaveCount(0);

  await desk.getByRole('button', { name: 'Show answer' }).click();
  await expect(why(student)).toBeVisible();
  await expect(student.locator('[data-totals] progress').nth(wrong)).toHaveAttribute('value', '1');
  await expect(desk.locator('article [data-totals] progress').nth(wrong)).toHaveAttribute('value', '1');
  await expect(student.locator('#player')).not.toContainText(question.notes);

  const opened = desk.waitForEvent('popup');
  await desk.getByRole('button', { name: 'Open projector view' }).click();
  const projector = await opened;
  await projector.setViewportSize({ width: 1280, height: 720 });
  await expect(projector.locator('[data-code-text]')).toHaveText(code);
  // The whole room reads the bars without anyone scrolling the projector.
  await expect(projector.locator('[data-totals]')).toContainText(question.options[question.answer]);
  await expect(projector.locator('[data-totals]')).toBeInViewport({ ratio: 1 });
  await expect(projector.locator('#player')).not.toContainText(question.notes);

  await student.getByLabel('Ask a question').fill('Why does that happen?');
  await student.getByRole('button', { name: 'Ask', exact: true }).click();
  await expect(desk.locator('[data-question]')).toContainText('Why does that happen?');
  await desk.locator('[data-question]').getByRole('button', { name: 'Done' }).click();
  await expect(desk.locator('[data-question]')).toHaveCount(0);
  await student.getByRole('button', { name: 'Please explain again' }).click();
  await expect(stat(desk, 'Explain again')).toHaveText('1');

  // Looking back keeps the student where they are until they return.
  await previous(student).click();
  await next(desk).click();
  await expect(stat(desk, 'Explain again')).toHaveText('0');
  await position(student, questionIndex - 1);
  await student.getByRole('button', { name: 'Back to the lecturer' }).click();
  await position(student, questionIndex + 1);

  await walk(desk, codeIndex);
  await position(student, codeIndex);
  await student.getByRole('button', { name: 'Run', exact: true }).click();
  await expect(student.locator('[data-output]')).toHaveText(program.output, python);
  await expect(stat(desk, 'Ran the code')).toHaveText('1');

  await expect(projector.locator('[data-code]')).toBeVisible();
  await expect(projector.locator('#player')).not.toContainText(program.notes);
  await addLine(desk, 'print("from the desk")');
  await desk.getByRole('button', { name: 'Run', exact: true }).click();
  await expect(projector.locator('[data-code] .cm-content')).toContainText('from the desk');
  await expect(projector.locator('[data-output]')).toContainText('from the desk', python);

  await desk.getByRole('button', { name: 'End class' }).click();
  await desk.getByRole('button', { name: 'End for everyone' }).click();
  await expect(student.getByRole('status').filter({ hasText: 'The class has ended.' }).first()).toBeVisible();
  await expect(next(student)).toHaveCount(0);
  await expect(desk.locator('#player')).toContainText('The class has ended.');
  await desktop.close();
  await phone.close();
});

lectureReadingTests();
