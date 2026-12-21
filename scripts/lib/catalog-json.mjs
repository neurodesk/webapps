import { appUrl, catalogApps, primaryCatalog } from './apps-registry.mjs';

export const CATALOG_JSON_SCHEMA_VERSION = 1;

const compareByTitle = (a, b) => a.title.localeCompare(b.title, 'en', { sensitivity: 'base' })
  || a.id.localeCompare(b.id, 'en');

/**
 * Machine-readable public catalog payload emitted at `/catalog.json` for a
 * projected catalogue site (or the all-app assembly when `catalog` is omitted).
 * Internal fields such as `support_status` are intentionally excluded.
 */
export function buildCatalogJson(registry, standalone, catalog = null) {
  const apps = catalog ? catalogApps(registry, catalog) : registry.apps;
  const presentCategories = new Set(apps.flatMap((app) => app.categories));
  const categories = registry.site.categories
    .filter((category) => presentCategories.has(category.id))
    .sort(compareByTitle)
    .map(({ id, title, description }) => ({ id, title, description }));

  const hostCatalog = catalog ?? primaryCatalog(registry);
  const siteInfo = catalog
    ? {
      id: catalog.id,
      host: catalog.host,
      title: catalog.title,
      heading: catalog.heading,
      description: catalog.description,
    }
    : {
      id: 'all',
      host: hostCatalog.host,
      title: hostCatalog.title,
      heading: hostCatalog.heading,
      description: hostCatalog.description,
    };

  const entries = [...apps]
    .sort(compareByTitle)
    .map((app) => {
      const downloads = standalone?.apps?.[app.id]?.downloads ?? [];
      const entry = {
        id: app.id,
        path: app.path,
        title: app.title,
        description: app.description,
        url: catalog ? appUrl(registry, app, catalog) : appUrl(registry, app),
        canonical: appUrl(registry, app),
        catalog: app.catalog,
        categories: [...app.categories],
        inputs: [...app.inputs],
        modalities: [...app.modalities],
        anatomy: [...app.anatomy],
        hardware: app.hardware,
        remoteCompute: app.remote_compute === true,
        hasCli: downloads.some(({ kind }) => kind === 'cli'),
        handoff: app.handoff ?? 'nifti',
        keywords: [...app.keywords],
      };
      if (Array.isArray(app.result_inputs) && app.result_inputs.length > 0) {
        entry.resultInputs = [...app.result_inputs];
      }
      if (app.local_mounts) {
        entry.localMounts = app.local_mounts;
      }
      return entry;
    });

  return {
    schemaVersion: CATALOG_JSON_SCHEMA_VERSION,
    catalog: siteInfo,
    categories,
    apps: entries,
  };
}

export function renderCatalogJson(registry, standalone, catalog = null) {
  return `${JSON.stringify(buildCatalogJson(registry, standalone, catalog), null, 2)}\n`;
}
