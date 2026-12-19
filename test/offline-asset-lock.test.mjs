import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { repoRoot } from '../scripts/lib/apps-registry.mjs';
import { assetClosure } from '../scripts/lib/offline-inputs.mjs';
import { canonicalUrl } from '../packages/desktop/src/bundle.js';

// scripts/desktop/assets.mjs refuses a lock whose per-app list differs from the
// sources, but it only runs in the nightly standalone build because it downloads
// every asset. This checks the same lists without the network, on every pull request.
const sources = JSON.parse(await readFile(join(repoRoot, 'registry/offline-assets.sources.json'), 'utf8'));
const lock = JSON.parse(await readFile(join(repoRoot, 'registry/offline-assets.lock.json'), 'utf8'));

test('each app\'s locked asset list matches its offline sources', () => {
  const drift = [];
  for (const id of new Set([...Object.keys(sources.apps), ...Object.keys(lock.apps)])) {
    // Sorted arrays, as assets.mjs compares them, so a duplicate on one side counts as drift.
    const wanted = (sources.apps[id] ?? []).map(source => canonicalUrl(source.url)).sort();
    const locked = [...(lock.apps[id] ?? [])].sort();
    if (JSON.stringify(wanted) === JSON.stringify(locked)) continue;
    const remaining = [...locked];
    const onlySources = [];
    for (const url of wanted) {
      const index = remaining.indexOf(url);
      if (index < 0) onlySources.push(url);
      else remaining.splice(index, 1);
    }
    drift.push({ app: id, onlyLocked: remaining, onlySources });
  }
  assert.deepEqual(drift, [], 'Update registry/offline-assets.lock.json apps lists to match the sources');
});

test('every locked URL a bundle needs has a lock entry, except ones built from the checkout', () => {
  const built = new Set(Object.values(sources.apps).flat().filter(source => source.path).map(source => canonicalUrl(source.url)));
  const missing = [];
  for (const [id, urls] of Object.entries(lock.apps)) {
    for (const url of urls) if (!built.has(url) && !lock.assets[url]) missing.push(`${id}: ${url}`);
  }
  for (const [url, asset] of Object.entries(lock.assets)) {
    for (const dependency of asset.dependencies ?? []) if (!lock.assets[dependency]) missing.push(`${url} -> ${dependency}`);
  }
  assert.deepEqual(missing, []);
});

test('each remote source integrity constraint matches the shared lock record', () => {
  const drift = [];
  for (const [id, entries] of Object.entries(sources.apps)) {
    for (const source of entries) {
      if (source.path) continue;
      const url = canonicalUrl(source.url);
      for (const field of ['sha256', 'bytes']) {
        if (source[field] !== undefined && source[field] !== lock.assets[url]?.[field]) {
          drift.push({ app: id, url, field, source: source[field], locked: lock.assets[url]?.[field] });
        }
      }
    }
  }
  assert.deepEqual(drift, []);
});

test('every locked asset is referenced by at least one app or its dependency closure', () => {
  const referenced = new Set();
  for (const urls of Object.values(lock.apps)) {
    for (const url of assetClosure(urls, lock.assets)) referenced.add(url);
  }
  const orphaned = Object.keys(lock.assets).filter(url => !referenced.has(url)).sort();
  assert.deepEqual(orphaned, [], 'Remove unreferenced entries from registry/offline-assets.lock.json assets (unmapped lock entries trigger whole-catalogue CI)');
});
