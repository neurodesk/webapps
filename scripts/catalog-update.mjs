// Compute the Standalone catalog changes for released native archives, desktop suites, compute
// server releases, and upstream MRI scanner platforms (Philips PRIDE, GE SIGNAWorks), without
// writing the catalog.
// Usage: node scripts/catalog-update.mjs --out update.json (app@VERSION ... | (pride|signaworks)@vX.Y.Z ... | --tag APP-vVERSION | --missing)
// <release>@VERSION (tag <release>-vVERSION) is a catalogue's nightly desktop suite, named by `desktop.release`.
// --tag serves the release "released" event: a release without native archives yet is skipped, because
// its native workflow announces it again once the archives are attached.
// --missing serves the schedule: each app's newest release whose archives the catalog does not link yet,
// plus newer upstream Philips PRIDE / GE SIGNAWorks releases and signed scanner-catalog reconciliation.
import { execFileSync } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { loadAppsRegistry, repoRoot } from './lib/apps-registry.mjs';
import { nativeReleases, portableSpecs, portableSpecsAt } from './lib/native-releases.mjs';
import { resolveScannerOperation } from './lib/scanner-descriptor.mjs';
import { loadScannerReleases, SCANNER_REPOSITORIES } from './lib/scanner-releases.mjs';
import {
  buildSignedCatalogIndex,
  fetchSignedScannerCatalog,
  inspectArchiveScannerMarker,
  lookupSignedCatalogMarker,
} from './lib/scanner-verify.mjs';
import { validateStandalone } from './lib/standalone.mjs';
import {
  applyCatalogUpdate,
  catalogUpdate,
  COMPUTE_SERVER_ID,
  inheritHistoricalModelMetadata,
  parseCatalogReleaseArguments,
  releaseFromTag,
  releaseSources,
  scannerMarkerReconciliationUpdates,
  suiteReleases,
  unlistedReleases,
  unlistedScannerPlatforms,
} from './lib/standalone-import.mjs';

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    out: { type: 'string' },
    tag: { type: 'string' },
    missing: { type: 'boolean' },
    'partial-ok': { type: 'boolean' },
  },
});
if (!values.out) throw new Error('--out is required');

const repository = process.env.GITHUB_REPOSITORY || 'neurodesk/webapps';
const catalog = JSON.parse(await readFile(new URL('../registry/standalone.json', import.meta.url), 'utf8'));
const pins = await loadScannerReleases();
const registry = await loadAppsRegistry();
const appTitles = Object.fromEntries(registry.apps.map((app) => [app.id, app.title]));
const suites = suiteReleases(registry);
const headers = { accept: 'application/vnd.github+json' };
if (process.env.GH_TOKEN) headers.authorization = `Bearer ${process.env.GH_TOKEN}`;

async function fetchRelease(tag) {
  const response = await fetch(`https://api.github.com/repos/${repository}/releases/tags/${encodeURIComponent(tag)}`, { headers });
  if (!response.ok) throw new Error(`${tag}: HTTP ${response.status}`);
  return response.json();
}

async function fetchExternalRelease(externalRepo, tag) {
  const response = await fetch(`https://api.github.com/repos/${externalRepo}/releases/tags/${encodeURIComponent(tag)}`, { headers });
  if (!response.ok) throw new Error(`${externalRepo}@${tag}: HTTP ${response.status}`);
  return response.json();
}

async function fetchExternalReleases(externalRepo) {
  const response = await fetch(`https://api.github.com/repos/${externalRepo}/releases?per_page=30`, { headers });
  if (!response.ok) throw new Error(`${externalRepo} releases: HTTP ${response.status}`);
  return response.json();
}

async function fetchText(url) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
  return response.text();
}

let signedCatalogPromise;
function getSignedCatalogIndex() {
  if (!signedCatalogPromise) {
    signedCatalogPromise = (async () => {
      try {
        const publicKeyPem = await readFile(join(repoRoot, 'registry/scanner-catalog.pub.pem'), 'utf8');
        const { signedCatalog, signatureRecord } = await fetchSignedScannerCatalog({ repository, headers });
        return buildSignedCatalogIndex(signedCatalog, signatureRecord, publicKeyPem, { repository });
      } catch (error) {
        console.log(`::warning::Signed scanner catalog unavailable during compute: ${error.message}`);
        return null;
      }
    })();
  }
  return signedCatalogPromise;
}

const scannerOpCache = new Map();
async function appDeclaresScannerOperation(id, version) {
  const key = `${id}@${version}`;
  if (scannerOpCache.has(key)) return scannerOpCache.get(key);
  let raw = null;
  try {
    raw = execFileSync('git', ['show', `refs/tags/${id}-v${version}:apps/${id}/automation.json`], {
      cwd: repoRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch {
    try {
      raw = await readFile(join(repoRoot, 'apps', id, 'automation.json'), 'utf8');
    } catch {
      raw = null;
    }
  }
  let hasOp = false;
  if (raw) {
    try {
      hasOp = Boolean(resolveScannerOperation(JSON.parse(raw)));
    } catch (error) {
      console.log(`::warning::${id}@${version}: ignoring scanner declaration (${error.message})`);
      hasOp = false;
    }
  }
  scannerOpCache.set(key, hasOp);
  return hasOp;
}

async function resolveScannerMarker({ id, version, platform, url, sha256, bytes, archiveLayout }) {
  const index = await getSignedCatalogIndex();
  const hit = lookupSignedCatalogMarker(index, { id, platform, version, url, sha256, bytes });
  if (hit) return hit;
  if (!await appDeclaresScannerOperation(id, version)) return null;
  // Let transient download/parse/validation errors fail this entry rather than
  // silently publishing the release stripped of its GE and Philips scanner links.
  const marker = await inspectArchiveScannerMarker({ id, version, platform, url, sha256, archiveLayout });
  if (!marker) {
    console.log(`::warning::${id}@${version} (${platform}): archive has no embedded scanner.json; publishing CLI without scanner links`);
  }
  return marker;
}

const currentSpecs = await portableSpecs();
const nativeAt = (tag) => nativeReleases(inheritHistoricalModelMetadata(portableSpecsAt(`refs/tags/${tag}`), currentSpecs));
let releases = parseCatalogReleaseArguments(positionals);
if (values.tag && (suites.has(releaseFromTag(values.tag)?.id) || releaseFromTag(values.tag)?.id === COMPUTE_SERVER_ID)) {
  releases = [releaseFromTag(values.tag)];
} else if (values.tag) {
  const release = releaseFromTag(values.tag);
  const sources = (release && nativeAt(values.tag).get(release.id)) ?? [];
  const built = sources.length ? releaseSources(sources, await fetchRelease(values.tag)) : [];
  if (!built.length) {
    console.log(`${values.tag}: no native archives attached; nothing to publish`);
    releases = [];
  } else {
    releases = [release];
  }
}

async function allReleases() {
  const list = [];
  for (let page = 1; ; page += 1) {
    const response = await fetch(`https://api.github.com/repos/${repository}/releases?per_page=100&page=${page}`, { headers });
    if (!response.ok) throw new Error(`releases page ${page}: HTTP ${response.status}`);
    const batch = await response.json();
    list.push(...batch);
    if (batch.length < 100) break;
  }
  return list;
}

async function computeValidatedRelease(release, currentCatalog = catalog, currentPins = pins) {
  const entries = await catalogUpdate(currentCatalog, [release], {
    fetchRelease,
    fetchText,
    nativeAt,
    suites,
    pins: currentPins,
    appTitles,
    fetchExternalRelease,
    resolveScannerMarker,
  });
  // Validate each candidate release against the catalog schema before admitting it
  // to a multi-release batch so invalid metadata on one entry never blocks others.
  const candidate = structuredClone(currentCatalog);
  const candidatePins = structuredClone(currentPins);
  applyCatalogUpdate(candidate, entries, { pins: candidatePins });
  validateStandalone(candidate, registry);
  return entries;
}

let update;
if (values.missing) {
  update = [];
  const workingCatalog = structuredClone(catalog);
  const workingPins = structuredClone(pins);

  // 1. Reconcile any verified signed scanner-catalog markers missing from existing CLI downloads.
  const signedIndex = await getSignedCatalogIndex();
  if (signedIndex) {
    for (const markerEntry of scannerMarkerReconciliationUpdates(workingCatalog, signedIndex)) {
      try {
        const candidate = structuredClone(workingCatalog);
        const candidatePins = structuredClone(workingPins);
        applyCatalogUpdate(candidate, [markerEntry], { pins: candidatePins });
        validateStandalone(candidate, registry);
        applyCatalogUpdate(workingCatalog, [markerEntry], { pins: workingPins });
        update.push(markerEntry);
      } catch (error) {
        console.log(`::warning::${markerEntry.id}@${markerEntry.version} scanner marker reconciliation skipped: ${error.message}`);
      }
    }
  }

  // 2. Discover unlisted webapp CLI, desktop suite, and compute-server releases.
  for (const release of unlistedReleases(workingCatalog, await allReleases(), nativeReleases(currentSpecs), suites)) {
    try {
      const entries = await computeValidatedRelease(release, workingCatalog, workingPins);
      applyCatalogUpdate(workingCatalog, entries, { pins: workingPins });
      update.push(...entries);
    } catch (error) {
      console.log(`::warning::${release.id}@${release.version} not published: ${error.message}`);
    }
  }

  // 3. Discover newer upstream Philips PRIDE and GE SIGNAWorks releases without letting an
  // upstream outage block ordinary webapp CLI publishing.
  const externalByPlatform = {};
  for (const [platformId, externalRepo] of Object.entries(SCANNER_REPOSITORIES)) {
    try {
      externalByPlatform[platformId] = await fetchExternalReleases(externalRepo);
    } catch (error) {
      console.log(`::warning::${platformId} (${externalRepo}) release check skipped: ${error.message}`);
    }
  }
  for (const release of unlistedScannerPlatforms(workingPins, externalByPlatform)) {
    try {
      const entries = await computeValidatedRelease(release, workingCatalog, workingPins);
      applyCatalogUpdate(workingCatalog, entries, { pins: workingPins });
      update.push(...entries);
    } catch (error) {
      console.log(`::warning::${release.id}@${release.version} not published: ${error.message}`);
    }
  }
} else if (values['partial-ok'] && releases.length > 1) {
  update = [];
  const failures = [];
  const workingCatalog = structuredClone(catalog);
  const workingPins = structuredClone(pins);
  for (const release of releases) {
    try {
      const entries = await computeValidatedRelease(release, workingCatalog, workingPins);
      applyCatalogUpdate(workingCatalog, entries, { pins: workingPins });
      update.push(...entries);
    } catch (error) {
      failures.push(`${release.id}@${release.version}: ${error.message}`);
      console.log(`::warning::${release.id}@${release.version} not published: ${error.message}`);
    }
  }
  if (!update.length && failures.length) {
    throw new Error(`No dispatched release could be verified: ${failures.join('; ')}`);
  }
} else {
  update = await catalogUpdate(catalog, releases, {
    fetchRelease,
    fetchText,
    nativeAt,
    suites,
    pins,
    appTitles,
    fetchExternalRelease,
    resolveScannerMarker,
  });
}

for (const { id, version, downloads, suite, computeServer, scannerPlatform, scannerMarkers } of update) {
  const count = downloads
    ? downloads.length
    : suite
      ? suite.downloads.length
      : computeServer
        ? 1
        : scannerPlatform
          ? Object.keys(scannerPlatform.packages ?? {}).length + (scannerPlatform.adapter ? 1 : 0)
          : scannerMarkers
            ? scannerMarkers.length
            : 0;
  console.log(`${id}@${version}: ${count} verified entries`);
}
await writeFile(values.out, `${JSON.stringify(update, null, 2)}\n`);
