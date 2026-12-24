// Browsers give page code only these words for a failed connection, never the cause.
const NETWORK_ERROR_RE = /^(?:Failed to fetch|Load failed|NetworkError\b|network error\b)/i;
const TRANSIENT_DOWNLOAD_ERROR_RE = /^(?:The download of .+ stalled \(|Could not download .+ \(HTTP (?:429|502|503|504)\))/i;

/** @param {string} message */
export function isTransientExampleError(message) {
  const text = String(message ?? '').trim();
  return NETWORK_ERROR_RE.test(text) || TRANSIENT_DOWNLOAD_ERROR_RE.test(text);
}

/**
 * @param {number} ms
 * @returns {Promise<void>}
 */
function defaultSleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * Reads the current `nd-example-selector` state and status message atomically
 * from either a Playwright `Page` or an `@e2e-dev/web` `Browser`.
 *
 * @param {{ evaluate: (fn: () => { state: string, message: string }) => Promise<{ state: string, message: string }> }} browser
 */
export function readExampleState(browser) {
  return browser.evaluate(() => {
    const host = document.querySelector('[data-neurodesk-examples]');
    const inlineStatus = host?.querySelector('[role="status"]')?.textContent?.trim() ?? '';
    const footer = document.querySelector('footer#status');
    const footerStatus = footer?.querySelector('[role="status"], #statusText')?.textContent?.trim()
      ?? document.querySelector('#statusText')?.textContent?.trim()
      ?? footer?.textContent?.trim()
      ?? '';
    return {
      state: host?.getAttribute('data-example-state') ?? '',
      message: inlineStatus || footerStatus,
    };
  });
}

/** @typedef {{ url: () => string, failure: () => { errorText: string } | null }} FailedRequest */

/**
 * Waits for a pinned example download to finish, retrying recognized transient
 * host/network errors (stalls, `Failed to fetch`, `network error`, `Load failed`,
 * `NetworkError`, `429`/`502`/`503`/`504`) with exponential backoff until a
 * single deadline. A CI runner has lost Hugging Face for over three minutes
 * while others reached it.
 *
 * Permanent failures (cancelled, HTTP 404, checksum mismatch, import errors)
 * throw immediately. When `selectFirst` is false (agent-initiated selection),
 * the helper never selects an idle selector; if `expectedLabel` is supplied and
 * a `Loading <other>…` status was observed for a different label, it also refuses
 * to retry so a wrong agent selection is not masked (note that if a wrong pick
 * had already failed before the first poll, no loading label can be observed).
 *
 * `Failed to fetch` hides its cause from page code. With a Playwright `Page`,
 * retry warnings and errors also list the requests the page lost during that
 * attempt, for example `failed requests: net::ERR_NAME_NOT_RESOLVED huggingface.co`.
 * The list can include requests that do not belong to the example.
 *
 * @param {{
 *   evaluate: (fn: () => { state: string, message: string }) => Promise<{ state: string, message: string }>,
 *   locator: (selector: string) => { selectOption: (value: { value: string }, options?: { timeout?: number }) => Promise<unknown> },
 *   on?: (event: 'requestfailed', listener: (request: FailedRequest) => void) => unknown,
 *   off?: (event: 'requestfailed', listener: (request: FailedRequest) => void) => unknown,
 * }} browser
 * @param {string} exampleId
 * @param {{
 *   selectFirst?: boolean,
 *   expectedLabel?: string,
 *   timeoutMs?: number,
 *   retry?: boolean,
 *   baseDelayMs?: number,
 *   maxDelayMs?: number,
 *   pollIntervalMs?: number,
 *   now?: () => number,
 *   sleep?: (ms: number) => Promise<void>,
 * }} [options]
 */
export async function waitForExampleReady(browser, exampleId, options = {}) {
  /** @type {Set<string>} */
  const networkErrors = new Set();
  /** @param {FailedRequest} request */
  const record = request => {
    const errorText = request.failure()?.errorText;
    // One failed file aborts the example's other downloads, so an abort is never the cause.
    if (errorText !== 'net::ERR_ABORTED') networkErrors.add(`${errorText} ${new URL(request.url()).host}`);
  };
  browser.on?.('requestfailed', record);
  try {
    await loadWithRetries(browser, exampleId, options, networkErrors);
  } finally {
    browser.off?.('requestfailed', record);
  }
}

/**
 * @param {Parameters<typeof waitForExampleReady>[0]} browser
 * @param {string} exampleId
 * @param {NonNullable<Parameters<typeof waitForExampleReady>[2]>} options
 * @param {Set<string>} networkErrors
 */
async function loadWithRetries(browser, exampleId, options, networkErrors) {
  const {
    selectFirst = false,
    expectedLabel,
    timeoutMs = 300_000,
    retry = true,
    baseDelayMs = 2_000,
    maxDelayMs = 30_000,
    pollIntervalMs = 250,
    now = Date.now,
    sleep = defaultSleep,
  } = options;

  const deadline = now() + timeoutMs;
  const selectWithDeadline = async () => {
    const remaining = deadline - now();
    if (remaining <= 0) {
      throw new Error(`Timed out before selecting example ${exampleId}`);
    }
    await browser.locator('select[data-neurodesk-example]').selectOption({ value: exampleId }, { timeout: remaining });
  };

  if (selectFirst) {
    await selectWithDeadline();
  }

  let lastError = '';
  for (let attempt = 0; ; attempt += 1) {
    let settled = { state: '', message: '' };
    let observedLoading = '';
    while (true) {
      settled = await readExampleState(browser);
      if (settled.state === 'loading' && settled.message.startsWith('Loading ')) {
        observedLoading = settled.message;
      }
      if (settled.state === 'ready' || settled.state === 'error' || settled.state === 'cancelled') {
        break;
      }
      const remaining = deadline - now();
      if (remaining <= 0) {
        const previous = lastError ? `, previous error: ${lastError}` : '';
        throw new Error(
          `Timed out waiting for example ${exampleId} to load (state: ${settled.state || 'unknown'}${settled.message ? `, status: ${settled.message}` : ''}${previous})`,
        );
      }
      await sleep(Math.min(pollIntervalMs, remaining));
    }

    if (settled.state === 'ready') return;
    if (networkErrors.size && NETWORK_ERROR_RE.test(settled.message)) settled.message += ` (failed requests: ${[...networkErrors].join(', ')})`;
    if (settled.state === 'cancelled') {
      throw new Error(`Example ${exampleId} loading was cancelled: ${settled.message || settled.state}`);
    }
    if (
      !selectFirst
      && attempt === 0
      && expectedLabel
      && observedLoading.startsWith('Loading ')
      && !observedLoading.startsWith(`Loading ${expectedLabel}`)
    ) {
      throw new Error(`Example ${exampleId} failed after loading a different case (${observedLoading}): ${settled.message || settled.state}`);
    }
    if (!retry || !isTransientExampleError(settled.message)) {
      throw new Error(`Example ${exampleId} failed to load: ${settled.message || settled.state}`);
    }

    lastError = settled.message || settled.state;
    const delay = Math.min(baseDelayMs * (2 ** attempt), maxDelayMs);
    const remaining = deadline - now();
    if (remaining <= 0 || delay >= remaining) {
      throw new Error(`Example ${exampleId} failed to load before deadline: ${lastError}`);
    }
    console.warn(`Retrying example ${exampleId} in ${delay / 1000} s: ${lastError}`);
    await sleep(delay);
    networkErrors.clear();
    await selectWithDeadline();
  }
}
