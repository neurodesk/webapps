// ARIA Report: browser-local ARIA-E (FLAIR) & ARIA-H (T2*-GRE/SWI) monitoring and
// quantification workspace. Uses shared Neurodesk imaging-workspace layout and controls.
import '@neurodesk/webapp-components/styles/imaging-workspace.css';
import NiiVue, { MULTIPLANAR_TYPE, SHOW_RENDER, SLICE_TYPE } from '@niivue/niivue';
import { mountImagingWorkspace } from '@neurodesk/webapp-components/core/mount-imaging-workspace';
import {
  applyLabelColormap,
  ProgressManager,
  bindInfoTooltips,
  createConsole,
  createExampleSelector,
  createInfoDialog,
  createResultList,
  createViewerToolbar,
} from '@neurodesk/webapp-components/ui';
import { createElement } from '@neurodesk/webapp-components/core';
import { downloadFile } from '@neurodesk/webapp-components/file-io/download';
import { readImageSeries, runDcm2niix } from '@neurodesk/runtime-support/dcm2niix-client';
import { createNiivueAdapter, registerAppAutomation, runAbortable } from '@neurodesk/webapp-components/automation';
import { recomputeReviewedReport } from '@neurodesk/aria-report/results';
import {
  APP,
  ROLES,
  ariaEColormap,
  assignRoles,
  canRunAnalysis,
  cmbColormap,
  describeMode,
  describeRoleOrderNotice,
  statusSummary,
} from './config.js';
import { runAriaPipeline } from './pipeline-runner.js';
import { renderAriaReportView } from './report-view.js';
import examples from '../examples.json';

const $ = (id) => document.getElementById(id);

const workspace = mountImagingWorkspace({
  controls: '#controls',
  viewer: '#viewer',
  status: '#status',
  title: APP.title,
  controlsContract: { privacy: '#privacyBtn' },
});

let viewer;
let viewerReady;
let viewQueue = Promise.resolve();
let viewRevision = 0;
let activeView = 'multiplanar';
let overlayOpacity = 0.65;
let shownBase = null;

const layouts = {
  multiplanar: () => {
    viewer.sliceType = SLICE_TYPE.MULTIPLANAR;
    viewer.multiplanarType = MULTIPLANAR_TYPE.GRID;
    viewer.showRender = SHOW_RENDER.ALWAYS;
  },
  axial: () => { viewer.sliceType = SLICE_TYPE.AXIAL; },
  coronal: () => { viewer.sliceType = SLICE_TYPE.CORONAL; },
  sagittal: () => { viewer.sliceType = SLICE_TYPE.SAGITTAL; },
};

let lastResult = null;
let loadedEntries = [];
let explicitRoleMap = {};
let assignedRoles = { flair: null, 'baseline-flair': null, hemo: null, 'baseline-hemo': null };
let activeAbort = null;
let busy = false;
let importRevision = 0;
let runRevision = 0;

function setViewMode(id) {
  if (id === 'results' && !lastResult) return;
  activeView = id;
  const isResults = id === 'results';
  $('resultsReport').hidden = !isResults;
  toolbar.contrast?.setAvailable(!isResults);
  toolbar.setActive(id);
  if (!isResults && viewer) {
    layouts[id]();
    viewer.drawScene();
  }
}

const toolbar = createViewerToolbar({
  contrast: true,
  overlay: true,
  colormap: false,
  download: false,
  screenshot: false,
  views: [
    { id: 'multiplanar', label: '3-Plane', active: true },
    { id: 'axial', label: 'Axial' },
    { id: 'coronal', label: 'Coronal' },
    { id: 'sagittal', label: 'Sagittal' },
    { id: 'results', label: 'Report', buttonId: 'resultsTab', disabled: true },
  ].map((view) => ({
    ...view,
    onClick: () => setViewMode(view.id),
  })),
});
$('viewer').prepend(toolbar);

toolbar.control('overlayOpacity').value = String(overlayOpacity);
toolbar.control('overlayOpacityValue').textContent = `${Math.round(overlayOpacity * 100)}%`;

const log = createConsole({ id: 'technicalLog', resizable: true });
$('viewer').append(log);

const progress = new ProgressManager();
bindInfoTooltips(document);

const info = createInfoDialog();
$('privacyBtn').onclick = () => info.open('Privacy', $('privacyContent'));

function resolveResultBaseFile(role) {
  if (lastResult?.inputFiles?.[role]) return lastResult.inputFiles[role];
  return getAssignedFile(role);
}

let outputEntries = {};
const resultsList = createResultList({
  element: $('resultList'),
  onView: (key) => {
    const entry = outputEntries[key];
    if (!entry?.overlay) return;
    const baseFile = resolveResultBaseFile(entry.overlay.baseRole);
    if (!baseFile) return;
    setViewMode('multiplanar');
    void showVolumeInViewer({
      baseFile,
      overlayFile: entry.file,
      overlayKind: entry.overlay.kind,
      continuousColormap: entry.overlay.continuousColormap || null,
    });
  },
  onDownload: (_key, entry) => {
    if (entry?.file) downloadFile(entry.file);
  },
});

function cancelActive() {
  exampleSelector?.cancel?.();
  if (activeAbort) {
    runRevision++;
    viewRevision++;
    activeAbort.abort();
  }
}
$('cancelButton').onclick = cancelActive;

function status(text) {
  $('statusText').textContent = text;
}

let automation;

async function ensureViewer() {
  viewerReady ??= (async () => {
    const nv = new NiiVue({ isDragDropEnabled: false });
    await nv.attachTo('gl1');
    toolbar.contrast?.attach(nv);
    viewer = nv;
    layouts.multiplanar();
    nv.isLegendVisible = false;
    nv.createExtensionContext().on('locationChange', (event) => {
      $('location').textContent = event.detail.string;
    });
    automation.registerViewer('main', createNiivueAdapter(nv, {
      tabs: {
        list: () => ['multiplanar', 'axial', 'coronal', 'sagittal', ...(lastResult ? ['results'] : [])].map((id) => ({
          id,
          label: id === 'multiplanar' ? '3-Plane' : id === 'results' ? 'Report' : `${id.charAt(0).toUpperCase()}${id.slice(1)}`,
          active: activeView === id,
        })),
        select: (id) => setViewMode(id),
      },
    }));
    return nv;
  })().catch((err) => {
    viewerReady = null;
    throw err;
  });
  return viewerReady;
}

function showVolumeInViewer({
  baseFile,
  overlayFile = null,
  overlayKind = null,
  continuousColormap = null,
  crosshairMm = null,
}) {
  const rev = ++viewRevision;
  const task = viewQueue.then(async () => {
    if (rev !== viewRevision || !baseFile) return false;
    const nv = await ensureViewer();
    if (!nv || rev !== viewRevision) return false;
    $('emptyState').hidden = true;

    const layers = [{ url: baseFile, name: baseFile.name }];
    if (overlayFile) {
      layers.push({
        url: overlayFile,
        name: overlayFile.name,
        opacity: overlayOpacity,
        isColorbarVisible: false,
        ...(continuousColormap ? { colormap: continuousColormap } : {}),
      });
    }

    const previousCrosshair = !crosshairMm && shownBase === baseFile ? nv.getCrosshairPos() : null;
    await nv.loadVolumes(layers);
    if (rev !== viewRevision) return false;

    if (overlayFile && !continuousColormap && nv.volumes.length > 1) {
      const cmap = overlayKind === 'ariaE' ? ariaEColormap() : cmbColormap();
      await applyLabelColormap(nv, 1, cmap);
    }

    const targetCrosshair = crosshairMm || previousCrosshair;
    if (targetCrosshair) {
      nv.setCrosshairPos(targetCrosshair);
    }
    if (activeView !== 'results') layouts[activeView]();
    nv.drawScene();
    const pos = nv.getCrosshairPos();
    const canvas = $('gl1');
    if (canvas) {
      canvas.dataset.volumeCount = String(nv.volumes.length);
      canvas.dataset.crosshairMm = Array.isArray(pos) || ArrayBuffer.isView(pos)
        ? Array.from(pos, (v) => Number(v).toFixed(1)).join(',')
        : '';
    }
    shownBase = baseFile;
    $('viewerNotice').hidden = true;
    return true;
  }).catch((err) => {
    if (rev === viewRevision) {
      const msg = err?.message || String(err);
      $('viewerNotice').textContent = `Visualization unavailable: ${msg}. Downloads remain available.`;
      $('viewerNotice').hidden = false;
      log.log(`Viewer display error: ${msg}`, 'error');
    }
    return false;
  });
  viewQueue = task.then(() => undefined, () => undefined);
  return task;
}

toolbar.addEventListener('nd-overlay-change', ({ detail }) => {
  overlayOpacity = detail.value;
  viewQueue = viewQueue
    .then(async () => {
      if (viewer?.volumes.length > 1) {
        await viewer.setVolume(1, { opacity: overlayOpacity });
      }
    })
    .catch((err) => log.log(err.message || String(err), 'error'));
});

function reportFilesToShell({ cancelPending = false } = {}) {
  const detail = { files: loadedEntries.map((e) => e.file) };
  if (cancelPending) detail.cancelPending = true;
  $('imageInput').dispatchEvent(new CustomEvent('nd-files', { bubbles: true, detail }));
}

function getAssignedEntry(role) {
  const idx = assignedRoles[role];
  return idx !== null && loadedEntries[idx] ? loadedEntries[idx] : null;
}

function getAssignedFile(role) {
  return getAssignedEntry(role)?.file || null;
}

function clearResults() {
  lastResult = null;
  outputEntries = {};
  resultsList.render({});
  $('resultsReport').hidden = true;
  $('resultsReport').replaceChildren();
  $('resultNotice').hidden = true;
  $('outputSection').open = false;
  const tab = $('resultsTab');
  if (tab) tab.disabled = true;
  if (activeView === 'results') setViewMode('multiplanar');
}

function rebuildExplicitRoleMap() {
  const next = {};
  loadedEntries.forEach((entry, idx) => {
    if (entry.explicitRole && entry.explicitRole !== 'unused') {
      next[entry.explicitRole] = idx;
    }
  });
  explicitRoleMap = next;
}

function refreshRoleUI() {
  assignedRoles = assignRoles(loadedEntries, explicitRoleMap);
  const container = $('fileRoles');
  container.hidden = loadedEntries.length === 0;
  $('clearFilesButton').hidden = loadedEntries.length === 0;
  $('clearFilesButton').disabled = busy;
  $('imageInput').disabled = busy;
  for (const el of $('exampleControl').querySelectorAll('select, button')) {
    el.disabled = busy;
  }

  const sameEntries = container.children.length === loadedEntries.length
    && loadedEntries.every((entry, idx) => container.children[idx]?._entry === entry);

  if (sameEntries) {
    // Update existing <select> controls in place so keyboard focus and DOM listeners stay intact
    loadedEntries.forEach((_entry, idx) => {
      const currentRole = Object.entries(assignedRoles).find(([, i]) => i === idx)?.[0] || '';
      const select = container.children[idx].querySelector('select');
      if (select) {
        select.value = currentRole;
        select.disabled = busy;
      }
    });
  } else {
    container.replaceChildren();
    loadedEntries.forEach((entry, idx) => {
      const currentRole = Object.entries(assignedRoles).find(([, i]) => i === idx)?.[0] || '';
      const select = createElement(
        'select',
        { 'aria-label': `Role for ${entry.name}` },
        [
          createElement('option', { value: '', text: 'Unused' }),
          ...ROLES.map(({ role, label }) => {
            const opt = createElement('option', { value: role, text: label });
            if (role === currentRole) opt.selected = true;
            return opt;
          }),
        ],
      );
      select.disabled = busy;
      select.addEventListener('change', () => {
        if (busy) return;
        importRevision++;
        const chosen = select.value;
        if (!chosen) {
          entry.explicitRole = 'unused';
        } else {
          // Enforce 1-to-1: clear any other entry currently explicitly bound to `chosen`
          loadedEntries.forEach((other, otherIdx) => {
            if (otherIdx !== idx && other.explicitRole === chosen) {
              other.explicitRole = null;
            }
          });
          entry.explicitRole = chosen;
        }
        rebuildExplicitRoleMap();
        clearResults();
        refreshRoleUI();
      });
      const row = createElement('div', { className: 'nd-field' }, [
        createElement('label', { text: entry.name }),
        select,
      ]);
      row._entry = entry;
      container.append(row);
    });
  }

  const orderNotice = describeRoleOrderNotice(loadedEntries, assignedRoles, explicitRoleMap);
  const roleWarningEl = $('roleWarning');
  if (roleWarningEl) {
    roleWarningEl.hidden = !orderNotice;
    if (orderNotice) {
      roleWarningEl.className = `nd-message ${orderNotice.level}`;
      roleWarningEl.textContent = orderNotice.message;
    }
  }

  $('modeHint').textContent = describeMode(assignedRoles);
  $('runButton').disabled = busy || !canRunAnalysis(assignedRoles);
}

async function importRawFiles(
  fileList,
  { replace = false, roleByName = null, explicitRoleList = null, signal, beforeCommit = null, rejectIfSuperseded = false } = {},
) {
  if (busy) throw new Error('Wait for or cancel the current ARIA analysis before changing scans.');
  const rev = ++importRevision;
  const files = Array.from(fileList || []);
  if (!files.length) return [];
  status('Reading input scans…');
  try {
    let incoming;
    if (explicitRoleList && explicitRoleList.length > 0) {
      // Preserve explicit per-slot role mapping by input slot (supports NIfTI, multi-file DICOM, and JSON sidecars).
      // Extra converted series beyond the first per slot are marked 'unused' so they never leak into other roles.
      const convertedPerSlot = await Promise.all(
        explicitRoleList.map(async ({ files: slotFiles, role }) => {
          const series = await readImageSeries(slotFiles, { signal, anonymizeSidecar: true });
          return series.map(({ image, sidecar }, seriesIdx) => ({
            file: image,
            name: image.name,
            sidecar,
            explicitRole: seriesIdx === 0 ? role : 'unused',
          }));
        }),
      );
      incoming = convertedPerSlot.flat();
    } else {
      const series = await readImageSeries(files, { signal, anonymizeSidecar: true });
      incoming = series.map(({ image, sidecar }) => ({
        file: image,
        name: image.name,
        sidecar,
        explicitRole: roleByName?.get(image.name) || null,
      }));
    }

    if (signal?.aborted) {
      const err = new Error('Scan import cancelled.');
      err.name = 'AbortError';
      throw err;
    }
    if (rev !== importRevision) {
      if (rejectIfSuperseded) {
        const err = new Error('Scan import was superseded by a newer workspace change.');
        err.name = 'AbortError';
        throw err;
      }
      return [];
    }
    beforeCommit?.();

    if (!incoming.length) {
      throw new Error('No readable NIfTI or DICOM MRI scans were found.');
    }

    const snapshot = incoming.map((entry) => ({
      file: entry.file,
      name: entry.name,
      sidecar: entry.sidecar,
      explicitRole: entry.explicitRole,
    }));

    if (replace) {
      loadedEntries = incoming;
    } else {
      loadedEntries = [...loadedEntries, ...incoming];
    }
    rebuildExplicitRoleMap();

    clearResults();
    refreshRoleUI();
    reportFilesToShell();

    const previewFile = getAssignedFile('flair') || getAssignedFile('hemo') || loadedEntries[0].file;
    await showVolumeInViewer({ baseFile: previewFile });
    if (signal?.aborted) {
      const err = new Error('Scan import cancelled.');
      err.name = 'AbortError';
      throw err;
    }
    if (rev !== importRevision) {
      if (rejectIfSuperseded) {
        const err = new Error('Scan import was superseded by a newer workspace change.');
        err.name = 'AbortError';
        throw err;
      }
      return [];
    }
    status(describeMode(assignedRoles));
    return snapshot;
  } catch (err) {
    if (err?.name === 'AbortError') {
      if (rejectIfSuperseded) throw err;
      return [];
    }
    log.log(err.message || String(err), 'error');
    status(err.message || 'Failed to read input scans.');
    throw err;
  }
}

const exampleSelector = createExampleSelector({
  examples,
  scope: $('inputSection'),
  onStatus: status,
  onLoad: async (example, { signal, fetchFiles, assertCurrent }) => {
    const fetched = await fetchFiles();
    assertCurrent();
    const explicitRoleList = fetched.map((file, idx) => ({
      files: [file],
      role: example.files[idx]?.role || null,
    }));
    await importRawFiles(fetched, { replace: true, explicitRoleList, signal, beforeCommit: assertCurrent });
    assertCurrent();
  },
});
$('exampleControl').append(exampleSelector);

$('imageInput').addEventListener('nd-replace', () => {
  if (busy) cancelActive();
  importRevision++;
  loadedEntries = [];
  explicitRoleMap = {};
  clearResults();
  refreshRoleUI();
});

$('imageInput').addEventListener('change', async (event) => {
  const files = event.target.files;
  if (!files?.length || busy) return;
  try {
    await importRawFiles(files, { replace: false });
  } catch {
    // Error already logged and surfaced in footer#status
  } finally {
    event.target.value = '';
  }
});

$('clearFilesButton').addEventListener('click', () => {
  if (busy) cancelActive();
  importRevision++;
  runRevision++;
  loadedEntries = [];
  explicitRoleMap = {};
  shownBase = null;
  clearResults();
  refreshRoleUI();
  reportFilesToShell({ cancelPending: true });
  $('emptyState').hidden = false;
  $('viewerNotice').hidden = true;
  status('Drag and drop files');
});

function readParamsFromUI() {
  return {
    referenceLabel: $('referenceLabel').value || 'leqembi',
    cmbFolds: Number($('cmbFolds').value) || 1,
    cmbThreshold: Number($('cmbThreshold').value) || 0.5,
    ariaEZThreshold: Number($('ariaEZThreshold').value) || 2.5,
    useFlamesWmh: $('useFlamesWmh').checked,
    computeMniLocation: $('computeMniLocation').checked,
    backend: $('backend').value || 'auto',
  };
}

function buildDownloadItems(result) {
  const stem = result.report.caseId;
  const enc = new TextEncoder();
  const items = [
    {
      id: 'report-json',
      label: 'ARIA report (JSON)',
      filename: `${stem}_aria_report.json`,
      bytes: enc.encode(JSON.stringify(result.report, null, 2)),
      mime: 'application/json',
    },
    {
      id: 'report-md',
      label: 'ARIA report (Markdown)',
      filename: `${stem}_aria_report.md`,
      bytes: enc.encode(result.markdown),
      mime: 'text/markdown',
    },
    {
      id: 'findings-tsv',
      label: 'Findings table (TSV)',
      filename: `${stem}_aria_findings.tsv`,
      bytes: enc.encode(result.findingsTsv),
      mime: 'text/tab-separated-values',
    },
    {
      id: 'summary-tsv',
      label: 'Summary table (TSV)',
      filename: `${stem}_aria_summary.tsv`,
      bytes: enc.encode(result.summaryTsv),
      mime: 'text/tab-separated-values',
    },
  ];
  const v = result.volumes || {};
  if (v.ariaEMaskBytes) {
    items.push({
      id: 'aria-e-mask',
      label: 'ARIA-E candidate mask (NIfTI)',
      filename: `${stem}_aria_e_sites.nii.gz`,
      bytes: v.ariaEMaskBytes,
      mime: 'application/gzip',
      overlay: { baseRole: 'flair', kind: 'ariaE' },
    });
  }
  if (v.flairChangeMapBytes) {
    items.push({
      id: 'flair-change',
      label: 'FLAIR change Z-map (NIfTI)',
      filename: `${stem}_flair_change_zmap.nii.gz`,
      bytes: v.flairChangeMapBytes,
      mime: 'application/gzip',
      overlay: { baseRole: 'flair', kind: 'continuous', continuousColormap: 'warm' },
    });
  }
  if (v.cmbLabelMaskBytes) {
    items.push({
      id: 'cmb-mask',
      label: 'Microhemorrhage labels (NIfTI)',
      filename: `${stem}_microhemorrhages.nii.gz`,
      bytes: v.cmbLabelMaskBytes,
      mime: 'application/gzip',
      overlay: { baseRole: 'hemo', kind: 'ariaCmb' },
    });
  }
  if (v.cmbProbMapBytes) {
    items.push({
      id: 'cmb-prob',
      label: 'SHIVA-CMB probability map (NIfTI)',
      filename: `${stem}_shiva_cmb_prob.nii.gz`,
      bytes: v.cmbProbMapBytes,
      mime: 'application/gzip',
      overlay: { baseRole: 'hemo', kind: 'continuous', continuousColormap: 'hot' },
    });
  }
  if (v.siderosisMaskBytes) {
    items.push({
      id: 'siderosis-mask',
      label: 'Superficial siderosis candidates (NIfTI)',
      filename: `${stem}_siderosis_candidates.nii.gz`,
      bytes: v.siderosisMaskBytes,
      mime: 'application/gzip',
      overlay: { baseRole: 'hemo', kind: 'ariaCmb' },
    });
  }
  return items;
}

function jumpToFinding(kind, finding) {
  const baseRole = kind === 'flair' ? 'flair' : 'hemo';
  const baseFile = resolveResultBaseFile(baseRole);
  if (!baseFile || !lastResult) return;
  let overlayEntry = null;
  if (kind === 'flair') overlayEntry = outputEntries['aria-e-mask'] || null;
  else if (kind === 'hemo') overlayEntry = outputEntries['cmb-mask'] || null;
  else if (kind === 'siderosis') overlayEntry = outputEntries['siderosis-mask'] || null;

  setViewMode('multiplanar');
  void showVolumeInViewer({
    baseFile,
    overlayFile: overlayEntry?.file || null,
    overlayKind: overlayEntry?.overlay?.kind || null,
    crosshairMm: finding.centroidMm,
  }).then((ok) => {
    if (ok) {
      status(`Focused ${finding.id} at RAS ${finding.centroidMm.map((n) => n.toFixed(1)).join(', ')} mm`);
    } else {
      status(`Could not focus ${finding.id} in viewer.`);
    }
  });
}

function applyReviewUpdate(delta) {
  if (!lastResult) return;
  const nextReport = structuredClone(lastResult.report);
  if (delta.flairComparable !== undefined) nextReport.review.flairComparable = delta.flairComparable;
  if (delta.hemoComparable !== undefined) nextReport.review.hemoComparable = delta.hemoComparable;
  if (delta.flairReviewedZero !== undefined) nextReport.review.flairReviewedZero = delta.flairReviewedZero;
  if (delta.siderosisReviewedZero !== undefined) nextReport.review.siderosisReviewedZero = delta.siderosisReviewedZero;
  if (delta.referenceLabel !== undefined) nextReport.review.referenceLabel = delta.referenceLabel;
  if (delta.findingUpdate) {
    const { list, index, patch } = delta.findingUpdate;
    if (nextReport.findings?.[list]?.[index]) {
      Object.assign(nextReport.findings[list][index], patch);
    }
  }
  if (delta.addManualSiderosis) {
    const list = nextReport.findings.ariaHSiderosis;
    const nextNum = list.length + 1;
    list.push({
      id: `S${nextNum}`,
      numericId: nextNum,
      type: 'aria-h-siderosis',
      source: 'manual-review',
      reviewStatus: 'confirmed',
      longitudinalStatus: 'undetermined',
      confidenceNote: 'Reviewer-recorded focal superficial siderosis area',
      voxels: 0,
      volumeMl: 0,
      maxDiameter3dMm: 0,
      axialLongMm: 0,
      elongation: null,
      centroidIjk: [0, 0, 0],
      centroidMm: [0, 0, 0],
      location: null,
    });
    nextReport.review.siderosisReviewedZero = false;
  }
  if (delta.bgtsUpdate) {
    const { regionId, feature, value } = delta.bgtsUpdate;
    if (!nextReport.review.bgtsRatings[regionId]) {
      nextReport.review.bgtsRatings[regionId] = {
        parenchymalHyperintensity: null,
        sulcalHyperintensity: null,
        gyralSwelling: null,
      };
    }
    nextReport.review.bgtsRatings[regionId][feature] = value;
  }

  const recomputed = recomputeReviewedReport(nextReport);
  lastResult = {
    ...lastResult,
    ...recomputed,
  };
  renderOutputsAndReport();
  status(statusSummary(lastResult.report));
}

function renderOutputsAndReport() {
  if (!lastResult) return;
  const items = buildDownloadItems(lastResult);
  outputEntries = {};
  for (const item of items) {
    outputEntries[item.id] = {
      description: item.label,
      file: new File([item.bytes], item.filename, { type: item.mime }),
      bytes: item.bytes,
      overlay: item.overlay || null,
      viewable: Boolean(item.overlay),
    };
  }
  resultsList.render(outputEntries);
  $('resultNotice').textContent = statusSummary(lastResult.report);
  $('resultNotice').hidden = false;
  $('outputSection').open = true;

  const tab = $('resultsTab');
  if (tab) tab.disabled = false;

  renderAriaReportView($('resultsReport'), lastResult.report, {
    onJump: jumpToFinding,
    onReviewChange: applyReviewUpdate,
  });
}

$('referenceLabel').addEventListener('change', () => {
  if (lastResult) applyReviewUpdate({ referenceLabel: $('referenceLabel').value });
});

async function executeRun({ paramsOverride = null, signal: externalSignal = null, explicitFiles = null } = {}) {
  if (busy) throw new Error('An ARIA analysis is already running.');

  const inputSnapshot = explicitFiles || {
    flair: getAssignedFile('flair'),
    'baseline-flair': getAssignedFile('baseline-flair'),
    hemo: getAssignedFile('hemo'),
    'baseline-hemo': getAssignedFile('baseline-hemo'),
    sidecars: {
      flair: getAssignedEntry('flair')?.sidecar || null,
      baselineFlair: getAssignedEntry('baseline-flair')?.sidecar || null,
      hemo: getAssignedEntry('hemo')?.sidecar || null,
      baselineHemo: getAssignedEntry('baseline-hemo')?.sidecar || null,
    },
  };

  if (!inputSnapshot.flair && !inputSnapshot.hemo) {
    throw new Error('Load at least one follow-up FLAIR or T2*-GRE/SWI scan first.');
  }

  const myRunRev = ++runRevision;
  busy = true;
  refreshRoleUI();

  const controller = new AbortController();
  activeAbort = controller;
  const onExternalAbort = () => controller.abort();
  if (externalSignal?.aborted) controller.abort();
  externalSignal?.addEventListener('abort', onExternalAbort, { once: true });

  const params = paramsOverride ? { ...readParamsFromUI(), ...paramsOverride } : readParamsFromUI();
  const pipelineFiles = {
    flair: inputSnapshot.flair || null,
    baselineFlair: inputSnapshot['baseline-flair'] || null,
    hemo: inputSnapshot.hemo || null,
    baselineHemo: inputSnapshot['baseline-hemo'] || null,
    sidecars: inputSnapshot.sidecars || {},
  };

  const extraWarnings = [];
  if (!explicitFiles) {
    const orderNotice = describeRoleOrderNotice(loadedEntries, assignedRoles, explicitRoleMap);
    if (orderNotice?.level === 'info' && orderNotice.message) {
      extraWarnings.push(orderNotice.message);
    }
  }

  progress.begin('Starting ARIA analysis…');

  try {
    const result = await runAriaPipeline({
      files: pipelineFiles,
      params,
      extraWarnings,
      signal: controller.signal,
      onProgress: (value, message) => progress.setProgress(value, message),
      onLog: (msg) => log.log(msg),
    });

    if (controller.signal.aborted || myRunRev !== runRevision) {
      const err = new Error('Analysis cancelled.');
      err.name = 'AbortError';
      throw err;
    }

    const candidateResult = {
      ...result,
      inputFiles: {
        flair: pipelineFiles.flair,
        'baseline-flair': pipelineFiles.baselineFlair,
        hemo: pipelineFiles.hemo,
        'baseline-hemo': pipelineFiles.baselineHemo,
      },
    };

    const previewItems = buildDownloadItems(candidateResult);
    const defaultItem = previewItems.find((i) => i.id === 'aria-e-mask')
      || previewItems.find((i) => i.id === 'cmb-mask')
      || null;
    if (defaultItem?.overlay) {
      const baseFile = candidateResult.inputFiles[defaultItem.overlay.baseRole];
      if (baseFile) {
        const overlayFile = new File([defaultItem.bytes], defaultItem.filename, { type: defaultItem.mime });
        await showVolumeInViewer({
          baseFile,
          overlayFile,
          overlayKind: defaultItem.overlay.kind,
        });
      }
    }

    if (controller.signal.aborted || myRunRev !== runRevision) {
      const err = new Error('Analysis cancelled.');
      err.name = 'AbortError';
      throw err;
    }

    lastResult = candidateResult;
    renderOutputsAndReport();
    setViewMode('results');
    const summaryText = statusSummary(result.report);
    progress.end(summaryText);
    return lastResult;
  } catch (err) {
    if (err?.name === 'AbortError') {
      progress.reset('Analysis cancelled');
      log.log('Analysis cancelled by user.');
      throw err;
    }
    const msg = err?.message || String(err);
    progress.reset(`Error: ${msg}`);
    log.log(msg, 'error');
    log.open?.();
    throw err;
  } finally {
    externalSignal?.removeEventListener('abort', onExternalAbort);
    if (activeAbort === controller) activeAbort = null;
    busy = false;
    refreshRoleUI();
  }
}

$('runButton').addEventListener('click', () => {
  void executeRun().catch(() => {});
});

// Register WebMCP / browser automation contract matching automation.json.
// Enforces strict input isolation: only scans explicitly provided in `inputs` are analyzed.
automation = registerAppAutomation({
  app: APP.id,
  convertDicom: runDcm2niix,
  operations: {
    analyze: async ({ inputs = {}, inputDetails = {}, parameters = {}, signal }) => {
      signal?.throwIfAborted();
      const roleOrder = ['flair', 'baseline-flair', 'hemo', 'baseline-hemo'];
      const explicitRoleList = [];
      for (const role of roleOrder) {
        const list = inputs[role];
        if (Array.isArray(list) && list.length > 0) {
          const sidecars = Array.isArray(inputDetails[role]?.sidecars) ? inputDetails[role].sidecars : [];
          explicitRoleList.push({ files: [...list, ...sidecars], role });
        }
      }
      const hasFollowup = explicitRoleList.some((item) => item.role === 'flair' || item.role === 'hemo');
      if (!hasFollowup) {
        throw new Error('Provide at least one follow-up scan in inputs.flair or inputs.hemo.');
      }

      exampleSelector?.cancel?.();
      const committed = await importRawFiles(
        explicitRoleList.flatMap((item) => item.files),
        { replace: true, explicitRoleList, signal, rejectIfSuperseded: true },
      );
      signal?.throwIfAborted();

      // Build the run snapshot strictly from this request's converted entries (never reading mutable workspace globals)
      const byRole = new Map();
      for (const entry of committed) {
        if (entry.explicitRole && entry.explicitRole !== 'unused' && !byRole.has(entry.explicitRole)) {
          byRole.set(entry.explicitRole, entry);
        }
      }
      const explicitFiles = {
        flair: byRole.get('flair')?.file || null,
        'baseline-flair': byRole.get('baseline-flair')?.file || null,
        hemo: byRole.get('hemo')?.file || null,
        'baseline-hemo': byRole.get('baseline-hemo')?.file || null,
        sidecars: {
          flair: byRole.get('flair')?.sidecar || null,
          baselineFlair: byRole.get('baseline-flair')?.sidecar || null,
          hemo: byRole.get('hemo')?.sidecar || null,
          baselineHemo: byRole.get('baseline-hemo')?.sidecar || null,
        },
      };

      const result = await runAbortable(
        signal,
        () => executeRun({ paramsOverride: parameters, signal, explicitFiles }),
        cancelActive,
      );

      const stem = result.report.caseId;
      const enc = new TextEncoder();
      const artifacts = [
        { role: 'reportJson', file: new File([enc.encode(JSON.stringify(result.report, null, 2))], `${stem}_aria_report.json`, { type: 'application/json' }) },
        { role: 'reportMarkdown', file: new File([enc.encode(result.markdown)], `${stem}_aria_report.md`, { type: 'text/markdown' }) },
        { role: 'findingsTsv', file: new File([enc.encode(result.findingsTsv)], `${stem}_aria_findings.tsv`, { type: 'text/tab-separated-values' }) },
        { role: 'summaryTsv', file: new File([enc.encode(result.summaryTsv)], `${stem}_aria_summary.tsv`, { type: 'text/tab-separated-values' }) },
      ];
      if (result.volumes.ariaEMaskBytes) {
        artifacts.push({ role: 'ariaEMask', file: new File([result.volumes.ariaEMaskBytes], `${stem}_aria_e_sites.nii.gz`, { type: 'application/gzip' }) });
      }
      if (result.volumes.flairChangeMapBytes) {
        artifacts.push({ role: 'flairChangeMap', file: new File([result.volumes.flairChangeMapBytes], `${stem}_flair_change_zmap.nii.gz`, { type: 'application/gzip' }) });
      }
      if (result.volumes.cmbLabelMaskBytes) {
        artifacts.push({ role: 'cmbLabelMask', file: new File([result.volumes.cmbLabelMaskBytes], `${stem}_microhemorrhages.nii.gz`, { type: 'application/gzip' }) });
      }
      if (result.volumes.cmbProbMapBytes) {
        artifacts.push({ role: 'cmbProbMap', file: new File([result.volumes.cmbProbMapBytes], `${stem}_shiva_cmb_prob.nii.gz`, { type: 'application/gzip' }) });
      }
      if (result.volumes.siderosisMaskBytes) {
        artifacts.push({ role: 'siderosisMask', file: new File([result.volumes.siderosisMaskBytes], `${stem}_siderosis_candidates.nii.gz`, { type: 'application/gzip' }) });
      }
      return {
        artifacts,
        measurements: { grades: result.report.grades, bgts: result.report.bgts },
        summary: statusSummary(result.report),
      };
    },
  },
});

window.addEventListener('pagehide', () => {
  exampleSelector?.destroy?.();
  cancelActive();
});

export default Object.freeze({ workspace, toolbar, log, info });
