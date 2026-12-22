import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import { generateText } from 'ai';
import {
  createNeurodeskFetch,
  isRetryableNeurodeskStatus,
  neurodeskRequest,
  parseRetryAfterMs,
} from '../test-utils/neurodesk-request.mjs';

test('Neurodesk requests remove screenshots while preserving semantic text and tool results', () => {
  const body = {
    model: 'neurodesk',
    max_tokens: 64000,
    messages: [
      { role: 'system', content: 'Use visible controls.' },
      { role: 'user', content: [
        { type: 'text', text: 'Download the reconstructed volume.' },
        { type: 'image_url', image_url: { url: 'data:image/png;base64,fixture' } },
      ] },
      { role: 'tool', tool_call_id: 'inspection', content: 'Download is enabled.' },
    ],
  };
  const original = structuredClone(body);
  const request = neurodeskRequest(body);
  assert.deepEqual(request.messages, [
    body.messages[0],
    { role: 'user', content: [{ type: 'text', text: 'Download the reconstructed volume.' }] },
    body.messages[2],
  ]);
  assert.equal(request.max_tokens, 8192);
  assert.equal(request.model, 'neurodesk');
  assert.deepEqual(body, original);
});

test('retryable Neurodesk statuses cover transient 404, timeouts, rate limits, and transient 5xx responses only', () => {
  for (const status of [404, 408, 429, 500, 502, 503, 504, 522]) {
    assert.equal(isRetryableNeurodeskStatus(status), true, `expected ${status} to be retryable`);
  }
  for (const status of [200, 204, 302, 400, 401, 403, 422, 501, 505]) {
    assert.equal(isRetryableNeurodeskStatus(status), false, `expected ${status} not to be retryable`);
  }
});

test('parseRetryAfterMs honors retry-after-ms, delta seconds, and HTTP dates while rejecting malformed values', () => {
  const now = () => Date.parse('2026-12-08T04:40:00Z');
  assert.equal(parseRetryAfterMs(new Headers({ 'retry-after-ms': '2500' }), now), 2500);
  assert.equal(parseRetryAfterMs(new Headers({ 'retry-after': '12' }), now), 12_000);
  assert.equal(parseRetryAfterMs(new Headers({ 'retry-after': 'Tue, 08 Dec 2026 04:40:15 GMT' }), now), 15_000);
  assert.equal(parseRetryAfterMs(new Headers({ 'retry-after': 'Tue, 08 Dec 2026 04:39:50 GMT' }), now), undefined);
  assert.equal(parseRetryAfterMs(new Headers({ 'retry-after': '2junk' }), now), undefined);
  assert.equal(parseRetryAfterMs(new Headers({ 'retry-after-ms': '2500ms' }), now), undefined);
  assert.equal(parseRetryAfterMs(new Headers({ 'retry-after': '-5' }), now), undefined);
  assert.equal(parseRetryAfterMs(new Headers({ 'retry-after': 'not-a-date' }), now), undefined);
  assert.equal(parseRetryAfterMs(new Headers(), now), undefined);
});

test('neurodeskFetch passes healthy and non-retryable responses straight through without sleeping', async () => {
  for (const status of [200, 400, 401, 403, 422, 501, 505]) {
    let calls = 0;
    const sleeps = [];
    const wrapped = createNeurodeskFetch({
      baseFetch: async () => {
        calls += 1;
        return new Response(`status-${status}`, { status });
      },
      sleep: async (ms) => { sleeps.push(ms); },
      onRetry: () => { throw new Error('should not log retry'); },
    });
    const response = await wrapped('https://llm.neurodesk.org/openai/chat/completions', { method: 'POST', body: '{}' });
    assert.equal(calls, 1);
    assert.deepEqual(sleeps, []);
    assert.equal(response.status, status);
    assert.equal(await response.text(), `status-${status}`);
  }
});

test('neurodeskFetch retries transient 5xx and network errors until the provider recovers', async () => {
  let clock = 0;
  let calls = 0;
  const sleeps = [];
  const logged = [];
  let cancelledBodies = 0;

  const make500 = () => {
    const stream = new ReadableStream({
      cancel() { cancelledBodies += 1; },
    });
    return new Response(stream, { status: 500 });
  };

  const wrapped = createNeurodeskFetch({
    baseFetch: async () => {
      calls += 1;
      clock += 100;
      if (calls === 1) return make500();
      if (calls === 2) throw new TypeError('fetch failed');
      if (calls === 3) return new Response('gateway', { status: 502 });
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    },
    sleep: async (ms) => {
      sleeps.push(ms);
      clock += ms;
    },
    now: () => clock,
    random: () => 0.5,
    onRetry: (info) => { logged.push(info); },
  });

  const response = await wrapped('https://llm.neurodesk.org/openai/chat/completions', { method: 'POST', body: '{}' });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true });
  assert.equal(calls, 4);
  assert.deepEqual(sleeps, [4000, 8000, 14000]);
  assert.equal(cancelledBodies, 1);
  assert.equal(logged.length, 3);
  assert.deepEqual(logged.map(entry => ({ attempt: entry.attempt, delayMs: entry.delayMs, status: entry.status })), [
    { attempt: 1, delayMs: 4000, status: 500 },
    { attempt: 2, delayMs: 8000, status: undefined },
    { attempt: 3, delayMs: 14000, status: 502 },
  ]);
});

test('neurodeskFetch stops within its retry window and preserves the final error response body for the AI SDK', async () => {
  let clock = 0;
  let calls = 0;
  const sleeps = [];
  const wrapped = createNeurodeskFetch({
    baseFetch: async () => {
      calls += 1;
      clock += 100;
      return new Response(JSON.stringify({ error: { message: 'Internal Server Error' } }), { status: 500 });
    },
    sleep: async (ms) => {
      sleeps.push(ms);
      clock += ms;
    },
    now: () => clock,
    random: () => 0.5,
    onRetry: () => {},
    maxRetryWindowMs: 55_000,
  });

  const response = await wrapped('https://llm.neurodesk.org/openai/chat/completions', { method: 'POST', body: '{}' });
  assert.equal(response.status, 500);
  assert.deepEqual(await response.json(), { error: { message: 'Internal Server Error' } });
  assert.equal(calls, 6);
  assert.deepEqual(sleeps, [4000, 8000, 14000, 14000, 14000]);
  assert.ok(clock <= 55_000, `expected retries to stay within 55s window, elapsed ${clock}ms`);
});

test('neurodeskFetch honors Retry-After when it fits the window and delegates longer waits under 60s to the AI SDK', async () => {
  let clock = 0;
  let calls = 0;
  const sleeps = [];
  const wrapped = createNeurodeskFetch({
    baseFetch: async () => {
      calls += 1;
      if (calls === 1) return new Response('slow down', { status: 429, headers: { 'retry-after': '10' } });
      if (calls === 2) return new Response('still busy', { status: 429, headers: { 'retry-after': '50' } });
      return new Response('unexpected', { status: 200 });
    },
    sleep: async (ms) => {
      sleeps.push(ms);
      clock += ms;
    },
    now: () => clock,
    random: () => 0,
    onRetry: () => {},
    maxRetryWindowMs: 55_000,
  });

  const response = await wrapped('https://llm.neurodesk.org/openai/chat/completions', { method: 'POST', body: '{}' });
  assert.equal(calls, 2);
  assert.deepEqual(sleeps, [10_000]);
  assert.equal(response.status, 429);
  assert.equal(response.headers.get('retry-after'), '50');
  assert.equal(await response.text(), 'still busy');
});

test('neurodeskFetch floors Retry-After at exponential backoff and caps retries', async () => {
  let clock = 0;
  let calls = 0;
  const sleeps = [];
  const wrapped = createNeurodeskFetch({
    baseFetch: async () => {
      calls += 1;
      return new Response('retry now', { status: 503, headers: { 'retry-after': '0' } });
    },
    sleep: async (ms) => {
      sleeps.push(ms);
      clock += ms;
    },
    now: () => clock,
    random: () => 0.5,
    onRetry: () => {},
    maxRetries: 3,
  });

  const response = await wrapped('https://llm.neurodesk.org/openai/chat/completions', { method: 'POST', body: '{}' });
  assert.equal(calls, 4);
  assert.deepEqual(sleeps, [4000, 8000, 14000]);
  assert.equal(response.status, 503);
});

test('neurodeskFetch aborts immediately while backing off with custom and default abort reasons', async () => {
  for (const abortWithReason of [true, false]) {
    const controller = new AbortController();
    let calls = 0;
    const wrapped = createNeurodeskFetch({
      baseFetch: async () => {
        calls += 1;
        return new Response('Internal Server Error', { status: 500 });
      },
      initialDelayMs: 30_000,
      maxRetryWindowMs: 55_000,
      random: () => 0.5,
      onRetry: () => {},
    });

    const pending = wrapped('https://llm.neurodesk.org/openai/chat/completions', {
      method: 'POST',
      body: '{}',
      signal: controller.signal,
    });
    setTimeout(() => {
      if (abortWithReason) controller.abort(new Error('step cancelled'));
      else controller.abort();
    }, 20);
    await assert.rejects(pending, abortWithReason ? /step cancelled/ : (error) => error?.name === 'AbortError');
    assert.equal(calls, 1);
  }
});

test('neurodeskFetch rethrows persistent network errors once the retry window is spent', async () => {
  let clock = 0;
  let calls = 0;
  const wrapped = createNeurodeskFetch({
    baseFetch: async () => {
      calls += 1;
      throw new TypeError('socket hang up');
    },
    sleep: async (ms) => { clock += ms; },
    now: () => clock,
    random: () => 0.5,
    onRetry: () => {},
    maxRetryWindowMs: 15_000,
  });

  await assert.rejects(
    wrapped('https://llm.neurodesk.org/openai/chat/completions', { method: 'POST', body: '{}' }),
    /socket hang up/,
  );
  assert.equal(calls, 3);
});

test('neurodeskFetch does not retry non-replayable stream or Request bodies', async () => {
  for (const [input, init] of [
    ['https://llm.neurodesk.org/openai/chat/completions', { method: 'POST', body: new ReadableStream() }],
    [new Request('https://llm.neurodesk.org/openai/chat/completions', { method: 'POST', body: '{}' }), undefined],
  ]) {
    let calls = 0;
    const wrapped = createNeurodeskFetch({
      baseFetch: async () => {
        calls += 1;
        return new Response('error', { status: 500 });
      },
      sleep: async () => { throw new Error('should not sleep'); },
      onRetry: () => { throw new Error('should not log retry'); },
    });

    const response = await wrapped(input, init);
    assert.equal(calls, 1);
    assert.equal(response.status, 500);
  }
});

test('e2e.config.ts wires neurodeskFetch into the OpenAI-compatible Neurodesk provider', async () => {
  const configSource = await readFile(new URL('../e2e.config.ts', import.meta.url), 'utf8');
  assert.match(configSource, /import\s*\{[^}]*\bneurodeskFetch\b[^}]*\}\s*from\s*'\.\/test-utils\/neurodesk-request\.mjs'/);
  assert.match(configSource, /\bfetch:\s*neurodeskFetch\b/);
});

test('createOpenAICompatible + AI SDK outer retries ride out a 243-second HTTP 500 outage across Retry-After modes', async () => {
  const sequence = (values) => {
    let index = 0;
    return () => values[index++ % values.length];
  };
  const scenarios = [
    { name: 'no Retry-After header', headersForCall: () => ({}), makeRandom: () => () => 0.5 },
    { name: 'Retry-After: 60 (ignored by AI SDK)', headersForCall: () => ({ 'retry-after': '60' }), makeRandom: () => () => 0.5 },
    {
      name: 'alternating unhinted 500 and Retry-After: 60',
      headersForCall: (call) => (call % 2 === 1 ? {} : { 'retry-after': '60' }),
      makeRandom: () => sequence([0.2, 0.8, 0.1, 0.9]),
    },
    { name: 'retry-after-ms: 0 (random=0)', headersForCall: () => ({ 'retry-after-ms': '0' }), makeRandom: () => () => 0 },
    { name: 'retry-after-ms: 0 (random=0.5)', headersForCall: () => ({ 'retry-after-ms': '0' }), makeRandom: () => () => 0.5 },
    { name: 'retry-after-ms: 0 (random=1)', headersForCall: () => ({ 'retry-after-ms': '0' }), makeRandom: () => () => 1 },
    {
      name: 'retry-after-ms: 0 (varying adversarial jitter)',
      headersForCall: () => ({ 'retry-after-ms': '0' }),
      makeRandom: () => sequence([0.5, 0, 0.5, 0, 0.36, 0, 0.36, 0, 1, 0]),
    },
  ];

  const outageDurationMs = 243_000;
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;

  for (const scenario of scenarios) {
    let virtualClock = 0;
    let calls = 0;
    let seenBody;
    let nextTimerId = 1;
    const activeTimers = new Set();

    // Advance virtual time immediately for AI SDK's internal retry delays while
    // running the real @ai-sdk/openai-compatible + ai retryWithExponentialBackoff code.
    globalThis.setTimeout = /** @type {typeof setTimeout} */ ((fn, delay = 0, ...args) => {
      const id = nextTimerId++;
      activeTimers.add(id);
      queueMicrotask(() => {
        if (!activeTimers.delete(id)) return;
        virtualClock += Math.max(0, Number(delay) || 0);
        if (typeof fn === 'function') fn(...args);
      });
      return /** @type {any} */ (id);
    });
    globalThis.clearTimeout = /** @type {typeof clearTimeout} */ ((id) => {
      activeTimers.delete(/** @type {any} */ (id));
    });

    try {
      const provider = createOpenAICompatible({
        name: 'neurodesk',
        baseURL: 'https://llm.neurodesk.org/openai',
        apiKey: 'test-fixture-only',
        supportsStructuredOutputs: true,
        transformRequestBody: neurodeskRequest,
        fetch: createNeurodeskFetch({
          baseFetch: async (_url, init) => {
            calls += 1;
            virtualClock += 100;
            seenBody = JSON.parse(String(init?.body ?? '{}'));
            if (virtualClock < outageDurationMs) {
              return new Response(
                JSON.stringify({ error: { message: 'Internal Server Error' } }),
                { status: 500, headers: { 'content-type': 'application/json', ...scenario.headersForCall(calls) } },
              );
            }
            return new Response(
              JSON.stringify({
                id: 'chatcmpl-test',
                object: 'chat.completion',
                created: 1733632800,
                model: 'neurodesk',
                choices: [{
                  index: 0,
                  message: { role: 'assistant', content: 'recovered' },
                  finish_reason: 'stop',
                }],
                usage: { prompt_tokens: 5, completion_tokens: 1, total_tokens: 6 },
              }),
              { status: 200, headers: { 'content-type': 'application/json' } },
            );
          },
          sleep: async (ms) => { virtualClock += ms; },
          now: () => virtualClock,
          random: scenario.makeRandom(),
          onRetry: () => {},
        }),
      });

      const result = await generateText({
        model: provider.chatModel('neurodesk'),
        prompt: 'Ping',
        maxRetries: 5,
      });

      assert.equal(result.text, 'recovered', scenario.name);
      assert.ok(virtualClock >= outageDurationMs, `${scenario.name}: expected recovery after ${outageDurationMs}ms, got ${virtualClock}ms`);
      assert.ok(calls <= 42, `${scenario.name}: too many requests (${calls}) during 243s outage`);
      assert.equal(seenBody.max_tokens, 8192, scenario.name);
    } finally {
      globalThis.setTimeout = realSetTimeout;
      globalThis.clearTimeout = realClearTimeout;
    }
  }
});

test('neurodeskFetch rides out a 60-second HTTP 404 reload window including after an initial 429 sleep', async () => {
  for (const [label, initial429] of [['direct 404 outage', false], ['429 followed by 404 reload', true]]) {
    let clock = 0;
    let calls = 0;
    const sleeps = [];
    const wrapped = createNeurodeskFetch({
      baseFetch: async () => {
        calls += 1;
        clock += 100;
        if (initial429 && calls === 1) {
          return new Response('rate limited', { status: 429, headers: { 'retry-after': '50' } });
        }
        if (clock < 60_000) {
          return new Response('Not Found', { status: 404 });
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
      sleep: async (ms) => {
        sleeps.push(ms);
        clock += ms;
      },
      now: () => clock,
      random: () => 0.5,
      onRetry: () => {},
    });

    const response = await wrapped('https://llm.neurodesk.org/openai/chat/completions', { method: 'POST', body: '{}' });
    assert.equal(response.status, 200, label);
    assert.deepEqual(await response.json(), { ok: true }, label);
    assert.ok(clock >= 60_000 && clock <= 81_000, `${label}: expected recovery within 80s 404 window, elapsed ${clock}ms`);
    assert.ok(sleeps.length >= 2, `${label}: expected retries before recovery`);
  }
});

test('neurodeskFetch circuit-breaks persistent HTTP 404s after consecutive exhausted windows and resets on recovery', async () => {
  let clock = 0;
  let calls = 0;
  let failing = true;
  const sleeps = [];
  const wrapped = createNeurodeskFetch({
    baseFetch: async () => {
      calls += 1;
      clock += 100;
      if (failing) return new Response('Not Found', { status: 404 });
      return new Response('ok', { status: 200 });
    },
    sleep: async (ms) => {
      sleeps.push(ms);
      clock += ms;
    },
    now: () => clock,
    random: () => 0.5,
    onRetry: () => {},
    maxConsecutiveNotFoundWindows: 2,
  });

  const first = await wrapped('https://llm.neurodesk.org/openai/chat/completions', { method: 'POST', body: '{}' });
  assert.equal(first.status, 404);
  assert.equal(await first.text(), 'Not Found');
  const sleepsAfterFirst = sleeps.length;
  assert.ok(sleepsAfterFirst > 0);

  const second = await wrapped('https://llm.neurodesk.org/openai/chat/completions', { method: 'POST', body: '{}' });
  assert.equal(second.status, 404);
  const sleepsAfterSecond = sleeps.length;
  assert.ok(sleepsAfterSecond > sleepsAfterFirst);

  const callsBeforeThird = calls;
  const third = await wrapped('https://llm.neurodesk.org/openai/chat/completions', { method: 'POST', body: '{}' });
  assert.equal(third.status, 404);
  assert.equal(calls, callsBeforeThird + 1, 'circuit breaker fails fast on persistent 404');
  assert.equal(sleeps.length, sleepsAfterSecond);

  failing = false;
  const recovered = await wrapped('https://llm.neurodesk.org/openai/chat/completions', { method: 'POST', body: '{}' });
  assert.equal(recovered.status, 200);

  // A subsequent transient 404 after recovery retries again.
  failing = true;
  const callsAfterReset = calls;
  const afterReset = await wrapped('https://llm.neurodesk.org/openai/chat/completions', { method: 'POST', body: '{}' });
  assert.equal(afterReset.status, 404);
  assert.ok(calls > callsAfterReset + 1, 'recovery resets the 404 circuit breaker');
});
