import { readSlides } from './course-navigation.js';
import { test, expect } from '@playwright/test';
import { lessons } from '../src/illustrated-lessons.js';

async function swipe(target, dx, dy = 0, fingers = 1) {
  await target.evaluate((el, [x, y, count]) => {
    const touch = (i, end) => new Touch({
      identifier: i, target: el, clientX: 170 + (end ? x : 0), clientY: 200 + (end ? y : 0),
    });
    const touches = Array.from({ length: count }, (_, i) => touch(i, false));
    el.dispatchEvent(new TouchEvent('touchstart', { bubbles: true, touches }));
    el.dispatchEvent(new TouchEvent('touchend', { bubbles: true, changedTouches: [touch(0, true)] }));
  }, [dx, dy, fingers]);
}

test('Lecture 0 · swiping from the bottom of a phone exercise restores the navigation', async ({ browser }) => {
  const page = await browser.newPage({ viewport: { width: 375, height: 667 }, isMobile: true, hasTouch: true, serviceWorkers: 'block' });
  try {
    await page.goto('./?today=welcome');
    const next = page.locator('#welcomeNext');
    for (let i = 0; i < 6; i++) await next.tap();
    const card = page.locator('#launchPanel [data-welcome]');
    await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
    await swipe(card, -110);
    await expect(card).toHaveAttribute('data-welcome', '7');
    await expect(next).toBeInViewport({ ratio: 1 });
    await expect(card.locator('strong').first()).toBeInViewport({ ratio: 1 });
  } finally {
    await page.close();
  }
});

test('Presenter · keyboard and swipes preview frames without creating a class', async ({ page }) => {
  const classes = [];
  page.on('request', r => { if (r.url().endsWith('/api/class')) classes.push(r.method()); });
  await page.goto('./?teach=present&week=1');
  await page.click('#lecturePreview > summary');
  await page.click('#teachStep0');
  await page.keyboard.press('ArrowRight');
  await expect(page.locator('#teachPreview [data-lesson="1/0/1"]')).toBeVisible();
  await page.keyboard.press('ArrowLeft');
  const example = page.locator('#teachPreview [data-lesson]');
  await expect(example).toHaveAttribute('data-lesson', '1/0/0');
  await swipe(example, -110);
  await expect(example).toHaveAttribute('data-lesson', '1/0/1');
  await swipe(example, 110);
  await expect(example).toHaveAttribute('data-lesson', '1/0/0');
  await page.click('#teachStep1');
  await page.keyboard.press('ArrowRight');
  await expect(page.locator('#teachStep2')).toHaveAttribute('aria-pressed', 'true');
  await page.keyboard.press('ArrowLeft');
  await expect(page.locator('#teachStep1')).toHaveAttribute('aria-pressed', 'true');
  expect(classes).toEqual([]);
});

test('Presenter · a phone teaches the complete weekly sequence without a second tab', async ({ browser }) => {
  test.skip(process.env.CODE_ROVER_STAGED !== '1', 'Requires the course Worker');
  test.setTimeout(85000);
  const host = await browser.newPage({
    viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, serviceWorkers: 'block',
  });
  const student = await browser.newPage({ serviceWorkers: 'block' });
  const errors = [];
  host.on('pageerror', error => errors.push(error.message));
  const screen = host.frameLocator('iframe[title="Lecture slides"]');
  const next = screen.locator('#slideNext');
  const previous = screen.locator('#slidePrevious');
  const card = screen.locator('[data-lesson]');
  const learner = student.locator('#currentSlide [data-lesson]');
  const at = async frame => {
    await expect(card).toHaveAttribute('data-lesson', frame);
    await expect(learner).toHaveAttribute('data-lesson', frame);
    await expect(next).toBeEnabled();
  };
  try {
    await host.goto('./?teach=rehearse&week=8');
    await expect(host.locator('#presentHere')).toBeChecked();
    await host.click('#rehearseLecture');
    await expect(next).toBeEnabled({ timeout: 16000 });
    expect(host.context().pages()).toHaveLength(1);
    await expect(previous).toBeDisabled();
    await expect(host.locator('#desk')).toBeHidden();
    await expect(screen.locator('#desk, #planner, #sessionTools, #privateLesson')).toHaveCount(0);
    await expect(screen.locator('body')).not.toContainText(lessons[7][0].cue);
    expect(await card.evaluate(() => location.hash)).toBe('');
    for (const button of [previous, next]) {
      const size = await button.boundingBox();
      expect(size.height).toBeGreaterThanOrEqual(44);
      expect(size.x + size.width).toBeLessThanOrEqual(390);
    }
    const room = (await host.textContent('#classCode')).split(' ')[1];
    await student.goto(new URL('?room=' + room, host.url()).href);
    await student.check('#lowData');
    await student.click('#joinRoom');
    await readSlides(student);
    await at('8/0/0');
    await expect(student.locator('#slideNext, #classFigureNext, #showSlides')).toHaveCount(0);
    await swipe(learner, -100);
    await student.keyboard.press('ArrowRight');
    await swipe(card, -95, 120);
    await swipe(card, -95, 0, 2);
    await swipe(card, -20);
    await screen.locator('#displaySettings').click();
    await expect(screen.locator('#fullScreen')).toHaveText('Full screen');
    await screen.locator('#fullScreen').click();
    await expect(screen.locator('#fullScreen')).toHaveText('Exit full screen');
    await expect(host.locator('.nd-presentation-layer:fullscreen #requestTotal')).toBeInViewport();
    await screen.locator('#fullScreen').click();
    await expect(screen.locator('#fullScreen')).toHaveText('Full screen');
    await expect(screen.locator('#cinema, #displaySize')).toHaveCount(0);
    await screen.locator('#bigStage').click();
    await expect(screen.locator('#bigStage')).toHaveText('Show QR code');
    await expect(screen.locator('#joinPanel')).toBeHidden();
    await expect.poll(() => screen.locator('body').evaluate(() => !!document.fullscreenElement)).toBe(false);
    await screen.locator('#bigStage').click();
    await expect(screen.locator('#joinPanel')).toBeVisible();
    await screen.locator('#displaySettings').press('ArrowRight');
    await screen.locator('#displaySettings').click();
    await card.dispatchEvent('keydown', { key: 'ArrowRight', repeat: true });
    await card.dispatchEvent('keydown', { key: 'ArrowRight', ctrlKey: true });
    await next.evaluate(button => { button.click(); button.click(); });
    await at('8/0/1');
    await expect(card).not.toContainText('[8, 5, 9]');
    await swipe(card, 110);
    await at('8/0/0');
    await swipe(card, -110);
    await at('8/0/1');
    // A browser may omit the compatibility click on the first tap after a swipe.
    const consumed = await previous.evaluate(button => {
      const rect = button.getBoundingClientRect();
      const tap = new Touch({ identifier: 2, target: button,
        clientX: rect.x + rect.width / 2, clientY: rect.y + rect.height / 2 });
      button.firstChild.dispatchEvent(new TouchEvent('touchstart', { bubbles: true, touches: [tap] }));
      return !button.dispatchEvent(new TouchEvent('touchend', {
        bubbles: true, cancelable: true, changedTouches: [tap],
      }));
    });
    expect(consumed).toBe(true);
    await at('8/0/0');
    await next.tap();
    await at('8/0/1');
    await next.press('ArrowRight');
    await at('8/0/2');
    await expect(card).toContainText('[8, 5, 9]');
    await previous.click();
    await at('8/0/1');
    await host.reload();
    await at('8/0/1');
    await expect(host.locator('#desk')).toBeHidden();
    for (const i of [2, 3, 4]) {
      await next.click();
      await at('8/0/' + i);
    }
    await expect(next).toHaveText('Next activity →');
    await next.click();
    await expect(student.locator('#responseCard0')).toBeVisible();
    await expect(next).toHaveText('Close check →');
    await expect(previous).toBeDisabled();
    await next.click();
    await expect(screen.locator('body')).toContainText('No responses received');
    await expect(next).toHaveText('Next activity →');
    await next.click();
    await expect(screen.locator('[data-demo]')).toBeVisible();
    await expect(next).toHaveText('End demo →');
    await next.click();
    await expect(next).toHaveText('Next activity →');
    await next.click();
    await at('8/1/-1');
    for (let i = 0; i <= 4; i++) {
      await next.click();
      await at('8/1/' + i);
    }
    await next.click();
    await expect(screen.locator('body')).toContainText('Exit ticket');
    await expect(next).toHaveText('Close check →');
    await next.click();
    await expect(screen.locator('body')).toContainText('Check closed');
    await expect(next).toBeDisabled();
    await expect(next).toHaveText('Last activity');
    await host.click('#leaveSlides');
    await expect(host.locator('#desk')).toBeVisible();
    await expect(host.locator('#showSlides')).toBeFocused();
    await host.click('#showSlides');
    await expect(screen.locator('body')).toContainText('Exit ticket');
    await host.evaluate(() => document.getElementById('endClass').click());
    await expect(host.getByText('Presentation stopped.', { exact: true })).toBeVisible();
    await expect(host.locator('#classForms')).toBeHidden();
    await host.click('#leaveSlides');
    await expect(host.locator('#classForms')).toBeVisible();
    expect(errors).toEqual([]);
  } finally {
    await host.evaluate(() => document.getElementById('endClass')?.click()).catch(() => {});
    await student.close();
    await host.close();
  }
});

test('Presenter · a paired window follows the host, pause and stop, without a classroom socket', async ({ page }) => {
  test.skip(process.env.CODE_ROVER_STAGED !== '1', 'Requires the course Worker');
  test.setTimeout(45000);
  await page.goto('./?teach=present&week=1');
  await page.uncheck('#presentHere');
  const [screen] = await Promise.all([page.context().waitForEvent('page'), page.click('#presentFifty')]);
  const sockets = [];
  screen.on('websocket', ws => sockets.push(ws.url()));
  const next = screen.locator('#slideNext');
  const visible = screen.locator('[data-lesson]');
  const host = page.locator('#currentSlide [data-lesson]');
  try {
    await expect(next).toBeVisible({ timeout: 16000 });
    await expect(next).toBeEnabled({ timeout: 16000 });
    expect(new URL(screen.url()).hash).toBe('');
    await screen.click('#displaySettings');
    await expect(screen.locator('details:has(#displaySettings) button')).toHaveText(['Full screen', 'Hide QR code']);
    await screen.getByRole('button', { name: 'Full screen', exact: true }).click();
    await expect(screen.locator('#fullScreen')).toHaveText('Exit full screen');
    await expect(screen.locator('#joinPanel')).toBeVisible();
    await screen.click('#bigStage');
    await expect(screen.locator('#joinPanel')).toBeHidden();
    await next.click();
    await expect(visible).toHaveAttribute('data-lesson', '1/0/1');
    await expect(screen.locator('#fullScreen')).toHaveText('Exit full screen');
    await screen.click('#fullScreen');
    await expect(screen.locator('#fullScreen')).toHaveText('Full screen');
    await expect(screen.locator('#joinPanel')).toBeHidden();
    await screen.getByRole('button', { name: 'Show QR code' }).click();
    await expect(screen.locator('#joinPanel')).toBeVisible();
    await screen.click('#displaySettings');
    await screen.click('#slidePrevious');
    await expect(visible).toHaveAttribute('data-lesson', '1/0/0');
    await screen.keyboard.press('ArrowRight');
    await expect(host).toHaveAttribute('data-lesson', '1/0/1');
    await expect(visible).toHaveAttribute('data-lesson', '1/0/1');
    await screen.keyboard.press('ArrowLeft');
    await expect(host).toHaveAttribute('data-lesson', '1/0/0');
    await page.press('#classFigureNext', 'ArrowRight');
    await expect(visible).toHaveAttribute('data-lesson', '1/0/1');
    await page.click('#pauseLive');
    await expect(next).toBeHidden();
    await screen.keyboard.press('ArrowRight');
    await page.click('#pauseLive');
    await expect(visible).toHaveAttribute('data-lesson', '1/0/1');
    await expect(next).toBeEnabled();
    await next.click();
    await expect(host).toHaveAttribute('data-lesson', '1/0/2');
    await page.click('#pauseLive');
    await expect(next).toBeHidden();
    await screen.close();
    await expect(page.locator('#closeDisplay')).toBeHidden();
    const [replacement] = await Promise.all([page.context().waitForEvent('page'), page.click('#openDisplay')]);
    replacement.on('websocket', ws => sockets.push(ws.url()));
    await expect(page.locator('#displayStatus')).toHaveText('Projector connected');
    const resume = replacement.locator('#slideNext');
    await expect(resume).toBeHidden();
    await replacement.keyboard.press('ArrowRight');
    await page.click('#pauseLive');
    await expect(replacement.locator('[data-lesson]')).toHaveAttribute('data-lesson', '1/0/2');
    await resume.click();
    await expect(host).toHaveAttribute('data-lesson', '1/0/3');
    await page.click('#closeDisplay');
    await expect(resume).toBeHidden();
    await replacement.keyboard.press('ArrowRight');
    await expect(host).toHaveAttribute('data-lesson', '1/0/3');
    expect(sockets).toEqual([]);
  } finally {
    await page.evaluate(() => document.getElementById('endClass')?.click()).catch(() => {});
    if (!screen.isClosed()) await screen.close();
  }
});
