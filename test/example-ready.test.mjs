import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { createExampleSelector } from '../packages/components/src/elements/example-selector.js';
import { loadExample } from '../test-utils/analysis-workflows.mjs';
import { isTransientExampleError, waitForExampleReady } from '../test-utils/example-ready.mjs';

function fakeBrowser(steps) {
  let index = 0;
  const selections = [];
  return {
    selections,
    async evaluate() {
      const current = steps[Math.min(index, steps.length - 1)];
      index += 1;
      return current;
    },
    locator(selector) {
      assert.equal(selector, 'select[data-neurodesk-example]');
      return {
        async selectOption(value, options) {
          selections.push({ value, timeout: options?.timeout });
        },
      };
    },
  };
}

function jsdomBrowser(window) {
  return {
    async evaluate(fn) {
      const previousDocument = globalThis.document;
      globalThis.document = window.document;
      try {
        return fn();
      } finally {
        globalThis.document = previousDocument;
      }
    },
    locator(selector) {
      return {
        async selectOption({ value }) {
          const select = window.document.querySelector(selector);
          assert.ok(select, `missing ${selector}`);
          select.value = value;
          select.dispatchEvent(new window.Event('change'));
        },
      };
    },
  };
}

test('waitForExampleReady retries transient stalls, network errors, and mid-body drops with bounded select timeouts', async () => {
  let clock = 0;
  const sleeps = [];
  const browser = fakeBrowser([
    { state: 'loading', message: 'Loading Ex vivo skull…' },
    { state: 'error', message: 'The download of halle-skull-bone.nii stalled (no data for 30 s). Load the example again to retry.' },
    { state: 'error', message: 'network error Load the example again to retry.' },
    { state: 'loading', message: 'Loading Ex vivo skull…' },
    { state: 'ready', message: 'Loaded.' },
  ]);

  await waitForExampleReady(browser, 'halle-skull-bone', {
    selectFirst: true,
    timeoutMs: 60_000,
    maxAttempts: 4,
    baseDelayMs: 2_000,
    pollIntervalMs: 250,
    now: () => clock,
    sleep: async (ms) => {
      sleeps.push(ms);
      clock += ms;
    },
  });

  assert.deepEqual(browser.selections, [
    { value: { value: 'halle-skull-bone' }, timeout: 60_000 },
    { value: { value: 'halle-skull-bone' }, timeout: 57_750 },
    { value: { value: 'halle-skull-bone' }, timeout: 53_750 },
  ]);
  assert.deepEqual(sleeps, [250, 2_000, 4_000, 250]);
});

test('waitForExampleReady fails immediately on permanent errors, cancellation, or mismatched agent selection', async () => {
  for (const [steps, expected] of [
    [[{ state: 'error', message: 'Could not download scan.nii.gz (HTTP 404). Load the example again to retry.' }], /HTTP 404/],
    [[{ state: 'error', message: 'The checksum for scan.nii.gz did not match. Load the example again to retry.' }], /checksum/],
    [[{ state: 'error', message: 'Unrecognised publisher example Load the example again to retry.' }], /Unrecognised publisher/],
    [[{ state: 'cancelled', message: 'Example loading cancelled. Load the example again to retry.' }], /cancelled/],
    [
      [
        { state: 'loading', message: 'Loading Wrong scan…' },
        { state: 'loading', message: 'The example download stalled; retrying in 1 s…' },
        { state: 'error', message: 'The download of wrong.nii stalled (no data for 30 s). Load the example again to retry.' },
      ],
      /different case.*Wrong scan/,
    ],
    [
      [
        { state: 'loading', message: 'Loading Wrong scan…' },
        { state: 'error', message: 'Failed to fetch Load the example again to retry.' },
      ],
      /different case.*Wrong scan/,
    ],
  ]) {
    const sleeps = [];
    const browser = fakeBrowser(steps);
    await assert.rejects(
      waitForExampleReady(browser, 'case-1', {
        selectFirst: false,
        expectedLabel: 'Expected scan',
        now: () => 0,
        sleep: async (ms) => { sleeps.push(ms); },
      }),
      expected,
    );
    assert.deepEqual(browser.selections, []);
  }
});

test('waitForExampleReady with selectFirst false never selects an idle selector and preserves prior transient error on retry timeout', async () => {
  let clock = 0;
  const idleSleeps = [];
  const idleBrowser = fakeBrowser([{ state: 'idle', message: '' }]);

  await assert.rejects(
    waitForExampleReady(idleBrowser, 'case-1', {
      selectFirst: false,
      timeoutMs: 1_000,
      pollIntervalMs: 400,
      now: () => clock,
      sleep: async (ms) => {
        idleSleeps.push(ms);
        clock += ms;
      },
    }),
    /Timed out waiting for example case-1 to load \(state: idle\)/,
  );
  assert.deepEqual(idleBrowser.selections, []);
  assert.deepEqual(idleSleeps, [400, 400, 200]);

  clock = 0;
  const stuckRetry = fakeBrowser([
    { state: 'error', message: 'Failed to fetch Load the example again to retry.' },
    { state: 'loading', message: 'Loading Brain MRI…' },
  ]);
  await assert.rejects(
    waitForExampleReady(stuckRetry, 'case-1', {
      selectFirst: true,
      timeoutMs: 3_000,
      maxAttempts: 4,
      baseDelayMs: 2_000,
      pollIntervalMs: 500,
      now: () => clock,
      sleep: async (ms) => { clock += ms; },
    }),
    /previous error: Failed to fetch/,
  );
});

test('waitForExampleReady stops when maxAttempts or deadline is exhausted', async () => {
  let clock = 0;
  const sleeps = [];
  const exhausted = fakeBrowser([
    { state: 'error', message: 'Failed to fetch Load the example again to retry.' },
  ]);
  await assert.rejects(
    waitForExampleReady(exhausted, 'case-1', {
      selectFirst: true,
      timeoutMs: 60_000,
      maxAttempts: 3,
      baseDelayMs: 2_000,
      now: () => clock,
      sleep: async (ms) => {
        sleeps.push(ms);
        clock += ms;
      },
    }),
    /Failed to fetch/,
  );
  assert.equal(exhausted.selections.length, 3);
  assert.deepEqual(sleeps, [2_000, 4_000]);

  clock = 0;
  const shortSleeps = [];
  const deadlineHit = fakeBrowser([
    { state: 'error', message: 'Failed to fetch Load the example again to retry.' },
  ]);
  await assert.rejects(
    waitForExampleReady(deadlineHit, 'case-1', {
      selectFirst: true,
      timeoutMs: 1_500,
      maxAttempts: 4,
      baseDelayMs: 2_000,
      now: () => clock,
      sleep: async (ms) => {
        shortSleeps.push(ms);
        clock += ms;
      },
    }),
    /before deadline/,
  );
  assert.equal(deadlineHit.selections.length, 1);
  assert.deepEqual(shortSleeps, []);
});

test('waitForExampleReady names the network error and host behind a generic fetch failure', async (t) => {
  const warn = t.mock.method(console, 'warn', () => {});
  const error = { state: 'error', message: 'Failed to fetch Load the example again to retry.' };
  const load = (steps) => {
    const page = Object.assign(new EventEmitter(), fakeBrowser(steps));
    const { evaluate } = page;
    page.evaluate = async () => {
      const step = await evaluate();
      if (step.state === 'error') {
        page.emit('requestfailed', {
          url: () => 'https://huggingface.co/datasets/a/scan.nii.gz',
          failure: () => ({ errorText: 'net::ERR_NAME_NOT_RESOLVED' }),
        });
      }
      return step;
    };
    return { page, done: waitForExampleReady(page, 'case-1', { selectFirst: true, maxAttempts: 2, now: () => 0, sleep: async () => {} }) };
  };

  const failed = load([error]);
  await assert.rejects(failed.done, /Failed to fetch.*net::ERR_NAME_NOT_RESOLVED huggingface\.co/);
  assert.equal(failed.page.listenerCount('requestfailed'), 0);

  warn.mock.resetCalls();
  const recovered = load([error, { state: 'ready', message: 'Loaded.' }]);
  await recovered.done;
  assert.equal(warn.mock.callCount(), 1);
  assert.match(warn.mock.calls[0].arguments[0], /case-1.*net::ERR_NAME_NOT_RESOLVED huggingface\.co/);
});

test('waitForExampleReady blames each failure only on its own network errors', async (t) => {
  const warn = t.mock.method(console, 'warn', () => {});
  const page = Object.assign(new EventEmitter(), fakeBrowser([
    { state: 'error', message: 'Failed to fetch Load the example again to retry.' },
    { state: 'error', message: 'Failed to fetch Load the example again to retry.' },
    { state: 'error', message: 'Could not download scan.nii.gz (HTTP 404). Load the example again to retry.' },
  ]));
  const { evaluate } = page;
  // The first attempt loses its connection and aborts the example's other downloads. The
  // second fails for a different reason. An unrelated request fails during the third.
  const failures = [
    ['net::ERR_NAME_NOT_RESOLVED', 'net::ERR_ABORTED'],
    ['net::ERR_CONNECTION_RESET'],
    ['net::ERR_TIMED_OUT'],
  ];
  page.evaluate = () => {
    for (const errorText of failures.shift()) {
      page.emit('requestfailed', { url: () => 'https://huggingface.co/a/scan.nii.gz', failure: () => ({ errorText }) });
    }
    return evaluate();
  };

  await assert.rejects(
    waitForExampleReady(page, 'case-1', { selectFirst: true, now: () => 0, sleep: async () => {} }),
    (error) => /HTTP 404/.test(error.message) && !/net::/.test(error.message),
  );
  assert.match(warn.mock.calls[0].arguments[0], /\(failed requests: net::ERR_NAME_NOT_RESOLVED huggingface\.co\)$/);
  assert.match(warn.mock.calls[1].arguments[0], /\(failed requests: net::ERR_CONNECTION_RESET huggingface\.co\)$/);
});

test('loadExample outlasts a three-minute outage however slowly each download fails', async (t) => {
  t.mock.method(console, 'warn', () => {});
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  for (const failureMs of [0, 7_000, 20_000]) {
    const outageEnds = Date.now() + 181_000;
    let selectedAt = 0;
    const page = {
      async evaluate() {
        if (selectedAt >= outageEnds) return { state: 'ready', message: 'Loaded.' };
        if (Date.now() - selectedAt < failureMs) return { state: 'loading', message: 'Loading Brain MRI…' };
        return { state: 'error', message: 'Failed to fetch Load the example again to retry.' };
      },
      locator: () => ({ async selectOption() { selectedAt = Date.now(); } }),
    };

    let settled = false;
    const loaded = loadExample(page, 'brain').finally(() => { settled = true; });
    loaded.catch(() => {});
    while (!settled) {
      t.mock.timers.tick(250);
      await new Promise(resolve => setImmediate(resolve));
    }
    await assert.doesNotReject(loaded, `each download fails after ${failureMs} ms`);
  }
});

test('waitForExampleReady and readExampleState drive the real nd-example-selector DOM in inline and footer modes', async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });

  for (const footerStatus of [false, true]) {
    let calls = 0;
    globalThis.fetch = async () => {
      calls += 1;
      if (calls === 1) throw new TypeError('network error');
      return new Response('scan');
    };
    const { window } = new JSDOM('<!doctype html><body><input type="file"><footer id="status"><span id="statusText"></span></footer></body>');
    const control = createExampleSelector({
      examples: [{
        id: 'brain',
        label: 'Brain MRI',
        files: [{ role: 'image', name: 'brain.nii', url: 'https://example.test/brain.nii' }],
      }],
      footerStatus,
      onStatus: (message) => {
        window.document.getElementById('statusText').textContent = message;
      },
      onLoad: async (_example, { fetchFiles }) => { await fetchFiles(); },
    }, window.document);
    window.document.body.prepend(control);

    await waitForExampleReady(jsdomBrowser(window), 'brain', {
      selectFirst: true,
      timeoutMs: 5_000,
      maxAttempts: 3,
      baseDelayMs: 1,
      pollIntervalMs: 1,
      sleep: () => new Promise(resolve => setImmediate(resolve)),
    });

    assert.equal(calls, 2, `footerStatus=${footerStatus}: expected retry after mid-body network error`);
    assert.equal(control.dataset.exampleState, 'ready');
    control.destroy();
    window.close();
  }
});

test('isTransientExampleError matches the exact status strings emitted by nd-example-selector', async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });

  const emitErrorMessage = async (impl, sha256) => {
    globalThis.fetch = impl;
    const { window } = new JSDOM('<!doctype html><body><input type="file"></body>');
    const control = createExampleSelector({
      examples: [{
        id: 'brain',
        label: 'Brain MRI',
        files: [{ role: 'image', name: 'brain.nii', url: 'https://example.test/brain.nii', ...(sha256 ? { sha256 } : {}) }],
      }],
      onLoad: async (_example, { fetchFiles }) => { await fetchFiles(); },
    }, window.document);
    window.document.body.append(control);
    const done = new Promise((resolve) => {
      control.addEventListener('nd-example-status', (event) => {
        if (event.detail.state === 'error') resolve(event.detail.message);
      });
    });
    control.select.value = 'brain';
    control.select.dispatchEvent(new window.Event('change'));
    const message = await done;
    control.destroy();
    window.close();
    return message;
  };

  const transientMessages = [
    await emitErrorMessage(async () => { throw new DOMException('no data for 30 s', 'TimeoutError'); }),
    await emitErrorMessage(async () => { throw new TypeError('Failed to fetch'); }),
    await emitErrorMessage(async () => { throw new TypeError('network error'); }),
    await emitErrorMessage(async () => new Response('', { status: 503 })),
  ];
  for (const message of transientMessages) {
    assert.equal(isTransientExampleError(message), true, `expected transient: ${message}`);
  }

  const permanentMessages = [
    await emitErrorMessage(async () => new Response('', { status: 404 })),
    await emitErrorMessage(async () => new Response('scan'), '0'.repeat(64)),
  ];
  for (const message of permanentMessages) {
    assert.equal(isTransientExampleError(message), false, `expected permanent: ${message}`);
  }
});
