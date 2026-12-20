import assert from 'node:assert/strict';
import test from 'node:test';
import { navigateDeployed } from '../test-utils/deployed-navigation.mjs';
import {
  isTransientDeployedResponse,
  runUploadCheckWithRetry,
} from './image-upload.smoke.mjs';

function pageWith(replies) {
  let calls = 0;
  return {
    get calls() { return calls; },
    async goto() {
      const value = replies[Math.min(calls++, replies.length - 1)];
      if (value instanceof Error) throw value;
      return { ok: () => value === 200, status: () => value };
    },
  };
}

test('deployment readiness recovers with bounded exponential waits', async () => {
  const page = pageWith([503, new Error('net::ERR_NAME_NOT_RESOLVED'), 200]);
  const waits = [];
  await navigateDeployed(page, 'https://site/app/', { delay: async ms => waits.push(ms) });
  assert.deepEqual(waits, [1000, 2000]);
  assert.equal(page.calls, 3);
});

test('persistent unavailability stops and 404s or browser errors fail immediately', async () => {
  for (const [reply, calls] of [[503, 4], [404, 1], [new Error('Target page closed'), 1]]) {
    const page = pageWith([reply]);
    await assert.rejects(navigateDeployed(page, 'https://site/app/', { delay: async () => {} }));
    assert.equal(page.calls, calls);
  }
});

test('image upload smoke only classifies same-origin transient CDN statuses as retryable', () => {
  const origin = 'https://webapps.neurodesk.org';
  assert.equal(isTransientDeployedResponse(`${origin}/_runtime/webapp-components/0.1.2/src/elements/image-pair.js`, 503, origin), true);
  assert.equal(isTransientDeployedResponse(`${origin}/calmar/`, 429, origin), true);
  assert.equal(isTransientDeployedResponse(`${origin}/calmar/`, 404, origin), false);
  assert.equal(isTransientDeployedResponse(`${origin}/calmar/`, 200, origin), false);
  assert.equal(isTransientDeployedResponse('https://other.example/file.js', 503, origin), false);
  assert.equal(isTransientDeployedResponse('not a url', 503, origin), false);
});

test('image upload smoke retries transient deployed subresource failures once and recovers', async () => {
  let attempts = 0;
  const waits = [];
  const retried = [];
  let recoveredAttempt = 0;
  await runUploadCheckWithRetry(
    async () => {
      attempts += 1;
      if (attempts === 1) {
        const error = new Error('Transient deployed asset failure: http 503');
        error.transientFailures = ['http 503: https://webapps.neurodesk.org/_runtime/webapp-components/0.1.2/src/elements/image-pair.js'];
        throw error;
      }
    },
    {
      maxAttempts: 2,
      retryDelayMs: 1500,
      delay: async ms => waits.push(ms),
      onRetry: (attempt, limit) => retried.push([attempt, limit]),
      onRecovered: attempt => { recoveredAttempt = attempt; },
    },
  );
  assert.equal(attempts, 2);
  assert.deepEqual(waits, [1500]);
  assert.deepEqual(retried, [[1, 2]]);
  assert.equal(recoveredAttempt, 2);
});

test('image upload smoke does not retry non-transient errors or local runs and stops on persistent 503s', async () => {
  let nonTransientAttempts = 0;
  await assert.rejects(
    runUploadCheckWithRetry(
      async () => {
        nonTransientAttempts += 1;
        throw new Error('Expected #structuralFileInput to be enabled');
      },
      { maxAttempts: 2, delay: async () => {} },
    ),
    /structuralFileInput/,
  );
  assert.equal(nonTransientAttempts, 1);

  let localAttempts = 0;
  await assert.rejects(
    runUploadCheckWithRetry(
      async () => {
        localAttempts += 1;
        const error = new Error('http 503');
        error.transientFailures = ['http 503: http://127.0.0.1:4173/calmar/'];
        throw error;
      },
      { maxAttempts: 1, delay: async () => {} },
    ),
    /http 503/,
  );
  assert.equal(localAttempts, 1);

  let persistentAttempts = 0;
  await assert.rejects(
    runUploadCheckWithRetry(
      async () => {
        persistentAttempts += 1;
        const error = new Error('persistent 503');
        error.transientFailures = ['http 503: https://webapps.neurodesk.org/calmar/'];
        throw error;
      },
      { maxAttempts: 2, delay: async () => {} },
    ),
    /persistent 503/,
  );
  assert.equal(persistentAttempts, 2);
});
