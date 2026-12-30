import { expect } from '@playwright/test';

const APP_BAR_NARROW_MAX_WIDTH = 1240;

function timeoutOption(timeout) {
  const value = typeof timeout === 'function' ? timeout() : timeout;
  return value === undefined ? undefined : { timeout: value };
}

async function isNarrowViewport(page, width) {
  if (typeof width === 'number') return width <= APP_BAR_NARROW_MAX_WIDTH;
  const size = page.viewportSize();
  if (size) return size.width <= APP_BAR_NARROW_MAX_WIDTH;
  return page.evaluate(max => window.matchMedia(`(max-width: ${max}px)`).matches, APP_BAR_NARROW_MAX_WIDTH);
}

/**
 * Wait until the shell app bar matches the viewport's layout (Menu disclosure
 * present and visible up to 1240 px, absent above).
 */
export async function waitForAppBarLayout(page, { width, timeout } = {}) {
  const bar = page.locator('.nd-app-bar:visible').first();
  const menu = bar.locator('.nd-app-bar__disclosure');
  await expect(bar).toBeVisible(timeoutOption(timeout));
  const narrow = await isNarrowViewport(page, width);
  if (narrow) await expect(menu).toBeVisible(timeoutOption(timeout));
  else await expect(menu).toHaveCount(0, timeoutOption(timeout));
  return { bar, menu, narrow };
}

/**
 * Wait for the app bar layout that belongs to the current viewport, then open
 * the Menu popover when narrow so bar actions are reachable.
 */
export async function openAppBarMenuIfNarrow(page, options = {}) {
  const { bar, menu, narrow } = await waitForAppBarLayout(page, options);
  if (narrow && await menu.getAttribute('aria-expanded', timeoutOption(options.timeout)) !== 'true') {
    await menu.click(timeoutOption(options.timeout));
  }
  return bar;
}
