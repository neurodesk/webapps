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
