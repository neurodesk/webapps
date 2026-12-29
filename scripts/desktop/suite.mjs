import { existsSync, realpathSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { catalogApps, findCatalog, loadAppsRegistry, primaryCatalog, repoRoot } from '../lib/apps-registry.mjs';

/** Whether any app served by this catalogue's suite declares a pinned model asset. */
export function suiteHasModels(registry, catalog, sources) {
  return catalogApps(registry, catalog).some(app => sources.apps[app.id]?.some(source => source.kind === 'model'));
}

/** The catalogue a desktop script builds the suite of, from its `--catalog` value: the primary catalogue by default. */
export function suiteCatalog(registry, id) {
  return id === undefined ? primaryCatalog(registry) : findCatalog(registry, id);
}

/** Filter registry catalogues from `--catalogs` (comma-separated ids, or "all"). */
export function selectSuiteCatalogs(registry, raw = 'all') {
  const value = String(raw ?? 'all').trim();
  if (!value || value === 'all') return registry.site.catalogs;
  const ids = [...new Set(value.split(',').map(part => part.trim()).filter(Boolean))];
  if (!ids.length) throw new Error('Expected at least one catalogue id or "all"');
  const known = new Map(registry.site.catalogs.map(catalog => [catalog.id, catalog]));
  const unknown = ids.filter(id => !known.has(id));
  if (unknown.length) throw new Error(`Unknown catalogue ids: ${unknown.join(', ')}`);
  return ids.map(id => known.get(id));
}

/** The GitHub release tag of a catalogue's suite. */
export function suiteTag(catalog, version) {
  return `${catalog.desktop.release}-v${version}`;
}

// The Apptainer SIF wraps the primary catalogue's Linux build only.
export function suitePlatforms(registry, catalog) {
  const platforms = ['macos-arm64', 'linux-x64', 'windows-x64'];
  return catalog.id === primaryCatalog(registry).id ? [...platforms, 'linux-x64-apptainer'] : platforms;
}

/**
 * electron-builder settings that give a catalogue's suite its own identity, so
 * suites install side by side: bundle id, product name, executable and archives.
 * Electron names the profile directory after the packaged package.json, so every
 * suite but the primary one gets its own `productName` there. The primary suite
 * keeps the `@neurodesk/desktop` profile its installed copies already use.
 */
export function builderConfig(registry, catalog) {
  const { desktop } = catalog;
  const primary = catalog.id === primaryCatalog(registry).id;
  return {
    appId: desktop.app_id,
    productName: desktop.product_name,
    executableName: desktop.executable,
    artifactName: `${desktop.release}-\${version}-\${os}-\${arch}.\${ext}`,
    ...(primary ? {} : { extraMetadata: { productName: desktop.product_name } }),
  };
}

// The standalone workflow's matrix: one suite per catalogue, the subset with a model pack, and the catalogue that also ships the Apptainer image.
if (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  const { values } = parseArgs({ options: { catalogs: { type: 'string', default: 'all' } } });
  const registry = await loadAppsRegistry();
  const sources = JSON.parse(await readFile(join(repoRoot, 'registry/offline-assets.sources.json'), 'utf8'));
  const suites = selectSuiteCatalogs(registry, values.catalogs).map(catalog => ({
    catalog: catalog.id,
    release: catalog.desktop.release,
    has_models: suiteHasModels(registry, catalog, sources),
  }));
  console.log(`suites=${JSON.stringify(suites)}`);
  console.log(`model_suites=${JSON.stringify(suites.filter(suite => suite.has_models))}`);
  console.log(`primary=${primaryCatalog(registry).id}`);
}
