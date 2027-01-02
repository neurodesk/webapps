import assert from 'node:assert/strict';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import {
  calibrationFromDicomMeta,
  formatCalibrationBadge,
  isAnisotropicCalibration,
  isCalibrated,
  resolveCalibration,
} from '../src/calibration.js';
import {
  blockCanvasInteractionWhileBusy,
  buildLandmarksPayload,
  cloneLandmarks,
  formatLandmarkLocation,
  populateSelect,
} from '../src/landmarks.js';
import {
  appendLandmarkReviewMeasure,
  buildDentalOutputs,
  formatMeasureStatus,
  formatOpt,
  makeDentalTable,
  renderDentalReport,
} from '../src/report.js';
import { summarizeLandmarkReview } from '../src/viewer2d.js';
import {
  createMprCanvasViewer,
  extractMaskOrthoSlice,
  layoutMprPanels,
  orthoPanelToVoxel,
  projectVoxelToOrthoPanel,
  sliceToRgba,
} from '../src/mprViewer.js';
import { encodeNiftiGz } from '../src/volume3d.js';

function makeTestVolume(nx = 8, ny = 6, nz = 4) {
  const data = new Float32Array(nx * ny * nz);
  for (let k = 0; k < nz; k++) {
    for (let j = 0; j < ny; j++) {
      for (let i = 0; i < nx; i++) {
        data[i + j * nx + k * nx * ny] = i * 10 + j * 100 + k * 1000;
      }
    }
  }
  const affine = [
    [0.5, 0, 0, -2],
    [0, 0.5, 0, -1.5],
    [0, 0, 1.0, -2],
    [0, 0, 0, 1],
  ];
  const invAffine = [
    [2, 0, 0, 4],
    [0, 2, 0, 3],
    [0, 0, 1, 2],
    [0, 0, 0, 1],
  ];
  return { dims: [nx, ny, nz], spacing: [0.5, 0.5, 1.0], data, affine, invAffine };
}

function makeMockCanvas(dom, width = 900, height = 400, createEl = null) {
  const canvas = createEl ? createEl('canvas') : dom.window.document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  canvas.getBoundingClientRect = () => ({ left: 0, top: 0, width, height, right: width, bottom: height });
  const calls = [];
  const ctx = {
    canvas,
    fillStyle: '',
    strokeStyle: '',
    lineWidth: 1,
    globalAlpha: 1,
    font: '',
    textAlign: 'left',
    textBaseline: 'alphabetic',
    imageSmoothingEnabled: true,
    save: () => {},
    restore: () => {},
    beginPath: () => {},
    rect: () => {},
    clip: () => {},
    fillRect: (...args) => calls.push(['fillRect', args]),
    strokeRect: () => {},
    moveTo: () => {},
    lineTo: () => {},
    stroke: () => {},
    fill: () => {},
    arc: () => {},
    setLineDash: () => {},
    setTransform: () => {},
    fillText: (...args) => calls.push(['fillText', args]),
    measureText: (txt) => ({ width: String(txt).length * 7 }),
    drawImage: (...args) => calls.push(['drawImage', args]),
    createImageData: (w, h) => ({ data: new Uint8ClampedArray(w * h * 4), width: w, height: h }),
    putImageData: () => {},
    getImageData: (_x, _y, w, h) => ({ data: new Uint8ClampedArray(w * h * 4), width: w, height: h }),
  };
  canvas.getContext = () => ctx;
  return { canvas, ctx, calls };
}

test('resolveCalibration enforces precedence, mode flags, and anisotropic DICOM preservation', () => {
  const anisoDicom = calibrationFromDicomMeta({ pixelSpacing: [0.2, 0.1] });
  assert.equal(isAnisotropicCalibration(anisoDicom), true);
  assert.equal(isCalibrated(anisoDicom), false);

  // Ruler overrides manual by default and preserves anisotropic ratio
  const fromRuler = resolveCalibration({
    pixelsPerMm: 2,
    rulerP1: { x: 0, y: 0 },
    rulerP2: { x: 40, y: 0 },
    knownMm: 10,
    dicomCalibration: anisoDicom,
  });
  assert.equal(fromRuler.kind, 'ruler');
  assert.ok(Math.abs(fromRuler.pixelsPerMm - 4) < 1e-6);
  assert.equal(fromRuler.anisotropic, true);
  assert.ok(Math.abs(fromRuler.rowMmPerPx / fromRuler.colMmPerPx - 2) < 1e-6);

  // manualFirst reverses precedence
  const fromManual = resolveCalibration({
    manualFirst: true,
    pixelsPerMm: 5,
    rulerP1: { x: 0, y: 0 },
    rulerP2: { x: 40, y: 0 },
    knownMm: 10,
    preserveAnisotropic: false,
  });
  assert.equal(fromManual.kind, 'manual-px-per-mm');
  assert.equal(fromManual.pixelsPerMm, 5);
  assert.equal(fromManual.anisotropic, undefined);

  // calibrationMode: 'none' forces uncalibrated
  const none = resolveCalibration({ calibrationMode: 'none', pixelsPerMm: 5 });
  assert.equal(isCalibrated(none), false);

  // calibrationMode: 'ruler' rejects missing endpoints and respects rulerPlaced: false
  assert.throws(() => resolveCalibration({ calibrationMode: 'ruler', knownMm: 10 }), RangeError);
  const unplaced = resolveCalibration({
    calibrationMode: 'ruler',
    rulerPlaced: false,
    rulerUnplacedNote: 'Place ruler first.',
  });
  assert.equal(isCalibrated(unplaced), false);
  assert.equal(unplaced.note, 'Place ruler first.');

  // Badge formatting reflects calibration state
  assert.match(formatCalibrationBadge(fromManual), /5\.00 px\/mm/);
  assert.match(formatCalibrationBadge(anisoDicom), /anisotropic/);
  assert.equal(formatCalibrationBadge(none), 'uncalibrated (px)');
});

test('landmark helpers clone cleanly, guard busy canvas interaction, and serialize mm provenance', () => {
  const src = { S: { x: 10, y: 20 }, N: { x: 30, y: 40 }, bad: { x: Number.NaN, y: 1 }, p3d: [1, 2, 3] };
  const cloned = cloneLandmarks(src, ['S', 'bad', 'p3d']);
  assert.deepEqual(cloned, { S: { x: 10, y: 20 }, p3d: [1, 2, 3] });
  cloned.S.x = 999;
  assert.equal(src.S.x, 10);

  assert.equal(formatLandmarkLocation('S', { x: 12.34, y: 56.78 }), 'S (12.3, 56.8 px)');
  assert.equal(formatLandmarkLocation('P1', [1.25, 2.5, 3.75], { unit: 'mm' }), 'P1 (1.3, 2.5, 3.8 mm)');

  const dom = new JSDOM('<!doctype html><canvas id="c"></canvas><select id="sel"></select>');
  const canvas = dom.window.document.getElementById('c');
  let busy = true;
  let reachedBubble = 0;
  const unblock = blockCanvasInteractionWhileBusy(canvas, () => busy);
  canvas.addEventListener('pointerdown', () => { reachedBubble += 1; });

  canvas.dispatchEvent(new dom.window.Event('pointerdown', { bubbles: true }));
  assert.equal(reachedBubble, 0);

  busy = false;
  canvas.dispatchEvent(new dom.window.Event('pointerdown', { bubbles: true }));
  assert.equal(reachedBubble, 1);

  busy = true;
  unblock();
  canvas.dispatchEvent(new dom.window.Event('pointerdown', { bubbles: true }));
  assert.equal(reachedBubble, 2);

  const sel = dom.window.document.getElementById('sel');
  populateSelect(sel, [{ id: 'S', name: 'Sella' }, { id: 'N', name: 'Nasion' }], { selectedValue: 'N' });
  assert.equal(sel.options.length, 2);
  assert.equal(sel.value, 'N');
  assert.equal(sel.options[0].textContent, 'S — Sella');

  const review = summarizeLandmarkReview(['S', 'N'], new Set(['S']));
  const cal = resolveCalibration({ pixelsPerMm: 2 });
  const payload = buildLandmarksPayload({
    app: 'ceph-tracer',
    version: '0.1.0',
    disclaimer: 'Research only.',
    inputName: 'ceph.png',
    width: 400,
    height: 400,
    calibration: cal,
    landmarks: { S: { x: 10, y: 20 }, N: { x: 30, y: 40 } },
    landmarkDefs: [{ id: 'S', name: 'Sella', group: 'Cranial' }, { id: 'N', name: 'Nasion', group: 'Cranial' }],
    landmarkReview: review,
  });
  assert.equal(payload.landmarks.S.xMm, 5);
  assert.equal(payload.landmarks.S.reviewed, true);
  assert.equal(payload.landmarks.N.reviewed, false);
  assert.deepEqual(payload.landmarkReview.untouchedLandmarks, ['N']);
});

test('renderDentalReport and buildDentalOutputs build structured DOM reports and typed File artifacts', async () => {
  const dom = new JSDOM('<!doctype html><section id="report"></section>');
  const doc = dom.window.document;
  const container = doc.getElementById('report');

  const review = summarizeLandmarkReview(['A', 'B'], new Set(['A']));
  const measures = appendLandmarkReviewMeasure([{ id: 'm1', label: 'SNA', value: 82 }], review);
  assert.equal(measures.length, 2);
  assert.equal(measures[1].id, 'landmark_review');
  assert.equal(formatMeasureStatus('above-2sd'), 'Above +2 SD');
  assert.equal(formatOpt(3.14159, 2, ' mm'), '3.14 mm');
  assert.equal(formatOpt(null, 2, ' mm', 'N/A'), 'N/A');

  const extraTable = makeDentalTable(doc, 'Extra', ['Key', 'Val'], [['x', '1.5']], { numeric: [1] });
  renderDentalReport(container, {
    disclaimer: 'Research only.',
    warnings: ['Low contrast region'],
    lead: ['SNA 82.0°', 'Class I'],
    banners: [{ text: 'Calibration active', kind: 'info' }],
    stats: [{ label: 'ANB', value: '2.0°', detail: 'Normal' }],
    tables: [
      {
        caption: 'Measures',
        headers: ['Measure', 'Value'],
        rows: [{ cells: ['SNA', '82.0'], flag: 'outlier' }],
        numeric: [1],
      },
      extraTable,
    ],
    notes: 'Adult pooled norms.',
  });

  assert.equal(container.querySelectorAll('.nd-message.warning').length, 2);
  assert.equal(container.querySelector('.nd-report-lead').textContent, 'SNA 82.0° · Class I');
  assert.equal(container.querySelectorAll('table.nd-data-table').length, 3);
  assert.equal(container.querySelector('tr[data-flag="outlier"] td.nd-numeric').textContent, '82.0');
  assert.equal(container.querySelector('.nd-report-notes').textContent, 'Adult pooled norms.');

  const { files, artifacts } = buildDentalOutputs([
    { role: 'metrics', description: 'Metrics CSV', filename: 'out.csv', kind: 'csv', content: 'a,b\n1,2\n' },
    { role: 'provenance', description: 'Provenance JSON', filename: 'out.json', kind: 'json', content: { ok: true } },
    { role: 'annotated', description: 'Annotated PNG', filename: 'out.png', kind: 'png', content: new Uint8Array([137, 80, 78, 71]) },
    { role: 'mesh', description: 'Mesh STL', filename: 'out.stl', kind: 'stl', content: new Uint8Array([1, 2, 3]) },
  ]);
  assert.equal(artifacts.length, 4);
  assert.equal(files.metrics.file.name, 'out.csv');
  assert.equal(await files.provenance.file.text(), '{\n  "ok": true\n}\n');
  assert.equal(files.mesh.file.type, 'model/stl');
});

test('mprViewer mask slicing, voxel/panel projection round-trip, dual/label tinting, and interactive controller', () => {
  const vol = makeTestVolume(8, 6, 4);
  const mask = new Uint8Array(8 * 6 * 4);
  // Mark single voxel (i=2, j=4, k=3)
  mask[2 + 4 * 8 + 3 * 48] = 1;

  const axialMask = extractMaskOrthoSlice(mask, vol.dims, 'axial', 3);
  // Row is ny - 1 - j = 6 - 1 - 4 = 1, col = i = 2
  assert.equal(axialMask[1 * 8 + 2], 1);
  assert.equal(axialMask.reduce((a, b) => a + b, 0), 1);

  const coronalMask = extractMaskOrthoSlice(mask, vol.dims, 'coronal', 4);
  // Row is nz - 1 - k = 4 - 1 - 3 = 0, col = i = 2
  assert.equal(coronalMask[0 * 8 + 2], 1);

  const sagittalMask = extractMaskOrthoSlice(mask, vol.dims, 'sagittal', 2);
  // Row is nz - 1 - k = 0, col = j = 4
  assert.equal(sagittalMask[0 * 6 + 4], 1);

  // Round-trip projection <-> orthoPanelToVoxel on every plane
  const slices = { sagittal: 2, coronal: 4, axial: 3 };
  for (const plane of ['axial', 'coronal', 'sagittal']) {
    const p = projectVoxelToOrthoPanel(plane, 2, 4, 3, vol.dims, vol.spacing, slices);
    assert.equal(p.deltaVox, 0);
    const back = orthoPanelToVoxel(plane, p.col, p.row, vol.dims, slices[plane]);
    assert.deepEqual(back, [2, 4, 3]);
  }

  // Dual mask + multi-class label overlay tinting in sliceToRgba
  const rgba = sliceToRgba(new Float32Array([400, 400, 400]), 3, 1, {
    windowWidth: 2000,
    windowCenter: 400,
    maskData: new Uint8Array([1, 0, 0]),
    maskColor: [0, 255, 0, 255],
    secondaryMaskData: new Uint8Array([0, 1, 0]),
    secondaryMaskColor: [255, 128, 0, 255],
    labelData: new Uint8Array([0, 0, 1]),
    labelPalette: [[0, 0, 255, 255]],
  });
  assert.deepEqual([...rgba.slice(0, 4)], [0, 255, 0, 255]);
  assert.deepEqual([...rgba.slice(4, 8)], [255, 128, 0, 255]);
  assert.deepEqual([...rgba.slice(8, 12)], [0, 0, 255, 255]);

  // Layout presets cover full canvas dimensions
  const threeWide = layoutMprPanels(900, 400, 'three-up');
  assert.equal(threeWide.axial.w + threeWide.sagittal.w + threeWide.coronal.w, 900);
  const quad = layoutMprPanels(800, 600, 'quad');
  assert.equal(quad.topLeft.w + quad.topRight.w, 800);
  assert.equal(quad.topLeft.h + quad.bottomLeft.h, 600);

  // Interactive createMprCanvasViewer lifecycle in JSDOM
  const dom = new JSDOM('<!doctype html><canvas id="mpr"></canvas>');
  const origDoc = globalThis.document;
  const origWin = globalThis.window;
  globalThis.document = dom.window.document;
  globalThis.window = dom.window;
  try {
    const { canvas } = makeMockCanvas(dom, 900, 400);
    // Stub document.createElement('canvas') so drawSliceInPanel gets a working temp canvas
    const origCreate = dom.window.document.createElement.bind(dom.window.document);
    dom.window.document.createElement = (tag, opts) => {
      if (String(tag).toLowerCase() === 'canvas') return makeMockCanvas(dom, 16, 16, origCreate).canvas;
      return origCreate(tag, opts);
    };

    const sliceEvents = [];
    const pickEvents = [];
    const zoomEvents = [];
    const viewer = createMprCanvasViewer(canvas, {
      layout: 'three-up',
      onSliceChange: (s) => sliceEvents.push(s),
      onPick: (hit) => pickEvents.push(hit),
      onZoomChange: (z) => zoomEvents.push(z),
    });

    viewer.setVolume(vol);
    assert.deepEqual(viewer.getSlices(), { sagittal: 4, coronal: 3, axial: 2 });
    assert.equal(viewer.getLayout().length, 3);

    // Wheel inside axial panel (x=100, y=200) increments axial slice
    const wheelEvent = new dom.window.WheelEvent('wheel', { clientX: 100, clientY: 200, deltaY: 120, cancelable: true });
    canvas.dispatchEvent(wheelEvent);
    assert.equal(viewer.getSlices().axial, 3);

    // Ctrl+wheel zooms instead of scrolling slice
    const zoomWheel = new dom.window.WheelEvent('wheel', { clientX: 100, clientY: 200, deltaY: -120, ctrlKey: true, cancelable: true });
    canvas.dispatchEvent(zoomWheel);
    assert.ok(viewer.getZoom() > 1);
    assert.equal(zoomEvents.length, 1);

    // Primary click (pointerdown + pointerup) in axial panel fires onPick
    const down = new dom.window.MouseEvent('pointerdown', { clientX: 150, clientY: 200, button: 0 });
    Object.defineProperty(down, 'pointerId', { value: 1 });
    const up = new dom.window.MouseEvent('pointerup', { clientX: 150, clientY: 200, button: 0 });
    Object.defineProperty(up, 'pointerId', { value: 1 });
    canvas.dispatchEvent(down);
    canvas.dispatchEvent(up);
    assert.equal(pickEvents.length, 1);
    assert.equal(pickEvents[0].plane, 'axial');
    assert.equal(pickEvents[0].worldMm.length, 3);

    // Keyboard '0' resets zoom & pan
    canvas.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: '0', cancelable: true }));
    assert.equal(viewer.getZoom(), 1);

    // Locked viewer ignores wheel events
    viewer.setLocked(true);
    const prevAxial = viewer.getSlices().axial;
    canvas.dispatchEvent(new dom.window.WheelEvent('wheel', { clientX: 100, clientY: 200, deltaY: 120, cancelable: true }));
    assert.equal(viewer.getSlices().axial, prevAxial);

    viewer.destroy();
    viewer.setLocked(false);
    canvas.dispatchEvent(new dom.window.WheelEvent('wheel', { clientX: 100, clientY: 200, deltaY: 120, cancelable: true }));
    assert.equal(viewer.getSlices().axial, prevAxial);
  } finally {
    globalThis.document = origDoc;
    globalThis.window = origWin;
  }
});

test('mountDentalWorkspace and loadCbctVolume manage lifecycle, operations, views, and NIfTI/DICOM loading', async () => {
  const dom = new JSDOM(`<!doctype html>
    <html><body>
      <aside id="controls">
        <button id="aboutBtn" hidden>About</button>
        <button id="privacyBtn" hidden>Privacy</button>
        <input id="imageInput" type="file" data-neurodesk-input="image" multiple />
        <p id="fileInfo" hidden></p>
        <div id="dropZone"></div>
        <select id="preset"><option value="a">A</option><option value="b">B</option></select>
        <input id="scale" type="number" value="2.5" />
        <input id="flag" type="checkbox" />
        <details id="advancedSettings"><summary>Adv</summary><input id="advField" /></details>
        <details id="outputSection"><summary>Out</summary><div id="resultList"></div></details>
      </aside>
      <main id="viewer">
        <div class="nd-viewer-canvas-wrapper">
          <canvas id="canvas"></canvas>
          <p id="emptyState" class="nd-viewer-empty">Drop files</p>
          <section id="report" class="nd-viewer-report" hidden></section>
        </div>
      </main>
      <footer id="status">
        <span id="statusText" class="nd-status-text">Drag and drop files</span>
        <span id="elapsed"></span>
        <progress id="progress" max="1" value="0"></progress>
        <button id="cancelButton" hidden>×</button>
      </footer>
      <template id="aboutContent"><p>About text</p></template>
      <template id="privacyContent"><p>Privacy text</p></template>
    </body></html>`, { url: 'http://localhost/' });

  const origDoc = globalThis.document;
  const origWin = globalThis.window;
  const origCustomEvent = globalThis.CustomEvent;
  const origHTMLElement = globalThis.HTMLElement;
  const origCustomElements = globalThis.customElements;
  const origEvent = globalThis.Event;
  globalThis.document = dom.window.document;
  globalThis.window = dom.window;
  globalThis.CustomEvent = dom.window.CustomEvent;
  globalThis.HTMLElement = dom.window.HTMLElement;
  globalThis.customElements = dom.window.customElements;
  globalThis.Event = dom.window.Event;

  try {
    const { mountDentalWorkspace, loadCbctVolume } = await import('../src/workspace.js');

    const toolbar = dom.window.document.createElement('div');
    let activeTab = 'overlay';
    toolbar.setActive = (v) => { activeTab = v; };
    const logEntries = [];
    const log = dom.window.document.createElement('div');
    log.log = (msg, level, ch) => logEntries.push({ msg, level, ch });
    const openedDialogs = [];
    const info = { open: (title) => openedDialogs.push(title) };

    class FakeSettingsError extends Error {
      constructor(field, msg) { super(msg); this.field = field; }
    }

    const ws = mountDentalWorkspace({
      app: { id: 'test-dental', title: 'Test Dental' },
      subtitle: 'Test subtitle',
      toolbar,
      log,
      info,
      doc: dom.window.document,
      defaultView: 'overlay',
      channels: true,
      SettingsError: FakeSettingsError,
      advancedFields: ['advField'],
      reportEmptyMessage: 'Run first',
    });

    // Dialog wiring
    ws.$('aboutBtn').click();
    assert.deepEqual(openedDialogs, ['About Test Dental']);

    // Report view is blocked before a run exists
    toolbar.dispatchEvent(new dom.window.CustomEvent('nd-view-change', { detail: { value: 'report' } }));
    assert.equal(ws.getView(), 'overlay');
    assert.equal(ws.$('statusText').textContent, 'Run first');

    // SettingsError opens advancedSettings disclosure
    ws.reportError(new FakeSettingsError('advField', 'Out of range'));
    assert.equal(ws.$('advancedSettings').open, true);
    assert.equal(ws.$('statusText').classList.contains('error'), true);

    // Operation lifecycle enforces single active operation & propagates abort
    const op = ws.beginOperation('run', 'Working…');
    assert.equal(ws.isBusy(), true);
    assert.throws(() => ws.beginOperation('run', 'Overlap'), /Wait for the current operation/);
    ws.cancelAll();
    assert.equal(op.signal.aborted, true);
    ws.finishOperation(op);
    assert.equal(ws.isBusy(), false);

    // Form helpers round-trip string/number/boolean controls
    const specs = [
      { key: 'preset', type: 'string' },
      { key: 'scale', type: 'number' },
      { key: 'flag', type: 'boolean' },
    ];
    ws.applyFormValues(specs, { preset: 'b', scale: 4.2, flag: true });
    assert.deepEqual(ws.readFormValues(specs), { preset: 'b', scale: 4.2, flag: true });

    // syncCommittedFiles emits nd-files with cancelPending flag
    const ndEvents = [];
    ws.$('imageInput').addEventListener('nd-files', (e) => ndEvents.push(e.detail));
    const sampleFile = new File(['abc'], 'scan.png', { type: 'image/png' });
    ws.syncCommittedFiles('imageInput', [sampleFile], { cancelPending: true });
    assert.equal(ndEvents.length, 1);
    assert.equal(ndEvents[0].files[0].name, 'scan.png');
    assert.equal(ndEvents[0].cancelPending, true);

    // publishRun populates output section, unlocks report tab, and returns WebMCP artifacts
    const pub = ws.publishRun(
      { ok: true, record: { schema: 'v1' } },
      {
        files: { metrics: { description: 'CSV', file: new File(['a\n1\n'], 'm.csv', { type: 'text/csv' }) } },
        statusMessage: 'Done!',
        warnings: ['Check landmark'],
      },
    );
    assert.equal(ws.$('outputSection').open, true);
    assert.equal(pub.artifacts.length, 1);
    assert.deepEqual(pub.provenance, { schema: 'v1' });
    ws.setView('report');
    assert.equal(activeTab, 'report');
    assert.equal(ws.$('report').hidden, false);
    assert.equal(ws.$('canvas').hidden, true);

    ws.clearRun();
    assert.equal(ws.getRun(), null);
    assert.equal(ws.getView(), 'overlay');
    assert.equal(ws.$('outputSection').open, false);

    // loadCbctVolume decodes a NIfTI-1 .nii.gz directly and also supports DICOM conversion hook
    const testVol = makeTestVolume(4, 4, 4);
    const gz = await encodeNiftiGz(testVol);
    const niiFile = new File([gz], 'cbct.nii.gz', { type: 'application/gzip' });
    const loadedDirect = await loadCbctVolume([niiFile]);
    assert.deepEqual(loadedDirect.vol.dims, [4, 4, 4]);
    assert.equal(loadedDirect.sha256.length, 64);

    const dicomSlice = new File([new Uint8Array(128)], 'IM0001');
    const loadedViaDicom = await loadCbctVolume([dicomSlice], {
      readImageFiles: async () => [niiFile],
    });
    assert.deepEqual(loadedViaDicom.vol.dims, [4, 4, 4]);
    await assert.rejects(() => loadCbctVolume([]), /Choose a 3D CBCT/);

    // bindFileInput skips empty change by default, but delivers empty arrays when allowEmpty: true (Undo)
    const receivedDefault = [];
    const receivedAllowEmpty = [];
    const unbindDefault = ws.bindFileInput('imageInput', (files) => receivedDefault.push(files));
    ws.$('imageInput').dispatchEvent(new dom.window.Event('change'));
    assert.equal(receivedDefault.length, 0);
    unbindDefault();

    const unbindEmpty = ws.bindFileInput('imageInput', (files) => receivedAllowEmpty.push(files), {
      allowEmpty: true,
    });
    ws.$('imageInput').dispatchEvent(new dom.window.Event('change'));
    assert.equal(receivedAllowEmpty.length, 1);
    assert.deepEqual(receivedAllowEmpty[0], []);
    unbindEmpty();

    ws.destroy();
  } finally {
    globalThis.document = origDoc;
    globalThis.window = origWin;
    globalThis.CustomEvent = origCustomEvent;
    globalThis.HTMLElement = origHTMLElement;
    globalThis.customElements = origCustomElements;
    globalThis.Event = origEvent;
  }
});
