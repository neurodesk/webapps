import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { createComputeClient, ComputeError, describeConnectionError, isTransientError, normalizeBaseUrl } from '../src/compute/index.js';

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function flushMicrotasks() {
  return new Promise(resolve => setImmediate(resolve));
}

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

test('watch checks the job endpoint after 30 s without news and switches to polling after 45 s of silence', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const encoder = new TextEncoder();
  let streamAborted = false;
  let polls = 0;
  let jobStatus = 'running';
  const fetch = async (url, init) => {
    if (url.endsWith('/events')) {
      const body = new ReadableStream({
        start(controller) {
          controller.enqueue(encoder.encode('event: status\ndata: {"status":"running","position":0}\n\n'));
          controller.enqueue(encoder.encode('event: progress\ndata: {"fraction":0.65,"stage":"iteration 131"}\n\n'));
          init.signal?.addEventListener('abort', () => {
            streamAborted = true;
            try { controller.error(new DOMException('Aborted', 'AbortError')); } catch { /* stream closed */ }
          }, { once: true });
        },
        cancel() {
          streamAborted = true;
        },
      });
      return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    }
    if (url.endsWith('/jobs/abc')) {
      polls += 1;
      return response(200, { id: 'abc', status: jobStatus, position: 0, progress: jobStatus === 'succeeded' ? 1 : 0.7, stage: jobStatus === 'succeeded' ? 'Finished' : 'iteration 140', outputs: [] });
    }
    return response(404, { error: { code: 'not-found', message: 'nope' } });
  };
  const client = createComputeClient({ baseUrl: 'https://server:8765', token: 't', fetch });
  const stages = [];
  const watching = client.watch('abc', { onProgress: event => stages.push(event.stage) });
  await flushMicrotasks();
  assert.deepEqual(stages, ['iteration 131']);
  assert.equal(polls, 0);
  assert.equal(streamAborted, false);

  // At 30 s of silence, the independent check runs while the stream is still open.
  t.mock.timers.tick(30000);
  await flushMicrotasks();
  assert.equal(polls, 1);
  assert.equal(streamAborted, false);
  assert.deepEqual(stages, ['iteration 131', 'iteration 140']);

  // At 45 s of zero bytes, the silent stream is aborted and polling takes over immediately.
  jobStatus = 'succeeded';
  t.mock.timers.tick(15000);
  await flushMicrotasks();
  assert.equal(streamAborted, true);
  const done = await watching;
  assert.equal(done.status, 'succeeded');
  assert.ok(polls >= 2);
});

test('watch checks the job endpoint on schedule even while keepalives or a backlog of logs arrive', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const encoder = new TextEncoder();
  let controllerRef = null;
  let polls = 0;
  const fetch = async (url, init) => {
    if (url.endsWith('/events')) {
      const body = new ReadableStream({
        start(controller) {
          controllerRef = controller;
          controller.enqueue(encoder.encode('event: status\ndata: {"status":"running","position":0}\n\n'));
          controller.enqueue(encoder.encode('event: progress\ndata: {"fraction":0.65,"stage":"iteration 131"}\n\n'));
          init.signal?.addEventListener('abort', () => {
            try { controller.enqueue(encoder.encode('event: progress\ndata: {"fraction":0.66,"stage":"iteration 132"}\n\n')); } catch { /* stream closed */ }
            try { controller.error(new DOMException('Aborted', 'AbortError')); } catch { /* stream closed */ }
          }, { once: true });
        },
      });
      return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    }
    if (url.endsWith('/jobs/abc')) {
      polls += 1;
      return response(200, { id: 'abc', status: 'succeeded', position: 0, progress: 1, stage: 'Finished', outputs: [] });
    }
    return response(404, { error: { code: 'not-found', message: 'nope' } });
  };
  const client = createComputeClient({ baseUrl: 'https://server:8765', token: 't', fetch });
  const stages = [];
  const watching = client.watch('abc', { onProgress: event => stages.push(event.stage) });
  await flushMicrotasks();

  // Stream sends keepalives and log lines every 10 s; they must NEVER postpone the 30 s check.
  for (let i = 0; i < 3; i += 1) {
    t.mock.timers.tick(10000);
    controllerRef.enqueue(encoder.encode(`: keepalive\n\nevent: log\ndata: {"line":"dot ${i}","level":"info"}\n\n`));
    await flushMicrotasks();
  }
  assert.equal(polls, 1);
  const done = await watching;
  assert.equal(done.status, 'succeeded');
  assert.ok(!stages.includes('iteration 132'), 'late stale progress must not fire after terminal state');
});

test('a stalled GET while polling times out and retries, and cancel interrupts a stalled GET or retry pause', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  let pollCalls = 0;
  let firstAborted = false;
  let thirdAborted = false;
  let cancelStatus = 'cancelled';
  const thirdPoll = deferred();
  const fetch = async (url, init) => {
    if (url.endsWith('/events')) throw new TypeError('stream down');
    if (url.endsWith('/cancel')) {
      return response(200, { id: 'abc', status: cancelStatus, position: 0, progress: 0.4, stage: 'Running', outputs: [] });
    }
    if (url.endsWith('/jobs/abc')) {
      pollCalls += 1;
      if (pollCalls === 1) {
        // Stalled GET that never resolves until aborted by per-request timeout.
        return new Promise((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => {
            firstAborted = true;
            reject(init.signal.reason);
          }, { once: true });
        });
      }
      if (pollCalls === 2) {
        return response(200, { id: 'abc', status: 'running', position: 0, progress: 0.5, stage: 'Running', outputs: [] });
      }
      if (pollCalls === 3) {
        // Stalled GET that will be interrupted by cancel() returning cancelled, then tries to answer 404.
        init.signal?.addEventListener('abort', () => { thirdAborted = true; }, { once: true });
        return thirdPoll.promise;
      }
    }
    return response(404, { error: { code: 'not-found', message: 'nope' } });
  };
  const client = createComputeClient({ baseUrl: 'https://server:8765', token: 't', fetch });
  const watching = client.watch('abc', {});
  await flushMicrotasks();
  assert.equal(pollCalls, 1);

  // After 15 s request timeout, stalled GET #1 aborts; after 500 ms retry backoff, GET #2 runs and succeeds.
  t.mock.timers.tick(15000);
  await flushMicrotasks();
  assert.equal(firstAborted, true);
  t.mock.timers.tick(500);
  await flushMicrotasks();
  assert.equal(pollCalls, 2);

  // Next poll (GET #3) starts after 1500 ms and stalls; cancel() returns confirmed cancelled.
  t.mock.timers.tick(1500);
  await flushMicrotasks();
  assert.equal(pollCalls, 3);
  await client.cancel('abc');
  // Even if GET #3 resolves with 404 right after cancel confirmed cancelled, cancelled wins.
  thirdPoll.resolve(response(404, { error: { code: 'not-found', message: 'deleted' } }));
  await assert.rejects(watching, error => error instanceof ComputeError && error.code === 'cancelled' && error.job?.status === 'cancelled');
  assert.equal(thirdAborted, true);
});

test('in-flight check GETs do not emit callbacks or schedule more GETs after watch rejects with 401 or finishes with done', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const encoder = new TextEncoder();

  // Case 1: check GET is in flight when SSE finishes with `done`.
  let streamController = null;
  let heldCheck = deferred();
  let checkCount = 0;
  const eventsAfterDone = [];
  const clientDone = createComputeClient({
    baseUrl: 'https://server:8765',
    token: 't',
    fetch: async url => {
      if (url.endsWith('/events')) {
        const body = new ReadableStream({
          start(controller) {
            streamController = controller;
            controller.enqueue(encoder.encode('event: status\ndata: {"status":"running","position":0}\n\n'));
          },
        });
        return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
      }
      checkCount += 1;
      return heldCheck.promise;
    },
  });
  let doneSettled = false;
  const watchDone = clientDone.watch('abc', {
    onProgress: e => { if (doneSettled) eventsAfterDone.push(['progress', e]); },
    onStatus: e => { if (doneSettled) eventsAfterDone.push(['status', e]); },
  });
  await flushMicrotasks();
  t.mock.timers.tick(30000);
  await flushMicrotasks();
  assert.equal(checkCount, 1);
  streamController.enqueue(encoder.encode('event: done\ndata: {"id":"abc","status":"succeeded","outputs":[]}\n\n'));
  const result = await watchDone;
  doneSettled = true;
  assert.equal(result.status, 'succeeded');
  heldCheck.resolve(response(200, { id: 'abc', status: 'running', position: 0, progress: 0.2, stage: 'stale', outputs: [] }));
  await flushMicrotasks();
  t.mock.timers.tick(60000);
  await flushMicrotasks();
  assert.deepEqual(eventsAfterDone, []);
  assert.equal(checkCount, 1);

  // Case 2: check GET is in flight when SSE rejects with 401.
  const heldEvents = deferred();
  heldCheck = deferred();
  let authChecks = 0;
  const eventsAfter401 = [];
  const client401 = createComputeClient({
    baseUrl: 'https://server:8765',
    token: 't',
    fetch: async url => {
      if (url.endsWith('/events')) return heldEvents.promise;
      authChecks += 1;
      return heldCheck.promise;
    },
  });
  const watch401 = client401.watch('abc', {
    onProgress: e => eventsAfter401.push(['progress', e]),
    onStatus: e => eventsAfter401.push(['status', e]),
  });
  await flushMicrotasks();
  t.mock.timers.tick(30000);
  await flushMicrotasks();
  assert.equal(authChecks, 1);
  heldEvents.resolve(response(401, { error: { code: 'unauthorized', message: 'revoked' } }));
  await assert.rejects(watch401, error => error instanceof ComputeError && error.status === 401);
  heldCheck.resolve(response(200, { id: 'abc', status: 'running', position: 0, progress: 0.3, stage: 'late', outputs: [] }));
  await flushMicrotasks();
  t.mock.timers.tick(60000);
  await flushMicrotasks();
  assert.deepEqual(eventsAfter401, []);
  assert.equal(authChecks, 1);
});

test('a late non-final snapshot does not move progress or status backwards', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const encoder = new TextEncoder();
  let streamController = null;
  const heldCheck = deferred();
  const fetch = async url => {
    if (url.endsWith('/events')) {
      const body = new ReadableStream({
        start(controller) {
          streamController = controller;
          controller.enqueue(encoder.encode('event: status\ndata: {"status":"running","position":0}\n\n'));
          controller.enqueue(encoder.encode('event: progress\ndata: {"fraction":0.8,"stage":"iteration 160"}\n\n'));
        },
      });
      return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    }
    return heldCheck.promise;
  };
  const client = createComputeClient({ baseUrl: 'https://server:8765', token: 't', fetch });
  const statuses = [];
  const fractions = [];
  const watching = client.watch('abc', {
    onStatus: e => statuses.push(e.status),
    onProgress: e => fractions.push(e.fraction),
  });
  await flushMicrotasks();

  // Trigger the 30 s check; while it is in flight, the stream advances to 0.85.
  t.mock.timers.tick(30000);
  await flushMicrotasks();
  streamController.enqueue(encoder.encode('event: progress\ndata: {"fraction":0.85,"stage":"iteration 170"}\n\n'));
  await flushMicrotasks();

  // The stale snapshot arrives saying queued / 0.3; it must be dropped completely.
  heldCheck.resolve(response(200, { id: 'abc', status: 'queued', position: 1, progress: 0.3, stage: 'iteration 60', outputs: [] }));
  await flushMicrotasks();
  assert.deepEqual(statuses, ['running']);
  assert.deepEqual(fractions, [0.8, 0.85]);

  streamController.enqueue(encoder.encode('event: done\ndata: {"id":"abc","status":"succeeded","outputs":[]}\n\n'));
  const done = await watching;
  assert.equal(done.status, 'succeeded');
});

test('cancel runs a check immediately even during a backlog of log lines and suppresses late progress', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const encoder = new TextEncoder();
  let streamController = null;
  let status = 'running';
  let polls = 0;
  const fetch = async (url, init) => {
    if (url.endsWith('/events')) {
      const body = new ReadableStream({
        start(controller) {
          streamController = controller;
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
      return response(200, { id: 'abc', status: 'cancelling', position: 0, progress: 0.4, stage: 'Running', outputs: [] });
    }
    if (url.endsWith('/jobs/abc')) {
      polls += 1;
      return response(200, { id: 'abc', status, position: 0, progress: 0.4, stage: 'Running', outputs: [] });
    }
    return response(404, { error: { code: 'not-found', message: 'nope' } });
  };
  const client = createComputeClient({ baseUrl: 'https://server:8765', token: 't', fetch });
  const statuses = [];
  const progresses = [];
  const watching = client.watch('abc', {
    onStatus: event => statuses.push(event.status),
    onProgress: event => progresses.push(event.stage),
  });
  await flushMicrotasks();

  await client.cancel('abc');
  await flushMicrotasks();
  assert.ok(statuses.includes('cancelling'));
  assert.equal(polls, 1, 'cancel must trigger an immediate check');

  // Flood log lines and a late progress event; neither may postpone the next check or emit progress.
  streamController.enqueue(encoder.encode('event: progress\ndata: {"fraction":0.45,"stage":"stale after cancel"}\n\n'));
  for (let i = 0; i < 5; i += 1) {
    t.mock.timers.tick(300);
    streamController.enqueue(encoder.encode(`event: log\ndata: {"line":"backlog ${i}","level":"info"}\n\n`));
    await flushMicrotasks();
  }
  assert.deepEqual(progresses, [], 'progress events after confirmed cancelling are suppressed centrally');
  status = 'cancelled';
  t.mock.timers.tick(1500);
  await assert.rejects(watching, error => error instanceof ComputeError && error.code === 'cancelled' && error.job?.status === 'cancelled');
  assert.ok(polls >= 2);
});

test('a throwing onStatus callback fails only its own watch without rejecting cancel or blocking other watches', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const encoder = new TextEncoder();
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
      return response(200, { id: 'abc', status: 'cancelling', position: 0, progress: 0.4, stage: 'Running', outputs: [] });
    }
    return response(200, { id: 'abc', status: 'cancelled', position: 0, progress: 0.4, stage: 'Running', outputs: [] });
  };
  const client = createComputeClient({ baseUrl: 'https://server:8765', token: 't', fetch });
  const otherStatuses = [];
  const badWatch = client.watch('abc', {
    onStatus: event => {
      if (event.status === 'cancelling') throw new Error('callback boom');
    },
  });
  const goodWatch = client.watch('abc', {
    onStatus: event => otherStatuses.push(event.status),
  });
  await flushMicrotasks();

  const cancelled = await client.cancel('abc');
  assert.equal(cancelled.status, 'cancelling');
  await assert.rejects(badWatch, /callback boom/);
  assert.ok(otherStatuses.includes('cancelling'), 'second watch must still be notified');
  await assert.rejects(goodWatch, error => error instanceof ComputeError && error.code === 'cancelled');
});

test('watch survives HTTP 503 on initial stream connect and brief server restarts, but fails immediately on 401/404 and after retry expiry', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  let polls = 0;
  const restarting = createComputeClient({
    baseUrl: 'https://server:8765',
    token: 't',
    fetch: async url => {
      if (url.endsWith('/events')) {
        return response(503, { error: { code: 'runner-unavailable', message: 'starting' } });
      }
      polls += 1;
      if (polls <= 2) throw new TypeError('Failed to fetch');
      if (polls === 3) return response(503, { error: { code: 'runner-unavailable', message: 'restarting' } });
      if (polls === 4) return response(200, { id: 'abc', status: 'running', position: 0, progress: 0.8, stage: 'Iteration 160', outputs: [] });
      return response(200, { id: 'abc', status: 'succeeded', position: 0, progress: 1, stage: 'Finished', outputs: [] });
    },
  });
  const logs = [];
  const watching = restarting.watch('abc', { onLog: event => logs.push(event.line) });
  await flushMicrotasks();
  assert.equal(polls, 1);
  t.mock.timers.tick(500);
  await flushMicrotasks();
  assert.equal(polls, 2);
  t.mock.timers.tick(1000);
  await flushMicrotasks();
  assert.equal(polls, 3);
  t.mock.timers.tick(2000);
  await flushMicrotasks();
  assert.equal(polls, 4);
  t.mock.timers.tick(1500);
  const done = await watching;
  assert.equal(done.status, 'succeeded');
  assert.equal(polls, 5);
  assert.ok(logs.some(line => /retrying/i.test(line)));

  // 401 and 404 on initial stream reject immediately with zero polls.
  for (const status of [401, 404]) {
    let extraPolls = 0;
    const client = createComputeClient({
      baseUrl: 'https://server:8765',
      token: 't',
      fetch: async url => {
        if (url.endsWith('/events')) return response(status, { error: { code: status === 401 ? 'unauthorized' : 'not-found', message: 'nope' } });
        extraPolls += 1;
        return response(200, { id: 'abc', status: 'running', position: 0, progress: 0, stage: 'x', outputs: [] });
      },
    });
    await assert.rejects(client.watch('abc'), error => error instanceof ComputeError && error.status === status);
    assert.equal(extraPolls, 0);
  }

  // Persistent outage rejects after the 2-minute default retry window.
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
  const failing = down.watch('abc');
  // Prevent unhandled rejection while advancing timers.
  const settled = failing.then(() => null, error => error);
  for (let elapsed = 0; elapsed < 125000; elapsed += 3000) {
    t.mock.timers.tick(3000);
    await flushMicrotasks();
  }
  const err = await settled;
  assert.ok(err instanceof TypeError);
  assert.ok(downPolls >= 40);
});

test('delayed stream events cannot move status or progress behind a check, and finished-job replay suppresses progress', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const encoder = new TextEncoder();
  let streamController = null;
  const fetch = async url => {
    if (url.endsWith('/events')) {
      const body = new ReadableStream({
        start(controller) {
          streamController = controller;
          controller.enqueue(encoder.encode('event: status\ndata: {"status":"running","position":0}\n\n'));
        },
      });
      return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    }
    return response(200, { id: 'abc', status: 'running', position: 0, progress: 0.9, stage: 'iteration 180', outputs: [] });
  };
  const client = createComputeClient({ baseUrl: 'https://server:8765', token: 't', fetch });
  const statuses = [];
  const stages = [];
  const watching = client.watch('abc', {
    onStatus: e => statuses.push(e.status),
    onProgress: e => stages.push(e.stage),
  });
  await flushMicrotasks();

  // Check advances progress to iteration 180 (0.9).
  t.mock.timers.tick(30000);
  await flushMicrotasks();
  assert.deepEqual(statuses, ['running']);
  assert.deepEqual(stages, ['iteration 180']);

  // Delayed stream events arrive in order: queued -> running -> iteration 131 (0.65).
  streamController.enqueue(encoder.encode('event: status\ndata: {"status":"queued","position":1}\n\n'));
  streamController.enqueue(encoder.encode('event: status\ndata: {"status":"running","position":0}\n\n'));
  streamController.enqueue(encoder.encode('event: progress\ndata: {"fraction":0.65,"stage":"iteration 131"}\n\n'));
  await flushMicrotasks();
  assert.deepEqual(statuses, ['running']);
  assert.deepEqual(stages, ['iteration 180']);

  streamController.enqueue(encoder.encode('event: done\ndata: {"id":"abc","status":"succeeded","outputs":[]}\n\n'));
  const done = await watching;
  assert.equal(done.status, 'succeeded');

  // Finished-job replay: status=succeeded followed by progress and done must not emit progress.
  const replayProgress = [];
  const replayClient = createComputeClient({
    baseUrl: 'https://server:8765',
    token: 't',
    fetch: async () => {
      const body = new ReadableStream({
        start(controller) {
          controller.enqueue(encoder.encode('event: status\ndata: {"status":"succeeded","position":0}\n\n'));
          controller.enqueue(encoder.encode('event: progress\ndata: {"fraction":1,"stage":"Finished"}\n\n'));
          controller.enqueue(encoder.encode('event: done\ndata: {"id":"abc","status":"succeeded","outputs":[]}\n\n'));
          controller.close();
        },
      });
      return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    },
  });
  const replayDone = await replayClient.watch('abc', { onProgress: e => replayProgress.push(e) });
  assert.equal(replayDone.status, 'succeeded');
  assert.deepEqual(replayProgress, []);

  // Stream-only progress without any check passes as it comes (including stage resets).
  const streamStages = [];
  const streamOnlyClient = createComputeClient({
    baseUrl: 'https://server:8765',
    token: 't',
    fetch: async () => {
      const body = new ReadableStream({
        start(controller) {
          controller.enqueue(encoder.encode('event: status\ndata: {"status":"running","position":0}\n\n'));
          controller.enqueue(encoder.encode('event: progress\ndata: {"fraction":0.8,"stage":"stage 1"}\n\n'));
          controller.enqueue(encoder.encode('event: progress\ndata: {"fraction":0.2,"stage":"stage 2"}\n\n'));
          controller.enqueue(encoder.encode('event: done\ndata: {"id":"abc","status":"succeeded","outputs":[]}\n\n'));
          controller.close();
        },
      });
      return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    },
  });
  await streamOnlyClient.watch('abc', { onProgress: e => streamStages.push([e.fraction, e.stage]) });
  assert.deepEqual(streamStages, [[0.8, 'stage 1'], [0.2, 'stage 2']]);
});

test('cancel times out after 15 s when the POST hangs', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  let aborted = false;
  const client = createComputeClient({
    baseUrl: 'https://server:8765',
    token: 't',
    fetch: async (_url, init) => new Promise((_resolve, reject) => {
      init.signal?.addEventListener('abort', () => {
        aborted = true;
        reject(init.signal.reason);
      }, { once: true });
    }),
  });
  const pending = client.cancel('abc').then(() => null, error => error);
  t.mock.timers.tick(15000);
  const error = await pending;
  assert.equal(aborted, true);
  assert.equal(error?.name, 'TimeoutError');
});

test('a stalled error response body on the event stream aborts instead of hanging watch', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const stalledBody = deferred();
  let polls = 0;
  const client = createComputeClient({
    baseUrl: 'https://server:8765',
    token: 't',
    fetch: async url => {
      if (url.endsWith('/events')) {
        return { ok: false, status: 503, statusText: 'Service Unavailable', json: () => stalledBody.promise };
      }
      polls += 1;
      return response(200, { id: 'abc', status: 'succeeded', position: 0, progress: 1, stage: 'Done', outputs: [] });
    },
  });
  const watching = client.watch('abc');
  await flushMicrotasks();
  // Stream idle (45 s) aborts the stalled error body read so watch does not hang; check settles the job.
  t.mock.timers.tick(45000);
  const done = await watching;
  assert.equal(done.status, 'succeeded');
  assert.ok(polls >= 1);
});

test('an async watch callback that rejects settles the watch without an unhandled rejection', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const encoder = new TextEncoder();
  const unhandled = [];
  const onUnhandled = reason => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  try {
    const client = createComputeClient({
      baseUrl: 'https://server:8765',
      token: 't',
      fetch: async url => {
        if (url.endsWith('/events')) {
          const body = new ReadableStream({
            start(controller) {
              controller.enqueue(encoder.encode('event: status\ndata: {"status":"running","position":0}\n\n'));
            },
          });
          return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
        }
        return response(200, { id: 'abc', status: 'running', position: 0, progress: 0.1, stage: 'x', outputs: [] });
      },
    });
    await assert.rejects(
      client.watch('abc', { onStatus: async () => { throw new Error('async boom'); } }),
      /async boom/,
    );
    await flushMicrotasks();
    assert.deepEqual(unhandled, []);
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});

test('dicomWatchTransfer does not retry TimeoutError', async () => {
  let polls = 0;
  const client = createComputeClient({
    baseUrl: 'https://server:8765',
    token: 't',
    fetch: async url => {
      if (url.endsWith('/events')) throw new TypeError('stream unavailable');
      polls += 1;
      throw new DOMException('Request timed out', 'TimeoutError');
    },
  });
  await assert.rejects(client.dicomWatchTransfer('t1'), error => error?.name === 'TimeoutError');
  assert.equal(polls, 1);
});

test('ComputeJobStatus in index.d.ts includes cancelling', () => {
  const dts = readFileSync(new URL('../src/compute/index.d.ts', import.meta.url), 'utf8');
  assert.match(dts, /export type ComputeJobStatus = [^;]*'cancelling'/);
});

test('stream progress at the same fraction as a check cannot overwrite the check stage until fraction rises or a later check updates it', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const encoder = new TextEncoder();
  let streamController = null;
  let checkStage = 'final iteration';
  const fetch = async url => {
    if (url.endsWith('/events')) {
      const body = new ReadableStream({
        start(controller) {
          streamController = controller;
          controller.enqueue(encoder.encode('event: status\ndata: {"status":"running","position":0}\n\n'));
        },
      });
      return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    }
    return response(200, { id: 'abc', status: 'running', position: 0, progress: 0.9, stage: checkStage, outputs: [] });
  };
  const client = createComputeClient({ baseUrl: 'https://server:8765', token: 't', fetch });
  const stages = [];
  const watching = client.watch('abc', { onProgress: e => stages.push(e.stage) });
  await flushMicrotasks();

  // First check reports 0.9 / "final iteration".
  t.mock.timers.tick(30000);
  await flushMicrotasks();
  assert.deepEqual(stages, ['final iteration']);

  // Delayed stream event at the same fraction 0.9 with old text "iteration 40" must be dropped.
  streamController.enqueue(encoder.encode('event: progress\ndata: {"fraction":0.9,"stage":"iteration 40"}\n\n'));
  await flushMicrotasks();
  assert.deepEqual(stages, ['final iteration']);

  // A later check at the same fraction 0.9 with a newer stage updates the stage.
  checkStage = 'post-step';
  t.mock.timers.tick(30000);
  await flushMicrotasks();
  assert.deepEqual(stages, ['final iteration', 'post-step']);

  // Once stream fraction rises above 0.9, stream updates flow again (including same-fraction stage changes).
  streamController.enqueue(encoder.encode('event: progress\ndata: {"fraction":0.95,"stage":"writing map"}\n\n'));
  streamController.enqueue(encoder.encode('event: progress\ndata: {"fraction":0.95,"stage":"map ready"}\n\n'));
  streamController.enqueue(encoder.encode('event: done\ndata: {"id":"abc","status":"succeeded","outputs":[]}\n\n'));
  const done = await watching;
  assert.equal(done.status, 'succeeded');
  assert.deepEqual(stages, ['final iteration', 'post-step', 'writing map', 'map ready']);
});

test('a TypeError thrown from a watch callback is wrapped as non-transient with cause and original message', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const encoder = new TextEncoder();
  const makeClient = () => createComputeClient({
    baseUrl: 'https://server:8765',
    token: 't',
    fetch: async () => {
      const body = new ReadableStream({
        start(controller) {
          controller.enqueue(encoder.encode('event: status\ndata: {"status":"running","position":0}\n\n'));
        },
      });
      return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    },
  });

  const syncCause = new TypeError('sync callback bug');
  const syncErr = await makeClient().watch('abc', { onStatus: () => { throw syncCause; } }).then(() => null, err => err);
  assert.equal(syncErr?.message, 'sync callback bug');
  assert.equal(isTransientError(syncErr), false);
  assert.equal(syncErr?.cause, syncCause);

  const asyncCause = new TypeError('async callback bug');
  const asyncErr = await makeClient().watch('abc', { onStatus: async () => { throw asyncCause; } }).then(() => null, err => err);
  assert.equal(asyncErr?.message, 'async callback bug');
  assert.equal(isTransientError(asyncErr), false);
  assert.equal(asyncErr?.cause, asyncCause);
});
