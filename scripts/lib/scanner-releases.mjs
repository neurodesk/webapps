// Turn pinned MRI scanner console releases (Siemens OpenRecon, Philips PRIDE, GE SIGNAWorks)
// and verified CLI scanner markers into the Standalone catalog's top-level `scanners` platform
// table and per-app `scanners` entries.
// Uses only Node built-ins so both catalog tooling and the write-enabled publish job can import it.
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = fileURLToPath(new URL('../../', import.meta.url));

export const SCANNER_PLATFORM_ORDER = Object.freeze(['openrecon', 'pride', 'signaworks']);
export const SCANNER_CATALOG_RELEASE_URL = 'https://github.com/neurodesk/webapps/releases/tag/scanner-catalog';
export const SCANNER_PLATFORM_TARGETS = Object.freeze({
  pride: 'windows-x64',
  signaworks: 'linux-x64',
});
export const SCANNER_REPOSITORIES = Object.freeze({
  pride: 'neurodesk/pride',
  signaworks: 'neurodesk/gedataapps',
});

// Explicit cross-repository package ID mappings for apps whose scanner package id differs from
// its webapps app id, or whose scanner package is a related implementation rather than a wrap of
// the webapps CLI archive.
export const DEFAULT_SCANNER_ALIASES = Object.freeze({
  flames: Object.freeze({ app: 'white-matter-lesions', label: 'FLAMeS', relationship: 'direct' }),
  qsmxt: Object.freeze({ app: 'qsmbly', label: 'QSMxT', relationship: 'related' }),
});

// Scanner-only packages that do not correspond to a webapps catalog app.
export const DEFAULT_SCANNER_SKIP = Object.freeze({
  probe: 'Scanner DICOM commissioning diagnostic owned by the scanner wrapper',
  'qiba-msk': 'Not yet published as a webapps catalog app',
});

const SEMVER_TAG_RE = /^v(\d+)\.(\d+)\.(\d+)$/;
const SAFE_ARCHIVE_NAME = /^[a-zA-Z0-9][a-zA-Z0-9._-]*\.(?:zip|tar\.gz)$/;
const SHA256_RE = /^[a-f0-9]{64}$/;

export function parseSemverTag(tag) {
  if (typeof tag !== 'string') return null;
  const match = SEMVER_TAG_RE.exec(tag.trim());
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

export function compareSemverTags(left, right) {
  const a = parseSemverTag(left);
  const b = parseSemverTag(right);
  if (!a) throw new Error(`Invalid scanner release tag: ${left}`);
  if (!b) throw new Error(`Invalid scanner release tag: ${right}`);
  for (let i = 0; i < 3; i += 1) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return 0;
}

export function validateArchiveFilename(name) {
  if (typeof name !== 'string' || !SAFE_ARCHIVE_NAME.test(name)) {
    throw new Error(`Unsafe scanner archive filename: ${name}`);
  }
  return name;
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function adapterCommand(platformId, asset) {
  validateArchiveFilename(asset);
  if (platformId === 'pride') {
    return `Expand-Archive -Path .\\${asset} -DestinationPath .`;
  }
  if (platformId === 'signaworks') {
    const folder = asset.replace(/\.tar\.gz$/, '');
    return `tar -xzf ${asset}\ncd ${folder}\nsudo ./install.sh`;
  }
  throw new Error(`Unsupported scanner release platform: ${platformId}`);
}

export function bundleCommand(platformId, asset) {
  return adapterCommand(platformId, asset);
}

const ASSET_PATTERNS = Object.freeze({
  pride: {
    platform: 'windows-x64',
    adapterRegex: (tag) => new RegExp(`^neurodesk-pride-adapter-${escapeRegExp(tag)}-windows-x64\\.zip$`),
    regex: (tag) => new RegExp(`^neurodesk-pride-([a-z0-9-]+)-${escapeRegExp(tag)}-windows-x64\\.zip$`),
  },
  signaworks: {
    platform: 'linux-x64',
    adapterRegex: (tag) => new RegExp(`^neurodesk-gedataapps-adapter-${escapeRegExp(tag)}-linux-x64\\.tar\\.gz$`),
    regex: (tag) => new RegExp(`^neurodesk-gedataapps-([a-z0-9-]+)-${escapeRegExp(tag)}-linux-x64\\.tar\\.gz$`),
  },
});

export async function loadScannerReleases(root = repoRoot) {
  return JSON.parse(await readFile(join(root, 'registry/scanner-releases.json'), 'utf8'));
}

export function validDownloadScanner(marker) {
  return Boolean(
    marker
    && typeof marker === 'object'
    && !Array.isArray(marker)
    && typeof marker.displayName === 'string'
    && marker.displayName.trim()
    && typeof marker.descriptorSha256 === 'string'
    && SHA256_RE.test(marker.descriptorSha256),
  );
}

// Convert a published GitHub Release for `pride` or `signaworks` into pinned adapter + package records.
// Every URL, byte count and SHA-256 comes from GitHub's own release asset metadata.
export function importScannerRelease({
  platformId,
  repository,
  tag,
  release,
  appIds,
  appTitles = {},
  aliases = DEFAULT_SCANNER_ALIASES,
  skip = DEFAULT_SCANNER_SKIP,
}) {
  const spec = ASSET_PATTERNS[platformId];
  if (!spec) throw new Error(`Unsupported scanner release platform: ${platformId}`);
  if (repository !== SCANNER_REPOSITORIES[platformId]) {
    throw new Error(`${platformId}: unexpected repository ${repository} (expected ${SCANNER_REPOSITORIES[platformId]})`);
  }
  if (!parseSemverTag(tag)) throw new Error(`${platformId}: invalid semver release tag ${tag}`);
  if (!release || release.draft || release.prerelease) {
    throw new Error(`${platformId}: release ${tag} is not released yet`);
  }
  if (release.tag_name && release.tag_name !== tag) {
    throw new Error(`${platformId}: release tag mismatch (${release.tag_name} !== ${tag})`);
  }

  const adapterMatcher = spec.adapterRegex(tag);
  const matcher = spec.regex(tag);
  const knownApps = new Set(appIds);
  let adapter = null;
  const packages = {};

  for (const asset of release.assets ?? []) {
    if (adapterMatcher.test(asset.name)) {
      if (adapter) throw new Error(`${platformId}: release ${tag} has duplicate adapter archives`);
      validateArchiveFilename(asset.name);
      if (!/^sha256:[a-f0-9]{64}$/.test(asset.digest || '')) {
        throw new Error(`${platformId}: asset ${asset.name} lacks a GitHub SHA-256 digest`);
      }
      if (!Number.isSafeInteger(asset.size) || asset.size <= 0) {
        throw new Error(`${platformId}: asset ${asset.name} has an invalid byte size`);
      }
      const expectedUrl = `https://github.com/${repository}/releases/download/${tag}/${asset.name}`;
      if (asset.browser_download_url !== expectedUrl) {
        throw new Error(`${platformId}: unexpected download URL for ${asset.name}: ${asset.browser_download_url}`);
      }
      adapter = {
        platform: spec.platform,
        asset: asset.name,
        sha256: asset.digest.slice(7),
        bytes: asset.size,
        command: adapterCommand(platformId, asset.name),
      };
      continue;
    }

    const match = matcher.exec(asset.name);
    if (!match) continue;
    const packageId = match[1];
    if (Object.hasOwn(skip, packageId)) continue;
    if (Object.hasOwn(packages, packageId)) {
      throw new Error(`${platformId}: release ${tag} has duplicate package archive for ${packageId}`);
    }
    validateArchiveFilename(asset.name);
    if (!/^sha256:[a-f0-9]{64}$/.test(asset.digest || '')) {
      throw new Error(`${platformId}: asset ${asset.name} lacks a GitHub SHA-256 digest`);
    }
    if (!Number.isSafeInteger(asset.size) || asset.size <= 0) {
      throw new Error(`${platformId}: asset ${asset.name} has an invalid byte size`);
    }
    const expectedUrl = `https://github.com/${repository}/releases/download/${tag}/${asset.name}`;
    if (asset.browser_download_url !== expectedUrl) {
      throw new Error(`${platformId}: unexpected download URL for ${asset.name}: ${asset.browser_download_url}`);
    }
    const alias = aliases[packageId];
    const app = alias ? alias.app : packageId;
    if (!knownApps.has(app)) {
      throw new Error(`${platformId}: package ${packageId} maps to unknown webapps app ${app}; add an alias or skip reason`);
    }
    packages[packageId] = {
      app,
      label: alias?.label ?? appTitles[app] ?? packageId,
      relationship: alias?.relationship ?? 'direct',
      distribution: 'bundle',
      platform: spec.platform,
      asset: asset.name,
      sha256: asset.digest.slice(7),
      bytes: asset.size,
      command: bundleCommand(platformId, asset.name),
    };
  }

  const sorted = Object.fromEntries(Object.keys(packages).sort().map((key) => [key, packages[key]]));
  if (platformId === 'signaworks' && compareSemverTags(tag, 'v0.2.0') >= 0 && !adapter) {
    throw new Error(`${platformId}: release ${tag} lacks required GE SIGNAWorks adapter archive`);
  }
  if (!adapter && !Object.keys(sorted).length) {
    throw new Error(`${platformId}: release ${tag} carried no matching scanner packages or adapter`);
  }
  return { adapter, packages: sorted };
}

// Pick the highest stable semver release newer than `currentTag`, or null if already up to date.
// Note: same-tag mutations are refused by design, so adding a new asset (such as a future Philips
// PRIDE adapter archive) must be published under a new semver tag to be picked up automatically.
export function latestNewerScannerRelease(releases, currentTag) {
  let newest = null;
  for (const release of releases ?? []) {
    if (!release || release.draft || release.prerelease) continue;
    if (!parseSemverTag(release.tag_name)) continue;
    if (currentTag && compareSemverTags(release.tag_name, currentTag) <= 0) continue;
    if (!newest || compareSemverTags(release.tag_name, newest.tag_name) > 0) {
      newest = release;
    }
  }
  return newest;
}

// Top-level `scanners` platform metadata table written into registry/standalone.json.
export function scannerPlatforms(pins) {
  const out = {};
  for (const id of SCANNER_PLATFORM_ORDER) {
    const entry = pins.platforms?.[id];
    if (!entry) continue;
    if (id === 'openrecon') {
      out[id] = {
        vendor: entry.vendor,
        platform: entry.platform,
        repository: entry.repository,
        exchangeUrl: entry.exchangeUrl,
        guideUrl: entry.guideUrl,
      };
    } else {
      const repoUrl = `https://github.com/${entry.repository}`;
      const record = {
        vendor: entry.vendor,
        platform: entry.platform,
        repository: entry.repository,
        tag: entry.tag,
        releaseUrl: `${repoUrl}/releases/tag/${entry.tag}`,
        guideUrl: entry.guideUrl ?? `${repoUrl}#readme`,
        catalogUrl: entry.catalogUrl ?? SCANNER_CATALOG_RELEASE_URL,
      };
      if (entry.adapter) {
        record.adapter = {
          platform: entry.adapter.platform,
          version: entry.tag,
          url: `${repoUrl}/releases/download/${entry.tag}/${entry.adapter.asset}`,
          sha256: entry.adapter.sha256,
          bytes: entry.adapter.bytes,
          ...(entry.adapter.command ? { command: entry.adapter.command } : {}),
        };
      } else if (id === 'pride' && entry.packages?.qsmxt) {
        const qsmxt = entry.packages.qsmxt;
        record.toolsBundle = {
          platform: qsmxt.platform,
          version: entry.tag,
          url: `${repoUrl}/releases/download/${entry.tag}/${qsmxt.asset}`,
          sha256: qsmxt.sha256,
          bytes: qsmxt.bytes,
          toolsDir: 'inlineQSMxTPride',
          ...(qsmxt.command ? { command: qsmxt.command } : {}),
        };
      }
      out[id] = record;
    }
  }
  return out;
}

// Per-app `scanners` records derived from registry/scanner-releases.json and verified CLI downloads.
// Precedence per (app, platform): direct bundle > direct adapter-and-cli > related bundle.
export function scannerEntriesByApp(pins, catalog = null) {
  const byApp = new Map();
  const setEntry = (appId, platformId, record, { allowReplaceRelated = false } = {}) => {
    const current = byApp.get(appId) ?? {};
    const existing = current[platformId];
    if (existing) {
      if (allowReplaceRelated && existing.relationship === 'related' && record.relationship === 'direct') {
        current[platformId] = record;
        byApp.set(appId, current);
        return;
      }
      if (allowReplaceRelated && existing.relationship === 'direct') {
        return;
      }
      throw new Error(`${appId}: duplicate scanner entry for ${platformId}`);
    }
    current[platformId] = record;
    byApp.set(appId, current);
  };

  const openrecon = pins.platforms?.openrecon;
  if (openrecon) {
    for (const [appId, recipe] of Object.entries(openrecon.recipes ?? {})) {
      setEntry(appId, 'openrecon', {
        recipe: recipe.recipe,
        label: recipe.label,
        ...(recipe.relationship && recipe.relationship !== 'direct' ? { relationship: recipe.relationship } : {}),
      });
    }
  }

  for (const platformId of ['pride', 'signaworks']) {
    const entry = pins.platforms?.[platformId];
    if (!entry) continue;
    const baseUrl = `https://github.com/${entry.repository}/releases/download/${entry.tag}`;
    for (const [packageId, pkg] of Object.entries(entry.packages ?? {})) {
      const record = {
        packageId,
        label: pkg.label,
        relationship: pkg.relationship ?? 'direct',
        distribution: pkg.distribution ?? 'bundle',
      };
      if (record.distribution === 'bundle') {
        record.download = {
          platform: pkg.platform,
          version: entry.tag,
          url: `${baseUrl}/${pkg.asset}`,
          sha256: pkg.sha256,
          bytes: pkg.bytes,
          ...(pkg.command ? { command: pkg.command } : {}),
        };
      }
      setEntry(pkg.app, platformId, record);
    }

    const target = SCANNER_PLATFORM_TARGETS[platformId];
    if (catalog?.apps && target) {
      for (const [appId, app] of Object.entries(catalog.apps)) {
        const cli = (app?.downloads ?? []).find(
          (download) => download.kind === 'cli' && download.platform === target && validDownloadScanner(download.scanner),
        );
        if (!cli) continue;
        setEntry(appId, platformId, {
          packageId: appId,
          label: cli.scanner.displayName,
          relationship: 'direct',
          distribution: 'adapter-and-cli',
        }, { allowReplaceRelated: true });
      }
    }
  }

  // Keep platform keys ordered consistently inside every app entry.
  const ordered = new Map();
  for (const [appId, entries] of byApp) {
    const sorted = {};
    for (const platformId of SCANNER_PLATFORM_ORDER) {
      if (entries[platformId]) sorted[platformId] = entries[platformId];
    }
    ordered.set(appId, sorted);
  }
  return ordered;
}

// Guard shared by both compute and publish: refuse any scanner platform release that drops
// an existing pinned adapter/tools archive or removes scanner coverage from any previously covered app.
export function assertNoScannerCoverageRegression({
  platformId,
  tag,
  currentPins,
  catalog,
  nextAdapter,
  nextPackages,
}) {
  const currentPlatform = currentPins?.platforms?.[platformId];
  if (!currentPlatform) return;
  if (currentPlatform.adapter && !nextAdapter) {
    throw new Error(`${platformId}: release ${tag} drops the pinned adapter archive`);
  }
  const beforePlatforms = scannerPlatforms(currentPins);
  const before = scannerEntriesByApp(currentPins, catalog);
  const candidatePins = structuredClone(currentPins);
  candidatePins.platforms[platformId].tag = tag;
  if (nextAdapter) candidatePins.platforms[platformId].adapter = nextAdapter;
  else delete candidatePins.platforms[platformId].adapter;
  candidatePins.platforms[platformId].packages = nextPackages ?? {};
  const afterPlatforms = scannerPlatforms(candidatePins);
  if (beforePlatforms[platformId]?.toolsBundle && !afterPlatforms[platformId]?.adapter && !afterPlatforms[platformId]?.toolsBundle) {
    throw new Error(`${platformId}: release ${tag} drops the pinned tools archive without shipping a replacement adapter`);
  }
  const after = scannerEntriesByApp(candidatePins, catalog);
  const dropped = [];
  for (const [appId, entries] of before) {
    if (entries[platformId] && !after.get(appId)?.[platformId]) dropped.push(appId);
  }
  if (dropped.length) {
    throw new Error(`${platformId}: release ${tag} would remove scanner coverage for ${dropped.sort().join(', ')}`);
  }
}

// Rewrite catalog.scanners and every catalog.apps[id].scanners from registry/scanner-releases.json
// and verified CLI scanner markers, removing the legacy singleton `openrecon` key.
export function applyScannerReleases(catalog, pins) {
  catalog.scanners = scannerPlatforms(pins);
  const byApp = scannerEntriesByApp(pins, catalog);
  for (const appId of byApp.keys()) {
    if (!catalog.apps[appId]) throw new Error(`scanner-releases.json references unknown app ${appId}`);
  }
  for (const [id, app] of Object.entries(catalog.apps)) {
    delete app.openrecon;
    const entries = byApp.get(id);
    if (entries) app.scanners = entries;
    else delete app.scanners;
  }
  return catalog;
}
