import assert from 'node:assert/strict';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import {
  applyExampleParamsToDom,
  formatByteSize,
  genomicsConsole,
  genomicsToolbar,
  mountGenomicsWorkspace,
  normalizeWorkspaceParams,
  syncWorkspaceParamsToDom,
} from '../src/workspace.js';

function createDom({ withSecondary = false, secondaryId = 'maskInput', secondaryInfoId = 'refInfo', withHandoff = false } = {}) {
  const secMarkup = withSecondary
    ? `<label class="nd-file"><input id="${secondaryId}" type="file" data-neurodesk-input="${secondaryId === 'metadataInput' ? 'metadata' : 'mask'}" /></label><p id="${secondaryInfoId}" class="nd-file-info" hidden></p>`
    : '';
  const handoffMarkup = withHandoff ? '<div id="handoffActions" hidden></div>' : '';
  const html = `<!doctype html><html><body>
    <header id="controls">
      <details class="nd-sidebar-section" id="inputSection" open>
        <summary class="nd-section-title">Input</summary>
        <div class="nd-section-content">
          <div id="exampleControl"></div>
          <label class="nd-file">
            <input id="datasetInput" type="file" data-neurodesk-input="dataset" multiple />
            <span>Drop file</span>
          </label>
          <p id="fileInfo" class="nd-file-info" hidden></p>
          ${secMarkup}
        </div>
      </details>
      <details class="nd-sidebar-section" id="taskSection" open>
        <summary class="nd-section-title">Settings</summary>
        <div class="nd-section-content">
          <input id="minQual" type="number" value="20" />
          <input id="threshold" type="number" value="0.05" />
          <select id="modeSelect">
            <option value="fast" selected>Fast</option>
            <option value="exact">Exact</option>
          </select>
          <input id="queryText" type="text" value="  BRCA1  " />
          <input id="flagToggle" type="checkbox" checked />
          <input id="showLabels" type="checkbox" checked />
          <button id="runButton" class="nd-btn nd-btn-primary" type="button" disabled>Run</button>
        </div>
      </details>
      <details class="nd-sidebar-section" id="outputSection">
        <summary class="nd-section-title">Output</summary>
        <div class="nd-section-content">
          <div id="resultList"></div>
          ${handoffMarkup}
        </div>
      </details>
      <button id="aboutBtn" type="button" hidden>About</button>
      <button id="privacyBtn" type="button" hidden>Privacy</button>
    </header>
    <main id="viewer">
      <div class="nd-viewer-canvas-wrapper">
        <canvas id="canvas" width="300" height="150"></canvas>
        <p id="emptyState" class="nd-viewer-empty">Drop files</p>
        <section id="report" class="nd-viewer-report" hidden></section>
      </div>
      <div class="nd-viewer-info">
        <span id="viewerPrimary"></span>
        <span id="viewerSecondary"></span>
      </div>
    </main>
    <footer id="status">
      <span class="nd-status-label">Status</span>
      <span id="statusText" class="nd-status-text">Drag and drop files</span>
      <span id="elapsed" class="nd-status-elapsed"></span>
      <progress id="progress" max="1" value="0"></progress>
      <button id="cancelButton" class="nd-btn-cancel" type="button" hidden>×</button>
    </footer>
    <template id="aboutContent"><p>About details</p></template>
    <template id="privacyContent"><p>Local only</p></template>
  </body></html>`;

  const dom = new JSDOM(html, { url: 'https://genomicsapps.sciget.org/test-app/', pretendToBeVisual: true });
  const canvas = dom.window.document.getElementById('canvas');
  canvas.getContext = () => ({
    save() {},
    restore() {},
    clearRect() {},
    fillRect() {},
    fillText() {},
    beginPath() {},
    stroke() {},
    fill() {},
    setTransform() {},
    scale() {},
  });
  return dom;
}

function installDomGlobals(dom) {
  const { window } = dom;
  const saved = {};
  const entries = {
    window,
    document: window.document,
    HTMLElement: window.HTMLElement,
    HTMLInputElement: window.HTMLInputElement,
    HTMLSelectElement: window.HTMLSelectElement,
    HTMLButtonElement: window.HTMLButtonElement,
    CustomEvent: window.CustomEvent,
    Event: window.Event,
    Node: window.Node,
    MutationObserver: window.MutationObserver,
    DOMException: window.DOMException,
    getComputedStyle: window.getComputedStyle.bind(window),
  };
  for (const [k, v] of Object.entries(entries)) {
    saved[k] = Object.getOwnPropertyDescriptor(globalThis, k);
    Object.defineProperty(globalThis, k, { value: v, configurable: true, writable: true });
  }
  return () => {
    for (const [k, desc] of Object.entries(saved)) {
      if (desc) Object.defineProperty(globalThis, k, desc);
      else delete globalThis[k];
    }
    dom.window.close();
  };
}

function createFakeToolbar(doc, views) {
  const el = doc.createElement('div');
  el.className = 'nd-viewer-toolbar';
  let active = views.find((v) => v.active)?.id ?? views[0]?.id;
  for (const v of views) {
    const btn = doc.createElement('button');
    btn.type = 'button';
    btn.dataset.view = v.id;
    btn.textContent = v.label;
    if (v.id === active) btn.setAttribute('aria-pressed', 'true');
    btn.addEventListener('click', () => {
      el.setActive(v.id);
      el.dispatchEvent(new doc.defaultView.CustomEvent('nd-view-change', { detail: { value: v.id } }));
    });
    el.append(btn);
  }
  el.setActive = (id) => {
    active = id;
    for (const btn of el.querySelectorAll('[data-view]')) {
      btn.setAttribute('aria-pressed', String(btn.dataset.view === id));
    }
  };
  el.getActive = () => active;
  return el;
}

function createFakeConsole(doc) {
  const el = doc.createElement('div');
  const entries = [];
  el.log = (message, level = 'info', channel = 'technical') => {
    entries.push({ message, level, channel });
  };
  el.entries = entries;
  return el;
}

function createFakeInfoDialog() {
  const opened = [];
  return {
    opened,
    open(title, content) {
      opened.push({ title, contentId: content?.id ?? null });
    },
  };
}

function setInputFiles(input, files) {
  Object.defineProperty(input, 'files', { value: files, configurable: true });
  input.dispatchEvent(new input.ownerDocument.defaultView.Event('change'));
}

const tick = (ms = 25) => new Promise((resolve) => setTimeout(resolve, ms));

test('normalizeWorkspaceParams, syncWorkspaceParamsToDom, and applyExampleParamsToDom handle all field modes', () => {
  const dom = createDom();
  const doc = dom.window.document;
  const $ = (id) => doc.getElementById(id);

  const specs = {
    minQual: { id: 'minQual', type: 'integer', min: 0, max: 60, strict: true, error: 'MAPQ must be 0..60.' },
    threshold: { id: 'threshold', type: 'number', min: 1e-12, max: 1, positiveOnly: true, default: 0.05 },
    mode: { id: 'modeSelect', type: 'enum', values: ['fast', 'exact'], strict: true },
    query: { id: 'queryText', type: 'string', trim: true, exampleDefault: '' },
    flag: { id: 'flagToggle', type: 'boolean', exampleDefault: false },
    nullableCut: { id: 'minQual', type: 'integer', positiveOrNull: true, emptyValue: '0' },
  };

  const fromDom = normalizeWorkspaceParams(specs, {}, $);
  assert.deepEqual(fromDom, {
    minQual: 20,
    threshold: 0.05,
    mode: 'fast',
    query: 'BRCA1',
    flag: true,
    nullableCut: 20,
  });

  // Positive-only fallback and clamping
  const overridden = normalizeWorkspaceParams(
    specs,
    { minQual: 45.6, threshold: 0, mode: 'exact', query: '  TP53 ', flag: false, nullableCut: 0 },
    $,
  );
  assert.equal(overridden.minQual, 46);
  assert.equal(overridden.threshold, 0.05);
  assert.equal(overridden.mode, 'exact');
  assert.equal(overridden.query, 'TP53');
  assert.equal(overridden.flag, false);
  assert.equal(overridden.nullableCut, null);

  // Strict validation rejects out-of-range and unknown enum
  assert.throws(() => normalizeWorkspaceParams(specs, { minQual: 99 }, $), /MAPQ must be 0\.\.60/);
  assert.throws(() => normalizeWorkspaceParams(specs, { mode: 'invalid' }, $), /Unsupported mode/);
  assert.throws(
    () => normalizeWorkspaceParams(specs, {}, $, () => { throw new Error('Cross-field error'); }),
    /Cross-field error/,
  );

  // DOM sync writes values and emptyValue for null
  syncWorkspaceParamsToDom(
    {
      minQual: specs.minQual,
      threshold: specs.threshold,
      mode: specs.mode,
      query: specs.query,
      flag: specs.flag,
    },
    overridden,
    $,
  );
  assert.equal($('minQual').value, '46');
  assert.equal($('modeSelect').value, 'exact');
  assert.equal($('queryText').value, 'TP53');
  assert.equal($('flagToggle').checked, false);

  syncWorkspaceParamsToDom({ nullableCut: specs.nullableCut }, { nullableCut: null }, $);
  assert.equal($('minQual').value, '0');

  // Example param application uses example.automation.parameters and falls back to exampleDefault
  applyExampleParamsToDom(specs, { automation: { parameters: { query: 'EGFR' } } }, $);
  assert.equal($('queryText').value, 'EGFR');
  assert.equal($('flagToggle').checked, false);

  applyExampleParamsToDom(specs, { automation: {} }, $);
  assert.equal($('queryText').value, '');
  assert.equal($('flagToggle').checked, false);

  // Toolbar/console/byte-size helpers
  const tb = genomicsToolbar([{ id: 'plot', label: 'Plot', active: true }], 'Test view');
  assert.equal(tb.contrast, false);
  assert.equal(tb.screenshot, false);
  assert.equal(tb.viewsLabel, 'Test view');
  const con = genomicsConsole('customLog');
  assert.equal(con.id, 'customLog');
  assert.deepEqual(con.channels.map((c) => c.id), ['analysis', 'technical']);
  assert.equal(formatByteSize(512), '512 B');
  assert.equal(formatByteSize(2048), '2.0 KB');
  assert.equal(formatByteSize(2 * 1024 * 1024), '2.00 MB');

  dom.window.close();
});

test('mountGenomicsWorkspace runs full single-file lifecycle: preview, worker run, PNG export, view tabs, hover, error, cancel, and replace', async () => {
  const dom = createDom();
  const cleanupGlobals = installDomGlobals(dom);
  const doc = dom.window.document;
  const $ = (id) => doc.getElementById(id);

  let resizeCallback = null;
  let themeCallback = null;
  let hoverIdleGetter = null;
  let hoverStopped = false;
  let registeredAuto = null;
  const workers = [];
  let drawCount = 0;

  class FakeResizeObserver {
    constructor(cb) { resizeCallback = cb; }
    observe() {}
    disconnect() {}
  }

  const toolbar = createFakeToolbar(doc, [
    { id: 'plot', label: 'Plot', active: true },
    { id: 'report', label: 'Report' },
  ]);
  const log = createFakeConsole(doc);
  const info = createFakeInfoDialog();

  try {
    const ws = mountGenomicsWorkspace({
      app: 'demo-app',
      title: 'Demo App',
      version: '0.1.20270102',
      workspace: {},
      toolbar,
      log,
      info,
      examples: [],
      operation: 'inspect',
      defaultView: 'plot',
      reportView: 'report',
      hoverInspector: true,
      redrawOn: ['showLabels'],
      inputs: {
        missingPrimaryError: 'Load a demo file first.',
      },
      params: {
        minQual: { id: 'minQual', type: 'integer', min: 0, max: 60, strict: true },
        mode: { id: 'modeSelect', type: 'enum', values: ['fast', 'exact'], default: 'fast' },
      },
      preview: { kind: 'table', actionLabel: 'Run demo' },
      stem: { strip: /\.tsv$/i, fallback: 'demo' },
      beginMessage: ({ file }) => `Running ${file.name}…`,
      buildWorkerPayload: ({ file }, params) => ({ file, options: params }),
      plotExport: { fileName: ({ stem }) => `${stem}_chart.png`, view: 'plot' },
      drawPlot: ({ canvas, result, activeView }) => {
        drawCount += 1;
        canvas.dataset.lastView = activeView;
        canvas.dataset.hits = String(result.hits);
      },
      renderReport: (result) => `<p class="report-body">Hits: ${result.hits}</p>`,
      viewerInfo: (result) => ({
        primary: `${result.hits} hits`,
        secondary: `Mode: ${result.mode}`,
      }),
      buildOutputs: ({ result, params, stem, plotFile, makeProvenance }) => {
        const provenance = makeProvenance({ parameters: params, summary: { hits: result.hits } });
        const summaryFile = new File([JSON.stringify(provenance)], `${stem}_summary.json`, { type: 'application/json' });
        return {
          files: {
            plot: { description: 'Chart (PNG)', viewable: true, view: 'plot', file: plotFile },
            summary: { description: 'Summary (JSON)', viewable: true, view: 'report', file: summaryFile },
          },
          provenance,
          doneMessage: `Done · ${result.hits} hits`,
        };
      },
      createWorker: () => {
        const w = {
          terminated: false,
          lastPayload: null,
          postMessage(payload) { this.lastPayload = payload; },
          terminate() { this.terminated = true; },
          emitProgress(fraction, message) {
            this.onmessage?.({ data: { type: 'progress', fraction, message } });
          },
          resolve(result) {
            if (!this.terminated) this.onmessage?.({ data: { type: 'done', result } });
          },
          reject(message) {
            if (!this.terminated) this.onmessage?.({ data: { type: 'error', message } });
          },
        };
        workers.push(w);
        return w;
      },
      canvasToPngBlob: async () => new Blob(['png-bytes'], { type: 'image/png' }),
      registerAppAutomation: (cfg) => { registeredAuto = cfg; },
      watchThemeChange: (cb) => { themeCallback = cb; return () => {}; },
      bindCanvasHoverInspector: (_canvas, { getIdleText }) => {
        hoverIdleGetter = getIdleText;
        return () => { hoverStopped = true; };
      },
      ResizeObserverCtor: FakeResizeObserver,
    });

    // About & Privacy dialogs wired
    $('aboutBtn').click();
    $('privacyBtn').click();
    assert.deepEqual(info.opened, [
      { title: 'About Demo App', contentId: 'aboutContent' },
      { title: 'Privacy', contentId: 'privacyContent' },
    ]);

    // Select a file -> enables Run, emits nd-files, loads preview
    const announced = [];
    $('datasetInput').addEventListener('nd-files', (e) => announced.push(e.detail.files.map((f) => f.name)));
    const file = new File(['gene\tlog2fc\nTP53\t2.5\n'], 'cohort.tsv', { type: 'text/tab-separated-values' });
    setInputFiles($('datasetInput'), [file]);
    await tick();

    assert.equal($('runButton').disabled, false);
    assert.match($('fileInfo').textContent, /cohort\.tsv/);
    assert.deepEqual(announced, [['cohort.tsv']]);
    assert.equal($('emptyState').hidden, true);
    assert.equal($('report').hidden, false);

    // Run analysis -> progress updates -> worker finishes -> PNG exported -> outputs rendered
    const runPromise = ws.runAnalysis();
    assert.equal($('runButton').disabled, true);
    assert.equal(workers.length, 1);
    assert.equal(workers[0].lastPayload.options.minQual, 20);
    workers[0].emitProgress(0.6, 'Halfway…');
    assert.equal($('statusText').textContent, 'Halfway…');
    workers[0].resolve({ hits: 42, mode: 'fast', warnings: ['Minor truncation'] });
    const runOut = await runPromise;

    assert.equal(runOut.artifacts.length, 2);
    assert.equal(runOut.artifacts[0].role, 'plot');
    assert.equal(runOut.artifacts[0].file.name, 'cohort_chart.png');
    assert.equal(runOut.artifacts[1].role, 'summary');
    assert.equal(runOut.provenance.app, 'demo-app');
    assert.equal(runOut.provenance.version, '0.1.20270102');
    assert.equal($('outputSection').open, true);
    assert.equal($('viewerPrimary').textContent, '42 hits');
    assert.equal($('viewerSecondary').textContent, 'Mode: fast');
    assert.equal(hoverIdleGetter(), 'Mode: fast');
    assert.equal($('statusText').textContent, 'Done · 42 hits');
    assert.ok(log.entries.some((e) => e.level === 'warn' && e.channel === 'analysis' && e.message === 'Minor truncation'));

    // Switching view tabs toggles canvas/report
    toolbar.querySelector('[data-view="report"]').click();
    assert.equal($('canvas').hidden, true);
    assert.equal($('report').hidden, false);
    assert.match($('report').innerHTML, /Hits: 42/);

    // Switching back to plot and firing redraw triggers (showLabels, theme, resize)
    toolbar.querySelector('[data-view="plot"]').click();
    const drawsBefore = drawCount;
    $('showLabels').dispatchEvent(new dom.window.Event('change'));
    themeCallback();
    resizeCallback();
    assert.equal(drawCount, drawsBefore + 3);

    // Worker error resets outputs, suppresses preview, sets error status, keeps Run enabled
    const errPromise = ws.runAnalysis().catch((e) => e);
    workers[1].reject('Corrupt input header');
    const err = await errPromise;
    assert.match(err.message, /Corrupt input header/);
    assert.equal($('outputSection').open, false);
    assert.equal($('runButton').disabled, false);
    assert.equal($('statusText').textContent, 'Corrupt input header');
    assert.equal($('statusText').classList.contains('error'), true);
    assert.equal($('emptyState').hidden, false);

    // Cancel via footer × aborts worker and sets Cancelled status
    const cancelPromise = ws.runAnalysis().catch((e) => e);
    $('cancelButton').click();
    const abortErr = await cancelPromise;
    assert.equal(abortErr.name, 'AbortError');
    assert.equal(workers[2].terminated, true);
    assert.equal($('statusText').textContent, 'Cancelled');
    assert.equal($('runButton').disabled, false);

    // Automation operation validates, syncs DOM params, runs worker, returns artifacts
    assert.ok(registeredAuto?.operations?.inspect);
    await assert.rejects(
      () => registeredAuto.operations.inspect({ inputs: { dataset: [file] }, parameters: { minQual: 999 } }),
      /Invalid value for minQual/,
    );
    const autoPromise = registeredAuto.operations.inspect({
      inputs: { dataset: [file] },
      parameters: { minQual: 35, mode: 'exact' },
    });
    assert.equal($('minQual').value, '35');
    assert.equal($('modeSelect').value, 'exact');
    workers[3].resolve({ hits: 7, mode: 'exact' });
    const autoRes = await autoPromise;
    assert.equal(autoRes.provenance.summary.hits, 7);

    // nd-replace clears inputs and resets idle status
    $('datasetInput').dispatchEvent(new dom.window.CustomEvent('nd-replace'));
    assert.equal($('runButton').disabled, true);
    assert.equal($('fileInfo').hidden, true);
    assert.equal($('statusText').textContent, 'Drag and drop files');

    ws.destroy();
    assert.equal(hoverStopped, true);
  } finally {
    cleanupGlobals();
  }
});

test('mountGenomicsWorkspace handles dual inputs, example secondary Undo semantics, handoff actions, and pagehide bfcache', async () => {
  const dom = createDom({ withSecondary: true, secondaryId: 'maskInput', secondaryInfoId: 'refInfo', withHandoff: true });
  const cleanupGlobals = installDomGlobals(dom);
  const doc = dom.window.document;
  const $ = (id) => doc.getElementById(id);

  const prevFetch = Object.getOwnPropertyDescriptor(globalThis, 'fetch');
  Object.defineProperty(globalThis, 'fetch', {
    configurable: true,
    writable: true,
    value: async (url) => new Response(`content:${url}`, { status: 200 }),
  });

  const toolbar = createFakeToolbar(doc, [
    { id: 'main', label: 'Main', active: true },
    { id: 'report', label: 'Report' },
  ]);
  const log = createFakeConsole(doc);
  const info = createFakeInfoDialog();
  const workers = [];
  const handoffCalls = [];
  let releaseHandoff = null;
  let registeredAuto = null;

  try {
    const ws = mountGenomicsWorkspace({
      app: 'dual-app',
      title: 'Dual App',
      version: '0.1.20270102',
      workspace: {},
      toolbar,
      log,
      info,
      examples: [
        {
          id: 'ex-pair',
          label: 'Paired Example',
          description: 'Reads + Ref',
          expectedResult: 'Mapped',
          files: [
            { role: 'dataset', name: 'reads.fastq', url: 'https://example.test/reads.fastq' },
            { role: 'mask', name: 'ref.fa', url: 'https://example.test/ref.fa' },
          ],
          automation: { parameters: { query: 'EX_GENE' } },
        },
      ],
      operation: 'map',
      defaultView: 'main',
      plotExport: false,
      inputs: {
        multiple: true,
        secondary: {
          inputId: 'maskInput',
          infoId: 'refInfo',
          role: 'mask',
          required: true,
          label: 'Reference',
        },
        classifyDrop: (files) => {
          if (files.length < 2) return null;
          const ref = files.find((f) => /\.fa$/i.test(f.name));
          const reads = files.filter((f) => f !== ref);
          if (!ref || !reads.length) return null;
          return {
            primary: reads,
            secondary: ref,
            announcePrimary: true,
            announceSecondary: true,
            restoreSecondaryWithUndo: true,
            statusMessage: `Paired ${reads[0].name} + ${ref.name}`,
          };
        },
      },
      params: {
        query: { id: 'queryText', type: 'string', trim: true, exampleDefault: '' },
      },
      handoff: [
        {
          target: 'downstream-app',
          targetTitle: 'Downstream App',
          label: 'Open in Downstream App',
          getFiles: (ctx) => [ctx.getCurrentRun()?.files?.out?.file].filter(Boolean),
        },
      ],
      buildWorkerPayload: ({ files, secondary }, params) => ({ files, secondary, params }),
      drawPlot: () => {},
      renderReport: (r) => `<p>${r.tag}</p>`,
      viewerInfo: (r) => ({ primary: r.tag, secondary: 'ok' }),
      buildOutputs: ({ result, makeProvenance }) => {
        const outFile = new File(['data'], 'out.vcf', { type: 'text/plain' });
        return {
          files: { out: { description: 'Output (VCF)', viewable: true, view: 'report', file: outFile } },
          provenance: makeProvenance({ summary: { tag: result.tag } }),
          doneMessage: `Mapped ${result.tag}`,
        };
      },
      createWorker: () => {
        const w = {
          terminated: false,
          postMessage() {},
          terminate() { this.terminated = true; },
          resolve(result) { if (!this.terminated) this.onmessage?.({ data: { type: 'done', result } }); },
        };
        workers.push(w);
        return w;
      },
      sendHandoff: async (opts) => {
        handoffCalls.push(opts);
        await new Promise((resolve, reject) => {
          releaseHandoff = resolve;
          opts.signal?.addEventListener('abort', () => reject(new DOMException('Cancelled', 'AbortError')), { once: true });
        });
      },
      registerAppAutomation: (cfg) => { registeredAuto = cfg; },
      watchThemeChange: () => () => {},
      ResizeObserverCtor: class { observe() {} disconnect() {} },
    });

    // Primary alone keeps Run disabled when secondary is required
    const reads1 = new File(['@r1\nACGT\n+\nIIII\n'], 'user_reads.fastq');
    setInputFiles($('datasetInput'), [reads1]);
    assert.equal($('runButton').disabled, true);
    assert.equal($('statusText').textContent, 'Loaded user_reads.fastq');

    // Attaching secondary enables Run
    const userRef = new File(['>ref\nACGT\n'], 'user_ref.fa');
    setInputFiles($('maskInput'), [userRef]);
    assert.equal($('runButton').disabled, false);
    assert.match($('refInfo').textContent, /user_ref\.fa/);

    // Dropping a new single primary keeps user-attached secondary intact
    const reads2 = new File(['@r2\nTGCA\n+\nIIII\n'], 'user_reads2.fastq');
    setInputFiles($('datasetInput'), [reads2]);
    assert.equal(ws.getInputs().secondary, userRef);
    assert.equal($('runButton').disabled, false);

    // Loading an example replaces both inputs and syncs example params
    const exSelect = doc.querySelector('select[data-neurodesk-example]');
    exSelect.value = 'ex-pair';
    exSelect.dispatchEvent(new dom.window.Event('change'));
    await tick(60);

    assert.equal(ws.getInputs().files[0]?.name, 'reads.fastq');
    assert.equal(ws.getInputs().secondary?.name, 'ref.fa');
    assert.equal($('queryText').value, 'EX_GENE');
    assert.equal($('runButton').disabled, false);

    // Replacing primary after example clears stale example secondary AND sets restoreWithUndo for Undo
    const secEvents = [];
    $('maskInput').addEventListener('nd-files', (e) => secEvents.push(e.detail));
    setInputFiles($('datasetInput'), [reads1]);
    assert.equal(ws.getInputs().secondary, null);
    assert.equal($('runButton').disabled, true);
    assert.equal(secEvents.at(-1)?.restoreWithUndo, true);
    assert.deepEqual(secEvents.at(-1)?.files, []);

    // Multi-file drop via classifyDrop pairs both inputs
    setInputFiles($('datasetInput'), [reads1, userRef]);
    assert.equal(ws.getInputs().files[0], reads1);
    assert.equal(ws.getInputs().secondary, userRef);
    assert.equal($('statusText').textContent, 'Paired user_reads.fastq + user_ref.fa');

    // Run analysis -> handoff button appears -> click starts handoff -> cancel aborts handoff cleanly
    const runPromise = ws.runAnalysis();
    workers[0].resolve({ tag: 'chr1' });
    await runPromise;

    const handoffBtn = doc.querySelector('#handoffActions button[data-handoff-target="downstream-app"]');
    assert.ok(handoffBtn);
    assert.equal(handoffBtn.disabled, false);
    handoffBtn.click();
    await tick();
    assert.equal(handoffCalls.length, 1);
    assert.equal($('runButton').disabled, true);
    assert.equal(handoffBtn.disabled, true);

    $('cancelButton').click();
    await tick();
    assert.equal($('runButton').disabled, false);
    assert.equal(handoffBtn.disabled, false);
    releaseHandoff?.();

    // Persisted pagehide (bfcache) cancels active run without destroying workspace listeners
    const bfRun = ws.runAnalysis().catch((e) => e);
    const persistedEvt = new dom.window.Event('pagehide');
    Object.defineProperty(persistedEvt, 'persisted', { value: true });
    dom.window.dispatchEvent(persistedEvt);
    const bfErr = await bfRun;
    assert.equal(bfErr.name, 'AbortError');
    assert.equal(workers[1].terminated, true);

    // Automation reset clears both primary and secondary
    registeredAuto.reset();
    assert.deepEqual(ws.getInputs().files, []);
    assert.equal(ws.getInputs().secondary, null);

    // Non-persisted pagehide destroys workspace
    const unloadEvt = new dom.window.Event('pagehide');
    Object.defineProperty(unloadEvt, 'persisted', { value: false });
    dom.window.dispatchEvent(unloadEvt);
  } finally {
    if (prevFetch) Object.defineProperty(globalThis, 'fetch', prevFetch);
    else delete globalThis.fetch;
    cleanupGlobals();
  }
});
