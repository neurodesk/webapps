import { test, expect } from '@playwright/test';
import { createRequire } from 'node:module';

const phone = { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true };
const wait = { timeout: 18000 };

async function checkSelectedContrast(page) {
  await page.addScriptTag({ path: createRequire(import.meta.url).resolve('axe-core/axe.min.js') });
  const button = page.locator('#pollAnswer0');
  const colours = new Set();
  for (const theme of ['dark', 'light']) {
    await page.evaluate(t => document.documentElement.dataset.neurodeskTheme = t, theme);
    for (const hover of [true, false]) {
      if (hover) await button.hover();
      else await page.mouse.move(1, 1);
      await button.evaluate(el => Promise.allSettled(el.getAnimations().map(a => a.finished)));
      const result = await button.evaluate(async el => {
        const { passes, violations, incomplete } = await window.axe.run(el, {
          runOnly: { type: 'rule', values: ['color-contrast'] },
        });
        return {
          colour: getComputedStyle(el).color,
          passed: passes.some(test => test.id === 'color-contrast'),
          details: [...violations, ...incomplete].map(test => test.nodes[0].failureSummary),
        };
      });
      expect(result.passed, [theme, hover, ...result.details].join(' ')).toBe(true);
      colours.add(result.colour);
    }
  }
  expect(colours.size).toBe(2);
}

async function rehearse(browser, baseURL, week, exercise) {
  test.skip(process.env.CODE_ROVER_STAGED !== '1', 'Requires the course Worker');
  test.setTimeout(145000);
  const pages = [], errors = [];
  async function open(options) {
    const tab = await browser.newPage({ ...options, serviceWorkers: 'block' });
    pages.push(tab);
    tab.on('pageerror', e => errors.push(e.message));
    return tab;
  }
  const host = await open(phone);
  const screen = host.frameLocator('iframe[title="Lecture slides"]');
  const next = screen.locator('#slideNext');
  try {
    await host.goto(new URL('?teach=rehearse&week=' + week, baseURL).href);
    await host.check('#presentHere');
    await host.click('#rehearseLecture');
    await expect(next).toBeEnabled(wait);
    const room = (await host.textContent('#classCode')).split(' ')[1];
    async function join(options = phone) {
      const student = await open(options);
      await student.goto(new URL('?room=' + room, baseURL).href);
      await student.check('#lowData');
      await student.click('#joinRoom');
      await expect(student.locator('#arena')).toBeVisible(wait);
      return student;
    }
    await exercise({ host, screen, next, join });
    expect(errors).toEqual([]);
  } finally {
    await host.evaluate(() => document.getElementById('endClass')?.click()).catch(() => {});
    await Promise.all(pages.map(p => p.close()));
  }
}

test('Live feedback · one student changes a vote, asks for help and gets a moderation receipt', async ({ browser, baseURL }) => {
  await rehearse(browser, baseURL, 0, async ({ host, screen, next, join }) => {
    const a = await join();
    const receipt = a.locator('#pollStatus');
    await expect(a.locator('#joinLive')).toHaveText('Class');
    const board = screen.locator('[data-welcome]');
    await next.click();
    await expect(a.locator('#pollAnswer0')).toBeInViewport(wait);
    await expect(a.locator('#classSettings')).not.toHaveAttribute('open', '');
    for (const selector of ['#roundPanel', '#leaderTitle', '#shareIssue', '#followControls'])
      await expect(a.locator(selector)).toBeHidden();
    for (const i of [2, 0, 1]) {
      await a.tap('#pollAnswer' + i);
      await expect(receipt).toContainText('Vote recorded · ' + 'ABC'[i], wait);
      await expect(a.locator('#pollAnswer' + i)).toHaveAttribute('aria-pressed', 'true');
      await expect(a.locator('#currentSlide [aria-pressed="true"]')).toHaveCount(1);
      await expect(a.locator('#pollAnswer' + i)).toContainText('✓');
    }
    await a.reload();
    await expect(a.locator('#pollAnswer1')).toHaveAttribute('aria-pressed', 'true', wait);
    // Force a standalone Worker rejection. The previously confirmed vote survives.
    await a.evaluate(() => {
      const send = WebSocket.prototype.send;
      WebSocket.prototype.send = function(data) {
        const message = typeof data === 'string' && data.startsWith('{') && JSON.parse(data);
        if (message?.type === 'respond') {
          WebSocket.prototype.send = send;
          data = JSON.stringify({ ...message, pick: 99 });
        }
        return send.call(this, data);
      };
    });
    await a.tap('#pollAnswer0');
    await expect(receipt).toContainText('Change not confirmed. Last recorded vote · B', wait);
    await expect(a.locator('#pollAnswer1')).toHaveAttribute('aria-pressed', 'true');
    await a.tap('#pollAnswer0');
    await expect(receipt).toContainText('Vote recorded · A', wait);
    await a.tap('#pollAnswer1');
    await expect(receipt).toContainText('Vote recorded · B', wait);
    await expect(board.locator('progress')).toHaveCount(0);
    await a.click('#confused');
    await expect(a.locator('#confused')).toContainText('Request sent');
    await expect(host.locator('#leaveSlides')).toContainText('Please explain again', wait);
    await expect(screen.locator('body')).not.toContainText('request to explain');
    await host.tap('#leaveSlides');
    await expect(host.locator('#roomFeedback')).toContainText('1 request to explain again');
    await expect(host.locator('#roomFeedback')).toContainText('1 response');
    await host.click('#deskLabel');
    await expect(host.locator('#desk')).not.toHaveAttribute('open', '');
    await a.click('#confused');
    await expect(host.locator('#roomFeedback')).toContainText('0 requests', wait);
    await a.click('#confused');
    await expect(host.locator('#roomFeedback')).toContainText('1 request', wait);
    await host.tap('#joinLive');
    await expect(board).toHaveAttribute('data-welcome', '1', wait);
    await next.click();
    for (const view of [board, a.locator('#currentSlide')]) {
      await expect(view).toContainText('Poll closed · 1 vote', wait);
      await expect(view.locator('progress').nth(1)).toHaveAttribute('value', '1');
      await expect(view.locator('progress').first()).toHaveAttribute('value', '0');
    }
    await expect(board).not.toContainText('Your vote');
    await expect(a.locator('#currentSlide')).toContainText('Your vote');
    await expect(a.locator('#pollAnswer1')).toHaveCount(0);

    const b = await join({});
    await a.click('#wallBox > summary');
    const question = 'How do I check the time units?';
    await a.fill('#wallText', question);
    await a.click('#askQuestion');
    await expect(a.locator('#questionStatus')).toContainText('Sent for review', wait);
    await expect(host.locator('#leaveSlides')).toContainText('Question waiting', wait);
    await expect(screen.locator('body')).not.toContainText(question);
    await expect(b.locator('#questionWall')).toBeEmpty();
    await host.tap('#leaveSlides');
    await host.click('#reviewQueue');
    await expect(host.locator('#privateLesson')).toContainText(question, wait);
    await host.click('#approve-1');
    await expect(a.locator('#questionStatus')).toContainText('Published', wait);
    await expect(b.locator('#questionWall')).toContainText(question, wait);
    await a.fill('#wallText', 'Another private question');
    await a.click('#askQuestion');
    await host.click('#remove-2');
    await expect(a.locator('#questionStatus')).toContainText('Closed by staff', wait);
    await expect(a.locator('#myQuestions')).toHaveRole('status');
    await expect(a.locator('#myQuestions')).toContainText('Question 1 · Published');
    await a.reload();
    await expect(a.locator('#questionStatus')).toContainText('Closed by staff', wait);
    await host.tap('#joinLive');
    await expect(screen.locator('body')).toContainText(question, wait);
    await expect(screen.locator('body')).not.toContainText('Another private question');
    await next.click();
    await Promise.all([a.click('#pollAnswer2'), b.click('#pollAnswer2')]);
    await expect(a.locator('#pollStatus')).toContainText('Vote recorded · C');
    await b.click('#pollAnswer0');
    await expect(b.locator('#pollStatus')).toContainText('Vote recorded · A');
    await checkSelectedContrast(b);
    await next.click();
    await expect(board).toContainText('1 / 2 · 50%', wait);
    await next.click();
    const estimate = a.locator('#roomIntroEstimate');
    await expect(estimate).toBeVisible(wait);
    await expect(estimate).toHaveAccessibleName('My estimate (metres)');
    expect((await estimate.boundingBox()).height).toBeGreaterThanOrEqual(44);
    await estimate.fill('355');
    await expect(estimate).toHaveAccessibleName('My estimate (metres)');
    await expect(estimate).toHaveAccessibleDescription(/Estimate kept in this tab/);
    await expect(b.locator('#roomIntroEstimate')).toHaveValue('');
    await expect(screen.locator('body')).not.toContainText('355');
    await next.click();
    await expect(a.locator('#currentSlide')).toContainText('Your estimate · 355 m', wait);
    await expect(b.locator('#currentSlide')).not.toContainText('355');
    await expect(screen.locator('body')).not.toContainText('355');
  });
});

test('Live feedback · Week 1 closes a numeric check, shows one response and returns to the same slide', async ({ browser, baseURL }) => {
  await rehearse(browser, baseURL, 1, async ({ host, screen, next, join }) => {
    const a = await join();
    for (let frame = 1; frame <= 4; frame++) {
      await next.click();
      await expect(a.locator('#currentSlide [data-lesson]')).toHaveAttribute('data-lesson', '1/0/' + frame, wait);
    }
    await next.click();
    await a.fill('#responseCard0', '16');
    expect((await a.locator('#responseCard0').boundingBox()).height).toBeGreaterThanOrEqual(44);
    await a.click('#answerSlide');
    await expect(a.locator('#responseHint')).toContainText('Response received · 16', wait);
    await a.fill('#responseCard0', '25');
    await a.click('#answerSlide');
    await expect(a.locator('#responseHint')).toContainText('Response received · 25', wait);
    await expect(screen.locator('body')).not.toContainText('1 / 1 correct');
    await next.click();
    await expect(screen.locator('body')).toContainText('1 / 1 correct', wait);
    await expect(a.locator('#currentSlide')).toContainText('Output · 25');
    await expect(a.locator('#answerSlide')).toHaveCount(0);
    await host.click('#leaveSlides');
    await host.reload();
    await expect(host.locator('#roomFeedback')).toContainText('1 response', wait);
    await expect(host.locator('iframe[title="Lecture slides"]')).toHaveCount(0);
    await host.click('#joinLive');
    await expect(screen.locator('body')).toContainText('1 / 1 correct', wait);
    await next.click();
    await expect(screen.locator('[data-demo]')).toBeVisible(wait);
    await expect(a.locator('#roundPanel')).toBeHidden();
    await a.click('[data-view="mission"]');
    await a.click('#joinLive');
    await expect(a.locator('#campaignStage')).toBeVisible();
  });
});
