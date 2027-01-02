import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import {
  createAtomicUndo,
  createNiivueController,
  createParamForm,
  mountMicroscopyWorkspace,
  runWorker,
  syncFileSlot,
  syncInputFiles,
} from '../src/browser-workspace.js';

let dom;
let prevWindow;
let prevDocument;
let prevCustomEvent;
let prevHTMLElement;

beforeEach(() => {
  dom = new JSDOM(`<!doctype html><html><body>
    <section id="inputSection"><div class="nd-section-content">
      <input id="primaryInput" type="file" />
      <div id="slotFiles" hidden></div>
      <button id="slotClear" hidden></button>
      <input id="thresh" type="number" value="0.5" />
      <input id="normalize" type="checkbox" checked />
      <select id="mode"><option value="2d" selected>2D</option><option value="3d">3D</option></select>
    </div></section>
    <div id="viewer"></div>
    <div id="resultList"></div>
    <div id="emptyState"></div>
    <span id="location"></span>
    <footer id="status">
      <span id="statusText"></span>
      <progress id="progress" value="0" max="1"></progress>
      <span id="elapsed"></span>
      <button id="cancelButton" type="button" hidden disabled>Cancel</button>
      <button id="statusUndo" type="button">Undo</button>
    </footer>
  </body></html>`);
  prevWindow = globalThis.window;
  prevDocument = globalThis.document;
  prevCustomEvent = globalThis.CustomEvent;
  prevHTMLElement = globalThis.HTMLElement;
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.CustomEvent = dom.window.CustomEvent;
  globalThis.HTMLElement = dom.window.HTMLElement;
});

afterEach(() => {
  dom.window.close();
  globalThis.window = prevWindow;
  globalThis.document = prevDocument;
  globalThis.CustomEvent = prevCustomEvent;
  globalThis.HTMLElement = prevHTMLElement;
});

describe('@neurodesk/microscopy-core/workspace', () => {
  it('dispatches nd-files events and updates file slot summary elements', () => {
    const received = [];
    document.getElementById('primaryInput').addEventListener('nd-files', (e) => received.push(e.detail.files));
    const fakeFile = { name: 'nuclei.tif' };
    syncInputFiles('primaryInput', fakeFile);
    assert.deepEqual(received, [[fakeFile]]);

    syncFileSlot({ file: fakeFile, filesElId: 'slotFiles', clearBtnId: 'slotClear' });
    assert.equal(document.getElementById('slotFiles').textContent, 'nuclei.tif');
    assert.equal(document.getElementById('slotFiles').hidden, false);
    assert.equal(document.getElementById('slotClear').hidden, false);

    syncFileSlot({ file: null, filesElId: 'slotFiles', clearBtnId: 'slotClear' });
    assert.equal(document.getElementById('slotFiles').hidden, true);
    assert.equal(document.getElementById('slotClear').hidden, true);
  });

  it('reads and applies schema-driven parameter forms including emptyAsNaN mode', () => {
    const form = createParamForm({
      thresh: { type: 'number', default: 0.4 },
      normalize: { type: 'boolean', default: false },
      mode: { type: 'string', default: '2d' },
    }, { emptyAsNaN: true });

    assert.deepEqual(form.read(), { thresh: 0.5, normalize: true, mode: '2d' });
    document.getElementById('thresh').value = '';
    assert.ok(Number.isNaN(form.read().thresh));

    form.apply({ thresh: 0.75, normalize: false, mode: '3d' });
    assert.equal(document.getElementById('thresh').value, '0.75');
    assert.equal(document.getElementById('normalize').checked, false);
    assert.equal(document.getElementById('mode').value, '3d');
  });

  it('captures and restores atomic undo snapshots from both banner and status footer clicks', async () => {
    const restored = [];
    const undo = createAtomicUndo({
      bannerId: 'undoBanner',
      messageId: 'undoMsg',
      buttonId: 'undoBtn',
      onRestore: (snap) => { restored.push(snap); },
    });

    undo.capture({ step: 1 }, 'Replaced stack');
    assert.equal(document.getElementById('undoBanner').hidden, false);
    assert.equal(document.getElementById('undoMsg').textContent, 'Replaced stack');

    document.getElementById('statusUndo').click();
    await Promise.resolve();
    assert.deepEqual(restored, [{ step: 1 }]);
    assert.equal(undo.snapshot, null);
    assert.equal(document.getElementById('undoBanner').hidden, true);
    undo.destroy();
  });

  it('serializes NiiVue loads, syncs 2D/3D tabs, and wires locationChange formatting', async () => {
    let locationHandler = null;
    const calls = [];
    const mockViewer = {
      volumes: [],
      sliceType: 0,
      crosshairWidth: 1,
      isLegendVisible: true,
      isOrientationTextVisible: true,
      isOrientCubeVisible: true,
      async attachTo(id) { calls.push(['attach', id]); },
      createExtensionContext() {
        return { on(evt, fn) { if (evt === 'locationChange') locationHandler = fn; } };
      },
      async loadVolumes(vols) {
        this.volumes = vols.map((v, i) => ({ id: `vol-${i}`, ...v }));
        calls.push(['load', vols.length]);
      },
      async setVolume(index, opts) { calls.push(['setVolume', index, opts]); },
      async removeAllVolumes() { this.volumes = []; calls.push(['clear']); },
    };

    const viewTabs = document.createElement('div');
    for (const view of ['axial', 'multiplanar', 'render']) {
      const btn = document.createElement('button');
      btn.className = 'nd-view-tab';
      btn.dataset.view = view;
      viewTabs.append(btn);
    }
    const activeViews = [];
    const toolbar = Object.assign(document.createElement('div'), {
      viewTabs,
      setActive: (v) => activeViews.push(v),
      updateContrastLayout: () => {},
    });

    const controller = createNiivueController({
      viewer: mockViewer,
      toolbar,
      sliceTypes: { axial: 0, multiplanar: 3, render: 4 },
      initialLayout: 0,
      formatLocation: (e) => `pos=${e.detail.string}`,
    });

    await controller.ready();
    assert.equal(mockViewer.isOrientationTextVisible, false);
    assert.equal(mockViewer.isOrientCubeVisible, false);
    locationHandler({ detail: { string: '12, 34' } });
    assert.equal(document.getElementById('location').textContent, 'pos=12, 34');

    controller.syncDimensionViews(false);
    assert.equal(viewTabs.querySelector('[data-view="multiplanar"]').hidden, true);
    assert.equal(viewTabs.querySelector('[data-view="axial"]').hidden, false);
    assert.equal(activeViews.at(-1), 'axial');

    controller.syncDimensionViews(true);
    assert.equal(viewTabs.querySelector('[data-view="multiplanar"]').hidden, false);
    assert.equal(activeViews.at(-1), 'multiplanar');

    // Enqueue two tasks back-to-back: first revision gets marked stale before second runs
    const order = [];
    const p1 = controller.enqueue(async () => { order.push('first'); });
    const p2 = controller.enqueue(async () => { order.push('second'); return 99; });
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(r1.skipped, true);
    assert.equal(r2.skipped, false);
    assert.equal(r2.value, 99);
    assert.deepEqual(order, ['second']);

    await controller.clear();
    assert.equal(document.getElementById('emptyState').hidden, false);
  });

  it('runs workers across type, result, and rpc protocols and terminates immediately on abort', async () => {
    function makeMockWorker(responder) {
      let terminated = false;
      const w = {
        get terminated() { return terminated; },
        terminate() { terminated = true; },
        postMessage(msg) { responder(w, msg); },
      };
      return w;
    }

    const progressEvents = [];
    const logs = [];
    const typeRes = await runWorker(
      () => makeMockWorker((w) => {
        queueMicrotask(() => {
          w.onmessage({ data: { type: 'log', message: 'starting' } });
          w.onmessage({ data: { type: 'progress', fraction: 0.5 } });
          w.onmessage({ data: { type: 'done', count: 7 } });
        });
      }),
      { type: 'run' },
      { onProgress: (p) => progressEvents.push(p.fraction), onLog: (m) => logs.push(m) },
    );
    assert.deepEqual(typeRes, { type: 'done', count: 7 });
    assert.deepEqual(progressEvents, [0.5]);
    assert.deepEqual(logs, ['starting']);

    const rpcRes = await runWorker(
      () => makeMockWorker((w, msg) => {
        queueMicrotask(() => {
          w.onmessage({ data: { id: 999, ok: true, result: 'ignored' } });
          w.onmessage({ data: { id: msg.id, ok: true, result: { labels: [1, 2] } } });
        });
      }),
      { id: 42, type: 'predict' },
      { protocol: 'rpc', jobId: 42 },
    );
    assert.deepEqual(rpcRes, { labels: [1, 2] });

    const abortController = new AbortController();
    let workerRef = null;
    const abortedPromise = runWorker(
      () => {
        workerRef = makeMockWorker(() => {});
        return workerRef;
      },
      { type: 'hang' },
      { signal: abortController.signal },
    );
    abortController.abort();
    await assert.rejects(() => abortedPromise, { name: 'AbortError' });
    assert.equal(workerRef.terminated, true);
  });

  it('honors explicit cancellable: false in begin() and evaluates lazy result file getters only once on download', async () => {
    const downloads = [];
    const onDocClick = (event) => {
      if (event.target?.tagName === 'A' && event.target.hasAttribute('download')) {
        downloads.push(event.target.download);
        event.preventDefault();
      }
    };
    document.addEventListener('click', onDocClick);
    try {
      const shell = mountMicroscopyWorkspace({
        workspace: {},
        app: { title: 'Test App' },
        resultsOptions: {},
      });
      const cancelButton = document.getElementById('cancelButton');

      const nonCancellable = shell.begin('Fetching example…', undefined, { kind: 'loading', cancellable: false });
      assert.equal(cancelButton.hidden, true);
      assert.equal(cancelButton.disabled, true);
      shell.finish(nonCancellable);

      const defaultCancellable = shell.begin('Running…');
      assert.equal(cancelButton.hidden, false);
      assert.equal(cancelButton.disabled, false);
      shell.finish(defaultCancellable);
      assert.equal(cancelButton.hidden, true);
      assert.equal(cancelButton.disabled, true);

      let getterCalls = 0;
      shell.results.render({
        registered: {
          description: 'Registered movie',
          filename: 'movie_registered.tif',
          get file() {
            getterCalls += 1;
            return new File([new Uint8Array([1, 2, 3, 4])], 'movie_registered.tif', { type: 'image/tiff' });
          },
        },
      });
      assert.equal(getterCalls, 0);
      shell.results.querySelector('.nd-download-btn').click();
      assert.equal(getterCalls, 1);
      assert.deepEqual(downloads, ['movie_registered.tif']);
    } finally {
      document.removeEventListener('click', onDocClick);
    }
  });
});
