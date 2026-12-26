import test from 'node:test';
import assert from 'node:assert/strict';
import { fetchModel } from '../src/worker/index.js';

// FIPS 180-2 test vector: SHA-256("abc").
const ABC = new TextEncoder().encode('abc');
const ABC_SHA256 = 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad';

const text = buffer => new TextDecoder().decode(buffer);
const respond = bytes => ({ ok: true, headers: new Map(), body: null, arrayBuffer: async () => Uint8Array.from(bytes).buffer });

function memoryCache(entries = {}) {
  const store = new Map(Object.entries(entries));
  return {
    store,
    get: async key => store.get(key) ?? null,
    set: async (key, value) => { store.set(key, value); },
    delete: async key => { store.delete(key); },
  };
}

test('a download whose SHA-256 matches the manifest is returned and cached', async () => {
  const cache = memoryCache();
  const bytes = await fetchModel(
    { url: '/model.onnx', cacheKey: 'model@1', integrity: { sha256: ABC_SHA256.toUpperCase(), bytes: 3 } },
    { fetch: async () => respond(ABC), cache },
  );
  assert.equal(text(bytes), 'abc');
  assert.equal(text(cache.store.get('model@1')), 'abc');
});

test('a download with the right size and the wrong bytes is rejected and never cached', async () => {
  const cache = memoryCache();
  await assert.rejects(
    fetchModel(
      { url: '/model.onnx', cacheKey: 'model@1', integrity: { sha256: ABC_SHA256, bytes: 3 } },
      { fetch: async () => respond(new TextEncoder().encode('abd')), cache },
    ),
    /SHA-256 mismatch/,
  );
  assert.equal(cache.store.size, 0);
});

test('a verified cache entry is served without touching the network', async () => {
  let requests = 0;
  const bytes = await fetchModel(
    { url: '/model.onnx', cacheKey: 'model@1', integrity: { sha256: ABC_SHA256 } },
    { fetch: async () => { requests += 1; return respond(ABC); }, cache: memoryCache({ 'model@1': ABC }) },
  );
  assert.equal(text(bytes), 'abc');
  assert.equal(requests, 0);
});

test('a corrupted cache entry is dropped and replaced by a fresh verified download', async () => {
  const cache = memoryCache({ 'model@1': new TextEncoder().encode('xyz') });
  const invalid = [];
  const bytes = await fetchModel(
    { url: '/model.onnx', cacheKey: 'model@1', integrity: { sha256: ABC_SHA256 } },
    { fetch: async () => respond(ABC), cache, onInvalidCache: error => invalid.push(error.message) },
  );
  assert.equal(text(bytes), 'abc');
  assert.equal(text(cache.store.get('model@1')), 'abc');
  assert.deepEqual(invalid, ['Model SHA-256 mismatch']);
});

test('mirrors are tried in order after a failed or refused request', async () => {
  const requested = [];
  const downloaded = [];
  const bytes = await fetchModel(
    { url: '/primary', urls: ['/primary', '/offline', '/mirror', '/unused'], integrity: { sha256: ABC_SHA256 } },
    {
      fetch: async url => {
        requested.push(url);
        if (url === '/primary') return { ok: false, status: 503 };
        if (url === '/offline') throw new TypeError('Failed to fetch');
        return respond(ABC);
      },
      onDownloaded: event => downloaded.push(event),
    },
  );
  assert.equal(text(bytes), 'abc');
  assert.deepEqual(requested, ['/primary', '/offline', '/mirror']);
  assert.deepEqual(downloaded, [{ url: '/mirror', bytes: 3 }]);
});

test('when every source fails the last failure is reported', async () => {
  await assert.rejects(
    fetchModel({ url: '/a', urls: ['/a', '/b'] }, { fetch: async url => ({ ok: false, status: url === '/a' ? 500 : 404 }) }),
    /Model download failed \(404\): \/b/,
  );
});

test('a download below the declared minimum size is reported as truncated', async () => {
  await assert.rejects(
    fetchModel({ url: '/model', integrity: { minBytes: 10 } }, { fetch: async () => respond(ABC) }),
    /truncated: expected at least 10 bytes, received 3/,
  );
});

test('a full cache does not fail a verified download', async () => {
  const cacheErrors = [];
  const bytes = await fetchModel(
    { url: '/model', integrity: { sha256: ABC_SHA256 } },
    {
      fetch: async () => respond(ABC),
      cache: { get: async () => null, set: async () => { throw new Error('QuotaExceededError'); } },
      onCacheError: error => cacheErrors.push(error.message),
    },
  );
  assert.equal(text(bytes), 'abc');
  assert.deepEqual(cacheErrors, ['QuotaExceededError']);
});

test('a rejected body cancellation preserves the actionable download error', async () => {
  await assert.rejects(fetchModel({ url: 'https://example.test/model' }, {
    fetch: async () => ({ ok: false, status: 503, headers: new Map(), body: {
      async cancel() { throw new Error('body already closed'); },
    } }),
  }), /Model download failed \(503\)/);
});

// A host that accepts the connection and then goes silent: the stall guard fails the download.
async function stallingServer() {
  const { createServer } = await import('node:http');
  const server = createServer((request, response) => {
    if (request.url === '/silent') return;
    response.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': '3' });
    response.write('a');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return {
    url: path => `http://127.0.0.1:${server.address().port}${path}`,
    close: () => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }),
  };
}

for (const [name, path] of [['never sends headers', '/silent'], ['sends headers and then stalls', '/stalled']]) {
  test(`a download from a host that ${name} fails with a TimeoutError within the stall window`, async t => {
    const server = await stallingServer();
    t.after(() => server.close());
    const started = Date.now();
    await assert.rejects(
      fetchModel({ url: server.url(path), cacheKey: 'stalled', integrity: { bytes: 3 } }, { cache: null, stallTimeout: 100 }),
      { name: 'TimeoutError' },
    );
    assert.ok(Date.now() - started < 5000);
  });
}

test('a cancelled stalled download reports the cancel, not a stall', async t => {
  const server = await stallingServer();
  t.after(() => server.close());
  const controller = new AbortController();
  const pending = fetchModel({ url: server.url('/stalled'), cacheKey: 'stalled', integrity: { bytes: 3 } }, { cache: null, signal: controller.signal, stallTimeout: 5000 });
  setTimeout(() => controller.abort(new DOMException('stop', 'AbortError')), 50);
  await assert.rejects(pending, { name: 'AbortError' });
});

test('finished downloads leave no abort listeners on a shared caller signal', async t => {
  const { createServer } = await import('node:http');
  const { getEventListeners } = await import('node:events');
  const server = createServer((request, response) => response.end('abc'));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  const url = `http://127.0.0.1:${server.address().port}/abc`;
  const controller = new AbortController();
  for (let i = 0; i < 6; i++) {
    const bytes = await fetchModel({ url, cacheKey: `abc-${i}`, integrity: { bytes: 3, sha256: ABC_SHA256 } }, { cache: null, signal: controller.signal, stallTimeout: 5000 });
    assert.equal(text(bytes), 'abc');
  }
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
});

test('transferRetries recovers from header stalls, mid-body stalls, and interrupted streams and caches verified bytes once', async t => {
  const { createServer } = await import('node:http');
  let headerCalls = 0;
  let bodyCalls = 0;
  let dropCalls = 0;
  const server = createServer((request, response) => {
    if (request.url === '/header-stall') {
      headerCalls += 1;
      if (headerCalls === 1) return;
      response.end('abc');
      return;
    }
    if (request.url === '/body-stall') {
      bodyCalls += 1;
      response.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': '3' });
      response.write('a');
      if (bodyCalls > 1) response.end('bc');
      return;
    }
    if (request.url === '/body-drop') {
      dropCalls += 1;
      response.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': '3' });
      response.flushHeaders();
      if (dropCalls === 1) {
        response.write('a', () => setTimeout(() => response.destroy(), 20));
      } else {
        response.end('abc');
      }
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  const base = `http://127.0.0.1:${server.address().port}`;

  for (const [path, expectedReason] of [
    ['/header-stall', 'stalled'],
    ['/body-stall', 'stalled'],
    ['/body-drop', 'interrupted'],
  ]) {
    const cache = memoryCache();
    let cacheWrites = 0;
    const set = cache.set;
    cache.set = async (key, value) => { cacheWrites += 1; return set(key, value); };
    const retries = [];
    const bytes = await fetchModel(
      { url: `${base}${path}`, cacheKey: `key:${path}`, integrity: { bytes: 3, sha256: ABC_SHA256 } },
      {
        cache,
        stallTimeout: 100,
        transferRetries: 1,
        baseDelay: 0,
        onRetry: event => retries.push(event),
      },
    );
    assert.equal(text(bytes), 'abc', path);
    assert.equal(cacheWrites, 1, `${path}: cache written once`);
    assert.deepEqual(retries, [{ status: 0, reason: expectedReason, attempt: 1, delay: 0 }], path);
  }
});

test('a stall is retried, and the next mirror tried, in a browser that hides the abort reason', async () => {
  // Safari rejects an aborted request with its own AbortError instead of signal.reason.
  const silent = signal => new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => reject(new DOMException('Fetch is aborted', 'AbortError')), { once: true });
  });
  const tried = [];
  const reasons = [];
  const bytes = await fetchModel(
    { url: '/primary', urls: ['/primary', '/mirror'], cacheKey: 'hidden-reason', integrity: { bytes: 3, sha256: ABC_SHA256 } },
    {
      cache: null,
      stallTimeout: 50,
      transferRetries: 1,
      baseDelay: 0,
      onRetry: ({ reason }) => reasons.push(reason),
      fetch: (url, { signal }) => {
        tried.push(url);
        return url === '/primary' ? silent(signal) : Promise.resolve(respond(ABC));
      },
    },
  );
  assert.equal(text(bytes), 'abc');
  assert.deepEqual(tried, ['/primary', '/primary', '/mirror']);
  assert.deepEqual(reasons, ['stalled']);
});

test('transferRetries stops at the limit, never retries 503/pre-header/SHA failures, and honors caller aborts', async t => {
  const server = await stallingServer();
  t.after(() => server.close());

  let silentCalls = 0;
  const silentFetch = (url, init) => {
    silentCalls += 1;
    return globalThis.fetch(url, init);
  };
  await assert.rejects(
    fetchModel(
      { url: server.url('/silent'), cacheKey: 'silent', integrity: { bytes: 3 } },
      { cache: null, fetch: silentFetch, stallTimeout: 60, transferRetries: 2, baseDelay: 0 },
    ),
    { name: 'TimeoutError' },
  );
  assert.equal(silentCalls, 3);

  for (const [label, failingFetch, expected] of [
    ['pre-header TypeError', async () => { throw new TypeError('Failed to fetch'); }, /Failed to fetch/],
    ['HTTP 503', async () => new Response('', { status: 503 }), /Model download failed \(503\)/],
    ['SHA mismatch', async () => respond(new TextEncoder().encode('abd')), /SHA-256 mismatch/],
  ]) {
    let calls = 0;
    await assert.rejects(
      fetchModel(
        { url: '/asset', cacheKey: label, integrity: { bytes: 3, sha256: ABC_SHA256 } },
        {
          cache: null,
          transferRetries: 2,
          baseDelay: 0,
          fetch: async () => { calls += 1; return failingFetch(); },
        },
      ),
      expected,
      label,
    );
    assert.equal(calls, 1, `${label} must not retry`);
  }

  // Caller abort during backoff wait rejects with caller reason and sends no second request.
  let abortWaitCalls = 0;
  const controller = new AbortController();
  const pending = fetchModel(
    { url: '/stalled', cacheKey: 'abort-wait' },
    {
      cache: null,
      signal: controller.signal,
      transferRetries: 2,
      baseDelay: 10_000,
      fetch: async () => {
        abortWaitCalls += 1;
        throw new DOMException('no data for 30 s', 'TimeoutError');
      },
      onRetry: () => {
        setTimeout(() => controller.abort(new DOMException('caller stop', 'AbortError')), 10);
      },
    },
  );
  await assert.rejects(pending, { name: 'AbortError', message: 'caller stop' });
  assert.equal(abortWaitCalls, 1);

  // A caller abort carrying a TimeoutError reason must not be misclassified as a stall retry.
  let callerTimeoutCalls = 0;
  const callerTimeout = new AbortController();
  await assert.rejects(
    fetchModel(
      { url: '/caller-timeout', cacheKey: 'caller-timeout' },
      {
        cache: null,
        signal: callerTimeout.signal,
        transferRetries: 2,
        baseDelay: 0,
        fetch: async () => {
          callerTimeoutCalls += 1;
          callerTimeout.abort(new DOMException('caller timeout', 'TimeoutError'));
          throw callerTimeout.signal.reason;
        },
      },
    ),
    { name: 'TimeoutError', message: 'caller timeout' },
  );
  assert.equal(callerTimeoutCalls, 1);

  // Body failures after 2xx headers never fall through to another mirror or requestFailureMessage.
  const triedUrls = [];
  await assert.rejects(
    fetchModel(
      { url: '/primary', urls: ['/primary', '/mirror'], cacheKey: 'body-no-mirror' },
      {
        cache: null,
        transferRetries: 1,
        baseDelay: 0,
        requestFailureMessage: 'all mirrors unreachable',
        fetch: async (url) => {
          triedUrls.push(url);
          return new Response(new ReadableStream({
            start(stream) { stream.error(new TypeError('network error')); },
          }));
        },
      },
    ),
    /network error/,
  );
  assert.deepEqual(triedUrls, ['/primary', '/primary']);
});
