import { expect, test } from '@playwright/test';
import { waitForExampleReady } from './example-ready.mjs';

// The shared drivers also run in plain Node scripts, where test.info() throws.
function runningTest() {
  try {
    return test.info();
  } catch {
    return null;
  }
}

/**
 * Selects an example and waits until the app has loaded it, retrying while its
 * host cannot be reached. The time this takes, up to `timeoutMs`, is added to
 * the running test's own time limit.
 *
 * Call it from a test or `beforeEach`, after any `test.setTimeout()` and one at a
 * time. In `beforeAll`, Playwright reports the test's limit, not the hook's.
 *
 * @param {import('@playwright/test').Page} page
 * @param {string} id
 * @param {{ timeoutMs?: number, retry?: boolean }} [options] `retry: false` is for
 *   tests in which the app itself has to recover from a failure.
 */
export async function selectExample(page, id, { timeoutMs = 300_000, retry = true } = {}) {
  const info = runningTest();
  const limit = info?.timeout;
  const started = Date.now();
  if (limit) info.setTimeout(limit + timeoutMs);
  try {
    await waitForExampleReady(page, id, { selectFirst: true, timeoutMs, retry });
  } finally {
    if (limit) info.setTimeout(limit + Date.now() - started);
  }
}

/**
 * The bytes of the next complete download of `url`. Call it before the load and
 * await it afterwards: a download that breaks off and is retried does not count.
 *
 * @param {import('@playwright/test').Page} page
 * @param {string} url
 */
export function downloadedBytes(page, url) {
  const bytes = page.waitForResponse(async (candidate) => {
    let request = candidate.request();
    while (request.redirectedFrom()) request = request.redirectedFrom();
    return request.url() === url && candidate.ok() && await candidate.finished() === null;
  }).then((response) => response.body());
  // A test that fails before it reads the bytes reports only its own error.
  bytes.catch(() => {});
  return bytes;
}

/**
 * Exercises cancelling an in-flight example download and recovering from an
 * HTTP 404 failure on an already-loaded page, leaving all routes unrouted so
 * the caller can immediately retry with `selectExample`.
 */
export async function verifyExampleCancelAndFailure(page, example, {
  pickerSelector = 'select[data-neurodesk-example]',
  stateSelector = 'nd-example-selector, [data-neurodesk-examples]',
  cancelSelector = '#cancelButton',
  runButtonSelector = '#runButton',
  checkHiddenInlineCancel = false,
  checkRunDisabled = true,
  useGlob = false,
} = {}) {
  const menu = page.locator(pickerSelector);
  const state = page.locator(stateSelector).first();
  const urls = useGlob
    ? [new URL('.', example.files[0].url).href + '*']
    : example.files.map((file) => file.url);
  const held = Promise.withResolvers();
  const intercepted = Promise.withResolvers();
  let fail = false;
  for (const url of urls) {
    await page.route(url, async (route) => {
      if (fail) {
        return route.fulfill({ status: 404, headers: { 'access-control-allow-origin': '*' } });
      }
      intercepted.resolve();
      await held.promise;
      await route.abort().catch(() => {});
    });
  }
  try {
    await menu.selectOption(example.id);
    await intercepted.promise;
    await expect(state).toHaveAttribute('data-example-state', 'loading');
    if (checkHiddenInlineCancel) {
      await expect(state.getByRole('button', { name: 'Cancel example download' })).toBeHidden();
    }
    const cancel = typeof cancelSelector === 'string'
      ? page.locator(cancelSelector)
      : cancelSelector(page);
    await cancel.click({ timeout: 10000 });
    await expect(state).toHaveAttribute('data-example-state', 'cancelled');
    if (checkRunDisabled && runButtonSelector) {
      await expect(page.locator(runButtonSelector)).toBeDisabled();
    }

    fail = true;
    held.resolve();
    await menu.selectOption(example.id);
    await expect(state).toHaveAttribute('data-example-state', 'error');
    if (checkRunDisabled && runButtonSelector) {
      await expect(page.locator(runButtonSelector)).toBeDisabled();
    }
  } finally {
    held.resolve();
    // Drain the held routes before Playwright can resume them on removal.
    await page.unrouteAll({ behavior: 'wait' });
  }
}

/**
 * Registers a Playwright test that verifies cancelling an in-flight example
 * download, handling an HTTP failure, and retrying the same example.
 */
export function exampleRetryTest(example, {
  title = 'a cancelled or failed example can be retried',
  path = './',
  runButtonSelector = '#runButton',
  cancelSelector = '#cancelButton',
  checkHiddenInlineCancel = false,
  checkRunDisabled = true,
  timeoutMs = 150_000,
} = {}) {
  test(title, async ({ page }) => {
    test.setTimeout(timeoutMs);
    await page.goto(path);
    await verifyExampleCancelAndFailure(page, example, {
      cancelSelector,
      runButtonSelector,
      checkHiddenInlineCancel,
      checkRunDisabled,
    });
    await selectExample(page, example.id);
    if (runButtonSelector) {
      await expect(page.locator(runButtonSelector)).toBeEnabled();
    }
  });
}

/**
 * Registers the standard example failure-retry (HTTP 503 + empty body) and
 * cancel-during-read Playwright tests used by imaging apps.
 */
export function exampleFailureAndCancelTests(example, {
  path = '/',
  runButtonSelector = '#runButton',
  fileInfoSelector = '#fileInfo',
  retryBody,
  timeoutMs = 150_000,
  includeFailureLoop = true,
  includeCancelRead = true,
  checkEnabledAfterCancel = true,
} = {}) {
  const exampleUrl = example.files[0].url;
  if (includeFailureLoop) {
    for (const failure of ['download', 'empty image']) {
      test(`a failed ${failure} can retry the same example`, async ({ page }) => {
        test.setTimeout(timeoutMs);
        let attempts = 0;
        await page.context().route(exampleUrl, (route) => {
          attempts += 1;
          if (attempts === 1) {
            return route.fulfill({ status: failure === 'download' ? 503 : 200, body: '' });
          }
          return retryBody !== undefined ? route.fulfill({ body: retryBody }) : route.fallback();
        });
        await page.goto(path);
        const picker = page.getByRole('combobox', { name: 'Input', exact: true });
        await picker.selectOption(example.id);
        await expect(page.locator('[data-neurodesk-examples]')).toHaveAttribute('data-example-state', 'error');
        await expect(page.locator(runButtonSelector)).toBeDisabled();
        await expect(picker).toBeEnabled();
        await selectExample(page, example.id);
        await expect(page.locator(runButtonSelector)).toBeEnabled();
        expect(attempts).toBeGreaterThanOrEqual(2);
      });
    }
  }
  if (includeCancelRead) {
    const fileInfoSelectors = Array.isArray(fileInfoSelector)
      ? fileInfoSelector.filter(Boolean)
      : fileInfoSelector
        ? [fileInfoSelector]
        : [];
    test('cancelling during image reading prevents a late commit and permits retry', async ({ page }) => {
      test.setTimeout(timeoutMs);
      if (retryBody !== undefined) {
        await page.route(exampleUrl, (route) => route.fulfill({ body: retryBody }));
      }
      await page.goto(path);
      await page.evaluate(() => {
        const read = File.prototype.arrayBuffer;
        let held = false;
        File.prototype.arrayBuffer = function () {
          if (held) return read.call(this);
          held = true;
          const file = this;
          return new Promise((resolve, reject) => {
            window.finishExampleRead = () => {
              File.prototype.arrayBuffer = read;
              read.call(file).then(resolve, reject);
            };
          });
        };
      });
      const picker = page.getByRole('combobox', { name: 'Input', exact: true });
      await picker.selectOption(example.id);
      await page.waitForFunction(() => typeof window.finishExampleRead === 'function', null, { timeout: 120_000 });
      const cancelButton = page.getByRole('button', { name: 'Cancel example download', exact: true });
      await expect(cancelButton).toBeVisible();
      await expect(page.locator(runButtonSelector)).toBeDisabled();
      await cancelButton.click();
      await page.evaluate(() => window.finishExampleRead());
      await expect(page.locator('[data-neurodesk-examples]')).toHaveAttribute('data-example-state', 'cancelled');
      for (const selector of fileInfoSelectors) {
        await expect(page.locator(selector)).toBeHidden();
      }
      await expect(page.locator(runButtonSelector)).toBeDisabled();
      await expect(picker).toBeEnabled();
      await selectExample(page, example.id);
      if (checkEnabledAfterCancel) await expect(page.locator(runButtonSelector)).toBeEnabled();
    });
  }
}
