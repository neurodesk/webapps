import assert from 'node:assert/strict';
import test from 'node:test';
import { appUrl, catalogApps, findCatalog, loadAppsRegistry } from '../scripts/lib/apps-registry.mjs';
import { CATALOG_JSON_SCHEMA_VERSION, buildCatalogJson, renderCatalogJson } from '../scripts/lib/catalog-json.mjs';
import { loadStandalone } from '../scripts/lib/standalone.mjs';

const TOP_LEVEL_KEYS = ['schemaVersion', 'catalog', 'categories', 'apps'];
const CATALOG_KEYS = ['id', 'host', 'title', 'heading', 'description'];
const CATEGORY_KEYS = ['id', 'title', 'description'];
const REQUIRED_APP_KEYS = [
  'id', 'path', 'title', 'description', 'url', 'canonical', 'catalog',
  'categories', 'inputs', 'modalities', 'anatomy', 'hardware',
  'remoteCompute', 'hasCli', 'handoff', 'keywords',
];
const OPTIONAL_APP_KEYS = new Set(['resultInputs', 'localMounts']);

function assertCatalogPayloadShape(payload, registry, expectedApps, catalog = null) {
  assert.equal(payload.schemaVersion, CATALOG_JSON_SCHEMA_VERSION);
  assert.deepEqual(Object.keys(payload), TOP_LEVEL_KEYS);
  assert.deepEqual(Object.keys(payload.catalog), CATALOG_KEYS);
  assert.deepEqual(
    payload.apps.map(({ id }) => id).sort(),
    expectedApps.map(({ id }) => id).sort(),
  );

  const expectedCategoryIds = new Set(expectedApps.flatMap((app) => app.categories));
  const expectedCategories = registry.site.categories
    .filter(({ id }) => expectedCategoryIds.has(id))
    .sort((a, b) => a.title.localeCompare(b.title, 'en', { sensitivity: 'base' }) || a.id.localeCompare(b.id, 'en'));
  assert.deepEqual(
    payload.categories.map(({ id }) => id),
    expectedCategories.map(({ id }) => id),
  );
  for (const category of payload.categories) {
    assert.deepEqual(Object.keys(category), CATEGORY_KEYS);
  }

  for (const entry of payload.apps) {
    const source = expectedApps.find(({ id }) => id === entry.id);
    const keys = Object.keys(entry);
    assert.deepEqual(keys.filter((key) => !OPTIONAL_APP_KEYS.has(key)), REQUIRED_APP_KEYS);
    assert.equal(entry.url, catalog ? appUrl(registry, source, catalog) : appUrl(registry, source));
    assert.equal(entry.canonical, appUrl(registry, source));
    assert.equal(entry.catalog, source.catalog);
    assert.equal('support_status' in entry, false);
    assert.equal('experimental' in entry, false);
    assert.equal(typeof entry.hasCli, 'boolean');
    assert.equal(typeof entry.remoteCompute, 'boolean');
    assert.deepEqual(entry.resultInputs, source.result_inputs?.length ? [...source.result_inputs] : undefined);
    assert.equal(entry.localMounts, source.local_mounts || undefined);
  }
}

test('catalog.json emits every app of a projected catalogue with public metadata only', async () => {
  const registry = await loadAppsRegistry();
  const standalone = await loadStandalone(registry);

  for (const catalog of registry.site.catalogs) {
    const expectedApps = catalogApps(registry, catalog);
    const payload = JSON.parse(renderCatalogJson(registry, standalone, catalog));

    assert.equal(payload.catalog.id, catalog.id);
    assert.equal(payload.catalog.host, catalog.host);
    assertCatalogPayloadShape(payload, registry, expectedApps, catalog);
  }
});

test('catalog.json reports CLI, remote compute, handoff, and localMounts flags accurately', async () => {
  const registry = await loadAppsRegistry();
  const standalone = await loadStandalone(registry);
  const neuro = findCatalog(registry, 'neuro');
  const parsed = JSON.parse(renderCatalogJson(registry, standalone, neuro));

  const byId = new Map(parsed.apps.map((entry) => [entry.id, entry]));
  assert.equal(byId.get('synthseg')?.hasCli, true);
  assert.equal(byId.get('zarro')?.hasCli, false);
  assert.equal(byId.get('nesvor')?.remoteCompute, true);
  assert.equal(byId.get('histo2mri')?.remoteCompute, true);
  assert.equal(byId.get('niimath')?.remoteCompute, false);
  assert.equal(byId.get('pipeline-builder')?.handoff, 'none');
  assert.equal(byId.get('study-deidentify')?.localMounts, 'disabled');
  assert.equal(byId.get('zarro')?.url, 'https://webapps.neurodesk.org/zarro/');
  assert.equal(byId.get('zarro')?.canonical, 'https://microscopyapps.sciget.org/zarro/');

  const allPayload = JSON.parse(renderCatalogJson(registry, standalone));
  assert.equal(allPayload.catalog.id, 'all');
  assert.equal(allPayload.apps.length, registry.apps.length);
  assertCatalogPayloadShape(allPayload, registry, registry.apps);
  assert.deepEqual(buildCatalogJson(registry, standalone).catalog.id, 'all');
});
