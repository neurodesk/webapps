// Canonical Neurodesk shell; the app owns conversion review and BIDS curation.
import '@neurodesk/webapp-components/styles/imaging-workspace.css';
import { mountImagingWorkspace } from '@neurodesk/webapp-components/core/mount-imaging-workspace';
import {
  bindFileDrop,
  bindInfoTooltips,
  createConsole,
  createExampleSelector,
  createInfoDialog,
  createResultList,
  createViewerToolbar,
  ProgressManager,
} from '@neurodesk/webapp-components/ui';
import { downloadFile } from '@neurodesk/webapp-components/file-io';
import { registerAppAutomation } from '@neurodesk/webapp-components/automation';
import { extractDcm2niixWarnings, runDcm2niix } from '@neurodesk/runtime-support/dcm2niix-client';
import { SCAN_TYPES, exportReadiness, seriesFromOutputs, validateDataset } from './bids.js';
import { exportBids } from './export.js';
import { examinationFiles, expandInputs } from './input.js';
import { decodeNiftiPreview, renderOrthogonalMosaic } from './preview.js';
import { createSeriesReview } from './review.js';
import { APP } from './config.js';
import examples from '../examples.json';

const $ = (id) => document.getElementById(id);
mountImagingWorkspace({
  controls: '#controls',
  viewer: '#viewer',
  status: '#status',
  title: 'dcm2niix',
  controlsContract: { about: '#aboutBtn', privacy: '#privacyBtn' },
});
const toolbar = createViewerToolbar({
  views: [{ id: 'series', label: 'Series review', active: true }],
  window: false,
  overlay: false,
  colormap: false,
  download: false,
  screenshot: false,
});
$('viewer').prepend(toolbar);
const log = createConsole({ id: 'technicalLog', resizable: true });
$('viewer').append(log);
const progress = new ProgressManager();
const info = createInfoDialog();
$('aboutBtn').onclick = () => info.open('About dcm2niix', $('aboutContent'));
$('privacyBtn').onclick = () => info.open('Privacy', $('privacyContent'));
const results = createResultList({
  element: $('resultList'),
  onView: () => { $('seriesReport').hidden = false; },
  onDownload: (_stage, result) => downloadFile(result.file),
});
const review = createSeriesReview({
  rows: $('seriesRows'),
  editor: $('seriesEditor'),
  onChange: () => {
    automation.reset();
    invalidate();
  },
  onSelect: (item) => {
    void showSeriesPreview(item);
  },
});
bindInfoTooltips(document);
let series = [];
let sourceFiles = [];
let active = null;
let generation = 0;
let previewToken = 0;
let activePreviewVolume = null;
let activePreviewItem = null;
let previewLoading = false;
let previewCache = null; // { item, volume } — single-entry cache for active series only

function clearPreviewCanvas() {
  const canvas = $('previewCanvas');
  const ctx = canvas.getContext?.('2d');
  if (ctx) ctx.clearRect(0, 0, canvas.width, canvas.height);
}

function drawPreviewMosaic(mosaic) {
  const canvas = $('previewCanvas');
  const ctx = canvas.getContext?.('2d');
  if (!ctx || !mosaic) return;
  const box = canvas.parentElement;
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const cssW = Math.max(box?.clientWidth || 720, 1);
  const cssH = Math.max(box?.clientHeight || 220, 220);
  canvas.width = Math.round(cssW * dpr);
  canvas.height = Math.round(cssH * dpr);
  ctx.fillStyle = '#000';
  ctx.fillRect(0, 0, canvas.width, canvas.height);

  const offscreen = document.createElement('canvas');
  offscreen.width = mosaic.width;
  offscreen.height = mosaic.height;
  const offCtx = offscreen.getContext('2d');
  if (!offCtx) return;
  offCtx.putImageData(new ImageData(mosaic.rgba, mosaic.width, mosaic.height), 0, 0);

  const pad = Math.round(8 * dpr);
  const availW = Math.max(1, canvas.width - pad * 2);
  const availH = Math.max(1, canvas.height - pad * 2);
  const scale = Math.min(availW / mosaic.width, availH / mosaic.height);
  const drawW = Math.max(1, Math.round(mosaic.width * scale));
  const drawH = Math.max(1, Math.round(mosaic.height * scale));
  const dx = Math.round((canvas.width - drawW) / 2);
  const dy = Math.round((canvas.height - drawH) / 2);
  ctx.imageSmoothingEnabled = true;
  ctx.drawImage(offscreen, dx, dy, drawW, drawH);

  const panelW = drawW / mosaic.planes.length;
  ctx.font = `${Math.round(11 * dpr)}px sans-serif`;
  ctx.fillStyle = 'rgba(255, 255, 255, 0.78)';
  ctx.shadowColor = 'rgba(0, 0, 0, 0.75)';
  ctx.shadowBlur = Math.round(2 * dpr);
  for (let i = 0; i < mosaic.planes.length; i += 1) {
    const panelLeft = dx + Math.round(i * panelW);
    const panelRight = dx + Math.round((i + 1) * panelW);
    ctx.textAlign = 'left';
    ctx.textBaseline = 'top';
    ctx.fillText(mosaic.planes[i], panelLeft + Math.round(8 * dpr), dy + Math.round(6 * dpr));
    const marker = mosaic.markers?.[i];
    if (marker) {
      const midY = dy + Math.round(drawH / 2);
      ctx.textBaseline = 'middle';
      ctx.textAlign = 'left';
      ctx.fillText(marker.left, panelLeft + Math.round(6 * dpr), midY);
      ctx.textAlign = 'right';
      ctx.fillText(marker.right, panelRight - Math.round(6 * dpr), midY);
    }
  }
  ctx.textAlign = 'left';
  ctx.shadowColor = 'transparent';
  ctx.shadowBlur = 0;
}

function renderActiveSlice(sliceIndex) {
  if (!activePreviewVolume || !activePreviewItem) return;
  const nz = activePreviewVolume.dims[2];
  const z = Math.max(0, Math.min(nz - 1, sliceIndex));
  const mosaic = renderOrthogonalMosaic(activePreviewVolume, { axialSlice: z });
  drawPreviewMosaic(mosaic);
  $('previewSlice').value = String(z);
  $('previewSliceLabel').textContent = `${z + 1} / ${nz}`;
}

function hidePreview() {
  previewToken += 1;
  activePreviewVolume = null;
  activePreviewItem = null;
  previewLoading = false;
  previewCache = null;
  clearPreviewCanvas();
  $('seriesPreview').hidden = true;
  $('previewSliceControls').hidden = true;
  $('previewSliceLabel').textContent = '';
  $('previewCaption').textContent = '';
}

async function showSeriesPreview(item) {
  if (!item?.image) {
    hidePreview();
    return;
  }
  if (
    activePreviewItem === item
    && !$('seriesPreview').hidden
    && (activePreviewVolume || previewLoading)
  ) {
    return;
  }
  const token = ++previewToken;
  activePreviewItem = item;
  activePreviewVolume = null;
  previewLoading = true;
  if (previewCache?.item !== item) previewCache = null;
  clearPreviewCanvas();
  $('previewSliceControls').hidden = true;
  $('previewSliceLabel').textContent = '';
  $('seriesPreview').hidden = false;
  $('previewCaption').textContent = `Loading preview · ${item.description}…`;
  try {
    let volume = previewCache?.item === item ? previewCache.volume : null;
    if (!volume) {
      const buffer = await item.image.arrayBuffer();
      if (token !== previewToken) return;
      volume = decodeNiftiPreview(buffer);
      previewCache = { item, volume };
    }
    if (token !== previewToken) return;
    activePreviewVolume = volume;
    previewLoading = false;
    const [nx, ny, nz] = volume.dims;
    const vols = volume.frames > 1 ? ` × ${volume.frames}` : '';
    $('previewCaption').textContent = `Preview · ${item.description} · ${nx}×${ny}×${nz}${vols}`;
    $('previewSliceAxis').textContent = volume.orientationKnown ? 'Axial slice' : 'Slice K';
    const mid = Math.floor(nz / 2);
    $('previewSlice').max = String(Math.max(0, nz - 1));
    $('previewSliceControls').hidden = nz < 2;
    renderActiveSlice(mid);
  } catch {
    if (token !== previewToken) return;
    hidePreview();
  }
}

$('previewSlice').addEventListener('input', () => {
  renderActiveSlice(Number($('previewSlice').value));
});

if (typeof ResizeObserver === 'function') {
  new ResizeObserver(() => {
    if (activePreviewVolume && !$('seriesPreview').hidden) {
      renderActiveSlice(Number($('previewSlice').value));
    }
  }).observe($('previewCanvas').parentElement);
}

function status(message, error = false) {
  progress.setText(message);
  $('statusText').classList.toggle('error', error);
  log.log(message, error ? 'error' : 'info');
}

function syncExportState() {
  const readiness = exportReadiness(series, options());
  $('runButton').disabled = Boolean(active) || review.hasPendingEdits() || !readiness.ready;
  const hint = !active && series.length > 0 && !readiness.ready ? readiness.hint : '';
  $('exportHint').textContent = hint;
  $('exportHint').hidden = !hint;
}

function invalidate() {
  results.render();
  $('outputSection').open = false;
  syncExportState();
}

function busy(value) {
  $('imageInput').disabled = value;
  $('retryButton').disabled = value;
  $('clearButton').disabled = value || !sourceFiles.length;
  $('seriesReport').inert = value;
  review.setLocked(value);
  exampleControl.setDisabled(value);
  for (const input of document.querySelectorAll('#taskSection input, #taskSection select, #seriesReport input, #seriesReport select, #seriesReport textarea, #seriesReport button')) {
    input.disabled = value;
  }
  syncExportState();
}

async function job(message, signal, run) {
  if (active) throw new Error('Wait for the current operation or cancel it.');
  signal?.throwIfAborted();
  const controller = new AbortController();
  const abort = () => controller.abort(signal.reason);
  signal?.addEventListener('abort', abort, { once: true });
  active = controller;
  busy(true);
  progress.begin(message);
  status(message);
  try {
    const value = await run(controller.signal);
    controller.signal.throwIfAborted();
    return value;
  } catch (error) {
    const cancelled = controller.signal.aborted || error.name === 'AbortError';
    const message = cancelled ? 'Operation cancelled' : error.message;
    progress.end(message, { success: false });
    status(message, !cancelled);
    throw error;
  } finally {
    signal?.removeEventListener('abort', abort);
    active = null;
    progress.stopTimer();
    progress.setCancellable(false);
    busy(false);
  }
}

async function loadFiles(inputs, signal) {
  if (active) throw new Error('Wait for the current operation or cancel it.');
  const current = ++generation;
  sourceFiles = Array.from(inputs);
  series = [];
  invalidate();
  review.render([]);
  $('fileInfo').hidden = true;
  $('seriesReport').hidden = true;
  $('emptyState').hidden = false;
  $('retryButton').hidden = true;
  try {
    await job('Reading DICOM examination…', signal, async (signal) => {
      const expanded = await expandInputs(sourceFiles, { signal });
      const examination = await examinationFiles(expanded, { signal });
      progress.setIndeterminate('Converting MRI series with dcm2niix…');
      // Preserve all outputs, including bval/bvec, and retain metadata in memory
      // until the user explicitly chooses their download privacy policy.
      const dcm2niixLog = [];
      const outputs = await runDcm2niix(examination.files, {
        signal,
        niftiOnly: false,
        args: ["-ba", "n"],
        timeoutMs: 10 * 60 * 1000,
        onLog: (line) => {
          dcm2niixLog.push(line);
          if (line.trim()) log.log(line, /warning|interslice|not equidistant|missing/i.test(line) ? 'warning' : 'info');
        },
      });
      const converterWarnings = extractDcm2niixWarnings(dcm2niixLog);
      const unreadableWarning = examination.unreadableCount
        ? `${examination.unreadableCount} of ${examination.totalFiles} file${examination.totalFiles === 1 ? '' : 's'} could not be read (${examination.files.length} converted)`
        : '';
      const warnings = unreadableWarning ? [...converterWarnings, unreadableWarning] : converterWarnings;
      const converted = await seriesFromOutputs(outputs, { signal, warnings });
      signal.throwIfAborted();
      if (current !== generation) throw new DOMException('Input replaced', 'AbortError');
      series = converted;
      review.render(series);
      $('emptyState').hidden = true;
      $('seriesReport').hidden = false;
      $('fileInfo').hidden = false;
      const skippedSummary = examination.skipped ? ` · ${examination.skipped} skipped` : '';
      $('fileInfo').textContent = `${examination.files.length} DICOM files · ${series.length} acquisitions${skippedSummary}`;
      const seriesWarnings = series.flatMap((item) => item.warnings || []);
      const allWarnings = [...new Set([...warnings, ...seriesWarnings])];
      const spacingWarn = allWarnings.some((line) => /equidistant|interslice|missing|not large enough/i.test(line));
      $('location').textContent = allWarnings.length
        ? `${series.length} converted acquisitions · warning: ${spacingWarn ? 'missing or unequal slices' : unreadableWarning || 'check technical log'}`
        : `${series.length} converted acquisitions · review before export`;
      if (examination.skippedDetails?.length) {
        for (const { path, reason } of examination.skippedDetails) log.log(`Skipped ${path}: ${reason}`, 'warning');
      } else if (examination.skipped) {
        log.log(`${examination.skipped} ancillary files skipped.`);
      }
      if (allWarnings.length) {
        const message = spacingWarn && unreadableWarning
          ? `Conversion complete · warning: ${unreadableWarning}; missing or unequal slices`
          : spacingWarn
            ? 'Conversion complete · warning: missing or unequal slices — review series before export'
            : unreadableWarning
              ? `Conversion complete · warning: ${unreadableWarning}`
              : `Conversion complete · ${allWarnings.length} warning${allWarnings.length === 1 ? '' : 's'} — review log and series`;
        progress.end(message);
        log.log(message, 'warning');
      } else {
        progress.end('Conversion complete · confirm included series');
      }
    });
  } catch (error) {
    $('retryButton').hidden = false;
    throw error;
  }
}

function options() {
  return {
    name: $('datasetName').value,
    subject: $('subject').value.trim(),
    session: $('session').value.trim(),
    privacy: $('privacy').value,
  };
}

async function exportDataset(signal) {
  if (review.hasPendingEdits()) throw new Error('Wait for gradient files to finish loading.');
  const settings = options();
  const errors = validateDataset(series, settings);
  if (errors.length) {
    review.revealErrors(errors);
    const ids = { name: 'datasetName', subject: 'subject', session: 'session', privacy: 'privacy' };
    const global = errors.find((error) => !error.id && ids[error.field]);
    if (global) {
      const field = $(ids[global.field]);
      field.setCustomValidity(global.message);
      field.reportValidity();
      field.focus();
    }
    status(errors[0].message, true);
    throw Object.assign(new Error(errors[0].message), { errors });
  }
  return job('Preparing BIDS dataset…', signal, async (signal) => {
    const dataset = await exportBids(series, settings, {
      signal,
      onProgress: (fraction) => progress.setProgress(fraction, 'Preparing BIDS files…'),
    });
    signal.throwIfAborted();
    const file = new File([dataset.bytes], `sub-${settings.subject}_ses-${settings.session}_bids.zip`, { type: 'application/zip' });
    results.render({ bids: { description: 'Reviewed BIDS dataset', file } });
    $('outputSection').open = true;
    progress.end('BIDS dataset ready');
    return {
      file,
      artifacts: [{ role: 'bids', file }],
      provenance: { method: 'dcm2niix-bids', acquisitions: dataset.count, identifyingMetadata: settings.privacy },
    };
  });
}

const exampleControl = createExampleSelector({
  examples,
  onStatus: status,
  onLoad: async (_example, { fetchFiles, assertCurrent, signal }) => {
    automation.reset();
    const files = await fetchFiles();
    assertCurrent();
    await loadFiles(files, signal);
    assertCurrent();
  },
});
$('exampleControl').append(exampleControl);

async function importFiles(files) {
  automation.reset();
  exampleControl.cancel();
  try {
    await loadFiles(await files);
  } catch (error) {
    if (error.name !== 'AbortError') status(error.message, true);
  }
}
$('imageInput').addEventListener('change', (event) => {
  const files = Array.from(event.target.files);
  event.target.value = '';
  if (files.length) void importFiles(Promise.resolve(files));
});
bindFileDrop($('dropZone'), importFiles);
$('cancelButton').onclick = () => {
  exampleControl.cancel();
  active?.abort();
};
$('retryButton').onclick = () => void importFiles(Promise.resolve(sourceFiles));
$('runButton').onclick = async () => {
  try {
    const result = await exportDataset();
    downloadFile(result.file);
  } catch (error) {
    if (!error.errors && error.name !== 'AbortError') status(error.message, true);
  }
};
for (const input of document.querySelectorAll('#taskSection input, #taskSection select')) {
  const updated = () => {
    automation.reset();
    input.setCustomValidity('');
    invalidate();
  };
  input.addEventListener('input', updated);
  if (input.tagName === 'SELECT') input.addEventListener('change', updated);
}
function clear() {
  automation.reset();
  exampleControl.reset();
  generation++;
  active?.abort();
  sourceFiles = [];
  series = [];
  $('imageInput').value = '';
  $('subject').value = '';
  $('session').value = '';
  $('datasetName').value = 'MRI examination';
  $('privacy').value = '';
  $('retryButton').hidden = true;
  $('fileInfo').hidden = true;
  $('fileInfo').textContent = '';
  $('location').textContent = '';
  $('seriesReport').hidden = true;
  $('emptyState').hidden = false;
  hidePreview();
  review.render([]);
  invalidate();
  log.clear();
  progress.reset('Drag and drop files');
  $('clearButton').disabled = true;
}
$('clearButton').onclick = clear;

// Batch callers make the same explicit assignments as the review table. No
// automatic contrast decision is silently accepted by the automation contract.
const automation = registerAppAutomation({
  app: APP.id,
  operations: {
    'convert-bids': async ({ inputs, parameters, signal }) => {
      const assignmentError = 'Supply one explicit assignment per converted acquisition.';
      let assignments;
      try {
        assignments = JSON.parse(parameters.assignments);
      } catch {
        throw new Error(assignmentError);
      }
      if (!Array.isArray(assignments) || assignments.some(item =>
        !item || Array.isArray(item) || typeof item !== 'object' || !SCAN_TYPES.includes(item.type))) {
        throw new Error(assignmentError);
      }
      exampleControl.reset();
      await loadFiles(inputs.dicom, signal);
      if (assignments.length !== series.length) {
        throw new Error(assignmentError);
      }
      assignments.forEach((assignment, index) => {
        const item = series[index];
        for (const key of ['type', 'acquisition', 'direction', 'targets', 'bval', 'bvec']) {
          if (assignment[key] !== undefined) item[key] = assignment[key];
        }
        if (assignment.metadata) Object.assign(item.metadata, assignment.metadata);
        item.reviewed = true;
      });
      $('datasetName').value = parameters.name || 'MRI examination';
      $('subject').value = parameters.subject;
      $('session').value = parameters.session;
      $('privacy').value = parameters.privacy;
      review.render(series);
      return exportDataset(signal);
    },
  },
});
window.addEventListener('pagehide', () => {
  exampleControl.destroy();
  clear();
});
