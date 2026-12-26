import { fetchWithRetry } from '@neurodesk/webapp-components/fetch';

/**
 * Fetch a pinned remote asset with retries on transient HTTP 429/502/503/504
 * and network errors, caching only successful responses.
 */
export async function fetchPinnedBytes(url, label, { cache, ...retryOptions } = {}) {
  if (cache?.has(url)) {
    return cache.get(url);
  }
  const resp = await fetchWithRetry(url, {}, { retryTransient: true, ...retryOptions });
  if (!resp.ok) {
    throw new Error(`Failed to fetch ${label} (HTTP ${resp.status}).`);
  }
  const bytes = new Uint8Array(await resp.arrayBuffer());
  cache?.set(url, bytes);
  return bytes;
}
