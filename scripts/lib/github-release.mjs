import { execFileSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';

const RETRYABLE_GH_ERROR = /HTTP 5\d\d|HTTP 429|rate limit|secondary rate limit|timed out|timeout|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|connection reset|connection refused|stream error|\bEOF\b|broken pipe|TLS handshake/i;
const RETRYABLE_HTTP_STATUS = new Set([408, 429]);

function errorText(error) {
  return [error?.stderr, error?.stdout, error?.message, error?.cause?.message, error?.code]
    .filter((value) => value != null && value !== '')
    .map(String)
    .join('\n');
}

export function ghErrorSummary(error) {
  const text = String(error?.stderr ?? '').trim() || String(error?.message ?? error ?? '').trim();
  return text.split(/\r?\n/)[0] || 'unknown error';
}

export function isRetryableGhError(error) {
  return RETRYABLE_GH_ERROR.test(errorText(error));
}

export function isRetryableHttpStatus(status) {
  return typeof status === 'number' && (status >= 500 || RETRYABLE_HTTP_STATUS.has(status));
}

export function runGh(args, { exec = execFileSync, maxBuffer = 64 * 1024 * 1024 } = {}) {
  return exec('gh', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer }).trim();
}

export async function retryGh(operation, {
  attempts = 5,
  baseDelayMs = 5000,
  sleep = delay,
  log = console.warn,
  label = 'gh',
} = {}) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await operation(attempt);
    } catch (error) {
      if (attempt >= attempts || !isRetryableGhError(error)) throw error;
      const waitMs = baseDelayMs * attempt;
      log(`${label} failed (${ghErrorSummary(error)}); retrying in ${waitMs}ms (attempt ${attempt}/${attempts})`);
      await sleep(waitMs);
    }
  }
}

export function readDraftRelease(gh, tag) {
  let output;
  try {
    output = gh(['release', 'view', tag, '--json', 'isDraft']);
  } catch (error) {
    // GitHub CLI reports an absent release separately from authentication/network failures.
    if (/release not found/i.test(String(error.stderr ?? ''))) return null;
    throw error;
  }
  return JSON.parse(output);
}

export function readExistingRelease(gh, tag) {
  let output;
  try {
    output = gh(['release', 'view', tag, '--json', 'isDraft,targetCommitish,assets']);
  } catch (error) {
    if (/release not found/i.test(String(error.stderr ?? ''))) return null;
    throw error;
  }
  return JSON.parse(output);
}

/**
 * Reads the published desktop suite entry for `catalogId` and `version` from an
 * existing non-draft GitHub release's `standalone-catalog.json` asset. Returns
 * null when the release is missing, still a draft, lacks a readable catalog
 * asset, or describes a different suite or version.
 */
export async function readPublishedSuite(existing, { catalogId, version, fetchJson = defaultFetchJson }) {
  if (!existing || existing.isDraft) return null;
  const catalogAsset = (existing.assets ?? []).find(asset => asset.name === 'standalone-catalog.json');
  if (!catalogAsset?.url) return null;
  let catalog;
  try {
    catalog = await fetchJson(catalogAsset.url);
  } catch {
    return null;
  }
  const suite = catalog?.suites?.[catalogId];
  if (!suite || suite.version !== version || typeof suite.revision !== 'string' || !suite.revision) return null;
  return suite;
}

/**
 * Whether an already-published desktop suite release matches the exact catalogue
 * version and git revision being published, making CI reruns idempotent without
 * permitting a different commit to overwrite an immutable tag.
 */
export async function isPublishedSuiteMatch(existing, { catalogId, version, revision, fetchJson = defaultFetchJson }) {
  const suite = await readPublishedSuite(existing, { catalogId, version, fetchJson });
  return Boolean(suite && suite.revision === revision);
}

/**
 * Decides how desktop suite publication handles an existing GitHub release:
 * - missing or draft -> `'publish'` (create or resume draft upload)
 * - published for the same catalog, version and revision -> `'keep'` (`same-revision`)
 * - published for the same catalog and version at another revision when `keepExisting`
 *   is enabled (scheduled daily sweep after an earlier same-day manual publish) -> `'keep'` (`same-day`)
 * - any other published release -> `'reject'` (never overwrite an immutable release)
 */
export async function resolveExistingReleaseAction(existing, { catalogId, version, revision, keepExisting = false, fetchJson = defaultFetchJson }) {
  if (!existing || existing.isDraft) return { action: 'publish' };
  const suite = await readPublishedSuite(existing, { catalogId, version, fetchJson });
  if (suite && suite.revision === revision) return { action: 'keep', reason: 'same-revision', publishedRevision: suite.revision };
  if (suite && keepExisting) return { action: 'keep', reason: 'same-day', publishedRevision: suite.revision };
  return { action: 'reject', publishedRevision: suite?.revision ?? null };
}

async function defaultFetchJson(url) {
  const headers = { accept: 'application/octet-stream' };
  if (process.env.GH_TOKEN) headers.authorization = `Bearer ${process.env.GH_TOKEN}`;
  const response = await fetch(url, { headers });
  if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
  return response.json();
}
