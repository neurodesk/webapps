import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { loadAppsRegistry, repoRoot } from '../scripts/lib/apps-registry.mjs';
import {
  CATALOG_ORIGINS_PATH,
  buildCatalogOrigins,
  formatCatalogOrigins,
} from '../scripts/lib/catalog-origins.mjs';
import { computeBuiltinOrigins, hostedOrigin, hostedOrigins } from '../packages/local-http/src/origins.js';

test('generated catalog-origins.json matches every catalogue in registry/apps.yml', async () => {
  const registry = await loadAppsRegistry();
  const expected = buildCatalogOrigins(registry);
  const actualRaw = await readFile(CATALOG_ORIGINS_PATH, 'utf8');
  assert.equal(actualRaw, formatCatalogOrigins(expected));
  assert.equal(hostedOrigin, `https://${registry.site.domain}`);
  assert.deepEqual([...hostedOrigins], expected.origins);
  assert.deepEqual([...computeBuiltinOrigins], expected.computeOrigins);
  for (const catalog of registry.site.catalogs) {
    const origin = `https://${catalog.host}`;
    assert.ok(hostedOrigins.includes(origin), `hostedOrigins includes ${catalog.id} (${origin})`);
    assert.ok(computeBuiltinOrigins.includes(origin), `computeBuiltinOrigins includes ${catalog.id} (${origin})`);
  }
});

test('exes/compute-server generates BUILTIN_ORIGINS from catalog-origins.json without hardcoded single-catalogue allowlists', async () => {
  const cors = await readFile(join(repoRoot, 'exes/compute-server/src/cors.rs'), 'utf8');
  const buildRs = await readFile(join(repoRoot, 'exes/compute-server/build.rs'), 'utf8');
  assert.match(cors, /include!\(concat!\(env!\("OUT_DIR"\), "\/builtin_origins\.rs"\)\)/);
  assert.match(buildRs, /catalog-origins\.json/);
  assert.doesNotMatch(cors, /pub const BUILTIN_ORIGINS:/);
});

test('packages/local-http stays built-in-only so pre-install desktop tests work without node_modules', async () => {
  for (const rel of ['packages/local-http/src/origins.js', 'packages/local-http/src/node-http.js']) {
    const source = await readFile(join(repoRoot, rel), 'utf8');
    for (const match of source.matchAll(/^\s*(?:import|export)\b[^'"]*from\s*['"]([^'"]+)['"]/gm)) {
      const specifier = match[1];
      assert.ok(
        specifier.startsWith('node:') || specifier.startsWith('./') || specifier.startsWith('../'),
        `${rel} must import only Node built-ins or local files, found "${specifier}"`,
      );
    }
  }
});
