#!/usr/bin/env node
// Import published MRI scanner console releases (Philips PRIDE, GE SIGNAWorks) into
// registry/scanner-releases.json (with --fetch), optionally backfill verified CLI scanner
// markers from the Ed25519-signed scanner-catalog release (--reconcile-catalog), and
// project everything into registry/standalone.json.
//
// Usage:
//   node scripts/import-scanner-releases.mjs                          # re-project from existing pins (offline)
//   node scripts/import-scanner-releases.mjs --fetch                  # refresh pins from GitHub Releases, then project
//   node scripts/import-scanner-releases.mjs --fetch --pride v0.4.4 --signaworks v0.3.3 --reconcile-catalog
import { execFileSync } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { loadAppsRegistry, repoRoot } from './lib/apps-registry.mjs';
import {
  DEFAULT_SCANNER_ALIASES,
  DEFAULT_SCANNER_SKIP,
  applyScannerReleases,
  importScannerRelease,
  loadScannerReleases,
} from './lib/scanner-releases.mjs';
import { buildSignedCatalogIndex, fetchSignedScannerCatalog } from './lib/scanner-verify.mjs';
import { validateStandalone } from './lib/standalone.mjs';
import { applyCatalogUpdate, scannerMarkerReconciliationUpdates } from './lib/standalone-import.mjs';

function fetchReleaseJson(repository, tag) {
  const endpoint = `repos/${repository}/releases/tags/${encodeURIComponent(tag)}`;
  const raw = execFileSync('gh', ['api', endpoint], { encoding: 'utf8' });
  return JSON.parse(raw);
}

const { values } = parseArgs({
  options: {
    fetch: { type: 'boolean', default: false },
    'reconcile-catalog': { type: 'boolean', default: false },
    pride: { type: 'string' },
    signaworks: { type: 'string' },
  },
});

const registry = await loadAppsRegistry();
const appIds = registry.apps.map((app) => app.id);
const appTitles = Object.fromEntries(registry.apps.map((app) => [app.id, app.title]));
const pinsPath = join(repoRoot, 'registry/scanner-releases.json');
const pins = await loadScannerReleases();

if (values.fetch) {
  for (const [platformId, overrideTag] of [['pride', values.pride], ['signaworks', values.signaworks]]) {
    const platform = pins.platforms[platformId];
    if (!platform) continue;
    const tag = overrideTag ?? platform.tag;
    const release = fetchReleaseJson(platform.repository, tag);
    const { adapter, packages } = importScannerRelease({
      platformId,
      repository: platform.repository,
      tag,
      release,
      appIds,
      appTitles,
      aliases: platform.aliases ?? DEFAULT_SCANNER_ALIASES,
      skip: platform.skip ?? DEFAULT_SCANNER_SKIP,
    });
    platform.tag = tag;
    if (adapter) platform.adapter = adapter;
    else delete platform.adapter;
    platform.packages = packages;
    console.log(
      `${platformId}: imported ${Object.keys(packages).length} bundle(s)${adapter ? ' + adapter' : ''} from ${platform.repository} ${tag}`,
    );
  }
  await writeFile(pinsPath, `${JSON.stringify(pins, null, 2)}\n`);
}

const standalonePath = join(repoRoot, 'registry/standalone.json');
const catalog = JSON.parse(await readFile(standalonePath, 'utf8'));

if (values['reconcile-catalog']) {
  const publicKeyPem = await readFile(join(repoRoot, 'registry/scanner-catalog.pub.pem'), 'utf8');
  const { signedCatalog, signatureRecord } = await fetchSignedScannerCatalog();
  const signedIndex = buildSignedCatalogIndex(signedCatalog, signatureRecord, publicKeyPem);
  const markerUpdates = scannerMarkerReconciliationUpdates(catalog, signedIndex);
  applyCatalogUpdate(catalog, markerUpdates, { pins });
  console.log(`Reconciled verified scanner markers for ${markerUpdates.length} apps from signed scanner-catalog`);
} else {
  applyScannerReleases(catalog, pins);
}

validateStandalone(catalog, registry);
await writeFile(standalonePath, `${JSON.stringify(catalog, null, 2)}\n`);
console.log('Updated registry/standalone.json from registry/scanner-releases.json');
