// CBCT-IOS Fuse: Rigid CBCT-to-optical intraoral scan registration with MPR contour QA.
import '@neurodesk/webapp-components/styles/imaging-workspace.css';
import { mountImagingWorkspace } from '@neurodesk/webapp-components/core/mount-imaging-workspace';
import {
  bindFileInputDrop,
  bindInfoTooltips,
  createConsole,
  createExampleSelector,
  createInfoDialog,
  createResultList,
  ProgressManager,
} from '@neurodesk/webapp-components/ui';
import { createViewerToolbar } from '@neurodesk/webapp-components/elements/viewer-toolbar-base';
import { downloadFile } from '@neurodesk/webapp-components/file-io/download';
import { imageFiles, registerAppAutomation } from '@neurodesk/webapp-components/automation';
import { readImageFiles, runDcm2niix } from '@neurodesk/runtime-support/dcm2niix-client';
import {
  assertNiftiFileSize,
  assertTotalInputSize,
  computeSliceTransform,
  createMeshViewer,
  decodeMeshBytes,
  decodeNiftiVolume,
  encodeMeshToBinaryStl,
  encodeRgbaToPng,
  extractOrthoSlice,
  generateCbctIosFusePhantom,
  selectSingleConvertedVolume,
  sha256Hex,
  sliceToRgba,
  voxelToWorld,
  worldToVoxel,
} from '@neurodesk/dental-core';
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
import examples from '../examples.json';

const $ = (id) => document.getElementById(id);

const workspace = mountImagingWorkspace({
  controls: '#controls',
  viewer: '#viewer',
  status: '#status',
  title: APP.title,
  subtitle: 'CBCT-to-IOS rigid fusion & QA',
  controlsContract: { about: '#aboutBtn', privacy: '#privacyBtn' },
});

let viewMode = 'mpr';
const toolbar = createViewerToolbar({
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
});
toolbar.addEventListener('nd-view-change', ({ detail }) => {
  if (detail.value === 'report' && !lastRun) return toolbar.setActive(viewMode);
  viewMode = detail.value;
  updateViewMode();
});
$('viewer').prepend(toolbar);

const log = createConsole({ id: 'technicalLog', resizable: true });
$('viewer').append(log);
const progress = new ProgressManager();
bindInfoTooltips(document);

const info = createInfoDialog();
$('aboutBtn').onclick = () => info.open(`About ${APP.title}`, $('aboutContent'));
$('privacyBtn').onclick = () => info.open('Privacy', $('privacyContent'));

const results = createResultList({
  element: $('resultList'),
  onView: (stage) => {
    viewMode = stage === 'mesh' ? 'mesh' : stage === 'snapshot' ? 'mpr' : 'report';
    toolbar.setActive(viewMode);
    updateViewMode();
  },
  onDownload: (_stage, item) => downloadFile(item.file),
});

let cbctState = null;
let iosState = null;
let cbctFiducials = {};
let iosFiducials = {};
let pairPreset = null;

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
let lastRun = null;
let activeWorker = null;
let activeWorkerCancel = null;
let loadSeq = 0;
let runSeq = 0;
let lastSliceTransform = null;
let lastSliceInfo = null;

function status(message, error = false) {
  $('statusText').textContent = message;
  $('statusText').classList.toggle('error', error);
  log.log(message, error ? 'error' : 'info');
}

function populateFiducialSelect() {
  const sel = $('activeFiducial');
  const prev = sel.value;
  sel.replaceChildren();
  for (const id of FIDUCIAL_IDS) {
    const opt = document.createElement('option');
    opt.value = id;
    const hasC = Boolean(cbctFiducials[id]);
    const hasS = Boolean(iosFiducials[id]);
    const tag = hasC && hasS ? ' (paired)' : hasC ? ' (CBCT only)' : hasS ? ' (IOS only)' : '';
    opt.textContent = `Tooth ${id} cusp${tag}`;
    sel.append(opt);
  }
  if (prev && FIDUCIAL_IDS.includes(prev)) sel.value = prev;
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
    status(`Placed IOS fiducial ${id} at (${iosFiducials[id].join(', ')}) mm.`);
  },
});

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
  $('runBtn').disabled = !(cbctState && iosState) || Boolean(activeWorker);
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

function renderMprCanvas() {
  const canvas = $('canvas');
  const ctx = canvas.getContext('2d');
  const rect = canvas.getBoundingClientRect();
  const w = Math.max(320, Math.round(rect.width || canvas.width || 760));
  const h = Math.max(240, Math.round(rect.height || canvas.height || 520));
  if (canvas.width !== w || canvas.height !== h) {
    canvas.width = w;
    canvas.height = h;
  }

  const cs = getComputedStyle(document.documentElement);
  const bg = cs.getPropertyValue('--nd-color-viewer-bg').trim() || '#11161d';
  const fg = cs.getPropertyValue('--nd-color-text').trim() || '#e5e7eb';
  const accent = cs.getPropertyValue('--nd-color-primary').trim() || '#16a34a';

  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, w, h);

  if (!cbctState) {
    ctx.fillStyle = fg;
    ctx.font = '14px Inter, sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText('Load a 3D CBCT volume and an IOS surface mesh.', w / 2, h / 2);
    lastSliceTransform = null;
    lastSliceInfo = null;
    return;
  }

  const plane = $('slicePlane').value;
  const idx = Number($('sliceIndex').value) || 0;
  const slice = extractOrthoSlice(cbctState.vol, plane, idx);
  const rgba = sliceToRgba(slice.data, slice.width, slice.height, {
    windowWidth: 3000,
    windowCenter: 600,
  });

  const off = document.createElement('canvas');
  off.width = slice.width;
  off.height = slice.height;
  off.getContext('2d').putImageData(new ImageData(rgba, slice.width, slice.height), 0, 0);

  const transform = computeSliceTransform(w, h, slice.width, slice.height, {
    spacingX: slice.spacingX,
    spacingY: slice.spacingY,
    pad: 24,
  });
  lastSliceTransform = transform;
  lastSliceInfo = { plane, index: idx, slice };

  ctx.imageSmoothingEnabled = false;
  ctx.drawImage(off, transform.ox, transform.oy, transform.drawW, transform.drawH);

  // Project a RAS mm point onto this slice's (col, row, distSlices)
  const projectWorldToSlice = (pt) => {
    const vox = worldToVoxel(cbctState.vol.invAffine, pt[0], pt[1], pt[2]);
    if (plane === 'axial') {
      return { col: vox[0], row: slice.height - 1 - vox[1], dist: Math.abs(vox[2] - idx) };
    }
    if (plane === 'coronal') {
      return { col: vox[0], row: slice.height - 1 - vox[2], dist: Math.abs(vox[1] - idx) };
    }
    return { col: vox[1], row: slice.height - 1 - vox[2], dist: Math.abs(vox[0] - idx) };
  };

  // Overlay fused IOS slice contour if registration has completed
  if (lastRun?.result?.alignedIosMesh) {
    const sliced = sliceAlignedIosOnCbctPlane(lastRun.result.alignedIosMesh, cbctState.vol, plane, idx);
    ctx.strokeStyle = accent;
    ctx.lineWidth = 2;
    ctx.beginPath();
    for (const seg of sliced.segments) {
      const pa = projectWorldToSlice(seg.a);
      const pb = projectWorldToSlice(seg.b);
      const [ax, ay] = transform.toCanvas(pa.col, pa.row);
      const [bx, by] = transform.toCanvas(pb.col, pb.row);
      ctx.moveTo(ax, ay);
      ctx.lineTo(bx, by);
    }
    ctx.stroke();
  }

  // Draw placed CBCT fiducials near current slice
  ctx.font = '11px Inter, sans-serif';
  ctx.textAlign = 'left';
  for (const [id, pt] of Object.entries(cbctFiducials)) {
    const pr = projectWorldToSlice(pt);
    const [cx, cy] = transform.toCanvas(pr.col, pr.row);
    const near = pr.dist <= 3.5;
    ctx.beginPath();
    ctx.arc(cx, cy, near ? 5 : 3, 0, Math.PI * 2);
    ctx.fillStyle = near ? accent : fg;
    ctx.fill();
    ctx.fillStyle = fg;
    ctx.fillText(id, cx + 6, cy - 4);
  }

  ctx.fillStyle = fg;
  ctx.font = '12px Inter, sans-serif';
  ctx.textAlign = 'left';
  const depth = cbctState.vol.dims[plane === 'axial' ? 2 : plane === 'coronal' ? 1 : 0];
  const contourLabel = lastRun ? ' · Fused IOS contour overlay active' : '';
  ctx.fillText(`${plane.toUpperCase()} slice ${idx + 1}/${depth}${contourLabel}`, 12, 18);
}

function updateViewMode() {
  $('canvas').hidden = viewMode !== 'mpr';
  $('meshCanvas').hidden = viewMode !== 'mesh';
  $('reportView').hidden = viewMode !== 'report';
  if (viewMode === 'mpr') renderMprCanvas();
  if (viewMode === 'mesh') refreshMeshViewer();
  if (viewMode === 'report' && lastRun) renderFusionReport($('reportView'), lastRun.result);
}

$('canvas').addEventListener('click', (e) => {
  if (!cbctState || !lastSliceTransform || !lastSliceInfo) return;
  const rect = $('canvas').getBoundingClientRect();
  const cx = ((e.clientX - rect.left) / Math.max(1, rect.width)) * $('canvas').width;
  const cy = ((e.clientY - rect.top) / Math.max(1, rect.height)) * $('canvas').height;
  const [col, row] = lastSliceTransform.toSlice(cx, cy);
  const { plane, index, slice } = lastSliceInfo;
  if (col < 0 || col > slice.width - 1 || row < 0 || row > slice.height - 1) return;

  let vox;
  if (plane === 'axial') vox = [col, slice.height - 1 - row, index];
  else if (plane === 'coronal') vox = [col, index, slice.height - 1 - row];
  else vox = [index, col, slice.height - 1 - row];

  const pt = voxelToWorld(cbctState.vol.affine, vox[0], vox[1], vox[2]);
  const id = $('activeFiducial').value || FIDUCIAL_IDS[0];
  cbctFiducials[id] = [Number(pt[0].toFixed(2)), Number(pt[1].toFixed(2)), Number(pt[2].toFixed(2))];
  populateFiducialSelect();
  renderMprCanvas();
  status(`Placed CBCT fiducial ${id} at (${cbctFiducials[id].join(', ')}) mm.`);
});

async function tryPopulateVerifiedPhantomFiducials() {
  if (!cbctState || !iosState) return;
  if (isVerifiedFusePhantom(cbctState.meta, iosState.meta)) {
    const phantom = await generateCbctIosFusePhantom();
    cbctFiducials = structuredClone(phantom.cbctFiducials);
    iosFiducials = structuredClone(phantom.iosFiducials);
    populateFiducialSelect();
    log.log('Verified synthetic CBCT-IOS phantom detected (SHA-256 match); loaded 4 reference cusp fiducials.');
  }
}

function clearRunOutput() {
  lastRun = null;
  results.render({});
  $('reportView').replaceChildren();
  if (viewMode === 'report') {
    viewMode = 'mpr';
    toolbar.setActive(viewMode);
    updateViewMode();
  }
}

async function loadCbctFiles(files, { signal = null } = {}) {
  const list = Array.from(files || []);
  if (!list.length) return;
  const seq = ++loadSeq;
  const isNifti = list.length === 1 && /\.nii(\.gz)?$/i.test(list[0].name);
  let bytes;
  let name;

  let seriesWarning = null;
  if (isNifti) {
    assertNiftiFileSize(list[0]);
    bytes = new Uint8Array(await list[0].arrayBuffer());
    name = list[0].name;
  } else {
    status('Converting DICOM series via dcm2niix...');
    const out = await readImageFiles(list, { signal });
    const selected = await selectSingleConvertedVolume(out);
    const nii = selected.file;
    seriesWarning = selected.warning;
    assertNiftiFileSize(nii);
    bytes = new Uint8Array(await nii.arrayBuffer());
    name = nii.name;
  }

  if (seq !== loadSeq) return;
  const sha256 = await sha256Hex(bytes);
  const vol = await decodeNiftiVolume(bytes, { signal });
  if (seq !== loadSeq) return;
  if (seriesWarning) {
    vol.warnings = [seriesWarning, ...(vol.warnings || [])];
  }
  runSeq += 1;
  activeWorkerCancel?.();
  clearPairPreset();
  cbctState = { vol, meta: { name, sha256, size: bytes.byteLength } };
  $('emptyState').hidden = true;
  cbctFiducials = {};
  clearRunOutput();
  updateSliceSliderBounds();
  $('sliceIndex').value = String(Math.floor(vol.dims[2] / 2));
  await tryPopulateVerifiedPhantomFiducials();
  populateFiducialSelect();
  updateRunButton();
  renderMprCanvas();
  for (const w of vol.warnings || []) {
    log.log(w, 'warn');
  }
  const warnSuffix = vol.warnings?.length ? ` · ${vol.warnings[0]}` : '';
  status(`Loaded CBCT "${name}" (${vol.dims.join('×')} vox).${warnSuffix}`);
}

async function loadIosFile(file) {
  if (!file) return;
  const bytes = new Uint8Array(await file.arrayBuffer());
  const sha256 = await sha256Hex(bytes);
  const mesh = decodeMeshBytes(bytes, file.name);
  runSeq += 1;
  activeWorkerCancel?.();
  clearPairPreset();
  iosState = { mesh, meta: { name: file.name, sha256, size: bytes.byteLength } };
  iosFiducials = {};
  clearRunOutput();
  await tryPopulateVerifiedPhantomFiducials();
  populateFiducialSelect();
  refreshMeshViewer();
  updateRunButton();
  status(`Loaded IOS "${file.name}" (${mesh.triangleCount.toLocaleString()} triangles).`);
}

function readOptionsFromUi() {
  return validateFusionOptions({
    mode: $('modeSelect').value,
    thresholdHu: Number($('thresholdHu').value),
    trimFraction: Number($('trimFraction').value),
    maxIterations: Number($('maxIterations').value),
  });
}

function runWorkerFusion(cbctVol, iosMesh, options, signal = null) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      const err = new Error('Operation cancelled');
      err.name = 'AbortError';
      reject(err);
      return;
    }
    const worker = new Worker(new URL('./worker.js', import.meta.url), { type: 'module' });
    activeWorker = worker;
    updateRunButton();

    const cleanup = () => {
      signal?.removeEventListener('abort', onCancel);
      if (activeWorker === worker) {
        activeWorker = null;
        activeWorkerCancel = null;
      }
      worker.terminate();
      updateRunButton();
    };

    const onCancel = () => {
      cleanup();
      const err = new Error('Operation cancelled');
      err.name = 'AbortError';
      reject(err);
    };
    activeWorkerCancel = onCancel;
    signal?.addEventListener('abort', onCancel, { once: true });
    progress.begin('Fusing CBCT and IOS...');

    worker.onmessage = (e) => {
      const msg = e.data || {};
      if (msg.type === 'progress') {
        progress.setProgress(msg.pct, msg.message);
      } else if (msg.type === 'done') {
        cleanup();
        resolve(msg.result);
      } else if (msg.type === 'error') {
        cleanup();
        reject(new Error(msg.message || 'Registration failed'));
      }
    };
    worker.onerror = (err) => {
      cleanup();
      reject(new Error(err.message || 'Worker error during CBCT-IOS registration'));
    };

    worker.postMessage({
      cbctVol,
      iosMesh,
      options,
    });
  });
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

  try {
    const result = await runWorkerFusion(
      snapCbct.vol,
      snapIos.mesh,
      { ...opts, cbctFiducials: snapCbctFids, iosFiducials: snapIosFids },
      signal,
    );
    if (snapRunSeq !== runSeq || signal?.aborted) {
      progress.reset('Fusion superseded');
      return null;
    }
    lastRun = { result };

    // Center the axial QA slice on the aligned IOS mesh centroid so the contour overlay is immediately visible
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

    // Re-render MPR canvas with fused IOS contour to capture QA snapshot PNG
    renderMprCanvas();
    const ctx = $('canvas').getContext('2d');
    const imgData = ctx.getImageData(0, 0, $('canvas').width, $('canvas').height);
    const qaPngBytes = encodeRgbaToPng(imgData.data, $('canvas').width, $('canvas').height);

    const alignedStlBytes = encodeMeshToBinaryStl(result.alignedIosMesh, 'NeuroDesk CBCT-IOS Fused Surface (RAS mm)');
    const jsonText = buildFusionReportJson(result, {
      cbct: snapCbct.meta,
      ios: snapIos.meta,
    });
    const csvText = buildFusionCsv(result);

    const files = {
      mesh: {
        description: 'Aligned IOS surface in CBCT RAS (STL)',
        file: new File([alignedStlBytes], 'aligned-ios-in-cbct.stl', { type: 'model/stl' }),
      },
      snapshot: {
        description: 'CBCT-IOS contour QA overlay (PNG)',
        file: new File([qaPngBytes], 'cbct-ios-qa-overlay.png', { type: 'image/png' }),
      },
      provenance: {
        description: 'Rigid transform & QA provenance (JSON)',
        file: new File([jsonText], 'cbct-ios-fusion-report.json', { type: 'application/json' }),
      },
      metrics: {
        description: 'Registration metrics (CSV)',
        file: new File([csvText], 'cbct-ios-fusion-metrics.csv', { type: 'text/csv' }),
      },
    };

    results.render(files);
    $('outputSection').open = true;
    renderFusionReport($('reportView'), result);
    const doneMsg = result.reliable
      ? `Fusion complete · Surface RMS ${result.surfaceDiscrepancy.rmsMm} mm`
      : `Fusion completed with alignment warning · Surface RMS ${result.surfaceDiscrepancy.rmsMm} mm (p95 ${result.surfaceDiscrepancy.p95Mm} mm — verify overlay or use fiducials)`;
    progress.end(doneMsg);
    status(doneMsg);
    return {
      result,
      artifacts: Object.entries(files).map(([role, { file }]) => ({ role, file })),
      provenance: JSON.parse(jsonText),
    };
  } catch (err) {
    if (err?.name === 'AbortError') {
      progress.reset('Fusion cancelled');
      status('Fusion cancelled');
      return null;
    }
    progress.reset('Fusion failed');
    status(err instanceof Error ? err.message : String(err), true);
    throw err;
  }
}

$('cbctInput').addEventListener('change', async (e) => {
  try {
    await loadCbctFiles(e.target.files);
  } catch (err) {
    status(err instanceof Error ? err.message : String(err), true);
  }
});

$('iosInput').addEventListener('change', async (e) => {
  try {
    await loadIosFile(e.target.files?.[0]);
  } catch (err) {
    status(err instanceof Error ? err.message : String(err), true);
  }
});

$('slicePlane').addEventListener('change', () => {
  updateSliceSliderBounds();
  renderMprCanvas();
});
$('sliceIndex').addEventListener('input', () => renderMprCanvas());

$('clearFiducialsBtn').addEventListener('click', () => {
  cbctFiducials = {};
  iosFiducials = {};
  populateFiducialSelect();
  renderMprCanvas();
  refreshMeshViewer();
  status('Cleared all fiducial pairs.');
});

$('runBtn').addEventListener('click', () => {
  runFusion().catch(() => {});
});

bindFileInputDrop($('cbctInput'), (err) => status(err.message, true));
bindFileInputDrop($('iosInput'), (err) => status(err.message, true));

const exampleSelector = createExampleSelector({
  examples,
  onStatus: status,
  onLoad: async (example, { fetchFiles, assertCurrent, signal }) => {
    progress.begin(`Downloading ${example.label}...`);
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
      await loadIosFile(iosFile);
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
        $('modeSelect').value = opts.mode;
        $('thresholdHu').value = String(opts.thresholdHu);
        $('trimFraction').value = String(opts.trimFraction);
        $('maxIterations').value = String(opts.maxIterations);
        populateFiducialSelect();
        refreshMeshViewer();
        renderMprCanvas();
        updateRunButton();
        log.log('Estimated surface matches initialized. Check the overlay in all planes.');
      }
      progress.reset(`Loaded ${example.label}`);
      status(`Loaded ${example.label}`);
    } catch (err) {
      progress.reset();
      if (signal?.aborted || err?.name === 'AbortError') {
        status('Example download cancelled');
        return;
      }
      throw err;
    }
  },
});
$('exampleSlot').append(exampleSelector);

$('cancelButton').onclick = () => {
  exampleSelector.cancel();
  activeWorkerCancel?.();
};

populateFiducialSelect();
updateRunButton();
renderMprCanvas();

registerAppAutomation({
  app: APP.id,
  convertDicom: (files, opts) => {
    assertTotalInputSize(files);
    return runDcm2niix(files, opts);
  },
  operations: {
    fuse: async ({ inputs, inputDetails, parameters = {}, signal }) => {
      await loadCbctFiles(imageFiles(inputs, inputDetails, { image: 'cbct' }), { signal });
      const iosFiles = inputs.ios ?? [];
      if (iosFiles.length) await loadIosFile(iosFiles[0]);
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
      $('modeSelect').value = opts.mode;
      $('thresholdHu').value = String(opts.thresholdHu);
      $('trimFraction').value = String(opts.trimFraction);
      $('maxIterations').value = String(opts.maxIterations);
      const out = await runFusion(opts, signal);
      if (!out) return { artifacts: [], provenance: { cancelled: true } };
      return { artifacts: out.artifacts, provenance: out.provenance };
    },
  },
});

window.addEventListener('pagehide', () => {
  exampleSelector.destroy?.();
  activeWorker?.terminate();
});

export default Object.freeze({ workspace, toolbar, log, info, results });
