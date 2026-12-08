const DEFAULT_MAX_RETRY_WINDOW_MS = 55_000;
const DEFAULT_MAX_RETRIES = 6;
const DEFAULT_INITIAL_DELAY_MS = 4_000;
const DEFAULT_MAX_DELAY_MS = 16_000;
const DEFAULT_BACKOFF_FACTOR = 2;

/** @param {number} status */
export function isRetryableNeurodeskStatus(status) {
  return status === 408 || status === 429 || (status >= 500 && status <= 599);
}

/**
 * @param {Headers | undefined} headers
 * @param {() => number} now
 * @returns {number | undefined}
 */
export function parseRetryAfterMs(headers, now = Date.now) {
  if (!headers) return undefined;
  const retryAfterMs = headers.get('retry-after-ms');
  if (retryAfterMs !== null) {
    const parsed = Number.parseFloat(retryAfterMs);
    if (Number.isFinite(parsed) && parsed >= 0) return parsed;
  }
  const retryAfter = headers.get('retry-after');
  if (retryAfter !== null) {
    const seconds = Number.parseFloat(retryAfter);
    if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
    const target = Date.parse(retryAfter);
    if (Number.isFinite(target)) {
      const delta = target - now();
      if (delta >= 0) return delta;
    }
  }
  return undefined;
}

/**
 * @param {number} ms
 * @param {AbortSignal | null | undefined} signal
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
      resolve();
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
 * Wraps fetch to absorb transient 408/429/5xx and transport blips from
 * llm.neurodesk.org within a bounded window per AI SDK attempt. Keeping the
 * retry window below e2e's 120s stall guard leaves room for a slow completion
 * once the provider recovers, while composing with e2e's 5 outer SDK retries
 * (~6 minutes total outage tolerance across a single model call).
 *
 * @param {{
 *   baseFetch?: typeof fetch,
 *   sleep?: (ms: number, signal?: AbortSignal | null) => Promise<void>,
 *   now?: () => number,
 *   random?: () => number,
 *   maxRetryWindowMs?: number,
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
    maxRetryWindowMs = DEFAULT_MAX_RETRY_WINDOW_MS,
    maxRetries = DEFAULT_MAX_RETRIES,
    initialDelayMs = DEFAULT_INITIAL_DELAY_MS,
    maxDelayMs = DEFAULT_MAX_DELAY_MS,
    backoffFactor = DEFAULT_BACKOFF_FACTOR,
  } = options;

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

      if (response && !isRetryableNeurodeskStatus(response.status)) {
        return response;
      }

      if (signal?.aborted) {
        throw signal.reason ?? new DOMException('The operation was aborted.', 'AbortError');
      }

      const elapsed = Math.max(0, now() - startedAt);
      const retryAfterMs = response ? parseRetryAfterMs(response.headers, now) : undefined;
      const baseDelay = Math.min(maxDelayMs, initialDelayMs * (backoffFactor ** attempt));
      const delayMs = retryAfterMs !== undefined
        ? Math.round(retryAfterMs + random() * 1000)
        : Math.round(baseDelay * (0.75 + 0.5 * random()));

      if (attempt >= maxRetries || elapsed + delayMs > maxRetryWindowMs) {
        if (response) return response;
        throw networkError;
      }

      if (response) {
        await response.body?.cancel().catch(() => undefined);
      }
      attempt += 1;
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
        content: message.content.filter((part) =>
          !(part && typeof part === 'object' && 'type' in part && part.type === 'image_url')),
      };
    }) : body.messages,
  };
}
