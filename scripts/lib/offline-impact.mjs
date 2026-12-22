import { isDeepStrictEqual as same } from 'node:util';

import { appInputs, assetClosure, modelManifestsByApp } from './offline-inputs.mjs';
export { OFFLINE_LOCK } from './offline-inputs.mjs';
export const OFFLINE_SOURCES = 'registry/offline-assets.sources.json';

// WorkspaceGraph records direct reads, including those made with join(repoRoot, ...).
// New readers need an ownership rule before it is safe to narrow either file.
const readers = new Set([
  'scripts/lib/offline-inputs.mjs',
  'apps/dicompare/upstream.json', // metadata documenting the inventory
  'apps/phantomkit/src/workers/pyodide-worker.js', // comment about the Python pin
  'apps/calmar/scripts/prepare_diffusion_examples.mjs',
  'apps/lightsheet-atlas/test/notice.test.js',
  'apps/seedseg/test/setup.test.mjs',
  'apps/white-matter-lesions/validation/browser-memory.mjs',
  'packages/bison/validation/cli-check.mjs',
  'packages/brain-extraction/validation/cli-check.mjs',
  'packages/brain2print/validation/cases.mjs',
  'packages/deface/validation/cases.mjs',
  'packages/dicompare/scripts/sync-python-manifest.mjs',
  'packages/dicompare/validation/example.mjs',
  'packages/lcmodel/validation/reference.mjs',
  'packages/lst-ai/validation/cli-check.mjs',
  'packages/nesvor/src/registration/verify-pipeline.mjs',
  'packages/synthstrip/test/model.test.js',
  'packages/totalsegmentator/validation/cli-check.mjs',
  'packages/white-matter-lesions/validation/cli-check.mjs',
  'scripts/lib/e2e-test-data.mjs',
  'scripts/desktop/scientific-evidence.mjs',
  // Only the standalone CLI reads the inventory to choose model packs.
  // check:integration verifies that matrix for every catalogue on every plan.
  'scripts/desktop/suite.mjs',
  'scripts/fetch-example-cache.mjs',
  'scripts/audit-interfaces.mjs',
  'scripts/verify-nesvor-browser.mjs',
  'scripts/verify-nesvor-real.mjs',
  'test-utils/registration-similarity.mjs',
]);

const object = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const keys = (a, b) => new Set([...Object.keys(a), ...Object.keys(b)]);

const pinFields = new Set(['url', 'sha256', 'bytes', 'kind', 'license', 'path', 'contentType']);
const textValue = (value) => typeof value === 'string' && value.length > 0;

function validPin(pin, sources) {
  return object(pin) && textValue(sources ? pin.url : pin.sha256)
    && Object.entries(pin).every(([key, value]) => {
      if (!sources && key === 'dependencies') return Array.isArray(value) && value.every(textValue);
      if (key === 'license' || key === 'contentType') return value === null || typeof value === 'string';
      if (key === 'bytes') return Number.isSafeInteger(value) && value >= 0;
      return pinFields.has(key) && textValue(value);
    });
}

function parseInventory(text, sources) {
  const { schemaVersion, apps, ...rest } = JSON.parse(text);
  if (schemaVersion !== 1 || !object(apps)) throw new Error('invalid offline inventory');
  if (sources) {
    if (!object(rest.python) || !Array.isArray(rest.exclusions) || Object.keys(rest).length !== 2) throw new Error('unknown offline source fields');
  } else {
    if (!object(rest.assets) || Object.keys(rest).length !== 1) throw new Error('unknown offline lock fields');
    for (const [url, pin] of Object.entries(rest.assets)) {
      if (!url || !validPin(pin, false)) throw new Error('invalid asset record');
    }
  }
  for (const list of Object.values(apps)) {
    if (!Array.isArray(list) || !list.every((item) => sources ? validPin(item, true) : textValue(item))) throw new Error('invalid app assets');
  }
  return { apps, ...rest };
}

const indexes = new WeakMap();
function inputIndex(graph, registry) {
  if (!indexes.has(graph)) {
    const unknown = [...graph.offlineReaders].find((file) => !readers.has(file));
    if (unknown) throw new Error(`unmapped reader ${unknown}`);
    const manifests = modelManifestsByApp(graph.root);
    const inputs = new Map(registry.apps.map(({ id }) => [id, appInputs(graph.root, id, manifests).tokens]));
    indexes.set(graph, inputs);
  }
  return indexes.get(graph);
}

// A change to one record can affect all owners of its URL or digest, not
// just the app under which the source entry happened to change.
export function offlineImpact(path, manifest, graph, registry) {
  if (!manifest || !graph?.offlineReaders) return { shared: 'missing inventory comparison or reader index' };
  try {
    const sources = path === OFFLINE_SOURCES;
    const [old, now] = [manifest.before, manifest.after].map((text) => parseInventory(text, sources));
    if (!same(old.python, now.python) || !same(old.exclusions, now.exclusions)) return { shared: 'global Python or exclusion settings changed' };
    const inputs = inputIndex(graph, registry);
    const owners = new Set();
    const urls = new Set();
    const digests = new Set();
    const mark = (url, ...pins) => {
      urls.add(url);
      for (const pin of pins) if (pin?.sha256) digests.add(pin.sha256);
    };
    if (!sources) {
      for (const url of keys(old.assets, now.assets)) {
        const pins = [old.assets[url], now.assets[url]];
        if (same(...pins)) continue;
        if (pins.some((pin) => pin?.kind?.startsWith('python-'))) return { shared: 'a Python runtime or wheel changed' };
        mark(url, ...pins);
      }
    }
    for (const id of keys(old.apps, now.apps)) {
      const a = old.apps[id];
      const b = now.apps[id];
      if (same(a, b)) continue;
      if (!inputs.has(id)) return { shared: `removed or unknown owner ${id}` };
      owners.add(id);
    }
    if (sources) {
      // Adding a second reference to an identical pin changes only membership.
      // A different record for a shared URL changes the pin for all readers.
      const byUrl = (inventory) => {
        const index = new Map();
        for (const pin of Object.values(inventory.apps).flat()) {
          if (!pin.url) throw new Error('empty source URL');
          if (!index.has(pin.url)) index.set(pin.url, []);
          const records = index.get(pin.url);
          if (!records.some((item) => same(item, pin))) records.push(pin);
        }
        return index;
      };
      const previous = byUrl(old);
      const current = byUrl(now);
      for (const url of new Set([...previous.keys(), ...current.keys()])) {
        if (!same(previous.get(url), current.get(url))) mark(url, ...previous.get(url) ?? [], ...current.get(url) ?? []);
      }
    }
    const unowned = new Set(urls);
    for (const inventory of [old, now]) {
      for (const [id, list] of Object.entries(inventory.apps)) {
        const references = sources ? list.map((item) => item.url) : assetClosure(list, inventory.assets);
        for (const url of references) {
          if (!urls.has(url)) continue;
          unowned.delete(url);
          owners.add(id);
        }
        if (sources && list.some((pin) => digests.has(pin.sha256))) owners.add(id);
      }
    }
    for (const [id, tokens] of inputs) {
      for (const url of urls) {
        if (!tokens.has(url)) continue;
        owners.add(id);
        unowned.delete(url);
      }
      if ([...digests].some((digest) => tokens.has(digest))) owners.add(id);
    }
    if (!sources) {
      // Removing a stale non-Python lock entry referenced by neither side's
      // apps cannot affect unmentioned apps (any app matching its digest is
      // already in `owners`); adding or editing an unowned entry still widens.
      for (const url of [...unowned]) {
        if (Object.hasOwn(old.assets, url) && !Object.hasOwn(now.assets, url)) unowned.delete(url);
      }
    }
    if (unowned.size || [...owners].some((id) => !inputs.has(id))) return { shared: 'unmapped offline asset' };
    if ([...urls].some((url) => url.includes('lightsheet-atlas/atlas/allen_mouse_50um_annotation.nii.gz'))) owners.add('lightsheet-atlas');
    return { owners };
  } catch (error) {
    return { shared: error.message };
  }
}
