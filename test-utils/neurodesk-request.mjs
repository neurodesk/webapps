const DEFAULT_MAX_RETRY_WINDOW_MS = 55_000;
const DEFAULT_MAX_NOT_FOUND_RETRY_WINDOW_MS = 80_000;
const DEFAULT_MAX_CONSECUTIVE_NOT_FOUND_WINDOWS = 2;
const DEFAULT_MAX_RETRIES = 8;
const DEFAULT_INITIAL_DELAY_MS = 4_000;
const DEFAULT_MAX_DELAY_MS = 14_000;
const DEFAULT_BACKOFF_FACTOR = 2;
// Matches ai SDK's getRetryDelayInMs threshold (ms < 60_000), above which
// Retry-After headers are ignored by the outer SDK retry loop.
const AI_SDK_MAX_RETRY_AFTER_MS = 60_000;
const NUMERIC_HEADER_RE = /^\s*\d+(?:\.\d+)?\s*$/;

/** @param {number} status */
export function isRetryableNeurodeskStatus(status) {
  return status === 404 || status === 408 || status === 429 || (status >= 500 && status <= 599 && status !== 501 && status !== 505);
}

/**
 * @param {Headers | undefined} headers
 * @param {() => number} now
 * @returns {number | undefined}
 */
export function parseRetryAfterMs(headers, now = Date.now) {
  if (!headers) return undefined;
  const retryAfterMs = headers.get('retry-after-ms');
  if (retryAfterMs !== null && NUMERIC_HEADER_RE.test(retryAfterMs)) {
    const parsed = Number(retryAfterMs);
    if (Number.isFinite(parsed) && parsed >= 0) return parsed;
  }
  const retryAfter = headers.get('retry-after');
  if (retryAfter !== null) {
    if (NUMERIC_HEADER_RE.test(retryAfter)) {
      const seconds = Number(retryAfter);
      if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
    } else {
      const target = Date.parse(retryAfter);
      if (Number.isFinite(target)) {
        const delta = target - now();
        if (delta >= 0) return delta;
      }
    }
  }
  return undefined;
}

/**
 * @param {number} ms
 * @param {AbortSignal | null | undefined} signal
 * @returns {Promise<void>}
 */
function abortableSleep(ms, signal) {
  if (signal?.aborted) {
    return Promise.reject(signal.reason ?? new DOMException('The operation was aborted.', 'AbortError'));
  }
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new DOMException('The operation was aborted.', 'AbortError'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve(undefined);
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * @param {unknown} error
 * @param {AbortSignal | null | undefined} signal
 */
function isAbortLikeError(error, signal) {
  if (signal?.aborted) return true;
  return Boolean(error && typeof error === 'object' && 'name' in error && error.name === 'AbortError');
}

/**
 * @param {RequestInfo | URL} input
 * @param {RequestInit | undefined} init
 */
function isReplayableRequest(input, init) {
  if (init?.body instanceof ReadableStream) return false;
  if (typeof Request !== 'undefined' && input instanceof Request && input.body !== null) return false;
  return true;
}

/**
 * @param {{ attempt: number, delayMs: number, status?: number, error?: unknown }} info
 */
function defaultOnRetry(info) {
  const reason = info.status !== undefined ? `HTTP ${info.status}` : 'transport error';
  console.warn(`[neurodesk-fetch] retry ${info.attempt} after ${reason}; waiting ${info.delayMs}ms`);
}

/**
 * Wraps fetch to absorb transient 404/408/429/5xx (excluding 501/505) and transport
 * blips from llm.neurodesk.org within a bounded window per AI SDK attempt.
 * Starting the last retry at or before 55s leaves at least ~65s before e2e's
 * 120s stall guard cuts an in-flight completion, while composing with e2e's 5
 * outer SDK retries (~5–6 minutes total outage tolerance on agent.act steps).
 * Because the AI SDK treats HTTP 404 as non-retryable (0 outer retries), 404
 * reloads/restarts use a dedicated 80s inner window (leaving ~40s before the
 * 120s stall guard) with a consecutive-exhausted-window circuit breaker so a
 * genuinely broken endpoint still fails fast across a shard.
 *
 * @param {{
 *   baseFetch?: typeof fetch,
 *   sleep?: (ms: number, signal?: AbortSignal | null) => Promise<void>,
 *   now?: () => number,
 *   random?: () => number,
 *   onRetry?: (info: { attempt: number, delayMs: number, status?: number, error?: unknown }) => void,
 *   maxRetryWindowMs?: number,
 *   maxNotFoundRetryWindowMs?: number,
 *   maxConsecutiveNotFoundWindows?: number,
 *   maxRetries?: number,
 *   initialDelayMs?: number,
 *   maxDelayMs?: number,
 *   backoffFactor?: number,
 * }} [options]
 * @returns {typeof fetch}
 */
export function createNeurodeskFetch(options = {}) {
  const {
    baseFetch = globalThis.fetch,
    sleep = abortableSleep,
    now = Date.now,
    random = Math.random,
    onRetry = defaultOnRetry,
    maxRetryWindowMs = DEFAULT_MAX_RETRY_WINDOW_MS,
    maxNotFoundRetryWindowMs = DEFAULT_MAX_NOT_FOUND_RETRY_WINDOW_MS,
    maxConsecutiveNotFoundWindows = DEFAULT_MAX_CONSECUTIVE_NOT_FOUND_WINDOWS,
    maxRetries = DEFAULT_MAX_RETRIES,
    initialDelayMs = DEFAULT_INITIAL_DELAY_MS,
    maxDelayMs = DEFAULT_MAX_DELAY_MS,
    backoffFactor = DEFAULT_BACKOFF_FACTOR,
  } = options;

  let consecutiveNotFoundWindows = 0;

  /** @type {typeof fetch} */
  return async function neurodeskFetch(input, init) {
    if (!isReplayableRequest(input, init)) {
      return baseFetch(input, init);
    }

    const signal = init?.signal ?? (typeof Request !== 'undefined' && input instanceof Request ? input.signal : undefined);
    const startedAt = now();
    let attempt = 0;

    while (true) {
      let response;
      let networkError;
      try {
        response = await baseFetch(input, init);
      } catch (error) {
        if (isAbortLikeError(error, signal)) throw error;
        networkError = error;
      }

      if (response && response.status !== 404) {
        consecutiveNotFoundWindows = 0;
      }

      if (response && !isRetryableNeurodeskStatus(response.status)) {
        return response;
      }

      if (response?.status === 404 && consecutiveNotFoundWindows >= maxConsecutiveNotFoundWindows) {
        return response;
      }

      if (signal?.aborted) {
        throw signal.reason ?? new DOMException('The operation was aborted.', 'AbortError');
      }

      const elapsed = Math.max(0, now() - startedAt);
      const retryWindowMs = response?.status === 404 ? maxNotFoundRetryWindowMs : maxRetryWindowMs;
      const remaining = retryWindowMs - elapsed;
      const retryAfterMs = response ? parseRetryAfterMs(response.headers, now) : undefined;
      const baseDelay = Math.min(maxDelayMs, initialDelayMs * (backoffFactor ** attempt));
      const minBackoffMs = Math.round(baseDelay * (0.75 + 0.5 * random()));
      const minFinalDelayMs = Math.min(initialDelayMs, baseDelay);
      let delayMs = minBackoffMs;
      let canFitRemaining = true;

      if (retryAfterMs !== undefined) {
        const hintedDelayMs = Math.round(retryAfterMs + random() * 1000);
        delayMs = Math.max(minBackoffMs, hintedDelayMs);
        // The AI SDK ignores Retry-After >= 60s; allow fitting long hints into
        // the remaining inner window so they never collapse outage tolerance.
        // For valid < 60s hints longer than remaining, delegate to the AI SDK.
        canFitRemaining = retryAfterMs >= AI_SDK_MAX_RETRY_AFTER_MS || hintedDelayMs <= remaining;
      }

      if (delayMs > remaining && canFitRemaining && remaining >= minFinalDelayMs) {
        const fitted = Math.round(remaining * (0.85 + 0.15 * random()));
        const floor = retryAfterMs !== undefined && retryAfterMs < AI_SDK_MAX_RETRY_AFTER_MS
          ? Math.max(minFinalDelayMs, Math.round(retryAfterMs))
          : minFinalDelayMs;
        delayMs = Math.min(remaining, Math.max(floor, fitted));
      }

      if (attempt >= maxRetries || delayMs > remaining) {
        if (response?.status === 404) {
          consecutiveNotFoundWindows += 1;
        }
        if (response) return response;
        throw networkError;
      }

      if (response) {
        await response.body?.cancel().catch(() => undefined);
      }
      attempt += 1;
      onRetry({
        attempt,
        delayMs,
        ...(response ? { status: response.status } : { error: networkError }),
      });
      await sleep(delayMs, signal);
    }
  };
}

export const neurodeskFetch = createNeurodeskFetch();

/** @param {Record<string, unknown>} body */
export function neurodeskRequest(body) {
  return {
    ...body,
    max_tokens: 8192,
    messages: Array.isArray(body.messages) ? body.messages.map((message) => {
      if (!message || typeof message !== 'object' || !('content' in message) || !Array.isArray(message.content)) return message;
      return {
        ...message,
        content: message.content.filter((/** @type {unknown} */ part) =>
          !(part && typeof part === 'object' && 'type' in part && part.type === 'image_url')),
      };
    }) : body.messages,
  };
}
