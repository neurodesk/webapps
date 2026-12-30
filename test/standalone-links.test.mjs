import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { checkLink, checkLinks, dockerImageUrl, parseBearerChallenge, standaloneLinks } from '../scripts/check-standalone-links.mjs';

const catalog = JSON.parse(await readFile(new URL('../registry/standalone.json', import.meta.url), 'utf8'));

test('Docker and OCI images become the registry tag or manifest URL that must exist', () => {
  assert.equal(dockerImageUrl('vnmd/ants_2.6.5:20261012'), 'https://hub.docker.com/v2/repositories/vnmd/ants_2.6.5/tags/20261012');
  assert.equal(dockerImageUrl('vnmd/topofit_0.5.1:candidate-1c96'), 'https://hub.docker.com/v2/repositories/vnmd/topofit_0.5.1/tags/candidate-1c96');
  assert.equal(dockerImageUrl('ubuntu'), 'https://hub.docker.com/v2/repositories/library/ubuntu/tags/latest');
  assert.equal(dockerImageUrl('docker.io/ubuntu:24.04'), 'https://hub.docker.com/v2/repositories/library/ubuntu/tags/24.04');
  assert.equal(dockerImageUrl('docker.io/vnmd/ants_2.6.5:20261012'), 'https://hub.docker.com/v2/repositories/vnmd/ants_2.6.5/tags/20261012');
  assert.equal(
    dockerImageUrl('vnmd/musclemap_1.4.0@sha256:fde084d6dd64c4eb467403fdd05f740999b103669ef095fed0f08438d81e2d7d'),
    'https://registry-1.docker.io/v2/vnmd/musclemap_1.4.0/manifests/sha256:fde084d6dd64c4eb467403fdd05f740999b103669ef095fed0f08438d81e2d7d',
  );
  assert.equal(
    dockerImageUrl('vnmd/musclemap_1.4.0:20260827@sha256:fde084d6dd64c4eb467403fdd05f740999b103669ef095fed0f08438d81e2d7d'),
    'https://registry-1.docker.io/v2/vnmd/musclemap_1.4.0/manifests/sha256:fde084d6dd64c4eb467403fdd05f740999b103669ef095fed0f08438d81e2d7d',
  );
  assert.equal(
    dockerImageUrl('ghcr.io/neurodesk/simcortex:2.0.0_20261127'),
    'https://ghcr.io/v2/neurodesk/simcortex/manifests/2.0.0_20261127',
  );
  assert.equal(
    dockerImageUrl('ghcr.io/neurodesk/simcortex@sha256:09da086a8ecd545fd1b6b5678239ef152ff0ed2b9a66268339418b734633811b'),
    'https://ghcr.io/v2/neurodesk/simcortex/manifests/sha256:09da086a8ecd545fd1b6b5678239ef152ff0ed2b9a66268339418b734633811b',
  );
  assert.equal(
    dockerImageUrl('quay.io/neurodesk/simcortex:2.0.0_20261127'),
    'https://quay.io/v2/neurodesk/simcortex/manifests/2.0.0_20261127',
  );
  assert.equal(
    dockerImageUrl('ghcr.io/neurodesk/simcortex'),
    'https://ghcr.io/v2/neurodesk/simcortex/manifests/latest',
  );
  assert.equal(
    dockerImageUrl('localhost:5000/neurodesk/app'),
    'https://localhost:5000/v2/neurodesk/app/manifests/latest',
  );
});

test('every link a Standalone dialog offers is checked, with where the catalog names it', () => {
  const links = standaloneLinks(catalog);
  const where = (url) => links.get(url) ?? [];
  for (const [id, suite] of Object.entries(catalog.suites)) {
    const path = `$.suites.${id}`;
    for (const [index, download] of suite.downloads.entries()) {
      assert.ok(where(download.url).includes(`${path}.downloads[${index}].url`), download.url);
    }
    if (suite.models) {
      assert.ok(where(suite.models.url).includes(`${path}.models.url`), suite.models.url);
      for (const [index, part] of (suite.models.parts ?? []).entries()) {
        assert.ok(where(part.url).includes(`${path}.models.parts[${index}].url`), part.url);
      }
    }
  }
  for (const [id, app] of Object.entries(catalog.apps)) {
    for (const download of app.downloads) {
      for (const file of download.parts || [download]) assert.ok(links.has(file.url), `${id}: ${file.url}`);
    }
    for (const [index, container] of app.containers.entries()) {
      if (container.apptainerUrl) assert.ok(where(container.apptainerUrl).includes(`$.apps.${id}.containers[${index}].apptainerUrl`), `${id}: ${container.apptainerUrl}`);
      if (container.dockerImage) assert.ok(where(dockerImageUrl(container.dockerImage)).includes(`$.apps.${id}.containers[${index}].dockerImage`), `${id}: ${container.dockerImage}`);
    }
    if (app.scanners?.openrecon) assert.ok(links.has(`https://github.com/neurodesk/openrecon/tree/main/recipes/${app.scanners.openrecon.recipe}`), id);
    for (const platformId of ['pride', 'signaworks']) {
      if (app.scanners?.[platformId]?.download?.url) assert.ok(links.has(app.scanners[platformId].download.url), `${id}: ${platformId}`);
    }
    if (app.computeServer?.download) assert.ok(links.has(app.computeServer.download.url), id);
    if (app.pacsGateway?.download) assert.ok(links.has(app.pacsGateway.download.url), id);
    if (app.pacsGateway?.documentation) assert.ok(links.has(app.pacsGateway.documentation), id);
  }
  for (const platformId of ['pride', 'signaworks']) {
    const meta = catalog.scanners[platformId];
    assert.ok(links.has(meta.releaseUrl), `${platformId}: releaseUrl`);
    assert.ok(links.has(meta.catalogUrl), `${platformId}: catalogUrl`);
    if (meta.adapter?.url) assert.ok(links.has(meta.adapter.url), `${platformId}: adapter.url`);
    if (meta.toolsBundle?.url) assert.ok(links.has(meta.toolsBundle.url), `${platformId}: toolsBundle.url`);
  }
  const simcortexImage = catalog.apps.simcortex.containers[0].dockerImage;
  const simcortexUrl = dockerImageUrl(simcortexImage);
  assert.match(simcortexUrl, /^https:\/\/ghcr\.io\/v2\/neurodesk\/simcortex\/manifests\//);
  assert.ok(
    where(simcortexUrl).includes('$.apps.simcortex.containers[0].dockerImage'),
    'GHCR images resolve against ghcr.io rather than Docker Hub',
  );
});

test('a link shared by several entries and files is checked once', () => {
  const entry = { apptainerUrl: 'https://example.test/a.simg', dockerImage: 'vnmd/a:1' };
  const links = standaloneLinks({ apps: { one: { containers: [entry] } } }, new Map(), 'standalone.json');
  standaloneLinks({ containers: { one: entry } }, links, 'neurocontainers.json');
  assert.deepEqual([...links.keys()], ['https://example.test/a.simg', 'https://hub.docker.com/v2/repositories/vnmd/a/tags/1']);
  assert.deepEqual(links.get('https://example.test/a.simg'), ['standalone.json.apps.one.containers[0].apptainerUrl', 'neurocontainers.json.containers.one.apptainerUrl']);
});

test('commands and plain names are not treated as links', () => {
  const links = standaloneLinks({ command: 'curl -X GET https://example.test/a.simg -O', apptainerName: 'a_1', url: 'http://insecure.test' });
  assert.equal(links.size, 0);
});

function fakeFetch(responses) {
  const calls = [];
  const fetcher = async (url, init) => {
    calls.push(`${init.method} ${url}`);
    const next = responses.shift();
    if (next instanceof Error) throw next;
    return { status: next, body: null };
  };
  return { calls, fetcher };
}

test('a missing link fails without retrying, and a refused HEAD falls back to GET', async () => {
  const missing = fakeFetch([404]);
  assert.deepEqual(await checkLink('https://example.test/gone', { fetcher: missing.fetcher, backoffMs: 0 }), { ok: false, status: 404 });
  assert.deepEqual(missing.calls, ['HEAD https://example.test/gone']);
  const refused = fakeFetch([405, 206]);
  assert.deepEqual(await checkLink('https://example.test/file', { fetcher: refused.fetcher, backoffMs: 0 }), { ok: true, status: 206 });
  assert.deepEqual(refused.calls, ['HEAD https://example.test/file', 'GET https://example.test/file']);
});

test('network errors and transient statuses are retried before a link fails', async () => {
  const flaky = fakeFetch([new TypeError('fetch failed', { cause: { code: 'ECONNRESET' } }), 503, 200]);
  assert.deepEqual(await checkLink('https://example.test/flaky', { fetcher: flaky.fetcher, backoffMs: 0 }), { ok: true, status: 200 });
  assert.equal(flaky.calls.length, 3);
  const down = fakeFetch([502, 502, 502]);
  assert.deepEqual(await checkLink('https://example.test/down', { fetcher: down.fetcher, backoffMs: 0, attempts: 3 }), { ok: false, status: 502 });
});

test('results keep the order and locations of the links checked', async () => {
  const statuses = { 'https://example.test/a': 200, 'https://example.test/b': 404 };
  const fetcher = async (url) => ({ status: statuses[url], body: null });
  const results = await checkLinks([{ url: 'https://example.test/a', where: ['x'] }, { url: 'https://example.test/b', where: ['y'] }], { fetcher, concurrency: 2, backoffMs: 0 });
  assert.deepEqual(results, [
    { url: 'https://example.test/a', where: ['x'], ok: true, status: 200 },
    { url: 'https://example.test/b', where: ['y'], ok: false, status: 404 },
  ]);
});

test('Bearer challenges become anonymous HTTPS token URLs', () => {
  assert.equal(
    parseBearerChallenge('Bearer realm="https://ghcr.io/token",service="ghcr.io",scope="repository:neurodesk/simcortex:pull"'),
    'https://ghcr.io/token?service=ghcr.io&scope=repository%3Aneurodesk%2Fsimcortex%3Apull',
  );
  assert.equal(
    parseBearerChallenge('Bearer realm="https://ghcr.io/token", service="ghcr.io", Basic realm="https://evil.test/login"'),
    'https://ghcr.io/token?service=ghcr.io',
  );
  assert.equal(
    parseBearerChallenge('Basic realm="https://other.test/login", Bearer realm="https://ghcr.io/token", service="ghcr.io"'),
    'https://ghcr.io/token?service=ghcr.io',
  );
  assert.equal(
    parseBearerChallenge('Negotiate, Bearer realm="https://ghcr.io/token"'),
    'https://ghcr.io/token',
  );
  assert.equal(
    parseBearerChallenge('Bearer realm = "https://ghcr.io/token", error_description = "a, \\"b\\"", scope = "repository:neurodesk/simcortex:pull"'),
    'https://ghcr.io/token?scope=repository%3Aneurodesk%2Fsimcortex%3Apull',
  );
  assert.equal(parseBearerChallenge('Basic realm="https://ghcr.io/token"'), null);
  assert.equal(parseBearerChallenge('Bearer realm="http://insecure.test/token"'), null);
  assert.equal(parseBearerChallenge('Bearer service="ghcr.io"'), null);
  assert.equal(parseBearerChallenge('Bearer realm="https://[invalid"'), null);
  assert.equal(parseBearerChallenge('Bearer realm="https://unterminated'), null);
  assert.equal(parseBearerChallenge(null), null);
});

test('OCI manifest checks exchange anonymous Bearer tokens on 401 and verify missing or denied images', async () => {
  const manifestUrl = 'https://ghcr.io/v2/neurodesk/simcortex/manifests/2.0.0_20261127';
  const tokenUrl = 'https://ghcr.io/token?service=ghcr.io&scope=repository%3Aneurodesk%2Fsimcortex%3Apull';
  const challenge = new Headers({
    'www-authenticate': 'Bearer realm="https://ghcr.io/token",service="ghcr.io",scope="repository:neurodesk/simcortex:pull"',
  });

  // Successful token exchange + HEAD 200
  const okCalls = [];
  const okFetcher = async (url, init) => {
    okCalls.push({ method: init.method, url, headers: init.headers });
    if (url === manifestUrl && !init.headers.authorization) return { status: 401, headers: challenge, body: null };
    if (url === tokenUrl) return { status: 200, json: async () => ({ token: 'tok-123' }), body: null };
    if (url === manifestUrl && init.headers.authorization === 'Bearer tok-123') return { status: 200, body: null };
    throw new Error(`Unexpected request: ${init.method} ${url}`);
  };
  assert.deepEqual(await checkLink(manifestUrl, { fetcher: okFetcher, backoffMs: 0 }), { ok: true, status: 200 });
  assert.equal(okCalls.length, 3);
  assert.match(okCalls[0].headers.accept, /application\/vnd\.oci\.image\.manifest\.v1\+json/);
  assert.equal(okCalls[2].headers.authorization, 'Bearer tok-123');

  // Missing tag returns 404 without retrying
  let missingAttempts = 0;
  const missingFetcher = async (url, init) => {
    if (url === manifestUrl && !init.headers.authorization) {
      missingAttempts += 1;
      return { status: 401, headers: challenge, body: null };
    }
    if (url === tokenUrl) return { status: 200, json: async () => ({ access_token: 'tok-404' }), body: null };
    if (url === manifestUrl && init.headers.authorization === 'Bearer tok-404') return { status: 404, body: null };
    throw new Error(`Unexpected request: ${init.method} ${url}`);
  };
  assert.deepEqual(await checkLink(manifestUrl, { fetcher: missingFetcher, backoffMs: 0 }), { ok: false, status: 404 });
  assert.equal(missingAttempts, 1);

  // Denied/nonexistent repo fails immediately on token 403
  let deniedAttempts = 0;
  const deniedFetcher = async (url, init) => {
    if (url === manifestUrl) {
      deniedAttempts += 1;
      return { status: 401, headers: challenge, body: null };
    }
    if (url === tokenUrl) return { status: 403, body: null };
    throw new Error(`Unexpected request: ${init.method} ${url}`);
  };
  assert.deepEqual(await checkLink(manifestUrl, { fetcher: deniedFetcher, backoffMs: 0 }), { ok: false, status: 403 });
  assert.equal(deniedAttempts, 1);

  // Transient 503 from token endpoint is retried and recovers
  let tokenCalls = 0;
  const flakyTokenFetcher = async (url, init) => {
    if (url === manifestUrl && !init.headers.authorization) return { status: 401, headers: challenge, body: null };
    if (url === tokenUrl) {
      tokenCalls += 1;
      return tokenCalls === 1 ? { status: 503, body: null } : { status: 200, json: async () => ({ token: 'tok-ok' }), body: null };
    }
    if (url === manifestUrl && init.headers.authorization === 'Bearer tok-ok') return { status: 200, body: null };
    throw new Error(`Unexpected request: ${init.method} ${url}`);
  };
  assert.deepEqual(await checkLink(manifestUrl, { fetcher: flakyTokenFetcher, backoffMs: 0 }), { ok: true, status: 200 });
  assert.equal(tokenCalls, 2);

  // Refused authenticated HEAD falls back to GET with auth + accept and without range
  const fallbackCalls = [];
  const fallbackFetcher = async (url, init) => {
    fallbackCalls.push({ method: init.method, url, headers: init.headers });
    if (url === manifestUrl && !init.headers.authorization) return { status: 401, headers: challenge, body: null };
    if (url === tokenUrl) return { status: 200, json: async () => ({ token: 'tok-get' }), body: null };
    if (url === manifestUrl && init.method === 'HEAD') return { status: 405, body: null };
    if (url === manifestUrl && init.method === 'GET') return { status: 200, body: null };
    throw new Error(`Unexpected request: ${init.method} ${url}`);
  };
  assert.deepEqual(await checkLink(manifestUrl, { fetcher: fallbackFetcher, backoffMs: 0 }), { ok: true, status: 200 });
  assert.equal(fallbackCalls[3].method, 'GET');
  assert.equal(fallbackCalls[3].headers.authorization, 'Bearer tok-get');
  assert.equal(fallbackCalls[3].headers.range, undefined);

  // Refused unauthenticated HEAD (405) followed by GET 401 exchanges a token and retries GET
  const getChallengeCalls = [];
  const getChallengeFetcher = async (url, init) => {
    getChallengeCalls.push({ method: init.method, url, headers: init.headers });
    if (url === manifestUrl && init.method === 'HEAD') return { status: 405, body: null };
    if (url === manifestUrl && init.method === 'GET' && !init.headers.authorization) return { status: 401, headers: challenge, body: null };
    if (url === tokenUrl) return { status: 200, json: async () => ({ token: 'tok-get-401' }), body: null };
    if (url === manifestUrl && init.method === 'GET' && init.headers.authorization === 'Bearer tok-get-401') return { status: 200, body: null };
    throw new Error(`Unexpected request: ${init.method} ${url}`);
  };
  assert.deepEqual(await checkLink(manifestUrl, { fetcher: getChallengeFetcher, backoffMs: 0 }), { ok: true, status: 200 });
  assert.equal(getChallengeCalls.length, 4);
  assert.equal(getChallengeCalls[3].method, 'GET');
  assert.equal(getChallengeCalls[3].headers.authorization, 'Bearer tok-get-401');
  assert.equal(getChallengeCalls[3].headers.range, undefined);

  // Cross-origin redirect sends authenticated retry to the redirected final URL
  const redirectedUrl = 'https://mirror.example/v2/neurodesk/simcortex/manifests/2.0.0_20261127';
  const redirectCalls = [];
  const redirectFetcher = async (url, init) => {
    redirectCalls.push({ method: init.method, url, headers: init.headers });
    if (url === manifestUrl && !init.headers.authorization) return { status: 401, url: redirectedUrl, headers: challenge, body: null };
    if (url === tokenUrl) return { status: 200, json: async () => ({ token: 'tok-redir' }), body: null };
    if (url === redirectedUrl && init.headers.authorization === 'Bearer tok-redir') return { status: 200, body: null };
    throw new Error(`Unexpected request: ${init.method} ${url}`);
  };
  assert.deepEqual(await checkLink(manifestUrl, { fetcher: redirectFetcher, backoffMs: 0 }), { ok: true, status: 200 });
  assert.equal(redirectCalls[2].url, redirectedUrl);
  assert.match(redirectCalls[2].headers.accept, /application\/vnd\.oci\.image\.manifest\.v1\+json/);

  // OCI 401 with no Bearer challenge fails immediately without retrying
  let bare401Calls = 0;
  const bare401Fetcher = async () => {
    bare401Calls += 1;
    return { status: 401, headers: new Headers(), body: null };
  };
  assert.deepEqual(await checkLink(manifestUrl, { fetcher: bare401Fetcher, backoffMs: 0 }), { ok: false, status: 401 });
  assert.equal(bare401Calls, 1);

  // Non-OCI 401 does not follow Bearer challenges, and non-OCI GET fallback keeps range and omits accept
  const plainCalls = [];
  const plainFetcher = async (url, init) => {
    plainCalls.push({ method: init.method, url, headers: init.headers });
    return { status: 401, headers: challenge, body: null };
  };
  assert.deepEqual(await checkLink('https://example.test/private', { fetcher: plainFetcher, backoffMs: 0 }), { ok: false, status: 401 });
  assert.deepEqual(plainCalls.map((call) => `${call.method} ${call.url}`), ['HEAD https://example.test/private']);
  const nonOciFallback = [];
  const nonOciFetcher = async (url, init) => {
    nonOciFallback.push({ method: init.method, headers: init.headers });
    return { status: init.method === 'HEAD' ? 405 : 206, body: null };
  };
  assert.deepEqual(await checkLink('https://example.test/archive.simg', { fetcher: nonOciFetcher, backoffMs: 0 }), { ok: true, status: 206 });
  assert.equal(nonOciFallback[1].headers.range, 'bytes=0-0');
  assert.equal(nonOciFallback[1].headers.accept, undefined);
});
