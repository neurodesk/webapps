import { test } from '@playwright/test';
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
