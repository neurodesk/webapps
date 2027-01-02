// CBCT-IOS Fuse: Rigid CBCT-to-optical intraoral scan registration with MPR contour QA.
import '@neurodesk/webapp-components/styles/imaging-workspace.css';
import { mountImagingWorkspace } from '@neurodesk/webapp-components/core/mount-imaging-workspace';
import { createConsole, createInfoDialog } from '@neurodesk/webapp-components/ui';
import { createViewerToolbar } from '@neurodesk/webapp-components/elements/viewer-toolbar-base';
import { imageFiles } from '@neurodesk/webapp-components/automation';
import { readImageFiles, runDcm2niix } from '@neurodesk/runtime-support/dcm2niix-client';
import {
  assertTotalInputSize,
  buildDentalOutputs,
  canvasToPngBytes,
  createMeshViewer,
  createMprCanvasViewer,
  encodeMeshToBinaryStl,
  generateCbctIosFusePhantom,
  populateSelect,
  worldToOrthoPanel,
  worldToVoxel,
} from '@neurodesk/dental-core';
import {
  loadCbctVolume,
  loadMeshFile,
  mountDentalWorkspace,
  runInWorker,
} from '@neurodesk/dental-core/workspace';
import {
  APP,
  DEFAULTS,
  FIDUCIAL_IDS,
  isVerifiedFusePhantom,
  validateFusionOptions,
} from './config.js';
import {
  buildFusionCsv,
  buildFusionReportJson,
  sliceAlignedIosOnCbctPlane,
} from './core/cbctIosFuse.js';
import { renderFusionReport } from './display.js';
import workerUrl from './worker.js?worker&url';
import examples from '../examples.json';

let cbctState = null;
let iosState = null;
let cbctFiducials = {};
let iosFiducials = {};
let pairPreset = null;
let activeAbort = null;
let loadSeq = 0;
let runSeq = 0;

const FORM_FIELDS = [
  { key: 'mode', id: 'modeSelect', type: 'string' },
  { key: 'thresholdHu', type: 'number' },
  { key: 'trimFraction', type: 'number' },
  { key: 'maxIterations', type: 'number' },
];

const ws = mountDentalWorkspace({
  app: APP,
  workspace: mountImagingWorkspace({
    controls: '#controls',
    viewer: '#viewer',
    status: '#status',
    title: APP.title,
    subtitle: 'CBCT-to-IOS rigid fusion & QA',
    controlsContract: { about: '#aboutBtn', privacy: '#privacyBtn' },
  }),
  toolbar: createViewerToolbar({
    views: [
      { active: true, id: 'mpr', label: 'MPR Overlay' },
      { id: 'mesh', label: 'IOS 3D' },
      { id: 'report', label: 'Report' },
    ],
    contrast: false,
    window: false,
    overlay: false,
    colormap: false,
    download: false,
    screenshot: false,
  }),
  log: createConsole({ id: 'technicalLog', resizable: true }),
  info: createInfoDialog(),
  defaultView: 'mpr',
  reportId: 'reportView',
  exampleControlId: 'exampleSlot',
  resultViewForStage: (stage) => (stage === 'mesh' ? 'mesh' : stage === 'snapshot' ? 'mpr' : 'report'),
  examples,
  onLoadExample: async (example, { fetchFiles, assertCurrent, signal }) => {
    ws.progress.begin(`Downloading ${example.label}...`);
    try {
      const files = await fetchFiles();
      assertCurrent();
      const cbctFile = files.find((f) => /\.nii(\.gz)?$/i.test(f.name));
      const iosFile = files.find((f) => /\.(stl|ply|obj)$/i.test(f.name));
      if (!cbctFile || !iosFile) {
        throw new Error('Example bundle is missing CBCT or IOS file.');
      }
      await loadCbctFiles([cbctFile], { signal });
      assertCurrent();
      await loadIosFile(iosFile, signal);
      assertCurrent();
      if (example.id === 'paired-lower-arch') {
        const matched = example.files.every(({ role, name, sha256 }) => {
          const meta = role === 'cbct' ? cbctState?.meta : iosState?.meta;
          return meta?.name === name && meta.sha256 === sha256;
        });
        if (!matched) throw new Error('The selected pair changed during loading. Check the inputs.');
        const { parameters } = example.automation;
        const opts = validateFusionOptions(parameters);
        cbctFiducials = parseFiducialsParam(parameters.cbctFiducialsJson, 'cbctFiducialsJson');
        iosFiducials = parseFiducialsParam(parameters.iosFiducialsJson, 'iosFiducialsJson');
        pairPreset = opts;
        ws.applyFormValues(FORM_FIELDS, opts);
        populateFiducialSelect();
        refreshMeshViewer();
        mprViewer.render();
        updateRunButton();
        ws.logLine('Estimated surface matches initialized. Check the overlay in all planes.');
      }
      ws.progress.reset(`Loaded ${example.label}`);
      ws.status(`Loaded ${example.label}`);
    } catch (err) {
      ws.progress.reset();
      if (signal?.aborted || err?.name === 'AbortError') {
        ws.status('Example download cancelled');
        return;
      }
      throw err;
    }
  },
  onViewChange: (viewId, { showReport }) => {
    $('canvas').hidden = viewId !== 'mpr';
    $('meshCanvas').hidden = viewId !== 'mesh';
    if (viewId === 'mpr') mprViewer.render();
    if (viewId === 'mesh') refreshMeshViewer();
    if (showReport && ws.getRun()) renderFusionReport($('reportView'), ws.getRun().result);
  },
  onCancel: () => activeAbort?.abort(),
});

const { $ } = ws;

function clearPairPreset() {
  if (!pairPreset) return;
  cbctFiducials = {};
  iosFiducials = {};
  for (const key of Object.keys(DEFAULTS)) {
    const control = $(key === 'mode' ? 'modeSelect' : key);
    if (control.value === String(pairPreset[key])) control.value = String(DEFAULTS[key]);
  }
  pairPreset = null;
}

function populateFiducialSelect() {
  populateSelect($('activeFiducial'), FIDUCIAL_IDS, {
    getValue: (id) => id,
    getLabel: (id) => {
      const hasC = Boolean(cbctFiducials[id]);
      const hasS = Boolean(iosFiducials[id]);
      const tag = hasC && hasS ? ' (paired)' : hasC ? ' (CBCT only)' : hasS ? ' (IOS only)' : '';
      return `Tooth ${id} cusp${tag}`;
    },
    preserveValue: true,
  });
}

const meshViewer = createMeshViewer($('meshCanvas'), {
  onPick: (hit) => {
    if (!iosState || !hit?.point) return;
    const id = $('activeFiducial').value || FIDUCIAL_IDS[0];
    iosFiducials[id] = [
      Number(hit.point[0].toFixed(2)),
      Number(hit.point[1].toFixed(2)),
      Number(hit.point[2].toFixed(2)),
    ];
    populateFiducialSelect();
    refreshMeshViewer();
    ws.status(`Placed IOS fiducial ${id} at (${iosFiducials[id].join(', ')}) mm.`);
  },
});
ws.onDestroy(() => meshViewer.destroy());

function refreshMeshViewer() {
  if (!iosState) return;
  const markers = Object.entries(iosFiducials).map(([id, pt]) => ({
    label: id,
    point: pt,
  }));
  meshViewer.setPrimaryMesh(iosState.mesh);
  meshViewer.setOverlays({ landmarks: markers });
}

function updateRunButton() {
  $('runBtn').disabled = !(cbctState && iosState) || Boolean(activeAbort);
}

function updateSliceSliderBounds() {
  if (!cbctState) return;
  const plane = $('slicePlane').value;
  const dims = cbctState.vol.dims;
  const maxIdx = plane === 'axial' ? dims[2] - 1 : plane === 'coronal' ? dims[1] - 1 : dims[0] - 1;
  const slider = $('sliceIndex');
  slider.max = String(Math.max(0, maxIdx));
  if (Number(slider.value) > maxIdx || Number(slider.value) < 0) {
    slider.value = String(Math.floor(maxIdx / 2));
  }
}

const mprViewer = createMprCanvasViewer($('canvas'), {
  layout: 'single',
  windowWidth: 3000,
  windowCenter: 600,
  showCrosshairs: false,
  imageSmoothing: false,
  syncSlicesOnPick: false,
  minWidth: 320,
  minHeight: 240,
  getPanels: ({ volume, w, h }) => {
    if (!volume) return [];
    const plane = $('slicePlane').value;
    const idx = Number($('sliceIndex').value) || 0;
    const depth = volume.dims[plane === 'axial' ? 2 : plane === 'coronal' ? 1 : 0];
    const contourLabel = ws.getRun() ? ' · Fused IOS contour overlay active' : '';
    return [{
      id: 'main',
      plane,
      sliceIndex: idx,
      rect: { x: 0, y: 0, w, h },
      pad: 24,
      title: `${plane.toUpperCase()} slice ${idx + 1}/${depth}${contourLabel}`,
    }];
  },
  getPanelOverlay: (ctx, { volume, plane, slice, transform, palette }) => {
    const idx = slice.index;
    const curSlices = { axial: idx, sagittal: idx, coronal: idx };
    const alignedMesh = ws.getRun()?.result?.alignedIosMesh;
    if (alignedMesh) {
      const sliced = sliceAlignedIosOnCbctPlane(alignedMesh, volume, plane, idx);
      ctx.save();
      ctx.strokeStyle = palette.accent;
      ctx.lineWidth = 2;
      ctx.beginPath();
      for (const seg of sliced.segments) {
        const pa = worldToOrthoPanel(volume, plane, seg.a, curSlices);
        const pb = worldToOrthoPanel(volume, plane, seg.b, curSlices);
        const [ax, ay] = transform.toCanvas(pa.col, pa.row);
        const [bx, by] = transform.toCanvas(pb.col, pb.row);
        ctx.moveTo(ax, ay);
        ctx.lineTo(bx, by);
      }
      ctx.stroke();
      ctx.restore();
    }

    ctx.font = '11px Inter, sans-serif';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'alphabetic';
    for (const [id, pt] of Object.entries(cbctFiducials)) {
      const pr = worldToOrthoPanel(volume, plane, pt, curSlices);
      const [cx, cy] = transform.toCanvas(pr.col, pr.row);
      const near = pr.deltaVox <= 3.5;
      ctx.beginPath();
      ctx.arc(cx, cy, near ? 5 : 3, 0, Math.PI * 2);
      ctx.fillStyle = near ? palette.accent : palette.fg;
      ctx.fill();
      ctx.fillStyle = palette.fg;
      ctx.fillText(id, cx + 6, cy - 4);
    }
  },
  renderEmpty: (ctx, { w, h, palette }) => {
    ctx.fillStyle = palette.fg;
    ctx.font = '14px Inter, sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText('Load a 3D CBCT volume and an IOS surface mesh.', w / 2, h / 2);
  },
  onSliceChange: (slices) => {
    const plane = $('slicePlane').value;
    $('sliceIndex').value = String(slices[plane]);
  },
  onPick: (hit) => {
    if (!cbctState || !hit.inBounds || !hit.worldMm) return;
    const id = $('activeFiducial').value || FIDUCIAL_IDS[0];
    cbctFiducials[id] = hit.worldMm.map((v) => Number(v.toFixed(2)));
    populateFiducialSelect();
    ws.status(`Placed CBCT fiducial ${id} at (${cbctFiducials[id].join(', ')}) mm.`);
  },
});
ws.onDestroy(() => mprViewer.destroy());

async function tryPopulateVerifiedPhantomFiducials() {
  if (!cbctState || !iosState) return;
  if (isVerifiedFusePhantom(cbctState.meta, iosState.meta)) {
    const phantom = await generateCbctIosFusePhantom();
    cbctFiducials = structuredClone(phantom.cbctFiducials);
    iosFiducials = structuredClone(phantom.iosFiducials);
    populateFiducialSelect();
    ws.logLine('Verified synthetic CBCT-IOS phantom detected (SHA-256 match); loaded 4 reference cusp fiducials.');
  }
}

async function loadCbctFiles(files, { signal = null } = {}) {
  const list = Array.from(files || []);
  if (!list.length) return;
  const seq = ++loadSeq;
  const loaded = await loadCbctVolume(list, {
    readImageFiles,
    signal,
    onStatus: (m) => ws.status(m),
  });
  if (seq !== loadSeq) return;

  runSeq += 1;
  activeAbort?.abort();
  clearPairPreset();
  cbctState = { vol: loaded.vol, meta: { name: loaded.meta.name, sha256: loaded.meta.sha256, size: loaded.meta.size } };
  ws.syncCommittedFiles('cbctInput', list);
  ws.setEmptyStateHidden(true);
  cbctFiducials = {};
  ws.clearRun({ resetView: false });
  updateSliceSliderBounds();
  const midAxial = Math.floor(loaded.vol.dims[2] / 2);
  $('sliceIndex').value = String(midAxial);
  await tryPopulateVerifiedPhantomFiducials();
  populateFiducialSelect();
  updateRunButton();
  mprViewer.setVolume(loaded.vol, { notify: false, slices: { [$('slicePlane').value]: Number($('sliceIndex').value) || 0 } });
  for (const w of loaded.vol.warnings || []) {
    ws.logLine(w, 'warn');
  }
  const warnSuffix = loaded.vol.warnings?.length ? ` · ${loaded.vol.warnings[0]}` : '';
  ws.status(`Loaded CBCT "${loaded.meta.name}" (${loaded.vol.dims.join('×')} vox).${warnSuffix}`);
}

async function loadIosFile(file, signal = null) {
  if (!file) return;
  const loaded = await loadMeshFile(file, { signal, roleLabel: 'IOS' });
  runSeq += 1;
  activeAbort?.abort();
  clearPairPreset();
  iosState = {
    mesh: loaded.mesh,
    meta: { name: file.name, sha256: loaded.sha256, size: loaded.bytes.byteLength },
  };
  ws.syncCommittedFiles('iosInput', [file]);
  iosFiducials = {};
  ws.clearRun({ resetView: false });
  await tryPopulateVerifiedPhantomFiducials();
  populateFiducialSelect();
  refreshMeshViewer();
  updateRunButton();
  ws.status(`Loaded IOS "${file.name}" (${loaded.mesh.triangleCount.toLocaleString()} triangles).`);
}

function readOptionsFromUi() {
  return validateFusionOptions(ws.readFormValues(FORM_FIELDS));
}

function parseFiducialsParam(raw, label) {
  const parsed = JSON.parse(raw);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`${label} must be a JSON object mapping fiducial IDs to [x, y, z] arrays.`);
  }
  const out = {};
  for (const [k, v] of Object.entries(parsed)) {
    if (!Array.isArray(v) || v.length !== 3 || !v.every(Number.isFinite)) {
      throw new Error(`${label}["${k}"] must be a finite [x, y, z] mm coordinate array.`);
    }
    out[k] = [v[0], v[1], v[2]];
  }
  return out;
}

async function runFusion(overrideOptions = null, signal = null) {
  if (!cbctState || !iosState) {
    throw new Error('Load both a CBCT volume and an IOS surface mesh first.');
  }
  const opts = overrideOptions ? validateFusionOptions(overrideOptions) : readOptionsFromUi();
  const snapRunSeq = ++runSeq;
  const snapCbct = { vol: cbctState.vol, meta: { ...cbctState.meta } };
  const snapIos = { mesh: iosState.mesh, meta: { ...iosState.meta } };
  const snapCbctFids = structuredClone(cbctFiducials);
  const snapIosFids = structuredClone(iosFiducials);

  const controller = new AbortController();
  const onParentAbort = () => controller.abort(signal.reason);
  signal?.addEventListener('abort', onParentAbort, { once: true });
  activeAbort = controller;
  updateRunButton();
  ws.progress.begin('Fusing CBCT and IOS...');

  try {
    const result = await runInWorker(
      workerUrl,
      {
        cbctVol: snapCbct.vol,
        iosMesh: snapIos.mesh,
        options: { ...opts, cbctFiducials: snapCbctFids, iosFiducials: snapIosFids },
      },
      {
        signal: controller.signal,
        includeId: false,
        errorLabel: 'Worker error during CBCT-IOS registration',
        onProgress: (pct, message) => ws.progress.setProgress(pct > 1 ? pct / 100 : pct, message),
      },
    );
    if (snapRunSeq !== runSeq || controller.signal.aborted) {
      ws.progress.reset('Fusion superseded');
      return null;
    }

    ws.setRun({ result });
    const bbox = result.alignedIosMesh.bounds;
    if (bbox) {
      const centerWorld = [
        (bbox.min[0] + bbox.max[0]) * 0.5,
        (bbox.min[1] + bbox.max[1]) * 0.5,
        (bbox.min[2] + bbox.max[2]) * 0.5,
      ];
      const voxCenter = worldToVoxel(snapCbct.vol.invAffine, centerWorld[0], centerWorld[1], centerWorld[2]);
      const plane = $('slicePlane').value;
      const axisIdx = plane === 'axial' ? 2 : plane === 'coronal' ? 1 : 0;
      const clamped = Math.max(0, Math.min(snapCbct.vol.dims[axisIdx] - 1, Math.round(voxCenter[axisIdx])));
      $('sliceIndex').value = String(clamped);
    }

    mprViewer.setSlice($('slicePlane').value, Number($('sliceIndex').value) || 0);
    const qaPngBytes = canvasToPngBytes($('canvas'));
    const alignedStlBytes = encodeMeshToBinaryStl(result.alignedIosMesh, 'NeuroDesk CBCT-IOS Fused Surface (RAS mm)');
    const jsonText = buildFusionReportJson(result, {
      cbct: snapCbct.meta,
      ios: snapIos.meta,
    });
    const csvText = buildFusionCsv(result);

    const { files } = buildDentalOutputs([
      { role: 'mesh', description: 'Aligned IOS surface in CBCT RAS (STL)', filename: 'aligned-ios-in-cbct.stl', kind: 'stl', content: alignedStlBytes },
      { role: 'snapshot', description: 'CBCT-IOS contour QA overlay (PNG)', filename: 'cbct-ios-qa-overlay.png', kind: 'png', content: qaPngBytes },
      { role: 'provenance', description: 'Rigid transform & QA provenance (JSON)', filename: 'cbct-ios-fusion-report.json', kind: 'json', content: jsonText },
      { role: 'metrics', description: 'Registration metrics (CSV)', filename: 'cbct-ios-fusion-metrics.csv', kind: 'csv', content: csvText },
    ]);

    const doneMsg = result.reliable
      ? `Fusion complete · Surface RMS ${result.surfaceDiscrepancy.rmsMm} mm`
      : `Fusion completed with alignment warning · Surface RMS ${result.surfaceDiscrepancy.rmsMm} mm (p95 ${result.surfaceDiscrepancy.p95Mm} mm — verify overlay or use fiducials)`;

    const pub = ws.publishRun(
      { result },
      {
        files,
        provenance: JSON.parse(jsonText),
        renderReport: (el) => renderFusionReport(el, result),
        statusMessage: doneMsg,
      },
    );
    return { result, ...pub };
  } catch (err) {
    if (err?.name === 'AbortError') {
      ws.progress.reset('Fusion cancelled');
      ws.status('Fusion cancelled');
      return null;
    }
    ws.progress.reset('Fusion failed');
    ws.status(err instanceof Error ? err.message : String(err), true);
    throw err;
  } finally {
    signal?.removeEventListener('abort', onParentAbort);
    if (activeAbort === controller) activeAbort = null;
    updateRunButton();
  }
}

ws.bindFileInput('cbctInput', (files) => loadCbctFiles(files), { useInputDrop: true, cancelExample: false });
ws.bindFileInput('iosInput', (files) => loadIosFile(files[0]), { useInputDrop: true, cancelExample: false });

$('slicePlane').addEventListener('change', () => {
  updateSliceSliderBounds();
  mprViewer.setSlice($('slicePlane').value, Number($('sliceIndex').value) || 0);
});
$('sliceIndex').addEventListener('input', () => {
  mprViewer.setSlice($('slicePlane').value, Number($('sliceIndex').value) || 0);
});

$('clearFiducialsBtn').addEventListener('click', () => {
  cbctFiducials = {};
  iosFiducials = {};
  populateFiducialSelect();
  mprViewer.render();
  refreshMeshViewer();
  ws.status('Cleared all fiducial pairs.');
});

$('runBtn').addEventListener('click', () => {
  runFusion().catch(() => {});
});

populateFiducialSelect();
updateRunButton();
mprViewer.render();

ws.registerAutomation(
  {
    fuse: async ({ inputs, inputDetails, parameters = {}, signal }) => {
      await loadCbctFiles(imageFiles(inputs, inputDetails, { image: 'cbct' }), { signal });
      const iosFiles = inputs.ios ?? [];
      if (iosFiles.length) await loadIosFile(iosFiles[0], signal);
      if (parameters.cbctFiducialsJson) {
        cbctFiducials = parseFiducialsParam(parameters.cbctFiducialsJson, 'cbctFiducialsJson');
      }
      if (parameters.iosFiducialsJson) {
        iosFiducials = parseFiducialsParam(parameters.iosFiducialsJson, 'iosFiducialsJson');
      }
      populateFiducialSelect();
      const opts = validateFusionOptions({
        mode: parameters.mode ?? DEFAULTS.mode,
        thresholdHu: parameters.thresholdHu ?? DEFAULTS.thresholdHu,
        trimFraction: parameters.trimFraction ?? DEFAULTS.trimFraction,
        maxIterations: parameters.maxIterations ?? DEFAULTS.maxIterations,
      });
      ws.applyFormValues(FORM_FIELDS, opts);
      const out = await runFusion(opts, signal);
      if (!out) return { artifacts: [], provenance: { cancelled: true } };
      return { artifacts: out.artifacts, provenance: out.provenance };
    },
  },
  {
    convertDicom: (files, opts) => {
      assertTotalInputSize(files);
      return runDcm2niix(files, opts);
    },
  },
);

export default ws.exports();
