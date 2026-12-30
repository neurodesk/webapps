import '@neurodesk/webapp-components/styles/imaging-workspace.css';
import { mountImagingWorkspace } from '@neurodesk/webapp-components/core/mount-imaging-workspace';
import {
  DicompareReportRenderer,
  ProgressManager,
  bindFileDrop,
  bindInfoTooltips,
  createConsole,
  createExampleSelector,
  createInfoDialog,
  createResultList,
  createViewerToolbar,
} from '@neurodesk/webapp-components/ui';
import { downloadBlob, downloadFile } from '@neurodesk/webapp-components/file-io/download';
import { registerAppAutomation } from '@neurodesk/webapp-components/automation';
import { handoffTargets, sendHandoff } from '@neurodesk/webapp-components/handoff';
import { getSharedLocalMounts, saveFilesToDirectory } from '@neurodesk/webapp-components/local-mounts';
import { isEquidistantResampleName, readImageSeries } from '@neurodesk/runtime-support/dcm2niix-client';
import { mountViewer } from '@neurodesk/runtime-support/freebrowse-viewer';
import { SHOW_RENDER } from '@niivue/niivue';
import { parseDicomHeader } from '@neurodesk/mri2vid/readers/dicom.js';
import { APP } from './config.js';
import { ConversionStore } from './conversions.js';
import { frameImages } from './frame-images.js';
import { indexFiles } from './dicom-index.js';
import { createDictionary, filterRows, headerRows, rowsToCsv, sidecarRows } from './header-rows.js';
import { ProtocolSession, SCHEMAS } from './protocol-session.js';
import { checkOutcome, protocolTables } from './protocol-table.js';
import { openSavedConversions, seriesFingerprint } from './saved-conversions.js';
import {
  EMPTY_VIEWER_HINT,
  describeSeries,
  downloadFiles,
  seriesLabel,
  seriesSummary,
  viewerEmptyMessage,
} from './series-text.js';
import { handoffBlocker, handoffFiles } from './handoff.js';
import { shouldCancelExample, shouldRethrowViewerError, waitForActiveViewer } from './viewer-lifecycle.js';
import examples from '../examples.json';

const $ = (id) => document.getElementById(id);
// The explorer reads at most this much of an instance; enhanced multiframe headers can run to megabytes.
const HEADER_BYTES = 16 * 1024 * 1024;
const ROW_LIMIT = 2000;

mountImagingWorkspace({
  controls: '#controls',
  viewer: '#viewer',
  status: '#status',
  title: 'DICOM View',
  subtitle: 'DICOM series, headers and protocol, in your browser',
  mark: 'D',
  controlsContract: { about: '#aboutBtn', privacy: '#privacyBtn' },
});

const toolbar = createViewerToolbar({
  window: false,
  overlay: false,
  colormap: false,
  download: false,
  screenshot: false,
  views: [
    { id: 'image', label: 'Image', active: true },
    { id: 'header', label: 'Header', hidden: true },
    { id: 'protocol', label: 'Protocol', hidden: true },
  ].map((view) => ({ ...view, onClick: () => showView(view.id) })),
});
$('viewer').prepend(toolbar);
const log = createConsole({ id: 'technicalLog', resizable: true });
$('viewer').append(log);
bindInfoTooltips(document);
const progress = new ProgressManager();
const info = createInfoDialog();
$('aboutBtn').onclick = () => info.open('About DICOM View', $('aboutContent'));
$('privacyBtn').onclick = () => info.open('Privacy', $('privacyContent'));

// What the user is looking at. generation counts committed inputs: a result computed from
// an earlier input is never written over a later one.
const state = {
  generation: 0,
  index: null,
  seriesUid: null,
  instance: 0,
  output: 0,
  outputs: null,
  view: 'image',
  acquisitions: null,
};

// Jobs run in lanes: reading headers ('index'), showing a series ('viewer'), Convert all
// ('batch'), dicompare ('protocol') and sending an image to another app ('handoff'). Reading
// a new input cancels every lane; otherwise
// the lanes run side by side. The status bar shows the most recent; its × cancels that
// one, and the others' messages return after.
const jobs = new Map();
let shown = null;

const localMounts = getSharedLocalMounts(window);
const supportsLocalExport = typeof window.showDirectoryPicker === 'function';
if (supportsLocalExport) $('saveFolderButton').hidden = false;

function syncButtons() {
  $('protocolButton').disabled = !state.index || jobs.has('index') || jobs.has('protocol');
  $('convertAllButton').disabled = !state.index || jobs.has('index') || jobs.has('batch');
  $('saveFolderButton').disabled = !supportsLocalExport || !state.index || !currentSeries() || jobs.has('index') || jobs.has('local-export');
}

function assertGeneration(generation) {
  if (state.generation !== generation) throw new DOMException('A new input replaced this one', 'AbortError');
}

function status(message, error = false) {
  progress.setText(message);
  $('statusText').classList.toggle('error', error);
  log.log(message, error ? 'error' : 'info');
}

function begin(lane, message) {
  jobs.get(lane)?.controller.abort();
  const controller = new AbortController();
  jobs.set(lane, { controller, message });
  shown = lane;
  progress.begin(message);
  status(message);
  syncButtons();
  return controller;
}

function report(lane, fraction, message) {
  const job = jobs.get(lane);
  if (!job) return;
  job.message = message;
  if (shown === lane) progress.setProgress(fraction, message);
}

function finish(lane, controller, message, { error = null } = {}) {
  if (jobs.get(lane)?.controller !== controller) return;
  jobs.delete(lane);
  syncButtons();
  const cancelled = error?.name === 'AbortError';
  const text = cancelled ? `${message} cancelled` : error ? error.message : message;
  const [other] = jobs;
  if (other) {
    shown = other[0];
    progress.begin(other[1].message);
    log.log(text, error && !cancelled ? 'error' : 'info');
    return;
  }
  shown = null;
  progress.end(text, { success: !error });
  status(text, Boolean(error) && !cancelled);
}

// A message for the user while a job owns the status bar goes to the log instead.
function notify(message, error = false) {
  if (jobs.size && !error) log.log(message);
  else status(message, error);
}

$('cancelButton').onclick = () => {
  if (shouldCancelExample(shown, exampleControl.dataset.exampleState)) exampleControl.cancel();
  if (shown === 'viewer') conversions.cancel(state.seriesUid);
  jobs.get(shown)?.controller.abort();
};

// FreeBrowse's header holds the layouts and the right-drag mode; its Volumes panel holds
// contrast (window and level), colormap and opacity. The panel starts closed, leaving the
// image the whole viewer; the header button opens it. Series open in the three planes
// (ACS), without the 3D render.
const embed = mountViewer($('freebrowseViewer'), {
  isDragDropEnabled: false,
  backgroundColor: [0, 0, 0, 1],
  backend: 'webgl2',
}, { canvasLabel: 'Image of the selected series', sidebar: false });
const viewer = embed.nv;
let viewerReady = false;
const initialized = (async () => {
  try {
    await embed.ready;
    viewer.showRender = SHOW_RENDER.NEVER;
    viewer.addEventListener('locationChange', (event) => { $('location').textContent = event.detail?.string ?? ''; });
    viewerReady = true;
  } catch (error) {
    embed.destroy();
    $('freebrowseViewer').hidden = true;
    $('viewerNotice').hidden = false;
    $('viewerNotice').textContent = `Images cannot be shown in this browser: ${error.message}. Headers and protocol still work.`;
  }
  if (!jobs.size && !state.index) progress.reset('Drag and drop files');
})();

function currentSeries() {
  return state.index?.series.find((series) => series.uid === state.seriesUid) ?? null;
}

function showView(id) {
  state.view = id;
  toolbar.setActive(id);
  $('headerReport').hidden = id !== 'header';
  $('protocolReport').hidden = id !== 'protocol';
  if (id === 'header') void renderHeader();
}

function viewTab(id) {
  return toolbar.viewTabs.querySelector(`[data-view="${id}"]`);
}


const seriesList = createResultList({
  element: $('seriesList'),
  onView: (uid) => { void selectSeries(uid); },
  onDownload: (uid) => { void downloadSeries(uid); },
});
seriesList.localSave = false;

function renderSeriesList() {
  if (!state.index) return;
  seriesList.render(Object.fromEntries(state.index.series.map((series) => {
    const converted = conversions.get(series.uid)?.state === 'done' ? '✓ ' : '';
    return [series.uid, { description: `${converted}${seriesLabel(series)}` }];
  })));
  for (const row of seriesList.querySelectorAll('.nd-volume-toggle')) {
    row.querySelector('.nd-view-btn').classList.toggle('active', row.dataset.stage === state.seriesUid);
  }
}

// Converted series, kept across selections and, when the browser has an origin private
// file system, across reloads. A storage failure only costs the saving: the conversion
// stays in memory and the viewer goes on.
const savedConversions = openSavedConversions();
void savedConversions.then((store) => { $('forgetButton').disabled = !store; });
const fingerprints = new WeakMap();
const conversionWarnings = new Map();
function fingerprint(series) {
  if (!fingerprints.has(series)) fingerprints.set(series, seriesFingerprint(series));
  return fingerprints.get(series);
}
function seriesWarningsFor(series, outputs) {
  const warnings = [...(conversionWarnings.get(series.uid) ?? [])];
  if (outputs?.some(({ image }) => isEquidistantResampleName(image.name))
      && !warnings.some((line) => /equidistant|interslice|missing/i.test(line))) {
    warnings.push('Missing or unequal slices detected (dcm2niix wrote an _Eq resampled image).');
  }
  return warnings;
}
const conversions = new ConversionStore({
  load: async (series) => {
    const store = await savedConversions;
    if (!store) return null;
    try {
      const outputs = await store.load(await fingerprint(series));
      if (outputs) log.log(`${describeSeries(series)}: opened from the saved conversion`);
      return outputs;
    } catch (error) {
      console.warn(`Saved conversion of ${series.uid} could not be read: ${error.message}`);
      return null;
    }
  },
  convert: async (series, signal) => {
    conversionWarnings.delete(series.uid);
    try {
      const warnings = [];
      const outputs = await readImageSeries(series.files.map((record) => record.file), {
        signal,
        anonymizeSidecar: true,
        onLog: (line) => {
          if (line.trim()) log.log(line, /warning|interslice|not equidistant|missing/i.test(line) ? 'warning' : 'info');
        },
        onWarnings: (lines) => warnings.push(...lines),
      });
      if (warnings.length) conversionWarnings.set(series.uid, [...new Set(warnings)]);
      return outputs;
    } catch (error) {
      // dcm2niix refuses a multiframe file whose frames lie in different planes, such as an MPR localizer.
      if (signal?.aborted || series.files.length !== 1) throw error;
      try {
        const outputs = await frameImages(series.files[0].file);
        log.log(`${describeSeries(series)}: dcm2niix could not convert it (${error.message}); each of its ${outputs.length} frames is shown as its own slice`, 'warning');
        return outputs;
      } catch {
        throw error;
      }
    }
  },
  save: async (series, outputs) => {
    const store = await savedConversions;
    if (store) await store.save(await fingerprint(series), outputs);
  },
  onChange: renderSeriesList,
});

async function loadFiles(files, { signal, assertCurrent = () => {}, waitForViewer = false } = {}) {
  for (const lane of jobs.keys()) jobs.get(lane).controller.abort();
  const controller = begin('index', 'Reading DICOM headers…');
  const abort = () => controller.abort(signal.reason);
  if (signal?.aborted) abort();
  signal?.addEventListener('abort', abort, { once: true });
  // Choosing a listed series would cancel the read that is replacing the list.
  seriesList.inert = true;
  let first = null;
  try {
    const index = await indexFiles(files, {
      signal: controller.signal,
      onProgress: (done, total) => report('index', done / total, `Reading headers ${done} of ${total}`),
    });
    if (!index.series.length) {
      const reason = index.skipped[0]?.reason;
      throw new Error(`No DICOM images in ${files.length} file${files.length === 1 ? '' : 's'}${reason ? ` (${reason})` : ''}.`);
    }
    assertCurrent();
    commit(index);
    finish('index', controller, `${index.series.length} series in ${files.length} files`);
    for (const { path, reason } of index.skipped) log.log(`Skipped ${path}: ${reason}`, 'warning');
    first = index.series.find((series) => series.kind !== 'localizer') ?? index.series[0];
  } catch (error) {
    finish('index', controller, 'Reading DICOM headers', { error });
    throw error;
  } finally {
    signal?.removeEventListener('abort', abort);
    if (!jobs.has('index')) seriesList.inert = false;
  }
  const generation = state.generation;
  const showing = selectSeries(first.uid, { signal, rethrow: waitForViewer });
  if (waitForViewer) {
    await waitForActiveViewer({
      initialPromise: showing,
      getActivePromise: () => activeViewerPromise,
      isSameGeneration: () => state.generation === generation,
      signal,
      assertCurrent,
      onAbort: () => {
        if (state.generation !== generation) return;
        conversions.cancel(state.seriesUid);
        jobs.get('viewer')?.controller.abort(signal?.reason);
      },
    });
  }
}

function commit(index) {
  state.generation += 1;
  state.index = index;
  state.seriesUid = null;
  state.outputs = null;
  activeViewerPromise = null;
  conversionWarnings.clear();
  conversions.clear(new DOMException('A new input replaced this one', 'AbortError'));
  void clearImage();
  state.acquisitions = null;
  headerCache = new WeakMap();
  const images = index.series.reduce((sum, series) => sum + series.files.length, 0);
  const skipped = index.skipped.length ? ` · ${index.skipped.length} skipped` : '';
  $('fileInfo').hidden = false;
  $('fileInfo').textContent = `${images} images · ${index.series.length} series${skipped}`;
  $('dropZone').classList.add('has-files');
  syncButtons();
  $('protocolSummary').replaceChildren();
  $('complianceReport').replaceChildren();
  viewTab('header').hidden = false;
  viewTab('protocol').hidden = true;
  if (state.view === 'protocol') showView('header');
  renderSeriesList();
}

function importFiles(files) {
  exampleControl.cancel();
  return loadFiles(files).catch(() => {});
}

$('dicomInput').addEventListener('change', (event) => {
  const files = Array.from(event.target.files);
  event.target.value = '';
  if (files.length) void importFiles(files);
});
bindFileDrop($('dropZone'), async (files) => importFiles(await files));

const exampleControl = createExampleSelector({
  examples,
  // Once the first series finishes converting and renders, keep its status line instead of overwriting it.
  onStatus: (message, error = false) => {
    if (!error && exampleControl.dataset.exampleState === 'ready') {
      log.log(message);
      return;
    }
    notify(message, error);
  },
  onLoad: async (_example, { signal, fetchFiles, assertCurrent }) => {
    const files = await fetchFiles();
    assertCurrent();
    await loadFiles(files, { signal, assertCurrent, waitForViewer: true });
  },
});
$('exampleControl').replaceWith(exampleControl);


let activeViewerPromise = null;

function selectSeries(uid, options = {}) {
  if (uid === state.seriesUid && jobs.has('viewer')) return activeViewerPromise ?? Promise.resolve();
  state.seriesUid = uid;
  state.instance = 0;
  state.output = 0;
  state.outputs = null;
  void clearImage();
  for (const row of seriesList.querySelectorAll('.nd-volume-toggle')) {
    row.querySelector('.nd-view-btn').classList.toggle('active', row.dataset.stage === uid);
  }
  const series = currentSeries();
  $('seriesInfo').hidden = false;
  $('seriesInfo').textContent = seriesSummary(series);
  $('outputField').hidden = true;
  $('instanceSlider').max = String(series.files.length - 1);
  $('instanceSlider').value = '0';
  if (state.view === 'header') void renderHeader();
  activeViewerPromise = showSeries(series, options);
  return activeViewerPromise;
}

function untilAborted(signal) {
  if (!signal) return new Promise(() => {});
  return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
}

// The job in the status bar waits for the conversion; it does not own it. Choosing another
// series ends the wait and the conversion goes on; the footer × ends both.
async function showSeries(series, { signal, rethrow = false } = {}) {
  const { generation } = state;
  const ready = conversions.get(series.uid)?.state === 'done';
  $('emptyState').textContent = viewerEmptyMessage(series, { ready });
  const controller = begin('viewer', `${describeSeries(series)} · ${ready ? 'loading…' : 'converting…'}`);
  const abort = () => {
    conversions.cancel(series.uid);
    controller.abort(signal.reason);
  };
  if (signal?.aborted) abort();
  signal?.addEventListener('abort', abort, { once: true });
  let outputs = null;
  try {
    outputs = await Promise.race([conversions.request(series), untilAborted(controller.signal)]);
    controller.signal.throwIfAborted();
    assertGeneration(generation);
    if (state.seriesUid !== series.uid) return { ok: false, superseded: true, error: null };
    state.outputs = outputs;
    $('outputSelect').replaceChildren(...outputs.map(({ image }, index) => new Option(image.name, String(index))));
    $('outputField').hidden = outputs.length < 2;
    await Promise.race([showOutput(), untilAborted(controller.signal)]);
    controller.signal.throwIfAborted();
    const warnings = seriesWarningsFor(series, outputs);
    const spacingWarn = warnings.some((line) => /equidistant|interslice|missing/i.test(line));
    const warnSuffix = warnings.length
      ? ` · Warning: ${spacingWarn ? 'missing or unequal slices' : warnings[0]}`
      : '';
    if (warnings.length) {
      $('seriesInfo').textContent = `${seriesSummary(series)}${warnSuffix}`;
      for (const warning of warnings) log.log(`${describeSeries(series)}: ${warning}`, 'warning');
    }
    finish('viewer', controller, `${describeSeries(series)} · ${outputs.length} image${outputs.length === 1 ? '' : 's'}${warnSuffix}`);
    return { ok: true, superseded: false, error: null };
  } catch (error) {
    // A load cannot be stopped once NiiVue has it; clearImage, queued behind it, takes the
    // image down again so a cancelled or failed one never stays current.
    if (outputs && state.outputs === outputs) {
      state.outputs = null;
      $('outputField').hidden = true;
      void clearImage();
    }
    if (state.generation === generation && state.seriesUid === series.uid) {
      $('emptyState').textContent = viewerEmptyMessage(series, {
        cancelled: error?.name === 'AbortError',
        failed: error?.name !== 'AbortError',
      });
    }
    finish('viewer', controller, `${describeSeries(series)} · conversion`, { error });
    if (shouldRethrowViewerError({
      rethrow,
      error,
      signalAborted: Boolean(signal?.aborted),
      sameGeneration: state.generation === generation,
      sameSeries: state.seriesUid === series.uid,
    })) throw error;
    const superseded = error?.name === 'AbortError'
      && !signal?.aborted
      && state.generation === generation
      && state.seriesUid !== series.uid;
    return { ok: false, superseded, error: superseded ? null : error };
  } finally {
    signal?.removeEventListener('abort', abort);
  }
}

// Loads run one after another and skip images no longer chosen, so a slow load of an
// earlier series cannot finish over the selected one.
let viewerLoads = initialized;
function showOutput() {
  const output = state.outputs?.[state.output];
  void syncHandoff();
  if (!output) return Promise.resolve();
  // FreeBrowse lists and saves the volume by name; dcm2niix's carries the study date.
  const { name } = downloadFiles(currentSeries(), state.outputs, state.index.series)[state.output].image;
  $('imageLabel').textContent = name;
  if (state.view === 'header' && $('headerSource').value === 'sidecar') void renderHeader();
  const load = viewerLoads.then(async () => {
    if (!viewerReady || state.outputs?.[state.output] !== output) return;
    // A drawing belongs to the image it was made on; NiiVue keeps it across volume loads.
    viewer.closeDrawing();
    await viewer.loadVolumes([{ url: output.image, name }]);
    $('emptyState').hidden = true;
  });
  viewerLoads = load.catch(() => {});
  return load;
}

// Queued behind any load in flight, so an image of an earlier series or folder never
// stays on screen beside the header of the one now selected. The selection's own images
// may be ready by then; they load after this, so the clear still runs. Only a later
// selection, which queues its own clear, makes this one moot.
function clearImage() {
  $('imageLabel').textContent = '';
  void syncHandoff();
  const { seriesUid } = state;
  const clear = viewerLoads.then(async () => {
    if (!viewerReady || state.seriesUid !== seriesUid) return;
    viewer.closeDrawing();
    await viewer.removeAllVolumes();
    if (!state.index) $('emptyState').textContent = EMPTY_VIEWER_HINT;
    $('emptyState').hidden = false;
  });
  viewerLoads = clear.catch(() => {});
  return clear;
}

$('outputSelect').addEventListener('change', () => {
  state.output = Number($('outputSelect').value);
  void showOutput().catch((error) => status(error.message, true));
});

// Every other app of the site, from the registry. An app that takes NIfTI is offered once the
// chosen image is converted; one that takes DICOM once a series is chosen. Sending is the
// 'handoff' job lane: new input, the footer × and a later choice of image all cancel it, so an
// earlier image never opens over the one now chosen.
const targets = handoffTargets(document);
const targetOptions = new Map(targets.map((target) => [target.path, new Option(target.title, target.path)]));
$('handoffSelect').append(...targetOptions.values());
// A page served without the site's catalog has no app to open.
$('handoffSelect').closest('.nd-field').hidden = !targets.length;

let handoffCheck = 0;
// What the send in flight carries: a DICOM send stays valid while its series' conversion finishes.
let sending = null;
const stillSending = ({ target, series, outputs, output }) => series === currentSeries()
  && (target.receives === 'dicom' || (outputs === state.outputs && output === state.output));

async function syncHandoff() {
  const check = ++handoffCheck;
  if (sending && !stillSending(sending)) jobs.get('handoff')?.controller.abort();
  const series = currentSeries();
  const output = state.outputs?.[state.output];
  $('handoffSelect').disabled = true;
  $('handoffNote').hidden = true;
  const notes = [];
  for (const target of targets) {
    let reason = null;
    if (!series || (target.receives !== 'dicom' && !output)) reason = 'Not ready';
    else if (output) {
      try {
        reason = await handoffBlocker(target, output.image);
      } catch (error) {
        reason = `This image cannot be checked for ${target.title}.`;
        log.log(`Reading ${output.image.name} for ${target.title}: ${error.message}`, 'error');
      }
    }
    if (check !== handoffCheck) return;
    targetOptions.get(target.path).disabled = Boolean(reason);
    if (reason && reason !== 'Not ready') notes.push(reason);
  }
  $('handoffSelect').disabled = !targets.some((target) => !targetOptions.get(target.path).disabled) || jobs.has('handoff');
  $('handoffNote').hidden = !notes.length;
  $('handoffNote').textContent = notes.join(' ');
}

$('handoffSelect').addEventListener('change', async () => {
  const target = targets.find(({ path }) => path === $('handoffSelect').value);
  $('handoffSelect').value = '';
  if (!target) return;
  const series = currentSeries();
  const files = handoffFiles(target, series, state.outputs, state.output, state.index.series);
  const what = target.receives === 'dicom' ? `${describeSeries(series)} (${files.length} DICOM file${files.length === 1 ? '' : 's'})` : files[0].name;
  const message = `Opening ${what} in ${target.title}`;
  const controller = begin('handoff', `${message}…`);
  sending = { target, series, outputs: state.outputs, output: state.output };
  $('handoffSelect').disabled = true;
  try {
    await sendHandoff({ target: target.path, source: { app: APP.id, title: APP.title }, files, signal: controller.signal });
    // Ending the job now would let a second send start while the page navigates away; end it
    // only if the back-forward cache brings this page back, or the menu stays disabled.
    window.addEventListener('pageshow', (event) => {
      if (!event.persisted) return;
      sending = null;
      finish('handoff', controller, `Sent ${what} to ${target.title}`);
      void syncHandoff();
    }, { once: true });
  } catch (error) {
    sending = null;
    finish('handoff', controller, message, { error });
    void syncHandoff();
  }
});

async function downloadSeries(uid) {
  const series = state.index?.series.find((candidate) => candidate.uid === uid);
  if (!series) return;
  if (uid !== state.seriesUid || conversions.get(uid)?.state === 'failed') selectSeries(uid);
  try {
    const outputs = await conversions.request(series);
    for (const { image, sidecar } of downloadFiles(series, outputs, state.index.series)) {
      downloadFile(image);
      if (sidecar) downloadFile(sidecar);
    }
  } catch {
    // The conversion reports its own failure in the status bar.
  }
}

async function convertAll() {
  const controller = begin('batch', 'Convert all…');
  try {
    const counts = await conversions.convertAll(state.index.series, {
      signal: controller.signal,
      onProgress: (done, total) => { if (total) report('batch', done / total, `Converting ${Math.min(done + 1, total)} of ${total} series`); },
    });
    const notes = [counts.failed ? `${counts.failed} failed` : '', counts.skipped ? `${counts.skipped} already converted` : ''].filter(Boolean);
    const message = `${counts.converted} series converted${notes.length ? ` · ${notes.join(' · ')}` : ''}`;
    finish('batch', controller, message, { error: counts.failed ? new Error(message) : null });
  } catch (error) {
    finish('batch', controller, 'Convert all', { error });
  }
}

$('convertAllButton').addEventListener('click', () => { void convertAll(); });

async function saveCurrentSeriesToFolder(dirHandle) {
  const { generation } = state;
  const series = currentSeries();
  if (!series) return;
  const controller = begin('local-export', `Saving ${describeSeries(series)} to folder…`);
  let lease = null;
  try {
    const outputs = await Promise.race([conversions.request(series), untilAborted(controller.signal)]);
    assertGeneration(generation);
    const items = [];
    for (const { image, sidecar } of downloadFiles(series, outputs, state.index.series)) {
      items.push({ name: image.name, blob: image });
      if (sidecar) items.push({ name: sidecar.name, blob: sidecar });
    }
    lease = await localMounts.acquireExportLease(dirHandle, {
      signal: controller.signal,
      onWait: () => report('local-export', 0, 'Waiting for another tab to finish writing…'),
    });
    const outcome = await saveFilesToDirectory(lease.handle, items, {
      overwrite: false,
      signal: controller.signal,
      onProgress: ({ index, total, name }) => report('local-export', (index + 0.5) / total, `Saving ${name}…`),
    });
    assertGeneration(generation);
    await localMounts.mountHandle(dirHandle, { remember: false }).catch(() => {});
    finish('local-export', controller, `Saved ${outcome.saved.length} file${outcome.saved.length === 1 ? '' : 's'} to ${dirHandle.name}`);
  } catch (error) {
    finish('local-export', controller, 'Save to folder', { error });
  } finally {
    lease?.release();
  }
}

$('saveFolderButton').addEventListener('click', async () => {
  if (!supportsLocalExport || !currentSeries() || jobs.has('local-export')) return;
  let dirHandle;
  try {
    // Open the readwrite picker synchronously inside the click gesture.
    dirHandle = await window.showDirectoryPicker({ mode: 'readwrite' });
  } catch (error) {
    if (error?.name !== 'AbortError') notify(`Could not access folder: ${error.message}`, true);
    return;
  }
  void saveCurrentSeriesToFolder(dirHandle);
});

$('forgetButton').addEventListener('click', async () => {
  try {
    await (await savedConversions)?.forget();
    conversions.forget();
    notify('Saved images removed from this browser');
  } catch (error) {
    notify(`Saved images could not be removed: ${error.message}`, true);
  }
});


let dictionaryPromise = null;
function loadDictionary() {
  dictionaryPromise ??= import('dcmjs/dictionary').then((module) => createDictionary(module.default));
  return dictionaryPromise;
}

let headerCache = new WeakMap();
function recordRows(record, series) {
  if (!headerCache.has(record)) {
    const rows = (async () => {
      const dictionary = await loadDictionary();
      const buffer = await record.file.slice(0, HEADER_BYTES).arrayBuffer();
      const header = await parseDicomHeader(buffer, { vrOf: dictionary.vrOf });
      return { rows: headerRows(header, dictionary, series.varyingTags), complete: header.complete || buffer.byteLength >= record.file.size };
    })();
    rows.catch(() => headerCache.delete(record));
    headerCache.set(record, rows);
  }
  return headerCache.get(record);
}

let shownRows = [];
let headerRender = 0;
async function renderHeader() {
  const series = currentSeries();
  if (!series) return;
  const render = ++headerRender;
  setExportable(false);
  const record = series.files[state.instance];
  const sidecar = $('headerSource').value === 'sidecar';
  $('instanceSlider').disabled = sidecar;
  $('varyingOnly').disabled = sidecar;
  $('instanceLabel').textContent = `${state.instance + 1} of ${series.files.length}`;
  let rows;
  let note;
  try {
    if (sidecar) {
      const output = state.outputs?.[state.output];
      rows = sidecarRows(output?.sidecar);
      note = output ? output.image.name : 'The sidecar appears once the series is converted.';
    } else {
      const header = await recordRows(record, series);
      rows = header.rows;
      note = `${record.path}${header.complete ? '' : ' · header continues past the first 16 MB'}`;
    }
  } catch (error) {
    rows = [];
    note = `This header cannot be read: ${error.message}`;
  }
  if (render !== headerRender) return;
  shownRows = filterRows(rows, { query: $('headerFilter').value, varyingOnly: !sidecar && $('varyingOnly').checked });
  const limited = shownRows.length > ROW_LIMIT ? ` · first ${ROW_LIMIT} shown; filter to narrow` : '';
  $('headerNote').textContent = `${shownRows.length} of ${rows.length} fields${limited} · ${note}`;
  $('headerRows').replaceChildren(...shownRows.slice(0, ROW_LIMIT).map(headerRow));
  setExportable(true);
}

// The exports name the current selection, so they wait until its rows are shown.
function setExportable(ready) {
  $('copyHeader').disabled = !ready;
  $('downloadHeader').disabled = !ready;
}

function headerRow(row) {
  const tr = document.createElement('tr');
  if (row.varies) tr.dataset.flag = '';
  const cells = [row.tag, `${'> '.repeat(row.depth)}${row.keyword}`, row.vr, row.value];
  tr.append(...cells.map((text) => Object.assign(document.createElement('td'), { textContent: text })));
  return tr;
}

$('instanceSlider').addEventListener('input', () => {
  state.instance = Number($('instanceSlider').value);
  void renderHeader();
});
for (const id of ['headerFilter', 'varyingOnly', 'headerSource']) {
  $(id).addEventListener(id === 'headerFilter' ? 'input' : 'change', () => { void renderHeader(); });
}

function headerFileStem() {
  const series = currentSeries();
  const source = $('headerSource').value === 'sidecar' ? 'sidecar' : `instance${state.instance + 1}`;
  return `series${series?.number ?? ''}_${source}`;
}

$('copyHeader').onclick = async () => {
  try {
    await navigator.clipboard.writeText(JSON.stringify(shownRows, null, 2));
    status(`Copied ${shownRows.length} fields as JSON`);
  } catch (error) {
    status(`Copy failed: ${error.message}`, true);
  }
};
$('downloadHeader').onclick = () => {
  downloadBlob(new Blob([rowsToCsv(shownRows)], { type: 'text/csv' }), `${headerFileStem()}.csv`);
};


let protocol = null;
const schemas = new Map();
const renderer = new DicompareReportRenderer();

function loadSchema(id) {
  if (!schemas.has(id)) {
    const url = SCHEMAS.find((schema) => schema.id === id).url;
    const loaded = fetch(url).then((response) => {
      if (!response.ok) throw new Error(`Schema ${id}: HTTP ${response.status}`);
      return response.json();
    });
    loaded.catch(() => schemas.delete(id));
    schemas.set(id, loaded);
  }
  return schemas.get(id);
}

$('schemaSelect').append(...SCHEMAS.map((schema) => new Option(schema.name, schema.id)));

$('schemaSelect').addEventListener('change', async () => {
  $('protocolButton').textContent = $('schemaSelect').value ? 'Check compliance' : 'Summarize protocol';
  const id = $('schemaSelect').value;
  $('schemaAcquisitionField').hidden = true;
  if (!id) return;
  try {
    const schema = await loadSchema(id);
    if ($('schemaSelect').value !== id) return;
    const names = Object.keys(schema.acquisitions ?? {});
    $('schemaAcquisition').replaceChildren(...names.map((name, index) => new Option(name, String(index))));
    $('schemaAcquisitionField').hidden = names.length < 2;
  } catch (error) {
    status(error.message, true);
  }
});

async function runProtocol() {
  const { generation } = state;
  const controller = begin('protocol', 'Starting dicompare…');
  const schemaId = $('schemaSelect').value;
  try {
    protocol ??= new ProtocolSession((message) => log.log(message));
    if (!state.acquisitions) {
      const records = state.index.series.flatMap((series) => series.files);
      const acquisitions = await protocol.summarize(records, {
        signal: controller.signal,
        onProgress: (fraction, message) => report('protocol', fraction, message),
      });
      assertGeneration(generation);
      state.acquisitions = acquisitions;
      $('protocolSummary').replaceChildren(...protocolTables(state.acquisitions, document));
    }
    let outcome = { message: `${state.acquisitions.length} acquisition${state.acquisitions.length === 1 ? '' : 's'} summarised`, failed: false };
    if (schemaId) {
      report('protocol', 1, 'Checking compliance…');
      const schema = await loadSchema(schemaId);
      const complianceResults = await protocol.check(state.acquisitions, schema, Number($('schemaAcquisition').value || 0), { signal: controller.signal });
      assertGeneration(generation);
      renderer.render($('complianceReport'), { acquisitions: state.acquisitions, complianceResults, schema });
      outcome = checkOutcome(complianceResults, schema.name);
    } else {
      $('complianceReport').replaceChildren();
    }
    viewTab('protocol').hidden = false;
    showView('protocol');
    finish('protocol', controller, outcome.message, { error: outcome.failed ? new Error(outcome.message) : null });
  } catch (error) {
    finish('protocol', controller, 'Protocol summary', { error });
  }
}

$('protocolButton').addEventListener('click', () => { void runProtocol(); });


registerAppAutomation({
  app: APP.id,
  operations: {
    'index-series': async ({ inputs, signal }) => {
      await loadFiles(inputs.dicom, { signal });
      const series = currentSeries();
      const outputs = await Promise.race([conversions.request(series), untilAborted(signal)]);
      const index = state.index.series.map((entry) => ({
        uid: entry.uid,
        number: entry.number,
        description: entry.description,
        modality: entry.modality,
        images: entry.files.length,
        rows: entry.rows,
        cols: entry.cols,
        kind: entry.kind,
        summary: entry.summary,
      }));
      return {
        artifacts: [
          { role: 'series', file: new File([JSON.stringify(index, null, 2)], 'series.json', { type: 'application/json' }) },
          ...downloadFiles(series, outputs, state.index.series).map(({ image }) => ({ role: 'image', file: image })),
        ],
        provenance: { converter: 'dcm2niix', series: series.uid },
      };
    },
  },
});

window.addEventListener('pagehide', () => {
  exampleControl.destroy();
  for (const job of jobs.values()) job.controller.abort();
  protocol?.terminate();
});

export default Object.freeze({ APP, state });
