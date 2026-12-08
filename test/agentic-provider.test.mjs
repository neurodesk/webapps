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

test('retryable Neurodesk statuses cover timeouts, rate limits, and 5xx responses only', () => {
  for (const status of [408, 429, 500, 502, 503, 504, 522]) {
    assert.equal(isRetryableNeurodeskStatus(status), true, `expected ${status} to be retryable`);
  }
  for (const status of [200, 204, 302, 400, 401, 403, 404, 422]) {
    assert.equal(isRetryableNeurodeskStatus(status), false, `expected ${status} not to be retryable`);
  }
});

test('parseRetryAfterMs honors retry-after-ms, delta seconds, and HTTP dates', () => {
  const now = () => Date.parse('2026-12-08T04:40:00Z');
  assert.equal(parseRetryAfterMs(new Headers({ 'retry-after-ms': '2500' }), now), 2500);
  assert.equal(parseRetryAfterMs(new Headers({ 'retry-after': '12' }), now), 12_000);
  assert.equal(parseRetryAfterMs(new Headers({ 'retry-after': 'Tue, 08 Dec 2026 04:40:15 GMT' }), now), 15_000);
  assert.equal(parseRetryAfterMs(new Headers({ 'retry-after': 'Tue, 08 Dec 2026 04:39:50 GMT' }), now), undefined);
  assert.equal(parseRetryAfterMs(new Headers({ 'retry-after': 'not-a-date' }), now), undefined);
  assert.equal(parseRetryAfterMs(new Headers(), now), undefined);
});

test('neurodeskFetch passes healthy and non-retryable responses straight through without sleeping', async () => {
  for (const status of [200, 400, 401, 403, 404, 422]) {
    let calls = 0;
    const sleeps = [];
    const wrapped = createNeurodeskFetch({
      baseFetch: async () => {
        calls += 1;
        return new Response(`status-${status}`, { status });
      },
      sleep: async (ms) => { sleeps.push(ms); },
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
  });

  const response = await wrapped('https://llm.neurodesk.org/openai/chat/completions', { method: 'POST', body: '{}' });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true });
  assert.equal(calls, 4);
  assert.deepEqual(sleeps, [4000, 8000, 16000]);
  assert.equal(cancelledBodies, 1);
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
    maxRetryWindowMs: 55_000,
  });

  const response = await wrapped('https://llm.neurodesk.org/openai/chat/completions', { method: 'POST', body: '{}' });
  assert.equal(response.status, 500);
  assert.deepEqual(await response.json(), { error: { message: 'Internal Server Error' } });
  assert.equal(calls, 5);
  assert.deepEqual(sleeps, [4000, 8000, 16000, 16000]);
  assert.ok(clock <= 55_000, `expected retries to stay within 55s window, elapsed ${clock}ms`);
});

test('neurodeskFetch honors Retry-After when it fits the window and delegates longer waits to the AI SDK', async () => {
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
    maxRetryWindowMs: 55_000,
  });

  const response = await wrapped('https://llm.neurodesk.org/openai/chat/completions', { method: 'POST', body: '{}' });
  assert.equal(calls, 2);
  assert.deepEqual(sleeps, [10_000]);
  assert.equal(response.status, 429);
  assert.equal(response.headers.get('retry-after'), '50');
  assert.equal(await response.text(), 'still busy');
});

test('neurodeskFetch caps retries even when Retry-After is zero', async () => {
  let calls = 0;
  const wrapped = createNeurodeskFetch({
    baseFetch: async () => {
      calls += 1;
      return new Response('retry now', { status: 503, headers: { 'retry-after': '0' } });
    },
    sleep: async () => {},
    now: () => 0,
    random: () => 0,
    maxRetries: 3,
  });

  const response = await wrapped('https://llm.neurodesk.org/openai/chat/completions', { method: 'POST', body: '{}' });
  assert.equal(calls, 4);
  assert.equal(response.status, 503);
});

test('neurodeskFetch aborts immediately while backing off and never retries aborted requests', async () => {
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
  });

  const pending = wrapped('https://llm.neurodesk.org/openai/chat/completions', {
    method: 'POST',
    body: '{}',
    signal: controller.signal,
  });
  setTimeout(() => controller.abort(new Error('step cancelled')), 20);
  await assert.rejects(pending, /step cancelled/);
  assert.equal(calls, 1);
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
    maxRetryWindowMs: 15_000,
  });

  await assert.rejects(
    wrapped('https://llm.neurodesk.org/openai/chat/completions', { method: 'POST', body: '{}' }),
    /socket hang up/,
  );
  assert.equal(calls, 3);
});

test('neurodeskFetch does not retry non-replayable stream request bodies', async () => {
  let calls = 0;
  const wrapped = createNeurodeskFetch({
    baseFetch: async () => {
      calls += 1;
      return new Response('error', { status: 500 });
    },
    sleep: async () => { throw new Error('should not sleep'); },
  });

  const response = await wrapped('https://llm.neurodesk.org/openai/chat/completions', {
    method: 'POST',
    body: new ReadableStream(),
  });
  assert.equal(calls, 1);
  assert.equal(response.status, 500);
});

test('e2e.config.ts wires neurodeskFetch into the OpenAI-compatible Neurodesk provider', async () => {
  const configSource = await readFile(new URL('../e2e.config.ts', import.meta.url), 'utf8');
  assert.match(configSource, /import\s*\{[^}]*\bneurodeskFetch\b[^}]*\}\s*from\s*'\.\/test-utils\/neurodesk-request\.mjs'/);
  assert.match(configSource, /\bfetch:\s*neurodeskFetch\b/);
});

test('createOpenAICompatible composes neurodeskFetch retries with AI SDK outer retries', async () => {
  let calls = 0;
  let seenBody;
  const provider = createOpenAICompatible({
    name: 'neurodesk',
    baseURL: 'https://llm.neurodesk.org/openai',
    apiKey: 'test-fixture-only',
    supportsStructuredOutputs: true,
    transformRequestBody: neurodeskRequest,
    fetch: createNeurodeskFetch({
      baseFetch: async (_url, init) => {
        calls += 1;
        seenBody = JSON.parse(String(init?.body ?? '{}'));
        if (calls <= 6) {
          return new Response(
            JSON.stringify({ error: { message: 'Internal Server Error' } }),
            { status: 500, headers: { 'content-type': 'application/json', 'retry-after-ms': '1' } },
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
      sleep: async () => {},
      now: () => 0,
      random: () => 0,
      maxRetries: 2,
    }),
  });

  const result = await generateText({
    model: provider.chatModel('neurodesk'),
    prompt: 'Ping',
    maxRetries: 2,
  });

  assert.equal(result.text, 'recovered');
  assert.equal(calls, 7);
  assert.equal(seenBody.max_tokens, 8192);
});
