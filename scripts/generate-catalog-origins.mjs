#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
import {
  CATALOG_ORIGINS_PATH,
  buildCatalogOrigins,
  formatCatalogOrigins,
  generateCatalogOrigins,
} from './lib/catalog-origins.mjs';
import { loadAppsRegistry } from './lib/apps-registry.mjs';

const checkOnly = process.argv.includes('--check');
const registry = await loadAppsRegistry();
if (checkOnly) {
  const expected = formatCatalogOrigins(buildCatalogOrigins(registry));
  const actual = await readFile(CATALOG_ORIGINS_PATH, 'utf8').catch(() => null);
  if (actual !== expected) {
    console.error('packages/local-http/src/catalog-origins.json is out of date with registry/apps.yml. Run: node scripts/generate-catalog-origins.mjs');
    process.exit(1);
  }
  console.log('Verified packages/local-http/src/catalog-origins.json');
} else {
  const payload = await generateCatalogOrigins({ registry });
  console.log(`Wrote ${payload.origins.length} catalogue origins (${payload.computeOrigins.length} compute origins) to packages/local-http/src/catalog-origins.json`);
}
