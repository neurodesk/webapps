// Turn pinned MRI scanner console releases (Siemens OpenRecon, Philips PRIDE, GE SIGNAWorks)
// into the Standalone catalog's top-level `scanners` platform table and per-app `scanners` entries.
// Uses only Node built-ins so catalog tooling can import it without installing dependencies.
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = fileURLToPath(new URL('../../', import.meta.url));

export const SCANNER_PLATFORM_ORDER = Object.freeze(['openrecon', 'pride', 'signaworks']);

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

const ASSET_PATTERNS = Object.freeze({
  pride: {
    platform: 'windows-x64',
    regex: (tag) => new RegExp(`^neurodesk-pride-([a-z0-9-]+)-${escapeRegExp(tag)}-windows-x64\\.zip$`),
    command: (asset) => `Expand-Archive -Path .\\${asset} -DestinationPath .`,
  },
  signaworks: {
    platform: 'linux-x64',
    regex: (tag) => new RegExp(`^neurodesk-gedataapps-([a-z0-9-]+)-${escapeRegExp(tag)}-linux-x64\\.tar\\.gz$`),
    command: (asset) => {
      const folder = asset.replace(/\.tar\.gz$/, '');
      return `tar -xzf ${asset}\ncd ${folder}\nsudo ./install.sh`;
    },
  },
});

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export async function loadScannerReleases(root = repoRoot) {
  return JSON.parse(await readFile(join(root, 'registry/scanner-releases.json'), 'utf8'));
}

// Convert a published GitHub Release for `pride` or `signaworks` into pinned package records.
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
  if (release.draft || release.prerelease) throw new Error(`${platformId}: release ${tag} is not released yet`);
  const matcher = spec.regex(tag);
  const knownApps = new Set(appIds);
  const packages = {};
  for (const asset of release.assets ?? []) {
    const match = matcher.exec(asset.name);
    if (!match) continue;
    const packageId = match[1];
    if (Object.hasOwn(skip, packageId)) continue;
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
      command: spec.command(asset.name),
    };
  }
  const sorted = Object.fromEntries(Object.keys(packages).sort().map((key) => [key, packages[key]]));
  if (!Object.keys(sorted).length) {
    throw new Error(`${platformId}: release ${tag} carried no matching scanner packages`);
  }
  return sorted;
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
      out[id] = {
        vendor: entry.vendor,
        platform: entry.platform,
        repository: entry.repository,
        tag: entry.tag,
        releaseUrl: `${repoUrl}/releases/tag/${entry.tag}`,
        guideUrl: entry.guideUrl ?? `${repoUrl}#readme`,
      };
    }
  }
  return out;
}

// Per-app `scanners` records derived from registry/scanner-releases.json.
export function scannerEntriesByApp(pins) {
  const byApp = new Map();
  const add = (appId, platformId, record) => {
    const current = byApp.get(appId) ?? {};
    if (current[platformId]) throw new Error(`${appId}: duplicate scanner entry for ${platformId}`);
    current[platformId] = record;
    byApp.set(appId, current);
  };

  const openrecon = pins.platforms?.openrecon;
  if (openrecon) {
    for (const [appId, recipe] of Object.entries(openrecon.recipes ?? {})) {
      add(appId, 'openrecon', {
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
      add(pkg.app, platformId, record);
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

// Rewrite catalog.scanners and every catalog.apps[id].scanners from registry/scanner-releases.json,
// removing the legacy singleton `openrecon` key.
export function applyScannerReleases(catalog, pins) {
  catalog.scanners = scannerPlatforms(pins);
  const byApp = scannerEntriesByApp(pins);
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
