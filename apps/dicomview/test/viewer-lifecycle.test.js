import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  shouldCancelExample,
  shouldRethrowViewerError,
  waitForActiveViewer,
} from '../src/viewer-lifecycle.js';

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

test('shouldCancelExample cancels only idle, index and viewer lanes while an example is loading', () => {
  assert.equal(shouldCancelExample(null, 'loading'), true);
  assert.equal(shouldCancelExample(undefined, 'loading'), true);
  assert.equal(shouldCancelExample('index', 'loading'), true);
  assert.equal(shouldCancelExample('viewer', 'loading'), true);

  assert.equal(shouldCancelExample('batch', 'loading'), false);
  assert.equal(shouldCancelExample('protocol', 'loading'), false);
  assert.equal(shouldCancelExample('handoff', 'loading'), false);
  assert.equal(shouldCancelExample('local-export', 'loading'), false);

  assert.equal(shouldCancelExample('index', 'idle'), false);
  assert.equal(shouldCancelExample('viewer', 'ready'), false);
  assert.equal(shouldCancelExample(null, 'cancelled'), false);
});

test('shouldRethrowViewerError suppresses AbortError only for same-generation series switches', () => {
  const abortError = new DOMException('Aborted', 'AbortError');
  const conversionError = new Error('dcm2niix failed');

  assert.equal(shouldRethrowViewerError({
    rethrow: true,
    error: abortError,
    signalAborted: false,
    sameGeneration: true,
    sameSeries: false,
  }), false);

  assert.equal(shouldRethrowViewerError({
    rethrow: true,
    error: abortError,
    signalAborted: true,
    sameGeneration: true,
    sameSeries: false,
  }), true);

  assert.equal(shouldRethrowViewerError({
    rethrow: true,
    error: abortError,
    signalAborted: false,
    sameGeneration: false,
    sameSeries: false,
  }), true);

  assert.equal(shouldRethrowViewerError({
    rethrow: true,
    error: abortError,
    signalAborted: false,
    sameGeneration: true,
    sameSeries: true,
  }), true);

  assert.equal(shouldRethrowViewerError({
    rethrow: true,
    error: conversionError,
    signalAborted: false,
    sameGeneration: true,
    sameSeries: false,
  }), true);

  assert.equal(shouldRethrowViewerError({
    rethrow: false,
    error: conversionError,
    signalAborted: false,
    sameGeneration: true,
    sameSeries: true,
  }), false);
});

test('waitForActiveViewer follows a superseding series switch without surfacing AbortError', async () => {
  const state = { generation: 1, seriesUid: 'series-1' };
  const exampleController = new AbortController();
  let activeController = null;
  let activePromise = null;
  const completed = [];

  function runSeries(uid, gate, { signal = null, rethrow = false } = {}) {
    const generation = state.generation;
    state.seriesUid = uid;
    activeController?.abort();
    const controller = new AbortController();
    activeController = controller;
    const run = (async () => {
      try {
        await Promise.race([
          gate.promise,
          new Promise((_, reject) => controller.signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true })),
        ]);
        completed.push(uid);
      } catch (error) {
        if (shouldRethrowViewerError({
          rethrow,
          error,
          signalAborted: Boolean(signal?.aborted),
          sameGeneration: state.generation === generation,
          sameSeries: state.seriesUid === uid,
        })) throw error;
      }
    })();
    activePromise = run;
    return run;
  }

  const gate1 = deferred();
  const gate2 = deferred();
  const initial = runSeries('series-1', gate1, { signal: exampleController.signal, rethrow: true });
  const waiting = waitForActiveViewer({
    initialPromise: initial,
    getActivePromise: () => activePromise,
    isSameGeneration: () => state.generation === 1,
    signal: exampleController.signal,
  });

  // User clicks View on series-2 while series-1 is still converting.
  runSeries('series-2', gate2, { rethrow: false });
  gate2.resolve();
  await waiting;
  assert.deepEqual(completed, ['series-2']);
});

test('waitForActiveViewer rejects when a switched replacement series fails even with rethrow=false', async () => {
  const state = { generation: 1, seriesUid: 'series-1' };
  const exampleController = new AbortController();
  let activeController = null;
  let activePromise = null;

  function runSeries(uid, gate, { signal = null, rethrow = false } = {}) {
    const generation = state.generation;
    state.seriesUid = uid;
    activeController?.abort();
    const controller = new AbortController();
    activeController = controller;
    const run = (async () => {
      try {
        await Promise.race([
          gate.promise,
          new Promise((_, reject) => controller.signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true })),
        ]);
        return { ok: true, superseded: false, error: null };
      } catch (error) {
        if (shouldRethrowViewerError({
          rethrow,
          error,
          signalAborted: Boolean(signal?.aborted),
          sameGeneration: state.generation === generation,
          sameSeries: state.seriesUid === uid,
        })) throw error;
        const superseded = error?.name === 'AbortError'
          && !signal?.aborted
          && state.generation === generation
          && state.seriesUid !== uid;
        return { ok: false, superseded, error: superseded ? null : error };
      }
    })();
    activePromise = run;
    return run;
  }

  const gate1 = deferred();
  const gate2 = deferred();
  const initial = runSeries('series-1', gate1, { signal: exampleController.signal, rethrow: true });
  const waiting = waitForActiveViewer({
    initialPromise: initial,
    getActivePromise: () => activePromise,
    isSameGeneration: () => state.generation === 1,
    signal: exampleController.signal,
  });

  // User switches to series-2 (rethrow=false); series-2 fails conversion.
  runSeries('series-2', gate2, { rethrow: false });
  gate2.reject(new Error('replacement series conversion failed'));
  await assert.rejects(waiting, /replacement series conversion failed/);
});

test('waitForActiveViewer propagates example signal abort and real conversion failures', async () => {
  const controller = new AbortController();
  const gate = deferred();
  let abortCallbacks = 0;
  const waitingAbort = waitForActiveViewer({
    initialPromise: gate.promise,
    getActivePromise: () => gate.promise,
    isSameGeneration: () => true,
    signal: controller.signal,
    onAbort: () => { abortCallbacks += 1; },
  });
  controller.abort(new DOMException('Example cancelled', 'AbortError'));
  await assert.rejects(waitingAbort, { name: 'AbortError' });
  assert.equal(abortCallbacks, 1);

  const failing = Promise.reject(new Error('corrupt DICOM pixels'));
  await assert.rejects(waitForActiveViewer({
    initialPromise: failing,
    getActivePromise: () => failing,
    isSameGeneration: () => true,
  }), /corrupt DICOM pixels/);
});
