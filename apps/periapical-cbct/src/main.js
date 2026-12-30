// Periapical CBCT: 3D endodontic lesion volumetry, Estrela CBCTPAI scoring & T1->T2 healing.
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
  decodeNiftiVolume,
  encodeRgbaToPng,
  extractOrthoSlice,
  maskToBinaryStl,
  selectSingleConvertedVolume,
  sha256Hex,
  sliceToRgba,
  voxelToWorld,
  worldToVoxel,
} from '@neurodesk/dental-core';
import {
  APP,
  DEFAULTS,
  isVerifiedPeriapicalT1,
  isVerifiedPeriapicalT2,
  validatePeriapicalOptions,
  VERIFIED_PHANTOM,
} from './config.js';
import { buildPeriapicalCsv, buildPeriapicalReportJson } from './core/periapicalCbct.js';
import { renderPeriapicalReport } from './display.js';
import examples from '../examples.json';

const $ = (id) => document.getElementById(id);

const workspace = mountImagingWorkspace({
  controls: '#controls',
  viewer: '#viewer',
  status: '#status',
  title: APP.title,
  subtitle: 'Endodontic 3D lesion volumetry & CBCTPAI',
  controlsContract: { about: '#aboutBtn', privacy: '#privacyBtn' },
});

let viewMode = 't1';
const toolbar = createViewerToolbar({
  views: [
    { active: true, id: 't1', label: 'Baseline T1' },
    { id: 't2', label: 'Follow-up T2', disabled: true },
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
  if (detail.value === 't2' && !t2State) return toolbar.setActive(viewMode);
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
    if (stage === 'snapshot' || stage === 'mesh') {
      viewMode = 't1';
    } else {
      viewMode = 'report';
    }
    toolbar.setActive(viewMode);
    updateViewMode();
  },
  onDownload: (_stage, item) => downloadFile(item.file),
});

let t1State = null;
let t2State = null;
let seedRasMm = null;
let t2SeedRasMm = null;
let lastRun = null;
let activeWorker = null;
let activeWorkerCancel = null;
let runSeq = 0;
let lastSliceTransform = null;
let lastSliceInfo = null;

function status(message, error = false) {
  $('statusText').textContent = message;
  $('statusText').classList.toggle('error', error);
  log.log(message, error ? 'error' : 'info');
}

function updateSeedReadout() {
  const t1Txt = seedRasMm ? `T1 (${seedRasMm.map((v) => v.toFixed(1)).join(', ')})` : 'T1 unplaced';
  const t2Txt = t2State
    ? (t2SeedRasMm ? ` · T2 (${t2SeedRasMm.map((v) => v.toFixed(1)).join(', ')})` : ' · T2 unplaced')
    : '';
  $('seedReadout').textContent = seedRasMm
    ? `Seeds (mm): ${t1Txt}${t2Txt}`
    : 'Click inside the radiolucent lesion on MPR to place seed.';
}

function syncViewTabs() {
  const t2Tab = toolbar.viewTabs?.querySelector('[data-view="t2"]');
  if (t2Tab) t2Tab.disabled = !t2State;
}

function updateRunButton() {
  $('runBtn').disabled = !(t1State && seedRasMm) || Boolean(activeWorker);
}

function activeVolState() {
  return viewMode === 't2' && t2State ? t2State : t1State;
}

function updateSliceSliderBounds() {
  const st = activeVolState();
  if (!st) return;
  const plane = $('slicePlane').value;
  const dims = st.vol.dims;
  const maxIdx = plane === 'axial' ? dims[2] - 1 : plane === 'coronal' ? dims[1] - 1 : dims[0] - 1;
  const slider = $('sliceIndex');
  slider.max = String(Math.max(0, maxIdx));
  if (Number(slider.value) > maxIdx || Number(slider.value) < 0) {
    slider.value = String(Math.floor(maxIdx / 2));
  }
}

function extractMaskSlice(mask, vol, plane, index) {
  const [nx, ny, nz] = vol.dims;
  const xy = nx * ny;
  if (plane === 'axial') {
    const k = Math.max(0, Math.min(nz - 1, Math.round(index)));
    const out = new Uint8Array(nx * ny);
    for (let j = 0; j < ny; j++) {
      const dstRow = (ny - 1 - j) * nx;
      const srcRow = k * xy + j * nx;
      for (let i = 0; i < nx; i++) out[dstRow + i] = mask[srcRow + i];
    }
    return out;
  }
  if (plane === 'coronal') {
    const j = Math.max(0, Math.min(ny - 1, Math.round(index)));
    const out = new Uint8Array(nx * nz);
    for (let k = 0; k < nz; k++) {
      const dstRow = (nz - 1 - k) * nx;
      const srcRow = k * xy + j * nx;
      for (let i = 0; i < nx; i++) out[dstRow + i] = mask[srcRow + i];
    }
    return out;
  }
  const i = Math.max(0, Math.min(nx - 1, Math.round(index)));
  const out = new Uint8Array(ny * nz);
  for (let k = 0; k < nz; k++) {
    const dstRow = (nz - 1 - k) * ny;
    for (let j = 0; j < ny; j++) out[dstRow + j] = mask[k * xy + j * nx + i];
  }
  return out;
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

  const st = activeVolState();
  if (!st) {
    ctx.fillStyle = fg;
    ctx.font = '14px Inter, sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText('Load a baseline endodontic CBCT volume.', w / 2, h / 2);
    lastSliceTransform = null;
    lastSliceInfo = null;
    return;
  }

  const plane = $('slicePlane').value;
  const idx = Number($('sliceIndex').value) || 0;
  const slice = extractOrthoSlice(st.vol, plane, idx);

  const segEntry = viewMode === 't2' ? lastRun?.result?.t2 : lastRun?.result?.t1;
  const maskSlice = segEntry?.mask ? extractMaskSlice(segEntry.mask, st.vol, plane, idx) : null;
  const maskColor = viewMode === 't2' ? [56, 189, 248, 130] : [239, 68, 68, 130];

  const rgba = sliceToRgba(slice.data, slice.width, slice.height, {
    windowWidth: 2600,
    windowCenter: 400,
    maskData: maskSlice,
    maskColor,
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
  lastSliceInfo = { plane, index: idx, slice, st };

  ctx.imageSmoothingEnabled = false;
  ctx.drawImage(off, transform.ox, transform.oy, transform.drawW, transform.drawH);

  // Draw active timepoint apex seed marker
  const activeSeed = viewMode === 't2' && t2State ? t2SeedRasMm : seedRasMm;
  if (activeSeed) {
    const vox = worldToVoxel(st.vol.invAffine, activeSeed[0], activeSeed[1], activeSeed[2]);
    let col;
    let row;
    if (plane === 'axial') {
      col = vox[0];
      row = slice.height - 1 - vox[1];
    } else if (plane === 'coronal') {
      col = vox[0];
      row = slice.height - 1 - vox[2];
    } else {
      col = vox[1];
      row = slice.height - 1 - vox[2];
    }
    const [sx, sy] = transform.toCanvas(col, row);
    ctx.strokeStyle = accent;
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(sx - 7, sy);
    ctx.lineTo(sx + 7, sy);
    ctx.moveTo(sx, sy - 7);
    ctx.lineTo(sx, sy + 7);
    ctx.stroke();
  }

  ctx.fillStyle = fg;
  ctx.font = '12px Inter, sans-serif';
  ctx.textAlign = 'left';
  const depth = st.vol.dims[plane === 'axial' ? 2 : plane === 'coronal' ? 1 : 0];
  const tp = viewMode === 't2' && t2State ? 'Follow-up T2' : 'Baseline T1';
  const scoreTag = segEntry ? ` · CBCTPAI ${segEntry.cbctpai.label} (${segEntry.volumeMm3} mm³)` : '';
  ctx.fillText(`${tp} · ${plane.toUpperCase()} slice ${idx + 1}/${depth}${scoreTag}`, 12, 18);
}

function updateViewMode() {
  $('canvas').hidden = viewMode === 'report';
  $('reportView').hidden = viewMode !== 'report';
  if (viewMode === 'report') {
    if (lastRun) renderPeriapicalReport($('reportView'), lastRun.result);
  } else {
    updateSliceSliderBounds();
    renderMprCanvas();
  }
}

$('canvas').addEventListener('click', (e) => {
  if (!lastSliceTransform || !lastSliceInfo) return;
  if (viewMode === 't2' && !t2State) return;
  const rect = $('canvas').getBoundingClientRect();
  const cx = ((e.clientX - rect.left) / Math.max(1, rect.width)) * $('canvas').width;
  const cy = ((e.clientY - rect.top) / Math.max(1, rect.height)) * $('canvas').height;
  const [col, row] = lastSliceTransform.toSlice(cx, cy);
  const { plane, index, slice, st } = lastSliceInfo;
  if (col < 0 || col > slice.width - 1 || row < 0 || row > slice.height - 1) return;

  let vox;
  if (plane === 'axial') vox = [col, slice.height - 1 - row, index];
  else if (plane === 'coronal') vox = [col, index, slice.height - 1 - row];
  else vox = [index, col, slice.height - 1 - row];

  const pt = voxelToWorld(st.vol.affine, vox[0], vox[1], vox[2]);
  const coords = [Number(pt[0].toFixed(2)), Number(pt[1].toFixed(2)), Number(pt[2].toFixed(2))];
  if (viewMode === 't2' && t2State) {
    t2SeedRasMm = coords;
    status(`Placed follow-up T2 lesion seed at (${coords.join(', ')}) mm.`);
  } else {
    seedRasMm = coords;
    status(`Placed baseline T1 lesion seed at (${coords.join(', ')}) mm.`);
  }
  updateSeedReadout();
  updateRunButton();
  renderMprCanvas();
});

async function decodeCbctFiles(files, signal = null) {
  const list = Array.from(files || []);
  if (!list.length) return null;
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
  const sha256 = await sha256Hex(bytes);
  const vol = await decodeNiftiVolume(bytes, { signal });
  if (seriesWarning) {
    vol.warnings = [seriesWarning, ...(vol.warnings || [])];
  }
  return { vol, meta: { name, sha256, size: bytes.byteLength } };
}

const loadRevision = { t1: 0, t2: 0 };

async function loadCbct(slot, files, signal = null) {
  const revision = ++loadRevision[slot];
  const list = Array.from(files);
  const loaded = await decodeCbctFiles(list, signal);
  signal?.throwIfAborted();
  if (revision !== loadRevision[slot]) return;
  runSeq += 1;
  activeWorkerCancel?.();
  const baseline = slot === 't1';
  const verified = baseline ? isVerifiedPeriapicalT1 : isVerifiedPeriapicalT2;
  const seed = loaded && verified(loaded.meta) ? [...VERIFIED_PHANTOM.seedRasMm] : null;
  if (seed) log.log(`Verified synthetic endodontic CBCT ${slot.toUpperCase()} phantom detected (SHA-256 match). Loaded reference apex seed.`);
  if (baseline) {
    t1State = loaded;
    seedRasMm = seed;
  } else {
    t2State = loaded;
    t2SeedRasMm = seed;
  }
  const input = $(`${slot}Input`);
  input.value = '';
  input.dispatchEvent(new CustomEvent('nd-files', { bubbles: true, detail: { files: list } }));
  $('emptyState').hidden = Boolean(t1State || t2State);
  lastRun = null;
  results.render({});
  $('reportView').replaceChildren();
  updateSeedReadout();
  updateRunButton();
  syncViewTabs();
  if (!t1State && t2State) viewMode = 't2';
  else if (viewMode === 'report' || !t2State) viewMode = 't1';
  toolbar.setActive(viewMode);
  updateSliceSliderBounds();
  if (loaded && viewMode === slot) $('sliceIndex').value = String(Math.floor(Number($('sliceIndex').max) / 2));
  updateViewMode();
  if (loaded) {
    for (const w of loaded.vol.warnings || []) {
      log.log(w, 'warn');
    }
    const warnSuffix = loaded.vol.warnings?.length ? ` · ${loaded.vol.warnings[0]}` : '';
    status(`Loaded ${baseline ? 'baseline T1' : 'follow-up T2'} "${loaded.meta.name}" (${loaded.vol.dims.join('×')} vox).${warnSuffix}`);
  } else {
    status(t1State || t2State ? `Cleared ${slot.toUpperCase()}.` : 'Drag and drop files');
  }
}

function applyAnalysisSettings(parameters) {
  if (parameters.seedRasMm) {
    const parsed = JSON.parse(parameters.seedRasMm);
    if (!Array.isArray(parsed) || parsed.length !== 3 || !parsed.every(Number.isFinite)) {
      throw new Error('seedRasMm must be a JSON array of 3 finite numbers [x, y, z].');
    }
    seedRasMm = parsed;
  }
  if (parameters.t2SeedRasMm) {
    const parsed = JSON.parse(parameters.t2SeedRasMm);
    if (!Array.isArray(parsed) || parsed.length !== 3 || !parsed.every(Number.isFinite)) {
      throw new Error('t2SeedRasMm must be a JSON array of 3 finite numbers [x, y, z].');
    }
    t2SeedRasMm = parsed;
  }
  updateSeedReadout();
  updateRunButton();
  const opts = validatePeriapicalOptions({
    lowerHu: parameters.lowerHu ?? DEFAULTS.lowerHu,
    upperHu: parameters.upperHu ?? DEFAULTS.upperHu,
    maxRadiusMm: parameters.maxRadiusMm ?? DEFAULTS.maxRadiusMm,
    detachCanal: parameters.detachCanal ?? DEFAULTS.detachCanal,
  });
  $('lowerHu').value = String(opts.lowerHu);
  $('upperHu').value = String(opts.upperHu);
  $('maxRadiusMm').value = String(opts.maxRadiusMm);
  $('detachCanal').checked = opts.detachCanal;
  return opts;
}

function focusBaseline(point) {
  const vox = worldToVoxel(t1State.vol.invAffine, ...point);
  const plane = $('slicePlane').value;
  const ax = plane === 'axial' ? 2 : plane === 'coronal' ? 1 : 0;
  $('sliceIndex').value = String(Math.max(0, Math.min(t1State.vol.dims[ax] - 1, Math.round(vox[ax]))));
}

function readOptionsFromUi() {
  return validatePeriapicalOptions({
    lowerHu: Number($('lowerHu').value),
    upperHu: Number($('upperHu').value),
    maxRadiusMm: Number($('maxRadiusMm').value),
    detachCanal: $('detachCanal').checked,
  });
}

function runWorkerAnalysis(t1Vol, t2Vol, seed, t2Seed, options, signal = null) {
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
    progress.begin('Segmenting 3D periapical lesion...');

    worker.onmessage = (e) => {
      const msg = e.data || {};
      if (msg.type === 'progress') {
        progress.setProgress(msg.pct, msg.message);
      } else if (msg.type === 'done') {
        cleanup();
        resolve(msg.result);
      } else if (msg.type === 'error') {
        cleanup();
        reject(new Error(msg.message || 'Segmentation failed'));
      }
    };
    worker.onerror = (err) => {
      cleanup();
      reject(new Error(err.message || 'Worker error during lesion segmentation'));
    };

    worker.postMessage({ t1Vol, t2Vol, seedRasMm: seed, t2SeedRasMm: t2Seed, options });
  });
}

async function runAnalysis(overrideOptions = null, signal = null) {
  if (!t1State) throw new Error('Load a baseline T1 CBCT volume first.');
  if (!seedRasMm) throw new Error('Click inside the radiolucent periapical lesion on the MPR slice to place a seed first.');
  const opts = overrideOptions ? validatePeriapicalOptions(overrideOptions) : readOptionsFromUi();

  const snapRunSeq = ++runSeq;
  const snapT1 = { vol: t1State.vol, meta: { ...t1State.meta } };
  const snapT2 = t2State ? { vol: t2State.vol, meta: { ...t2State.meta } } : null;
  const snapSeed1 = [...seedRasMm];
  const snapSeed2 = t2SeedRasMm ? [...t2SeedRasMm] : null;

  try {
    const result = await runWorkerAnalysis(snapT1.vol, snapT2?.vol || null, snapSeed1, snapSeed2, opts, signal);
    if (snapRunSeq !== runSeq || signal?.aborted) {
      progress.reset('Analysis superseded');
      return null;
    }
    if (examples.some(example => example.files.some(file => file.sha256 === snapT1.meta.sha256))) {
      result.warnings.push('Published preoperative scan. The initial seed and thresholds are estimates. The segmented volume depends on these choices.');
    }
    lastRun = { result };

    // Jump slice index to lesion centroid on baseline T1
    const c = result.t1.centroidRasMm;
    if (c && c.every(Number.isFinite)) focusBaseline(c);

    viewMode = 't1';
    toolbar.setActive('t1');
    updateViewMode();

    const ctx = $('canvas').getContext('2d');
    const imgData = ctx.getImageData(0, 0, $('canvas').width, $('canvas').height);
    const pngBytes = encodeRgbaToPng(imgData.data, $('canvas').width, $('canvas').height);

    const stlBytes = result.t1.voxelCount > 0
      ? maskToBinaryStl(result.t1.mask, snapT1.vol, { headerText: 'NeuroDesk Periapical Lesion T1 (RAS mm)' }).stlBytes
      : new Uint8Array(84);

    const jsonText = buildPeriapicalReportJson(result, {
      baselineT1: snapT1.meta,
      followupT2: snapT2?.meta || null,
    });
    const csvText = buildPeriapicalCsv(result);

    const files = {
      mesh: {
        description: 'T1 Periapical Lesion Surface (STL)',
        file: new File([stlBytes], 'periapical-lesion-t1.stl', { type: 'model/stl' }),
      },
      snapshot: {
        description: 'MPR Lesion Overlay Snapshot (PNG)',
        file: new File([pngBytes], 'periapical-cbct-overlay.png', { type: 'image/png' }),
      },
      provenance: {
        description: 'CBCTPAI Volumetry Report (JSON)',
        file: new File([jsonText], 'periapical-cbct-report.json', { type: 'application/json' }),
      },
      metrics: {
        description: 'CBCTPAI Metrics Table (CSV)',
        file: new File([csvText], 'periapical-cbct-metrics.csv', { type: 'text/csv' }),
      },
    };

    results.render(files);
    $('outputSection').open = true;
    renderPeriapicalReport($('reportView'), result);
    const summary = result.comparison && !result.comparison.blocked && result.t2
      ? `CBCTPAI ${result.t1.cbctpai.label} → ${result.t2.cbctpai.label} · Healing ${result.comparison.healingReductionPct}%`
      : `CBCTPAI ${result.t1.cbctpai.label} · Vol ${result.t1.volumeMm3} mm³`;
    progress.end(summary);
    status(summary);
    return {
      result,
      artifacts: Object.entries(files).map(([role, { file }]) => ({ role, file })),
      provenance: JSON.parse(jsonText),
    };
  } catch (err) {
    if (err?.name === 'AbortError') {
      progress.reset('Analysis cancelled');
      status('Analysis cancelled');
      return null;
    }
    progress.reset('Analysis failed');
    status(err instanceof Error ? err.message : String(err), true);
    throw err;
  }
}

$('t1Input').addEventListener('change', async (e) => {
  try {
    await loadCbct('t1', e.target.files);
  } catch (err) {
    status(err instanceof Error ? err.message : String(err), true);
  }
});

$('t2Input').addEventListener('change', async (e) => {
  try {
    await loadCbct('t2', e.target.files);
  } catch (err) {
    status(err instanceof Error ? err.message : String(err), true);
  }
});

$('slicePlane').addEventListener('change', () => {
  updateSliceSliderBounds();
  renderMprCanvas();
});
$('sliceIndex').addEventListener('input', () => renderMprCanvas());

$('runBtn').addEventListener('click', () => {
  runAnalysis().catch(() => {});
});

bindFileInputDrop($('t1Input'), (err) => status(err.message, true));
bindFileInputDrop($('t2Input'), (err) => status(err.message, true));

const exampleSelector = createExampleSelector({
  examples,
  onStatus: status,
  onLoad: async (example, { fetchFiles, assertCurrent, signal }) => {
    progress.begin(`Downloading ${example.label}...`);
    try {
      const files = await fetchFiles();
      assertCurrent();
      const t1File = files.find((f) => /t1/i.test(f.name)) || files[0];
      const t2File = files.find((f) => /t2/i.test(f.name)) || files[1];
      if (!t1File) throw new Error('Example bundle missing baseline T1 CBCT.');
      await loadCbct('t1', [t1File], signal);
      assertCurrent();
      await loadCbct('t2', t2File ? [t2File] : [], signal);
      assertCurrent();
      if (example.automation?.parameters) {
        applyAnalysisSettings(example.automation.parameters);
        if (seedRasMm) focusBaseline(seedRasMm);
        updateViewMode();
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

updateSeedReadout();
updateRunButton();
syncViewTabs();
renderMprCanvas();

registerAppAutomation({
  app: APP.id,
  convertDicom: (files, opts) => {
    assertTotalInputSize(files);
    return runDcm2niix(files, opts);
  },
  operations: {
    analyze: async ({ inputs, inputDetails, parameters = {}, signal }) => {
      await loadCbct('t1', imageFiles(inputs, inputDetails, { image: 'baseline' }), signal);
      const followup = inputs.followup?.length ? imageFiles(inputs, inputDetails, { image: 'followup' }) : [];
      await loadCbct('t2', followup, signal);
      const opts = applyAnalysisSettings(parameters);
      const out = await runAnalysis(opts, signal);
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
