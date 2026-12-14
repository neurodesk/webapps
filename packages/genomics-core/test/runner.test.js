import assert from 'node:assert/strict';
import test from 'node:test';
import { createGenomicsRunController } from '../src/runner.js';

function createDeferredWorkerFactory() {
  const workers = [];
  function createWorker() {
    const w = {
      terminated: false,
      onmessage: null,
      onerror: null,
      lastPayload: null,
      postMessage(payload) {
        this.lastPayload = payload;
      },
      terminate() {
        this.terminated = true;
      },
      resolve(result) {
        if (!this.terminated) this.onmessage?.({ data: { type: 'done', result } });
      },
    };
    workers.push(w);
    return w;
  }
  return { createWorker, workers };
}

test('superseding run A with run B prevents A from resetting B progress or button state', async () => {
  const { createWorker, workers } = createDeferredWorkerFactory();
  const runner = createGenomicsRunController({ createWorker });

  const events = [];
  let runDisabled = false;

  async function simulatedRun(label) {
    const run = runner.beginRun();
    runDisabled = true;
    events.push(`${label}:begin`);
    try {
      const result = await run.executeWorker({ label });
      if (!run.isActive()) throw new DOMException('Cancelled', 'AbortError');
      events.push(`${label}:done:${result}`);
    } catch (err) {
      if (run.isOwner()) {
        events.push(`${label}:reset`);
      }
      throw err;
    } finally {
      run.dispose();
      if (run.isOwner()) {
        runDisabled = false;
      }
    }
  }

  const runA = simulatedRun('A').catch(() => {});
  const runB = simulatedRun('B');
  await runA;

  // Run A must have been terminated and MUST NOT have reset B or re-enabled the Run button.
  assert.equal(workers[0].terminated, true);
  assert.equal(runDisabled, true);
  assert.deepEqual(events, ['A:begin', 'B:begin']);

  workers[1].resolve('ok');
  await runB;
  assert.equal(runDisabled, false);
  assert.deepEqual(events, ['A:begin', 'B:begin', 'B:done:ok']);
});

test('cancelling via cancelActive during post-worker PNG export resets UI cleanly', async () => {
  const { createWorker, workers } = createDeferredWorkerFactory();
  const runner = createGenomicsRunController({ createWorker });

  let resetCalled = false;
  let runDisabled = false;
  let releasePng;
  const pngPromise = new Promise((r) => { releasePng = r; });

  const runPromise = (async () => {
    const run = runner.beginRun();
    runDisabled = true;
    try {
      await run.executeWorker({ label: 'png-test' });
      await pngPromise;
      if (!run.isActive()) throw new DOMException('Cancelled', 'AbortError');
    } catch {
      if (run.isOwner()) resetCalled = true;
    } finally {
      run.dispose();
      if (run.isOwner()) runDisabled = false;
    }
  })();

  workers[0].resolve('worker-ok');
  await Promise.resolve();
  // User clicks footer cancel × while PNG export is awaiting
  runner.cancelActive();
  releasePng();
  await runPromise;

  assert.equal(resetCalled, true);
  assert.equal(runDisabled, false);
});

test('external AbortSignal remains active after worker completion (during PNG export)', async () => {
  const { createWorker, workers } = createDeferredWorkerFactory();
  const runner = createGenomicsRunController({ createWorker });
  const ext = new AbortController();

  const run = runner.beginRun(ext.signal);
  const p = run.executeWorker({ label: 'ext-abort' });
  workers[0].resolve('ok');
  await p;
  assert.equal(run.isActive(), true);

  ext.abort();
  assert.equal(run.isActive(), false);
  assert.equal(run.isOwner(), true);
  run.dispose();
});

test('a late example cannot replace a newer input or reset its progress', async () => {
  const runner = createGenomicsRunController();
  const runButton = { disabled: false };
  const progress = { begin() {}, end: assert.fail };
  let finish;
  const load = runner.exampleLoader({ runButton, progress, hasInput: () => true, applyFiles: assert.fail });
  const pending = load({ label: 'Reference' }, {
    fetchFiles: () => new Promise(resolve => { finish = resolve; }),
    assertCurrent() {},
  });
  assert.equal(runButton.disabled, true);
  const newer = runner.beginRun();
  finish([new File([], 'late.tsv')]);
  await assert.rejects(pending, { name: 'AbortError' });
  assert.equal(runButton.disabled, true);
  assert.ok(newer.isActive());
  newer.dispose();
});

test('a failed example unlocks a previously loaded input for analysis', async () => {
  const runner = createGenomicsRunController();
  const runButton = { disabled: false };
  const messages = [];
  const progress = { begin() {}, end: text => messages.push(text) };
  const load = runner.exampleLoader({ runButton, progress, hasInput: () => true, applyFiles: assert.fail });
  await assert.rejects(load({ label: 'Reference' }, {
    fetchFiles: async () => { throw new Error('Offline'); },
  }), /Offline/);
  assert.equal(runButton.disabled, false);
  assert.deepEqual(messages, ['Offline']);
  assert.equal(runner.isRunning, false);
});
