import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';

const source = await readFile(new URL('../src/main.js', import.meta.url), 'utf8');

function sliceBetween(startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  assert.notEqual(start, -1, `missing marker: ${startMarker}`);
  const end = source.indexOf(endMarker, start);
  assert.notEqual(end, -1, `missing marker: ${endMarker}`);
  return source.slice(start, end);
}

function createHarness() {
  const clearSrc = sliceBetween('function clearLoadedInput()', '\nasync function ensureViewer(');
  const importSrc = sliceBetween('async function importImages(', '\npicker.onFiles(importImages);');
  const cancelSrc = sliceBetween('function cancel()', "\n$('cancelButton').onclick = cancel;");

  const elements = new Map();
  const getEl = id => {
    if (!elements.has(id)) {
      elements.set(id, { id, hidden: false, textContent: '', value: 0 });
    }
    return elements.get(id);
  };

  const events = [];
  const statusEvents = [];
  let currentRun = null;
  let showResolver = null;
  let markShowStarted = null;
  const showStarted = new Promise(resolve => { markShowStarted = resolve; });
  let pickerHasFiles = false;

  const runs = {
    cancel() {
      events.push('runs.cancel');
      if (currentRun) {
        currentRun.current = false;
        currentRun.controller.abort(new DOMException('Cancelled', 'AbortError'));
      }
    },
  };

  const context = vm.createContext({
    $: getEl,
    DOMException,
    exampleControl: { cancel() {} },
    pacsPanel: null,
    pacsCancelFn: null,
    toolbar: { contrast: { setAvailable(v) { events.push(`contrast:${v}`); } } },
    picker: { setHasFiles(v) { pickerHasFiles = v; } },
    runs,
    start(phase) {
      const controller = new AbortController();
      const run = {
        controller,
        signal: controller.signal,
        current: true,
        ready(msg) {
          if (!run.current) return;
          events.push(`ready:${msg}`);
        },
        fail(err) {
          if (!run.current) return;
          events.push(`fail:${err.name}:${err.message}`);
        },
      };
      currentRun = run;
      const job = { phase, run };
      context.__setState(job);
      return job;
    },
    finish(job) {
      if (context.__getState() !== job) return false;
      context.__setState({ phase: 'idle' });
      events.push('finish');
      return true;
    },
    resetOutputs() {
      events.push('resetOutputs');
      return Promise.resolve();
    },
    status(msg, error = false) {
      const entry = `${error ? 'err:' : ''}${msg}`;
      statusEvents.push(entry);
      events.push(`status:${entry}`);
    },
    readImageFiles: async files => files,
    readVolume: () => ({ dims: [16, 16, 16] }),
    show: (file, stage) => {
      events.push(`show.start:${file.name}:${stage}`);
      markShowStarted();
      return new Promise(resolve => {
        showResolver = () => {
          events.push(`show.end:${file.name}:${stage}`);
          resolve();
        };
      });
    },
  });

  vm.runInContext(`
    let source = null;
    let state = { phase: 'idle' };
    let viewRevision = 0;
    let activePacsContext = null;
    let lastExtraction = null;
    let pendingSegCandidate = null;
    let lastDeliveredSeg = null;
    function __setState(next) { state = next; }
    function __getState() { return state; }
    function __getSnapshot() { return { source, statePhase: state.phase, viewRevision }; }
    ${clearSrc}
    ${importSrc}
    ${cancelSrc}
  `, context);

  return {
    events,
    statusEvents,
    getEl,
    getPickerHasFiles: () => pickerHasFiles,
    getSnapshot: () => context.__getSnapshot(),
    showStarted,
    resolveShow: () => showResolver?.(),
    importImages: (filesSource, signal) => context.importImages(filesSource, signal),
    cancel: () => context.cancel(),
  };
}

test('importImages awaits show(source, "original") before marking the run ready and finishing', async () => {
  const h = createHarness();
  const file = { name: 't1.nii.gz', arrayBuffer: async () => new ArrayBuffer(16) };

  const pending = h.importImages(Promise.resolve([file]));
  await h.showStarted;
  assert.ok(!h.events.some(e => e.startsWith('ready:')), 'must not mark ready before show() resolves');
  assert.ok(!h.events.includes('finish'), 'must not finish import job before show() resolves');

  h.resolveShow();
  const ok = await pending;
  assert.equal(ok, true);
  const showEndIdx = h.events.indexOf('show.end:t1.nii.gz:original');
  const readyIdx = h.events.indexOf('ready:Image loaded · ready to extract brain');
  const finishIdx = h.events.indexOf('finish');
  assert.ok(showEndIdx >= 0 && readyIdx > showEndIdx && finishIdx > readyIdx, `expected show.end -> ready -> finish; got ${JSON.stringify(h.events)}`);
});

test('cancelling while show() is pending bumps viewRevision, clears source, and prevents stale ready publication', async () => {
  const h = createHarness();
  const controller = new AbortController();
  const file = { name: 'slow.nii.gz', arrayBuffer: async () => new ArrayBuffer(16) };

  const pending = h.importImages(Promise.resolve([file]), controller.signal);
  await h.showStarted;
  const revDuringShow = h.getSnapshot().viewRevision;

  controller.abort(new DOMException('Example loading cancelled', 'AbortError'));
  assert.equal(h.getSnapshot().source, null, 'aborted load clears source');
  assert.equal(h.getSnapshot().statePhase, 'idle', 'aborted load returns to idle immediately');
  assert.ok(h.getSnapshot().viewRevision > revDuringShow, 'aborted load invalidates pending show()');
  assert.equal(h.getPickerHasFiles(), false);
  assert.equal(h.statusEvents.at(-1), 'Cancelled');

  h.resolveShow();
  await assert.rejects(pending, { name: 'AbortError' });
  assert.ok(!h.events.some(e => e.startsWith('ready:')), 'cancelled load must never publish ready after show() settles');
  assert.equal(h.statusEvents.at(-1), 'Cancelled', 'stale completion must not overwrite Cancelled status');
});

test('clicking cancel during show() clears loaded state and ignores late completion', async () => {
  const h = createHarness();
  const file = { name: 'manual.nii.gz', arrayBuffer: async () => new ArrayBuffer(16) };

  const pending = h.importImages(Promise.resolve([file]));
  await h.showStarted;
  const revDuringShow = h.getSnapshot().viewRevision;

  h.cancel();
  assert.equal(h.getSnapshot().source, null);
  assert.equal(h.getSnapshot().statePhase, 'idle');
  assert.ok(h.getSnapshot().viewRevision > revDuringShow);
  assert.equal(h.statusEvents.at(-1), 'Cancelled');

  h.resolveShow();
  const result = await pending;
  assert.equal(result, undefined);
  assert.ok(!h.events.some(e => e.startsWith('ready:')));
  assert.equal(h.statusEvents.at(-1), 'Cancelled');
});
