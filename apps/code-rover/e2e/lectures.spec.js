// The lecture pages on the staged course site, where the live room Worker runs.
import { expect, test } from '@playwright/test';
import week from '../src/lectures/week01.js';

const lecture = week.lectures.find(entry => entry.id === 'w01a');
const count = lecture.blocks.length;
const questionIndex = lecture.blocks.findIndex(block => block.type === 'question' && block.answer !== null);
const codeIndex = lecture.blocks.findIndex(block => block.type === 'code' && block.stdin === undefined && !block.error && !block.plot);
const question = lecture.blocks[questionIndex];
const program = lecture.blocks[codeIndex];
const wrong = question.answer === 0 ? 1 : 0;
const python = { timeout: 90_000 };

const position = (page, index) => expect(page.locator('[data-position]')).toHaveText('block ' + (index + 1) + ' of ' + count);
const option = (page, i) => page.getByRole('group', { name: 'Answers' }).getByRole('button').nth(i);
const why = page => page.locator('[data-why]');
const stat = (page, name) => page.locator('[data-stat="' + name + '"] .nd-stat-value');
const next = page => page.getByRole('button', { name: 'Next', exact: true });
const previous = page => page.getByRole('button', { name: 'Previous', exact: true });

// Walks to a block with the page's own buttons.
async function walk(page, index) {
  const current = async () => Number((await page.locator('[data-position]').textContent()).match(/block (\d+)/)[1]) - 1;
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
