import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ISOLATION_HEADERS,
  SECURITY_HEADERS,
  computeBuiltinOrigins,
  hostedOrigin,
  hostedOrigins,
  isAllowedLoopbackHost,
  isLoopbackOrigin,
  loopbackHostHeaders,
  mimeType,
  originAllowed,
  parseOriginList,
  safeRequestPathname,
  staticResponseHeaders,
} from '../src/node-http.js';

const EXPECTED_CATALOG_ORIGINS = [
  'https://webapps.neurodesk.org',
  'https://mskapps.sciget.org',
  'https://microscopyapps.sciget.org',
  'https://preclinicalapps.sciget.org',
  'https://dermatologyapps.sciget.org',
  'https://dentalapps.sciget.org',
  'https://genomicsapps.sciget.org',
  'https://datascienceapps.sciget.org',
  'https://omopapps.sciget.org',
];

test('canonical origins cover every Neurodesk and SciGet catalogue', () => {
  assert.equal(hostedOrigin, 'https://webapps.neurodesk.org');
  for (const origin of EXPECTED_CATALOG_ORIGINS) {
    assert.ok(hostedOrigins.includes(origin), `hostedOrigins includes ${origin}`);
    assert.ok(computeBuiltinOrigins.includes(origin), `computeBuiltinOrigins includes ${origin}`);
    assert.equal(originAllowed(origin, '127.0.0.1'), true, `originAllowed admits ${origin}`);
  }
  assert.deepEqual(
    [...computeBuiltinOrigins],
    [...EXPECTED_CATALOG_ORIGINS, 'https://neurodesk.github.io'],
  );
  assert.equal(originAllowed('https://evil.example', '127.0.0.1'), false);
  assert.equal(originAllowed('http://microscopyapps.sciget.org', '127.0.0.1'), false, 'HTTP downgrade refused');
  assert.equal(originAllowed('https://microscopyapps.sciget.org.evil.example', '127.0.0.1'), false);
});

test('loopback origin and Host header guards allow loopback and reject rebinding', () => {
  for (const origin of ['http://localhost:5173', 'https://127.0.0.1:8765', 'http://[::1]:4242']) {
    assert.equal(isLoopbackOrigin(origin), true, origin);
    assert.equal(originAllowed(origin, '127.0.0.1', []), true, origin);
  }
  for (const bad of ['ftp://localhost:5173', 'http://localhost.evil.example', 'not a url', null]) {
    assert.equal(isLoopbackOrigin(bad), false, String(bad));
  }
  assert.deepEqual(
    loopbackHostHeaders({ host: '127.0.0.1', port: 4242, extraHosts: ['custom.local:4242'] }),
    ['localhost:4242', '127.0.0.1:4242', '[::1]:4242', 'custom.local:4242'],
  );
  assert.equal(isAllowedLoopbackHost('127.0.0.1:4242', { port: 4242 }), true);
  assert.equal(isAllowedLoopbackHost('localhost:4242', { port: 4242 }), true);
  assert.equal(isAllowedLoopbackHost('[::1]:4242', { port: 4242 }), true);
  assert.equal(isAllowedLoopbackHost('rebound.example:4242', { port: 4242 }), false);
  assert.equal(isAllowedLoopbackHost('127.0.0.1:9999', { port: 4242 }), false);
});

test('parseOriginList normalizes absolute http(s) origins and rejects credentials or other schemes', () => {
  const parsed = parseOriginList(' http://127.0.0.1:8765/api , https://compute.local:8443/app ', { label: 'TEST_ORIGINS' });
  assert.deepEqual([...parsed], ['http://127.0.0.1:8765', 'https://compute.local:8443']);
  assert.throws(() => parseOriginList('ftp://compute.local', { label: 'TEST_ORIGINS' }), /TEST_ORIGINS.*http or https/);
  assert.throws(() => parseOriginList('https://user:pass@compute.local', { label: 'TEST_ORIGINS' }), /TEST_ORIGINS.*credentials/);
  assert.throws(() => parseOriginList('not-a-url', { label: 'TEST_ORIGINS' }), /TEST_ORIGINS.*not a URL/);
});

test('MIME types, isolation/security headers, and pathname decoding behave consistently', () => {
  assert.equal(mimeType('app.js'), 'text/javascript; charset=utf-8');
  assert.equal(mimeType('module.MJS'), 'text/javascript; charset=utf-8');
  assert.equal(mimeType('font.woff2'), 'font/woff2');
  assert.equal(mimeType('runtime.wasm'), 'application/wasm');
  assert.equal(mimeType('volume.nii.gz'), 'application/octet-stream');

  const headers = staticResponseHeaders({
    contentType: mimeType('index.html'),
    corp: 'same-origin',
    cacheControl: 'no-store',
    legacyNoCache: true,
  });
  assert.equal(headers['Content-Type'], 'text/html; charset=utf-8');
  assert.equal(headers['Cross-Origin-Opener-Policy'], ISOLATION_HEADERS['Cross-Origin-Opener-Policy']);
  assert.equal(headers['Cross-Origin-Embedder-Policy'], ISOLATION_HEADERS['Cross-Origin-Embedder-Policy']);
  assert.equal(headers['Cross-Origin-Resource-Policy'], 'same-origin');
  assert.equal(headers['X-Content-Type-Options'], SECURITY_HEADERS['X-Content-Type-Options']);
  assert.equal(headers['Cache-Control'], 'no-store');
  assert.equal(headers.Pragma, 'no-cache');
  assert.equal(headers.Expires, '0');

  assert.equal(safeRequestPathname('/apps/test%20name/index.html?x=1'), '/apps/test name/index.html');
  assert.equal(safeRequestPathname('/%E0%A4%A'), null);
  assert.equal(safeRequestPathname('http://['), null);
});
