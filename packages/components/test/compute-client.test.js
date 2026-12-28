import assert from 'node:assert/strict';
import test from 'node:test';
import { createComputeClient, ComputeError, describeConnectionError, normalizeBaseUrl } from '../src/compute/index.js';

function response(status, body, headers = {}) {
  const init = { status, headers: { 'content-type': 'application/json', ...headers } };
  return new Response(body === undefined ? null : JSON.stringify(body), init);
}

test('normalizeBaseUrl accepts what a clinician types', () => {
  assert.equal(normalizeBaseUrl('192.168.1.20:8765'), 'https://192.168.1.20:8765');
  assert.equal(normalizeBaseUrl('192.168.1.20'), 'https://192.168.1.20:8765');
  assert.equal(normalizeBaseUrl('https://compute.clinic.local:9000/'), 'https://compute.clinic.local:9000');
  assert.equal(normalizeBaseUrl('http://localhost:8765/api/v1/'), 'http://localhost:8765');
  assert.equal(normalizeBaseUrl('localhost'), 'http://localhost:8765');
  assert.equal(normalizeBaseUrl('https://example.org/compute/'), 'https://example.org/compute');
  assert.throws(() => normalizeBaseUrl(''), /Enter the address/);
  assert.throws(() => normalizeBaseUrl('ftp://x'), /http/);
});

test('explicit reverse proxy URLs keep their standard port through repeated normalization', async () => {
  for (const address of ['https://example.org/compute/', 'https://example.org:443/compute/api/v1/', 'http://example.org:80/compute/']) {
    const expected = `${new URL(address).protocol}//example.org/compute`;
    const normalized = normalizeBaseUrl(address);
    assert.equal(normalized, expected);
    const client = createComputeClient({
      baseUrl: normalized,
      fetch: async url => {
        assert.equal(url, `${expected}/api/v1/info`);
        return response(200, { service: 'neurodesk-compute', tools: [] });
      },
    });
    await client.info();
  }
});

test('the client sends the bearer token and multipart job submissions', async () => {
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({ url, init });
    if (url.endsWith('/api/v1/info')) return response(200, { service: 'neurodesk-compute', tools: [] });
    if (url.endsWith('/api/v1/jobs')) {
      const form = init.body;
      assert.ok(form instanceof FormData);
      assert.equal(JSON.parse(await form.get('spec').text()).tool, 'nesvor');
      assert.equal((await form.get('stack-0').text()), 'bytes');
      return response(202, { id: 'abc', status: 'queued', position: 0 });
    }
    return response(404, { error: { code: 'not-found', message: 'nope' } });
  };
  const client = createComputeClient({ baseUrl: 'https://server:8765/', token: 'secret', fetch });
  assert.equal(client.baseUrl, 'https://server:8765');
  const info = await client.info();
  assert.equal(info.service, 'neurodesk-compute');
  assert.equal(calls[0].init.headers.Authorization, 'Bearer secret');
  assert.equal(calls[0].init.cache, 'no-store');
  const submitted = await client.submit({ tool: 'nesvor' }, { 'stack-0': new Blob(['bytes']) });
  assert.equal(submitted.id, 'abc');
  await assert.rejects(client.job('zzz'), error => error instanceof ComputeError && error.code === 'not-found' && error.status === 404);
});

test('watch parses the event stream and resolves with the done payload', async () => {
  const stream = [
    'event: status\ndata: {"status":"running","position":0}\n\n',
    ': keepalive\n\n',
    'event: progress\ndata: {"fraction":0.4,"stage":"Reconstruction"}\n\n',
    'event: log\ndata: {"line":"hello","level":"info"}\n\n',
    'event: done\ndata: {"id":"abc","status":"succeeded","outputs":[{"name":"volume.nii.gz"}]}\n\n',
  ];
  const fetch = async url => {
    assert.match(url, /\/api\/v1\/jobs\/abc\/events$/);
    const body = new ReadableStream({
      start(controller) {
        for (const chunk of stream) controller.enqueue(new TextEncoder().encode(chunk));
        controller.close();
      },
    });
    return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };
  const client = createComputeClient({ baseUrl: 'https://server:8765', token: 't', fetch });
  const seen = [];
  const done = await client.watch('abc', {
    onStatus: event => seen.push(['status', event.status]),
    onProgress: event => seen.push(['progress', event.fraction]),
    onLog: event => seen.push(['log', event.line]),
  });
  assert.deepEqual(seen, [['status', 'running'], ['progress', 0.4], ['log', 'hello']]);
  assert.equal(done.status, 'succeeded');
  assert.equal(done.outputs[0].name, 'volume.nii.gz');
});

test('watch falls back to polling when the stream is unavailable and reports failures', async () => {
  let polls = 0;
  const fetch = async url => {
    if (url.endsWith('/events')) throw new TypeError('stream broke');
    polls += 1;
    const status = polls < 2 ? 'running' : 'failed';
    return response(200, { id: 'abc', status, position: 0, progress: 0.5, stage: 'x', error: status === 'failed' ? { code: 'tool-failed', message: 'exit 1' } : null });
  };
  const client = createComputeClient({ baseUrl: 'https://server:8765', token: 't', fetch });
  const logs = [];
  await assert.rejects(client.watch('abc', { onLog: event => logs.push(event.level) }), error => error.code === 'tool-failed' && error.message === 'exit 1' && error.job.status === 'failed');
  assert.ok(polls >= 2);
  assert.deepEqual(logs, ['warning']);
});

test('describeConnectionError explains mixed content, certificates, tokens and unreachable hosts', () => {
  const failed = new TypeError('Failed to fetch');
  const mixed = describeConnectionError(failed, { pageOrigin: 'https://webapps.neurodesk.org', baseUrl: 'http://192.168.1.20:8765' });
  assert.equal(mixed.code, 'mixed-content');
  assert.match(mixed.message, /HTTPS/);
  assert.match(mixed.message, /SSH tunnel at http:\/\/localhost:8765\./);
  assert.doesNotMatch(mixed.message, /server's own address/);
  const mixedCustomPort = describeConnectionError(failed, { pageOrigin: 'https://webapps.neurodesk.org', baseUrl: 'http://192.168.1.20:9123' });
  assert.equal(mixedCustomPort.code, 'mixed-content');
  assert.match(mixedCustomPort.message, /http:\/\/localhost:9123\./);
  const mixedDefaultPort = describeConnectionError(failed, { pageOrigin: 'https://webapps.neurodesk.org', baseUrl: 'http://192.168.1.20' });
  assert.equal(mixedDefaultPort.code, 'mixed-content');
  assert.match(mixedDefaultPort.message, /http:\/\/localhost:8765\./);
  const loopback = describeConnectionError(failed, { pageOrigin: 'https://webapps.neurodesk.org', baseUrl: 'http://localhost:8765' });
  assert.equal(loopback.code, 'unreachable');
  const tls = describeConnectionError(failed, { pageOrigin: 'https://webapps.neurodesk.org', baseUrl: 'https://192.168.1.20:8765' });
  assert.equal(tls.code, 'unreachable');
  // It never sends anyone to accept a certificate they have not checked.
  assert.match(tls.message, /own certificate, check and accept it first\. Clinical use needs a certificate that the browser already trusts/);
  assert.doesNotMatch(tls.message, /new tab|\/api\/v1/);
  assert.match(tls.message, /Local network access/i);
  assert.match(tls.message, /--allow-origin/);
  const desktop = describeConnectionError(failed, { pageOrigin: 'http://127.0.0.1:41234', baseUrl: 'https://pacs.clinic.local:8765', isDesktopOffline: true });
  assert.equal(desktop.code, 'unreachable');
  assert.match(desktop.message, /NEURODESK_COMPUTE_ORIGINS/);
  // The suite opens no other page and accepts no self-signed certificate.
  assert.match(desktop.message, /certificate that this computer trusts/);
  assert.doesNotMatch(desktop.message, /new tab/);
  const originDenied = describeConnectionError(new ComputeError('http-403', '403 Forbidden', { status: 403 }), {});
  assert.equal(originDenied.code, 'origin-denied');
  assert.match(originDenied.message, /--allow-origin/);
  const token = describeConnectionError(new ComputeError('unauthorized', 'nope', { status: 401 }), {});
  assert.equal(token.code, 'unauthorized');
  const invalid = describeConnectionError(new ComputeError('invalid-address', 'bad'), {});
  assert.equal(invalid.message, 'bad');
  const aborted = describeConnectionError(Object.assign(new Error('x'), { name: 'AbortError' }), {});
  assert.equal(aborted.code, 'cancelled');
});

test('a lost submission receipt retries with the same key and does not send cookies or follow redirects', async () => {
  const keys = [];
  const client = createComputeClient({ baseUrl: 'https://compute:8765', token: 'client-secret', fetch: async (_url, init) => {
    keys.push(init.headers['Idempotency-Key']);
    assert.equal(init.credentials, 'omit');
    assert.equal(init.redirect, 'error');
    if (keys.length === 1) throw new TypeError('Receipt lost');
    return response(202, { id: 'one-job' });
  } });
  const result = await client.submit({}, {}, { idempotencyKey: 'same-attempt' });
  assert.equal(result.id, 'one-job');
  assert.deepEqual(keys, ['same-attempt', 'same-attempt']);
});

test('pairing replaces the installation code with a client credential and disconnect clears it', async () => {
  const client = createComputeClient({ baseUrl: 'https://compute:8765', fetch: async (url, init) => {
    if (url.endsWith('/pair')) {
      assert.deepEqual(JSON.parse(init.body), { code: 'installation-code' });
      assert.equal(init.headers.Authorization, undefined);
      return response(200, { token: 'owned-client', clientId: 'owner' });
    }
    assert.equal(init.headers.Authorization, 'Bearer owned-client');
    return new Response(null, { status: 204 });
  } });
  await client.pair('installation-code');
  assert.equal(client.token, 'owned-client');
  await client.disconnect();
  assert.equal(client.token, '');
});

test('watch checks the job endpoint when a stream stalls without closing and settles on final state', async () => {
  const encoder = new TextEncoder();
  let streamCancelled = false;
  let polls = 0;
  const fetch = async (url, init) => {
    if (url.endsWith('/events')) {
      const body = new ReadableStream({
        start(controller) {
          controller.enqueue(encoder.encode('event: status\ndata: {"status":"running","position":0}\n\n'));
          controller.enqueue(encoder.encode('event: progress\ndata: {"fraction":0.65,"stage":"2D classification: iteration 131 of 200"}\n\n'));
          init.signal?.addEventListener('abort', () => {
            streamCancelled = true;
            controller.error(new DOMException('Aborted', 'AbortError'));
          }, { once: true });
        },
        cancel() {
          streamCancelled = true;
        },
      });
      return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    }
    if (url.endsWith('/jobs/abc')) {
      polls += 1;
      return response(200, { id: 'abc', status: 'succeeded', position: 0, progress: 1, stage: 'Finished', outputs: [{ name: 'out.star' }] });
    }
    return response(404, { error: { code: 'not-found', message: 'nope' } });
  };
  const client = createComputeClient({ baseUrl: 'https://server:8765', token: 't', fetch });
  const stages = [];
  const abort = new AbortController();
  const guard = setTimeout(() => abort.abort(new Error('watch hung on stalled stream')), 1000);
  try {
    const done = await client.watch(
      'abc',
      { onProgress: event => stages.push(event.stage) },
      { signal: abort.signal, streamIdleMs: 80, streamCheckMs: 50, pollIntervalMs: 20 },
    );
    assert.equal(done.status, 'succeeded');
    assert.ok(polls >= 1);
    assert.equal(streamCancelled, true);
    assert.equal(stages[0], '2D classification: iteration 131 of 200');
  } finally {
    clearTimeout(guard);
  }
});

test('watch checks the job endpoint when keepalives arrive without job news and final state wins over late progress', async () => {
  const encoder = new TextEncoder();
  let keepaliveTimer = null;
  let apiCalls = 0;
  const fetch = async (url, init) => {
    if (url.endsWith('/events')) {
      const body = new ReadableStream({
        start(controller) {
          controller.enqueue(encoder.encode('event: status\ndata: {"status":"running","position":0}\n\n'));
          controller.enqueue(encoder.encode('event: progress\ndata: {"fraction":0.65,"stage":"iteration 131"}\n\n'));
          keepaliveTimer = setInterval(() => {
            try { controller.enqueue(encoder.encode(': keepalive\n\n')); } catch { /* stream closed */ }
          }, 15);
          init.signal?.addEventListener('abort', () => {
            clearInterval(keepaliveTimer);
            try { controller.enqueue(encoder.encode('event: progress\ndata: {"fraction":0.66,"stage":"iteration 132"}\n\n')); } catch { /* stream closed */ }
            try { controller.error(new DOMException('Aborted', 'AbortError')); } catch { /* stream closed */ }
          }, { once: true });
        },
        cancel() {
          clearInterval(keepaliveTimer);
        },
      });
      return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    }
    if (url.endsWith('/jobs/abc')) {
      apiCalls += 1;
      return response(200, { id: 'abc', status: 'succeeded', position: 0, progress: 1, stage: 'Finished', outputs: [] });
    }
    return response(404, { error: { code: 'not-found', message: 'nope' } });
  };
  const client = createComputeClient({ baseUrl: 'https://server:8765', token: 't', fetch });
  const stages = [];
  const abort = new AbortController();
  const guard = setTimeout(() => abort.abort(new Error('watch hung despite keepalives')), 1000);
  try {
    const done = await client.watch(
      'abc',
      { onProgress: event => stages.push(event.stage) },
      { signal: abort.signal, streamIdleMs: 400, streamCheckMs: 50, pollIntervalMs: 20 },
    );
    assert.equal(done.status, 'succeeded');
    assert.ok(apiCalls >= 1);
    assert.ok(!stages.includes('iteration 132'), 'late stale progress must not fire after terminal state');
  } finally {
    clearInterval(keepaliveTimer);
    clearTimeout(guard);
  }
});

test('cancel wakes a stalled watch so cancelled jobs do not stay stuck in cancelling', async () => {
  const encoder = new TextEncoder();
  let status = 'running';
  const fetch = async (url, init) => {
    if (url.endsWith('/events')) {
      const body = new ReadableStream({
        start(controller) {
          controller.enqueue(encoder.encode('event: status\ndata: {"status":"running","position":0}\n\n'));
          init.signal?.addEventListener('abort', () => {
            try { controller.error(new DOMException('Aborted', 'AbortError')); } catch { /* stream closed */ }
          }, { once: true });
        },
      });
      return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    }
    if (url.endsWith('/cancel')) {
      status = 'cancelling';
      setTimeout(() => { status = 'cancelled'; }, 30);
      return response(200, { id: 'abc', status: 'cancelling', position: 0, progress: 0.4, stage: 'Running', outputs: [] });
    }
    if (url.endsWith('/jobs/abc')) {
      return response(200, { id: 'abc', status, position: 0, progress: 0.4, stage: 'Running', outputs: [] });
    }
    return response(404, { error: { code: 'not-found', message: 'nope' } });
  };
  const client = createComputeClient({ baseUrl: 'https://server:8765', token: 't', fetch });
  const statuses = [];
  const abort = new AbortController();
  const guard = setTimeout(() => abort.abort(new Error('watch hung after cancel')), 1500);
  try {
    const watching = client.watch(
      'abc',
      { onStatus: event => statuses.push(event.status) },
      { signal: abort.signal, streamIdleMs: 10000, streamCheckMs: 10000, pollIntervalMs: 20 },
    );
    await new Promise(resolve => setTimeout(resolve, 20));
    await client.cancel('abc');
    await assert.rejects(watching, error => error instanceof ComputeError && error.code === 'cancelled' && error.job?.status === 'cancelled');
    assert.ok(statuses.includes('cancelling'));
  } finally {
    clearTimeout(guard);
  }
});

test('watch survives a brief server restart by retrying transient poll errors until the server returns', async () => {
  const encoder = new TextEncoder();
  let polls = 0;
  const fetch = async url => {
    if (url.endsWith('/events')) {
      // Server closes stream without done as it restarts.
      const body = new ReadableStream({
        start(controller) {
          controller.enqueue(encoder.encode('event: status\ndata: {"status":"running","position":0}\n\n'));
          controller.close();
        },
      });
      return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    }
    if (url.endsWith('/jobs/abc')) {
      polls += 1;
      if (polls <= 2) throw new TypeError('Failed to fetch');
      if (polls === 3) return response(503, { error: { code: 'runner-unavailable', message: 'restarting' } });
      if (polls === 4) return response(200, { id: 'abc', status: 'running', position: 0, progress: 0.8, stage: 'Iteration 160', outputs: [] });
      return response(200, { id: 'abc', status: 'succeeded', position: 0, progress: 1, stage: 'Finished', outputs: [] });
    }
    return response(404, { error: { code: 'not-found', message: 'nope' } });
  };
  const client = createComputeClient({ baseUrl: 'https://server:8765', token: 't', fetch });
  const logs = [];
  const done = await client.watch(
    'abc',
    { onLog: event => logs.push(event.line) },
    { pollIntervalMs: 15, pollRetryMs: 1000, pollBackoffMs: 15 },
  );
  assert.equal(done.status, 'succeeded');
  assert.equal(polls, 5);
  assert.ok(logs.some(line => /retrying/i.test(line)));
});

test('watch fails immediately on non-transient poll errors and after the restart retry window expires', async () => {
  let unauthorizedPolls = 0;
  const unauthorized = createComputeClient({
    baseUrl: 'https://server:8765',
    token: 't',
    fetch: async url => {
      if (url.endsWith('/events')) throw new TypeError('stream dropped');
      unauthorizedPolls += 1;
      return response(401, { error: { code: 'unauthorized', message: 'revoked' } });
    },
  });
  await assert.rejects(
    unauthorized.watch('abc', {}, { pollIntervalMs: 10, pollRetryMs: 500, pollBackoffMs: 10 }),
    error => error instanceof ComputeError && error.status === 401,
  );
  assert.equal(unauthorizedPolls, 1);

  let downPolls = 0;
  const down = createComputeClient({
    baseUrl: 'https://server:8765',
    token: 't',
    fetch: async url => {
      if (url.endsWith('/events')) throw new TypeError('stream dropped');
      downPolls += 1;
      throw new TypeError('Failed to fetch');
    },
  });
  await assert.rejects(
    down.watch('abc', {}, { pollIntervalMs: 10, pollRetryMs: 60, pollBackoffMs: 15 }),
    error => error instanceof TypeError,
  );
  assert.ok(downPolls >= 2);
});
