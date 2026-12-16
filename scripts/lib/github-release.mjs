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
 * Whether an already-published desktop suite release matches the exact catalogue
 * version and git revision being published, making CI reruns idempotent without
 * permitting a different commit to overwrite an immutable tag.
 */
export async function isPublishedSuiteMatch(existing, { catalogId, version, revision, fetchJson = defaultFetchJson }) {
  if (!existing || existing.isDraft) return false;
  const catalogAsset = (existing.assets ?? []).find(asset => asset.name === 'standalone-catalog.json');
  if (!catalogAsset?.url) return false;
  let catalog;
  try {
    catalog = await fetchJson(catalogAsset.url);
  } catch {
    return false;
  }
  const suite = catalog?.suites?.[catalogId];
  return Boolean(suite && suite.version === version && suite.revision === revision);
}

async function defaultFetchJson(url) {
  const headers = { accept: 'application/octet-stream' };
  if (process.env.GH_TOKEN) headers.authorization = `Bearer ${process.env.GH_TOKEN}`;
  const response = await fetch(url, { headers });
  if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
  return response.json();
}
