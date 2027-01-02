// Periapical CBCT: 3D endodontic lesion volumetry, Estrela CBCTPAI scoring & T1->T2 healing.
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
  createMprCanvasViewer,
  maskToBinaryStl,
  worldToOrthoPanel,
  worldToVoxel,
} from '@neurodesk/dental-core';
import { loadCbctVolume, mountDentalWorkspace, runInWorker } from '@neurodesk/dental-core/workspace';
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
import workerUrl from './worker.js?worker&url';
import examples from '../examples.json';

let t1State = null;
let t2State = null;
let seedRasMm = null;
let t2SeedRasMm = null;
let activeAbort = null;
let runSeq = 0;
const loadRevision = { t1: 0, t2: 0 };

const ws = mountDentalWorkspace({
  app: APP,
  workspace: mountImagingWorkspace({
    controls: '#controls',
    viewer: '#viewer',
    status: '#status',
    title: APP.title,
    subtitle: 'Endodontic 3D lesion volumetry & CBCTPAI',
    controlsContract: { about: '#aboutBtn', privacy: '#privacyBtn' },
  }),
  toolbar: createViewerToolbar({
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
  }),
  log: createConsole({ id: 'technicalLog', resizable: true }),
  info: createInfoDialog(),
  defaultView: 't1',
  reportId: 'reportView',
  exampleControlId: 'exampleSlot',
  canSwitchView: (id) => (id === 't2' ? Boolean(t2State) : true),
  resultViewForStage: (stage) => (stage === 'snapshot' || stage === 'mesh' ? 't1' : 'report'),
  examples,
  onLoadExample: async (example, { fetchFiles, assertCurrent, signal }) => {
    ws.progress.begin(`Downloading ${example.label}...`);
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
        syncViewerVolume();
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
  onViewChange: (_viewId, { showReport }) => {
    if (showReport) {
      if (ws.getRun()) renderPeriapicalReport($('reportView'), ws.getRun().result);
    } else {
      syncViewerVolume();
    }
  },
  onCancel: () => activeAbort?.abort(),
});

const { $ } = ws;

function activeVolState() {
  return ws.getView() === 't2' && t2State ? t2State : t1State;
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

function updateRunButton() {
  $('runBtn').disabled = !(t1State && seedRasMm) || Boolean(activeAbort);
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

const mprViewer = createMprCanvasViewer($('canvas'), {
  layout: 'single',
  windowWidth: 2600,
  windowCenter: 400,
  showCrosshairs: false,
  imageSmoothing: false,
  syncSlicesOnPick: false,
  getPanels: ({ volume, w, h }) => {
    if (!volume) return [];
    const plane = $('slicePlane').value;
    const idx = Number($('sliceIndex').value) || 0;
    const isT2 = ws.getView() === 't2' && Boolean(t2State);
    const segEntry = isT2 ? ws.getRun()?.result?.t2 : ws.getRun()?.result?.t1;
    const depth = volume.dims[plane === 'axial' ? 2 : plane === 'coronal' ? 1 : 0];
    const tp = isT2 ? 'Follow-up T2' : 'Baseline T1';
    const scoreTag = segEntry ? ` · CBCTPAI ${segEntry.cbctpai.label} (${segEntry.volumeMm3} mm³)` : '';
    return [{
      id: 'main',
      plane,
      sliceIndex: idx,
      rect: { x: 0, y: 0, w, h },
      pad: 24,
      title: `${tp} · ${plane.toUpperCase()} slice ${idx + 1}/${depth}${scoreTag}`,
      maskColor: isT2 ? [56, 189, 248, 130] : [239, 68, 68, 130],
    }];
  },
  getMaskData: () => {
    const isT2 = ws.getView() === 't2' && Boolean(t2State);
    const segEntry = isT2 ? ws.getRun()?.result?.t2 : ws.getRun()?.result?.t1;
    return segEntry?.mask ?? null;
  },
  getPanelOverlay: (ctx, { volume, plane, transform, palette }) => {
    const activeSeed = ws.getView() === 't2' && t2State ? t2SeedRasMm : seedRasMm;
    if (!activeSeed) return;
    const p = worldToOrthoPanel(volume, plane, activeSeed);
    const [sx, sy] = transform.toCanvas(p.col, p.row);
    ctx.strokeStyle = palette.accent;
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(sx - 7, sy);
    ctx.lineTo(sx + 7, sy);
    ctx.moveTo(sx, sy - 7);
    ctx.lineTo(sx, sy + 7);
    ctx.stroke();
  },
  renderEmpty: (ctx, { w, h, palette }) => {
    ctx.fillStyle = palette.fg;
    ctx.font = '14px Inter, sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText('Load a baseline endodontic CBCT volume.', w / 2, h / 2);
  },
  onSliceChange: (slices) => {
    const plane = $('slicePlane').value;
    $('sliceIndex').value = String(slices[plane]);
  },
  onPick: (hit) => {
    if (!hit.inBounds || !hit.worldMm) return;
    if (ws.getView() === 't2' && !t2State) return;
    const coords = hit.worldMm.map((v) => Number(v.toFixed(2)));
    if (ws.getView() === 't2' && t2State) {
      t2SeedRasMm = coords;
      ws.status(`Placed follow-up T2 lesion seed at (${coords.join(', ')}) mm.`);
    } else {
      seedRasMm = coords;
      ws.status(`Placed baseline T1 lesion seed at (${coords.join(', ')}) mm.`);
    }
    updateSeedReadout();
    updateRunButton();
  },
});
ws.onDestroy(() => mprViewer.destroy());

function syncViewerVolume() {
  const st = activeVolState();
  updateSliceSliderBounds();
  if (mprViewer.getVolume() !== (st?.vol ?? null)) {
    const plane = $('slicePlane').value;
    const idx = Number($('sliceIndex').value) || 0;
    mprViewer.setVolume(st?.vol ?? null, { notify: false, slices: { [plane]: idx } });
  } else {
    mprViewer.render();
  }
}

async function loadCbct(slot, files, signal = null) {
  const revision = ++loadRevision[slot];
  const list = Array.from(files || []);
  const loaded = list.length
    ? await loadCbctVolume(list, { readImageFiles, signal, onStatus: (m) => ws.status(m) })
    : null;
  signal?.throwIfAborted();
  if (revision !== loadRevision[slot]) return;
  runSeq += 1;
  activeAbort?.abort();
  const baseline = slot === 't1';
  const verified = baseline ? isVerifiedPeriapicalT1 : isVerifiedPeriapicalT2;
  const seed = loaded && verified(loaded.meta) ? [...VERIFIED_PHANTOM.seedRasMm] : null;
  if (seed) ws.logLine(`Verified synthetic endodontic CBCT ${slot.toUpperCase()} phantom detected (SHA-256 match). Loaded reference apex seed.`);
  if (baseline) {
    t1State = loaded;
    seedRasMm = seed;
  } else {
    t2State = loaded;
    t2SeedRasMm = seed;
  }
  ws.syncCommittedFiles(`${slot}Input`, list);
  ws.setEmptyStateHidden(Boolean(t1State || t2State));
  ws.clearRun({ resetView: false });
  updateSeedReadout();
  updateRunButton();
  ws.syncTabDisabled('t2', !t2State);

  const nextView = !t1State && t2State ? 't2' : (ws.getView() === 'report' || !t2State ? 't1' : ws.getView());
  ws.setView(nextView);
  updateSliceSliderBounds();
  if (loaded && ws.getView() === slot) {
    $('sliceIndex').value = String(Math.floor(Number($('sliceIndex').max) / 2));
  }
  syncViewerVolume();

  if (loaded) {
    for (const w of loaded.vol.warnings || []) ws.logLine(w, 'warn');
    const warnSuffix = loaded.vol.warnings?.length ? ` · ${loaded.vol.warnings[0]}` : '';
    ws.status(`Loaded ${baseline ? 'baseline T1' : 'follow-up T2'} "${loaded.meta.name}" (${loaded.vol.dims.join('×')} vox).${warnSuffix}`);
  } else {
    ws.status(t1State || t2State ? `Cleared ${slot.toUpperCase()}.` : 'Drag and drop files');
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
  ws.applyFormValues(
    ['lowerHu', 'upperHu', 'maxRadiusMm', { key: 'detachCanal', type: 'boolean' }],
    opts,
  );
  return opts;
}

function focusBaseline(point) {
  const vox = worldToVoxel(t1State.vol.invAffine, ...point);
  const plane = $('slicePlane').value;
  const ax = plane === 'axial' ? 2 : plane === 'coronal' ? 1 : 0;
  $('sliceIndex').value = String(Math.max(0, Math.min(t1State.vol.dims[ax] - 1, Math.round(vox[ax]))));
}

function readOptionsFromUi() {
  return validatePeriapicalOptions(
    ws.readFormValues([
      { key: 'lowerHu', type: 'number' },
      { key: 'upperHu', type: 'number' },
      { key: 'maxRadiusMm', type: 'number' },
      { key: 'detachCanal', type: 'boolean' },
    ]),
  );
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

  const controller = new AbortController();
  const onParentAbort = () => controller.abort(signal.reason);
  signal?.addEventListener('abort', onParentAbort, { once: true });
  activeAbort = controller;
  updateRunButton();
  ws.progress.begin('Segmenting 3D periapical lesion...');

  try {
    const result = await runInWorker(
      workerUrl,
      { t1Vol: snapT1.vol, t2Vol: snapT2?.vol || null, seedRasMm: snapSeed1, t2SeedRasMm: snapSeed2, options: opts },
      {
        signal: controller.signal,
        includeId: false,
        errorLabel: 'Worker error during lesion segmentation',
        onProgress: (pct, message) => ws.progress.setProgress(pct, message),
      },
    );
    if (snapRunSeq !== runSeq || controller.signal.aborted) {
      ws.progress.reset('Analysis superseded');
      return null;
    }
    if (examples.some((ex) => ex.files.some((file) => file.sha256 === snapT1.meta.sha256))) {
      result.warnings.push('Published preoperative scan. The initial seed and thresholds are estimates. The segmented volume depends on these choices.');
    }

    ws.setRun({ result });
    const c = result.t1.centroidRasMm;
    if (c && c.every(Number.isFinite)) focusBaseline(c);
    ws.setView('t1');

    const pngBytes = canvasToPngBytes($('canvas'));
    const stlBytes = result.t1.voxelCount > 0
      ? maskToBinaryStl(result.t1.mask, snapT1.vol, { headerText: 'NeuroDesk Periapical Lesion T1 (RAS mm)' }).stlBytes
      : new Uint8Array(84);
    const jsonText = buildPeriapicalReportJson(result, { baselineT1: snapT1.meta, followupT2: snapT2?.meta || null });
    const csvText = buildPeriapicalCsv(result);
    const { files } = buildDentalOutputs([
      { role: 'mesh', description: 'T1 Periapical Lesion Surface (STL)', filename: 'periapical-lesion-t1.stl', kind: 'stl', content: stlBytes },
      { role: 'snapshot', description: 'MPR Lesion Overlay Snapshot (PNG)', filename: 'periapical-cbct-overlay.png', kind: 'png', content: pngBytes },
      { role: 'provenance', description: 'CBCTPAI Volumetry Report (JSON)', filename: 'periapical-cbct-report.json', kind: 'json', content: jsonText },
      { role: 'metrics', description: 'CBCTPAI Metrics Table (CSV)', filename: 'periapical-cbct-metrics.csv', kind: 'csv', content: csvText },
    ]);

    const summary = result.comparison && !result.comparison.blocked && result.t2
      ? `CBCTPAI ${result.t1.cbctpai.label} → ${result.t2.cbctpai.label} · Healing ${result.comparison.healingReductionPct}%`
      : `CBCTPAI ${result.t1.cbctpai.label} · Vol ${result.t1.volumeMm3} mm³`;

    const pub = ws.publishRun(
      { result },
      {
        files,
        provenance: JSON.parse(jsonText),
        renderReport: (el) => renderPeriapicalReport(el, result),
        statusMessage: summary,
      },
    );
    return { result, ...pub };
  } catch (err) {
    if (err?.name === 'AbortError') {
      ws.progress.reset('Analysis cancelled');
      ws.status('Analysis cancelled');
      return null;
    }
    ws.progress.reset('Analysis failed');
    ws.status(err instanceof Error ? err.message : String(err), true);
    throw err;
  } finally {
    signal?.removeEventListener('abort', onParentAbort);
    if (activeAbort === controller) activeAbort = null;
    updateRunButton();
  }
}

ws.bindFileInput('t1Input', (files) => loadCbct('t1', files), { useInputDrop: true, cancelExample: false, allowEmpty: true });
ws.bindFileInput('t2Input', (files) => loadCbct('t2', files), { useInputDrop: true, cancelExample: false, allowEmpty: true });
$('slicePlane').addEventListener('change', () => {
  updateSliceSliderBounds();
  mprViewer.render();
});
$('sliceIndex').addEventListener('input', () => mprViewer.render());
$('runBtn').addEventListener('click', () => { runAnalysis().catch(() => {}); });

updateSeedReadout();
updateRunButton();
ws.syncTabDisabled('t2', true);
mprViewer.render();

ws.registerAutomation(
  {
    analyze: async ({ inputs, inputDetails, parameters = {}, signal }) => {
      await loadCbct('t1', imageFiles(inputs, inputDetails, { image: 'baseline' }), signal);
      const followup = inputs.followup?.length ? imageFiles(inputs, inputDetails, { image: 'followup' }) : [];
      await loadCbct('t2', followup, signal);
      const opts = applyAnalysisSettings(parameters);
      const out = await runAnalysis(opts, signal);
      return out ? { artifacts: out.artifacts, provenance: out.provenance } : { artifacts: [], provenance: { cancelled: true } };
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
