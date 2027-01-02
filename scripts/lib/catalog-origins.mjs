// Derives the canonical hosted catalogue origins from registry/apps.yml so
// agent-server, desktop, compute-server (Rust), and test helpers share one list.
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { loadAppsRegistry, primaryCatalog, repoRoot } from './apps-registry.mjs';

export const LEGACY_COMPUTE_ORIGINS = Object.freeze(['https://neurodesk.github.io']);
export const CATALOG_ORIGINS_PATH = join(repoRoot, 'packages/local-http/src/catalog-origins.json');

export function buildCatalogOrigins(registry) {
  const primary = `https://${primaryCatalog(registry).host}`;
  const catalogs = registry.site.catalogs.map((catalog) => ({
    id: catalog.id,
    origin: `https://${catalog.host}`,
  }));
  const origins = catalogs.map((entry) => entry.origin);
  const computeOrigins = [
    ...origins,
    ...LEGACY_COMPUTE_ORIGINS.filter((origin) => !origins.includes(origin)),
  ];
  return {
    schemaVersion: 1,
    primary,
    catalogs,
    origins,
    computeOrigins,
  };
}

export function formatCatalogOrigins(payload) {
  return `${JSON.stringify(payload, null, 2)}\n`;
}

export async function generateCatalogOrigins({ outputPath = CATALOG_ORIGINS_PATH, registry } = {}) {
  const loaded = registry ?? await loadAppsRegistry();
  const payload = buildCatalogOrigins(loaded);
  const text = formatCatalogOrigins(payload);
  await writeFile(outputPath, text, 'utf8');
  return payload;
}

export async function readGeneratedCatalogOrigins(path = CATALOG_ORIGINS_PATH) {
  return JSON.parse(await readFile(path, 'utf8'));
}
