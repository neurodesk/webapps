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

test('Live feedback · the first pace signal and changes stay visible on the lecturer screen only', async ({ browser, baseURL }) => {
  await rehearse(browser, baseURL, 1, async ({ host, screen, join }) => {
    const meter = host.locator('#paceTotals');
    const pace = async (...values) => {
      await expect(meter.locator('strong')).toHaveText(values.map(String), wait);
      await expect(meter).toBeInViewport();
      expect(await meter.locator('progress').evaluateAll(bars => bars.map(b => b.value))).toEqual(values);
    };
    const signal = async (student, choice) => {
      const button = student.locator('#paceButtons button').nth(choice);
      if (!await button.isVisible()) await student.click('#paceLabel');
      await button.click();
    };
    const a = await join();
    await pace(0, 0, 0);
    await signal(a, 0);
    await pace(1, 0, 0);
    await expect(meter.locator('progress').first()).toHaveAttribute('aria-valuetext', /1 of 1 pace response/);
    await expect(a.locator('#paceLabel')).toContainText('Slow down');
    await expect(screen.locator('#paceTotals')).toHaveCount(0);
    await expect(screen.locator('body')).not.toContainText('Following along');
    await signal(a, 2);
    await pace(0, 0, 1);
    await signal(a, 2);
    await pace(0, 0, 0);
    const [b, c] = await Promise.all([join(), join({})]);
    await Promise.all([signal(a, 0), signal(b, 1), signal(c, 2)]);
    await pace(1, 1, 1);
    await expect(meter.locator('progress').first()).toHaveJSProperty('max', 3);
    await expect(host.locator('.nd-class-feedback-bar').evaluate(el => el.scrollWidth <= el.clientWidth)).resolves.toBe(true);
    for (const student of [a, b, c]) await expect(student.locator('#paceTotals')).toHaveCount(0);
    await host.tap('#leaveSlides');
    await expect(host.locator('#deskLive')).toBeVisible();
    await expect(host.locator('#roundGrid')).toBeHidden();
    await expect(host.locator('#otherActivities')).not.toHaveAttribute('open', '');
    for (const id of ['deskStudents', 'deskReports', 'deskTools', 'deskLive']) {
      await host.click('[aria-controls="' + id + '"]');
      await expect(host.locator('#deskViews button[aria-pressed="true"]')).toHaveAttribute('aria-controls', id);
      await expect(host.locator('#deskViews ~ :visible')).toHaveCount(1);
      await expect(host.locator('#' + id)).toBeVisible();
    }
    await host.click('#deskLabel');
    await expect(host.locator('#deskLive')).toBeHidden();
    await signal(b, 0);
    await pace(2, 0, 1);
    await b.close();
    await pace(1, 0, 1);
    await host.reload();
    await pace(1, 0, 1);
    await host.click('#joinLive');
    await expect(screen.locator('[data-lesson]')).toBeVisible(wait);
    await pace(1, 0, 1);
  });
});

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
    await expect(host.locator('#requestTotal')).toHaveText('1 / 1', wait);
    await expect(host.locator('#requestMeter')).toHaveJSProperty('value', 1);
    await expect(screen.locator('body')).not.toContainText('request to explain');
    await host.tap('#leaveSlides');
    await expect(host.locator('#requestTotal')).toBeInViewport();
    await host.evaluate(() => window.scrollBy(0, 600));
    await expect(host.locator('#hostLiveBar')).not.toBeInViewport();
    await expect(host.locator('#requestTotal')).toBeInViewport();
    await expect(host.locator('#reviewQueue')).toBeInViewport();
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
    await expect(board).toContainText('Poll closed · 1 vote', wait);
    await expect(board.locator('progress').nth(1)).toHaveAttribute('value', '1');
    await expect(board.locator('progress').first()).toHaveAttribute('value', '0');
    await expect(a.locator('#listen')).toContainText('Your vote · B', wait);
    await expect(a.locator('#currentSlide progress')).toHaveCount(0);
    await expect(board).not.toContainText('Your vote');
    await expect(a.locator('#currentSlide')).toContainText('Your vote');
    await expect(a.locator('#pollAnswer1')).toHaveCount(0);

    const b = await join({});
    await a.click('#wallBox > summary');
    const question = 'How do I check the time units?';
    await a.fill('#wallText', question);
    await a.click('#askQuestion');
    await expect(a.locator('#questionStatus')).toContainText('Sent for review', wait);
    await expect(host.locator('#reviewQueue')).toContainText('1 question', wait);
    await expect(host.locator('#questionTray')).toBeHidden();
    await expect(screen.locator('body')).not.toContainText(question);
    await expect(b.locator('#questionWall')).toBeEmpty();
    await host.tap('#reviewQueue');
    await expect(host.locator('#questionTray')).toContainText(question, wait);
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
    await host.tap('#closeQuestions');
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
      await expect(screen.locator('[data-lesson]')).toHaveAttribute('data-lesson', '1/0/' + frame, wait);
      await expect(a.locator('#listen')).toBeVisible();
      await expect(a.locator('#currentSlide [data-lesson]')).toHaveCount(0);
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
    await expect(a.locator('#listen')).toContainText('Your response was counted', wait);
    await expect(a.locator('#currentSlide')).not.toContainText('Output · 25');
    await expect(a.locator('#answerSlide')).toHaveCount(0);
    await host.click('#leaveSlides');
    await host.reload();
    await expect(host.locator('#roomFeedback')).toContainText('1 response', wait);
    await expect(host.locator('iframe[title="Lecture slides"]')).toHaveCount(0);
    await host.click('#joinLive');
    await expect(screen.locator('body')).toContainText('1 / 1 correct', wait);
    await next.click();
    await expect(screen.locator('[data-demo]')).toBeVisible(wait);
    await expect(a.locator('#forkDemo')).toBeVisible(wait);
    await expect(a.locator('#campaignStage [data-demo]')).toBeHidden();
    await a.click('#classSettings > summary');
    await a.check('#readSlides');
    await expect(a.locator('#campaignStage [data-demo]')).toBeVisible();
    await a.uncheck('#readSlides');
    await expect(a.locator('#campaignStage [data-demo]')).toBeHidden();
    await a.click('#classSettings > summary');
    await expect(a.locator('#roundPanel')).toBeHidden();
    await a.click('[data-view="mission"]');
    await a.click('#joinLive');
    await expect(a.locator('#campaignStage')).toBeVisible();
  });
});

test('Live feedback · three students, private popups, room mute and recovery without leaving the lesson', async ({ browser, baseURL }) => {
  await rehearse(browser, baseURL, 0, async ({ host, screen, next, join }) => {
    const [a, b, c] = await Promise.all([join(), join({}), join()]);
    const tray = host.locator('#questionTray');
    const total = host.locator('#requestTotal');
    const meter = host.locator('#requestMeter');
    const audience = screen.locator('body');
    for (const p of [a, b, c]) {
      await expect(p.locator('#listen')).toContainText('Follow the lecturer', wait);
      await expect(p.locator('#currentSlide [data-welcome], #questionTray, #reviewQueue, #requestMeter')).toHaveCount(0);
    }
    await expect(total).toHaveText('0 / 3', wait);
    await b.click('#classSettings > summary');
    await b.click('#focusClass');
    await expect(b.locator('#focusAim')).toContainText('Follow the lecturer');
    await b.check('#readSlides');
    await expect(b.locator('#focusAim')).toContainText('Read along with the lecturer');
    await b.uncheck('#readSlides');
    await expect(b.locator('#focusAim')).toContainText('Follow the lecturer');
    await b.click('#focusClass');
    await b.click('#classSettings > summary');
    await Promise.all([a.click('#confused'), c.click('#confused')]);
    await expect(total).toHaveText('2 / 3', wait);
    await expect(total).toBeInViewport();
    await expect(meter).toHaveJSProperty('max', 3);
    await expect(meter).toHaveJSProperty('value', 2);
    await expect(host.locator('.nd-request-count')).toHaveClass(/is-active/);
    await c.click('#confused');
    await expect(total).toHaveText('1 / 3', wait);
    await expect(screen.locator('#requestTotal, #questionTray, #autoQuestions')).toHaveCount(0);
    await host.tap('#reviewQueue');
    await expect(host.locator('#autoQuestions')).not.toBeChecked();
    await host.check('#autoQuestions');
    await host.click('#closeQuestions');
    await next.click();
    await expect(total).toHaveText('0 / 3', wait);
    await expect(a.locator('#pollAnswer0')).toBeVisible(wait);
    async function ask(p, question) {
      if (!await p.locator('#wallBox').evaluate(el => el.open)) await p.click('#wallBox > summary');
      await p.fill('#wallText', question);
      await p.click('#askQuestion');
      await expect(p.locator('#wallText')).toHaveValue('', wait);
      await expect(p.locator('#questionStatus')).toContainText('Sent for review', wait);
    }
    await ask(a, 'Private first question');
    await expect(tray).toBeInViewport(wait);
    await expect(tray).toContainText('Private first question');
    await ask(a, 'Another from the same student');
    await ask(b, 'A different question');
    await expect(host.locator('#reviewQueue')).toContainText('3 questions', wait);
    await expect(host.locator('#wallBox')).toBeHidden();
    await expect(audience).not.toContainText('Private first question');
    await expect(b.locator('body')).not.toContainText('Private first question');
    await expect(next).toBeVisible();
    await host.click('#mute-1');
    await expect(a.locator('#questionStatus')).toContainText('muted in this room', wait);
    await expect(host.locator('#unmute-1')).toBeEnabled(wait);
    await expect(tray).not.toContainText('Private first question');
    await expect(tray).not.toContainText('Another from the same student');
    await expect(tray).toContainText('A different question');
    await expect(b.locator('#askQuestion')).toBeEnabled();
    await expect(host.locator('#reviewQueue')).toContainText('1 question');
    await a.reload();
    await expect(a.locator('#askQuestion')).toBeDisabled(wait);
    await a.click('#pollAnswer0');
    await expect(a.locator('#pollStatus')).toContainText('Vote recorded · A', wait);
    await a.click('#confused');
    await expect(total).toHaveText('1 / 3', wait);
    await host.reload();
    await expect(next).toBeEnabled(wait);
    await expect(tray).toBeHidden();
    await host.click('#reviewQueue');
    await host.click('#unmute-1');
    await expect(a.locator('#askQuestion')).toBeEnabled(wait);
    await ask(a, 'New after unmute');
    await expect(tray).toContainText('New after unmute', wait);
    await host.click('#approve-3');
    await expect(audience).toContainText('A different question', wait);
    await expect(c.locator('#questionWall')).toContainText('A different question', wait);
    await expect(audience).not.toContainText('New after unmute');
    await expect(audience).not.toContainText('Mute sender');
    await host.click('#remove-4');
    await expect(a.locator('#questionStatus')).toContainText('Closed by staff', wait);
    await host.click('#closeQuestions');
    await next.click();
    await expect(audience).toContainText('Poll closed · 1 vote', wait);
    await expect(a.locator('#listen')).toContainText('Your vote · A', wait);
  });
});

test('Live feedback · a separate projector ready before the room opens keeps questions private through a pause', async ({
  page: host, browser,
}) => {
  test.skip(process.env.CODE_ROVER_STAGED !== '1', 'Requires the course Worker');
  test.setTimeout(80000);
  const student = await browser.newPage({ serviceWorkers: 'block' });
  await host.addInitScript(() => {
    window.BroadcastChannel = class extends BroadcastChannel {
      constructor(name) {
        super(name);
        this.addEventListener('message', e => {
          if (e.data === 'ready') window.displayConnected = true;
        });
      }
    };
  });
  await host.route('**/api/class', async route => {
    await host.waitForFunction(() => window.displayConnected);
    await route.continue();
  });
  await host.goto('./?teach=rehearse&week=1');
  await host.uncheck('#presentHere');
  const [screen] = await Promise.all([host.context().waitForEvent('page'), host.click('#rehearseLecture')]);
  try {
    await expect(screen.locator('[data-lesson]')).toBeVisible(wait);
    await expect(host.locator('#autoQuestions')).toBeChecked();
    const room = (await host.textContent('#classCode')).split(' ')[1];
    await student.goto(new URL('?room=' + room, host.url()).href);
    await student.check('#lowData');
    await student.click('#joinRoom');
    await student.click('#paceLabel');
    await student.locator('#paceButtons button').nth(1).click();
    await expect(host.locator('#paceTotals strong')).toHaveText(['0', '1', '0'], wait);
    await expect(screen.locator('body')).not.toContainText('Following along');
    await student.click('#wallBox > summary');
    await student.fill('#wallText', 'Keep this off the projector');
    await student.click('#askQuestion');
    await expect(host.locator('#questionTray')).toBeInViewport(wait);
    await expect(screen.locator('body')).not.toContainText('Keep this off the projector');
    await host.click('#closeQuestions');
    await host.click('#pauseLive');
    await expect(host.locator('#pauseLive')).toHaveText('Resume class', wait);
    await host.click('#reviewQueue');
    for (const button of ['approve-1', 'remove-1', 'mute-1'])
      await expect(host.locator('#' + button)).toBeDisabled();
    await host.click('#closeQuestions');
    await host.click('#pauseLive');
    await expect(host.locator('#pauseLive')).toHaveText('Pause class', wait);
    await host.click('#reviewQueue');
    await expect(host.locator('#mute-1')).toBeEnabled(wait);
    await host.click('#remove-1');
    await expect(student.locator('#questionStatus')).toContainText('Closed by staff', wait);
    await expect(screen.locator('body')).not.toContainText('Keep this off the projector');
  } finally {
    await host.evaluate(() => document.getElementById('endClass')?.click()).catch(() => {});
    await student.close();
    await screen.close();
  }
});
