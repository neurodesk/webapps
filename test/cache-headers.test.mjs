import assert from 'node:assert/strict';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { loadAppsRegistry, repoRoot } from '../scripts/lib/apps-registry.mjs';
import { headersFile, isolationHeaders } from '../scripts/lib/vite-app-config.mjs';

function parseHeadersFile(source) {
  const rules = [];
  let current = null;
  for (const rawLine of source.split(/\r?\n/)) {
    const line = rawLine.trimEnd();
    if (!line.trim() || line.trim().startsWith('#')) continue;
    if (!/^\s/.test(line)) {
      current = { pattern: line.trim(), headers: [] };
      rules.push(current);
      continue;
    }
    assert.ok(current, `Header line before URL pattern: ${line}`);
    const colon = line.indexOf(':');
    assert.ok(colon > 0, `Malformed header line: ${line}`);
    current.headers.push([line.slice(0, colon).trim(), line.slice(colon + 1).trim()]);
  }
  return rules;
}

function patternToRegex(pattern) {
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
  const withPlaceholders = escaped.replace(/:[A-Za-z0-9_]+/g, '[^/]+');
  const withSplat = withPlaceholders.replace(/\*/g, '.*');
  return new RegExp(`^${withSplat}$`);
}

function matchedHeaders(rules, urlPath) {
  const result = new Map();
  for (const rule of rules) {
    if (!patternToRegex(rule.pattern).test(urlPath)) continue;
    for (const [name, value] of rule.headers) {
      const key = name.toLowerCase();
      const existing = result.get(key) ?? [];
      existing.push(value);
      result.set(key, existing);
    }
  }
  return result;
}

const rules = parseHeadersFile(headersFile);

test('_headers respects Cloudflare Workers static-asset limits and syntax', () => {
  assert.ok(rules.length > 0 && rules.length <= 100, `expected 1..100 rules, got ${rules.length}`);
  for (const rule of rules) {
    assert.ok(rule.pattern.startsWith('/'), `pattern must start with /: ${rule.pattern}`);
    const splats = (rule.pattern.match(/\*/g) ?? []).length;
    assert.ok(splats <= 1, `Cloudflare allows at most one splat per rule: ${rule.pattern}`);
    assert.ok(rule.headers.length > 0, `rule has no headers: ${rule.pattern}`);
  }
});

test('_headers preserves global isolation, HSTS, and catalog CORS rules', () => {
  const rootHeaders = matchedHeaders(rules, '/');
  for (const [name, value] of Object.entries(isolationHeaders)) {
    assert.deepEqual(rootHeaders.get(name.toLowerCase()), [value]);
  }
  assert.deepEqual(rootHeaders.get('strict-transport-security'), ['max-age=31536000; includeSubDomains']);
  assert.equal(rootHeaders.has('cache-control'), false);

  const catalogHeaders = matchedHeaders(rules, '/catalog.json');
  assert.deepEqual(catalogHeaders.get('access-control-allow-origin'), ['*']);
  assert.equal(catalogHeaders.has('cache-control'), false);
});

test('_headers applies immutable caching only to SHA-256 content-addressed shared assets without overlap', async () => {
  const registry = await loadAppsRegistry();
  const sampleApp = registry.apps[0];
  assert.ok(sampleApp?.path);

  const immutablePaths = [
    '/_runtime/styles/0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef/shared.css',
    '/_runtime/chunks/0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef/shared.js',
  ];
  for (const path of immutablePaths) {
    const cc = matchedHeaders(rules, path).get('cache-control');
    assert.deepEqual(cc, ['public, max-age=31536000, immutable'], path);
  }

  const fontFiles = await readdir(join(repoRoot, 'site', 'fonts'));
  assert.ok(fontFiles.length > 0);
  for (const file of fontFiles) {
    const path = `/fonts/${file}`;
    const cc = matchedHeaders(rules, path).get('cache-control');
    assert.deepEqual(cc, ['public, max-age=86400, stale-while-revalidate=604800'], path);
  }
  assert.equal(matchedHeaders(rules, '/fonts/assets/x.woff2').get('cache-control').length, 1);

  for (const app of registry.apps) {
    assert.ok(!['assets', 'fonts', '_runtime'].includes(app.path), `app path collides with root rule: ${app.path}`);
    const cc = matchedHeaders(rules, `/${app.path}/assets/index-abc12345.js`).get('cache-control');
    assert.deepEqual(cc, ['public, max-age=3600, stale-while-revalidate=86400'], app.path);
  }

  const swrAssetPaths = [
    '/assets/landing-abc12345.js',
    `/${sampleApp.path}/assets/index-abc12345.js`,
    `/${sampleApp.path}/assets/style-def67890.css`,
  ];
  for (const path of swrAssetPaths) {
    const cc = matchedHeaders(rules, path).get('cache-control');
    assert.deepEqual(cc, ['public, max-age=3600, stale-while-revalidate=86400'], path);
  }

  const uncachedPaths = [
    '/',
    '/index.html',
    '/elsewhere.json',
    '/app-shell.js',
    `/${sampleApp.path}/`,
    `/${sampleApp.path}/index.html`,
    `/${sampleApp.path}/coi-serviceworker.js`,
    `/${sampleApp.path}/automation.json`,
    `/${sampleApp.path}/runtime-cache-manifest.${'a'.repeat(64)}.json`,
    '/_runtime/webapp-components/0.1.2/src/ui/index.js',
  ];
  for (const path of uncachedPaths) {
    const cc = matchedHeaders(rules, path).get('cache-control');
    assert.equal(cc, undefined, `${path} must not receive a Cache-Control override`);
  }
});
