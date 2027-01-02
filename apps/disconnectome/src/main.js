import NiiVue, { lookupColorMap, MULTIPLANAR_TYPE, SHOW_RENDER, SLICE_TYPE } from '@niivue/niivue';
import '@neurodesk/webapp-components/styles/imaging-workspace.css';
import { mountImagingWorkspace } from '@neurodesk/webapp-components/core/mount-imaging-workspace';
import { applyNiivueLayout, bindFileDrop, bindInfoTooltips, bindViewerToolbar, createConsole, createExampleSelector, createInfoDialog, createViewerToolbar, ProgressManager } from '@neurodesk/webapp-components/ui';
import { downloadBlob } from '@neurodesk/webapp-components/file-io/download';
import { fetchModel } from '@neurodesk/webapp-components/worker';
import { readImageFiles, runDcm2niix } from '@neurodesk/runtime-support/dcm2niix-client';
import { registerAppAutomation, registerViewer, createNiivueAdapter } from '@neurodesk/webapp-components/automation';
import { inspectNiftiBuffer, toTsv } from '@neurodesk/nii2tvx';
import { gridAdvice, isGridMismatch, lesionId, tableName } from '@neurodesk/nii2tvx/disconnectome';
import { APP, ATLASES, CLIP_PLANES, CLIP_PLANE_COLOR, DEFAULT_ATLAS, GRID, TEMPLATE, assignInputs, damagedBundles } from './config.js';
import examples from '../examples.json';
import './styles.css';

const $ = (id) => document.getElementById(id);
let template;

mountImagingWorkspace({
  controls: '#controls',
  viewer: '#viewer',
  status: '#status',
  title: 'Disconnectome',
  subtitle: 'White-matter bundles severed by a lesion, in your browser',
  mark: 'D',
  // No Standalone control: that dialog is rendered by the shell from registry/standalone.json,
  // and nii2tvx ships no packaged release or container yet. About carries the terminal pointer.
  controlsContract: { about: '#aboutBtn', privacy: '#privacyBtn' },
});

const log = createConsole({ id: 'technicalLog' });
const progress = new ProgressManager();
bindInfoTooltips(document);
$('viewer').append(log);
const info = createInfoDialog({ id: 'infoDialog' });
$('aboutBtn').onclick = () => info.open('About Disconnectome', $('aboutContent'));
$('privacyBtn').onclick = () => info.open('Privacy', $('privacyContent'));
const viewer = new NiiVue({
  isDragDropEnabled: false,
  backgroundColor: [0, 0, 0, 1],
  clipPlaneColor: [...CLIP_PLANE_COLOR],
});
const toolbar = createViewerToolbar({
  contrast: viewer, overlay: false, colormap: false, download: false, screenshot: false,
  views: [
    { id: 'multiplanar', label: '3-Plane', active: true },
    { id: 'render', label: '3D' },
  ],
});
bindViewerToolbar(toolbar, viewer, {
  enums: { SLICE_TYPE, MULTIPLANAR_TYPE, SHOW_RENDER },
  gridMultiplanar: false,
  onViewChange: (viewId) => {
    if (!ready) return;
    applyNiivueLayout(viewer, viewId, { enums: { SLICE_TYPE, MULTIPLANAR_TYPE, SHOW_RENDER }, gridMultiplanar: false });
    toolbar.setActive(viewId);
  },
});
$('viewer').prepend(toolbar);

const exampleControl = createExampleSelector({
  examples,
  onLoad: async (example, { signal, fetchFiles, assertCurrent }) => {
    // Hold the run button down for the whole download: the selector disables only itself, and
    // the old lesion is still loaded until loadInputs replaces it.
    setBusy(true);
    try {
      const files = await fetchFiles();
      assertCurrent();
      await loadInputs(files, `${example.label} loaded · generate the disconnectome when ready`, { signal, assertCurrent });
    } finally {
      setBusy(false);
    }
  },
  onStatus: (message, error) => status(message, error),
});
exampleControl.select.id = 'example';
exampleControl.querySelector('label').htmlFor = 'example';
$('exampleControl').replaceWith(exampleControl);

let ready = false;
let busy = false;
let lesion = null;
let anatomical = null;
let result = null;    // { tracts, fractions, id, atlas }
let drawnAtlas = null; // which atlas's geometry the viewer currently holds
let atlas = DEFAULT_ATLAS;
let worker = null;

// Viridis straight from NiiVue, so the tract colours and the colorbar are the same ramp the
// rest of the catalog uses rather than an approximation of it. The LUT is four control points
// at uneven positions (I = [0, 64, 192, 255]); interpolating over the array index instead of
// over I would put the stops at thirds and quietly shift every colour.
const VIRIDIS = lookupColorMap('viridis');
function viridis(t) {
  const position = Math.min(1, Math.max(0, t)) * VIRIDIS.I.at(-1);
  const high = Math.max(1, VIRIDIS.I.findIndex((stop) => stop >= position));
  const low = high - 1;
  const mix = (position - VIRIDIS.I[low]) / (VIRIDIS.I[high] - VIRIDIS.I[low]);
  const channel = (values) => Math.round(values[low] + (values[high] - values[low]) * mix);
  return [channel(VIRIDIS.R), channel(VIRIDIS.G), channel(VIRIDIS.B), 255];
}

// Paint the legend from the same LUT the bundles use, so the two cannot drift.
function paintColorbar() {
  const stops = Array.from({ length: 11 }, (_, i) => {
    const [r, g, b] = viridis(i / 10);
    return `rgb(${r} ${g} ${b}) ${i * 10}%`;
  });
  $('colorbar').querySelector('.dc-colorbar-ramp').style.background = `linear-gradient(to right, ${stops.join(', ')})`;
}

// The status line keeps one short sentence; the full message goes to the technical log.
function statusLine(message) {
  if (message.length <= 90) return message;
  const dot = message.indexOf('. ');
  const first = dot >= 0 ? message.slice(0, dot + 1) : null;
  return first && first.length <= 90 ? first : `${message.slice(0, 88).trimEnd()}…`;
}

function status(message, error = false) {
  if (error) progress.setError(statusLine(message));
  else progress.setText(statusLine(message));
  log.log(message, error ? 'error' : 'info');
}

/** The example selector runs its own load outside runTask, so both paths refresh here. */
function refreshActions() {
  $('runButton').disabled = busy || !lesion || !ready;
  $('saveButton').disabled = busy || !result;
  $('swapButton').disabled = busy || !lesion || !anatomical;
}

function setBusy(value) {
  busy = value;
  for (const id of ['imageInput', 'threshold', 'atlasSelect']) $(id).disabled = value;
  exampleControl.setDisabled(value);
  refreshActions();
  if (!value) progress.stopTimer(true);
}

async function attachViewer() {
  if (ready) return;
  await viewer.attachTo('gl1');
  applyNiivueLayout(viewer, 'multiplanar', { enums: { SLICE_TYPE, MULTIPLANAR_TYPE, SHOW_RENDER }, redraw: false });
  viewer.isLegendVisible = false;
  viewer.createExtensionContext().on('locationChange', (event) => { $('location').textContent = event.detail.string; });
  ready = true;
}

async function loadTemplate() {
  const { url, bytes, sha256, name } = TEMPLATE;
  return new File([await fetchModel({ url, integrity: { bytes, sha256 } })], name);
}

/** Anatomical (or the MNI template) underneath, lesion in red on top at 70 %. */
async function showImages(inputs = { anatomical, lesion }) {
  const backdrop = inputs.anatomical ?? (template ??= await loadTemplate());
  const volumes = [{ url: backdrop, name: backdrop.name }];
  if (inputs.lesion) volumes.push({ url: inputs.lesion, name: inputs.lesion.name, colormap: 'red', opacity: 0.7 });
  await viewer.loadVolumes(volumes);
  $('emptyState').hidden = true;
  $('imageLabel').textContent = [inputs.anatomical ? 'ANATOMICAL' : 'MNI152 TEMPLATE', inputs.lesion ? 'LESION' : null]
    .filter(Boolean).join(' · ');
}

async function loadInputs(files, describe, { signal, assertCurrent = () => {} } = {}) {
  const images = await readImageFiles(files, { signal });
  assertCurrent();
  const niftis = images.filter((file) => /\.nii(\.gz)?$/i.test(file.name));
  let inspections = null;
  if (niftis.length === 2) {
    inspections = await Promise.all(niftis.map(async (file) => inspectNiftiBuffer(await file.arrayBuffer())));
    assertCurrent();
    signal?.throwIfAborted();
  }
  const chosen = assignInputs(images, inspections);
  if (chosen.error) throw new Error(chosen.error);
  return loadChosenInputs(chosen, describe, { signal, assertCurrent });
}

async function loadChosenInputs(chosen, describe, { signal, assertCurrent = () => {} } = {}) {
  signal?.throwIfAborted();
  try {
    await showImages(chosen);
    if (drawnAtlas) await viewer.setTractOptions(0, { groupColors: {} });
    assertCurrent();
    signal?.throwIfAborted();
  } catch (error) {
    // NiiVue changes its volume stack while loading. Restore the committed input on
    // failure or cancellation before allowing another import or analysis to start.
    await showImages();
    await paintTracts();
    throw error;
  }
  lesion = chosen.lesion;
  anatomical = chosen.anatomical;
  result = null;
  $('outputSection').open = false;
  $('colorbar').hidden = true;
  $('lesionNotice').hidden = true;
  $('damageSummary').hidden = true;
  $('lesionInfo').hidden = false;
  $('lesionInfo').textContent = `Lesion: ${lesion.name}`;
  $('anatomicalInfo').hidden = !anatomical;
  if (anatomical) $('anatomicalInfo').textContent = `Anatomical: ${anatomical.name}`;
  $('swapButton').hidden = !anatomical;
  refreshActions();
  status(describe ?? `${lesion.name} loaded · generate the disconnectome when ready`);
}

async function runTask(message, task) {
  if (busy) return;
  setBusy(true);
  status(message);
  try {
    await task();
  } catch (error) {
    status(error instanceof Error ? error.message : String(error), true);
  } finally {
    setBusy(false);
  }
}

$('imageInput').onchange = () => {
  const files = Array.from($('imageInput').files);
  $('imageInput').value = '';
  if (files.length) void runTask('Reading images…', () => loadInputs(files));
};
bindFileDrop($('dropZone'), (files) => void runTask('Reading images…', async () => loadInputs(await files)));

$('swapButton').onclick = () => {
  if (!lesion || !anatomical) return;
  void runTask('Swapping lesion and anatomical…', () => loadChosenInputs(
    { lesion: anatomical, anatomical: lesion },
    `Swapped · lesion: ${anatomical.name}`,
  ));
};

/** Colour every bundle at or above the slider, hide the rest. groupColors does both in one
 *  call, so the slider never reloads geometry. */
async function paintTracts() {
  if (!result || drawnAtlas !== result.atlas) return;
  const threshold = Number($('threshold').value) / 100;
  const shown = damagedBundles(result.tracts, result.fractions, Math.max(threshold, Number.EPSILON));
  const colors = {};
  // The ramp runs from the slider to 100 %, so raising the slider re-spreads the remaining
  // bundles over the whole colormap instead of crowding them at one end.
  const span = Math.max(1e-6, 1 - threshold);
  for (const { name, fraction } of shown) colors[name] = viridis((fraction - threshold) / span);
  await viewer.setTractOptions(0, { groupColors: colors, fiberRadius: 0.5 });
  $('colorbarMin').textContent = `${Math.round(threshold * 100)}%`;
  const worst = shown.length ? shown[0].fraction : 0;
  $('colorbarNote').textContent = shown.length
    ? `${shown.length} of ${result.tracts.length} bundles shown · worst ${(worst * 100).toFixed(1)}%`
    : 'No bundle reaches this threshold';
  $('damageSummary').hidden = false;
  $('damageSummary').textContent = shown.length
    ? `Most disconnected: ${shown.slice(0, 3).map((row) => `${row.name} ${(row.fraction * 100).toFixed(0)}%`).join(', ')}`
    : 'No bundle reaches this threshold';
}

for (const entry of ATLASES) $('atlasSelect').add(new Option(entry.label, entry.id));
$('atlasSelect').value = atlas.id;

function describeAtlas() {
  $('atlasHint').textContent = `${atlas.bundles} bundles, each scored by the share of its streamlines in the lesion.`;
}

$('atlasSelect').onchange = () => {
  atlas = ATLASES.find((entry) => entry.id === $('atlasSelect').value) ?? DEFAULT_ATLAS;
  describeAtlas();
  result = null;
  $('colorbar').hidden = true;
  $('lesionNotice').hidden = true;
  $('damageSummary').hidden = true;
  // The bundles on screen belong to the old parcellation, so clear them rather than leaving
  // them coloured by a result that no longer applies.
  void runTask(`${atlas.label} selected · generate the disconnectome when ready`, async () => {
    await viewer.removeAllMeshes();
    drawnAtlas = null;
  });
};

$('threshold').oninput = () => {
  $('thresholdValue').textContent = $('threshold').value;
  void paintTracts();
};

/** The manifest carries the display atlas's checksum, so verify it rather than handing an
 *  unchecked download straight to the mesh parser. */
async function loadTracts(source, signal) {
  const { url, bytes, sha256, filename } = source.trx;
  const data = await fetchModel({ url, integrity: { bytes, sha256 } }, {
    signal,
    onProgress: ({ fraction }) => status(`Loading the tract geometry · ${((fraction ?? 0) * 100).toFixed(0)}%`),
  });
  // loadMeshes takes a File as well as a URL, and NiiVue picks the reader from the extension:
  // an object URL has none and is read as MZ3.
  const name = filename.split('/').pop();
  await viewer.loadMeshes([{ url: new File([data], name), name }]);
}

/** One worker for the session: it holds each opened atlas, so switching back and forth does
 *  not inflate and parse the same file again. */
function runDisconnectome(scored, job, signal, reportProgress = () => {}) {
  signal?.throwIfAborted();
  worker ??= new Worker(new URL('./disconnect-worker.js', import.meta.url), { type: 'module' });
  const active = worker;
  return new Promise((resolve, reject) => {
    let closed = false;
    const finish = (error, result) => {
      if (closed) return;
      closed = true;
      signal?.removeEventListener('abort', cancel);
      if (error) reject(error);
      else resolve(result);
    };
    const cancel = () => {
      active.terminate();
      if (worker === active) worker = null;
      finish(signal.reason);
    };
    signal?.addEventListener('abort', cancel, { once: true });
    active.onmessage = ({ data }) => {
      if (closed) return;
      if (data.type === 'progress') {
        progress.setProgress(data.value);
        status(data.message);
        reportProgress({ message: data.message, value: data.value });
      }
      if (data.type === 'error') finish(new Error(data.message));
      if (data.type === 'result') finish(null, data);
    };
    active.onerror = (event) => finish(new Error(event.message || 'The disconnection worker could not run.'));
    active.onmessageerror = () => finish(new Error('The disconnection worker returned unreadable data.'));
    scored.arrayBuffer().then((bytes) => {
      if (!closed) active.postMessage({ atlas: job, lesion: bytes }, [bytes]);
    }, (error) => finish(error));
  });
}

async function analyze({ scored = lesion, runAtlas = atlas, signal, progress: reportProgress } = {}) {
  signal?.throwIfAborted();
  const started = performance.now();
  progress.begin('Starting…', { cancellable: false });
  progress.setProgress(0);
  // Pin the inputs for this run: an example can finish downloading while it is in flight, and
  // labelling one lesion's fractions with another lesion's name is worse than any crash.
  let data;
  try {
    data = await runDisconnectome(scored, runAtlas.tvx, signal, reportProgress);
    signal?.throwIfAborted();
  } catch (error) {
    // The core reports a grid mismatch by name; say what to do about it.
    // The status line gives the advice; the header detail goes to the technical log.
    if (!isGridMismatch(error)) throw error;
    log.log(error.message, 'error');
    throw new Error(gridAdvice(GRID));
  }
  result = { ...data, id: lesionId(scored.name), atlas: runAtlas.id };
  const notices = [...(data.warnings ?? []), ...(data.notices ?? [])];
  for (const msg of data.warnings ?? []) log.log(msg, 'warning');
  for (const msg of data.notices ?? []) log.log(msg, 'info');
  $('lesionNotice').hidden = notices.length === 0;
  if (notices.length) {
    $('lesionNotice').className = data.warnings?.length ? 'nd-message warning' : 'nd-message info';
    $('lesionNotice').textContent = notices.join(' ');
  }

  if (drawnAtlas !== runAtlas.id) {
    status('Loading the tract geometry…');
    await loadTracts(runAtlas, signal);
    signal?.throwIfAborted();
    drawnAtlas = runAtlas.id;
  }
  // Load-bearing, not cosmetic: the 3D volume render is opaque, so without a clip plane every
  // bundle inside the brain is invisible. Verified by removing it and watching them disappear.
  // Keep clipPlaneColor transparent so the cutaway exposes bundles without an opaque magenta slab.
  viewer.clipPlaneColor = [...CLIP_PLANE_COLOR];
  viewer.setClipPlanes(CLIP_PLANES.map((plane) => [...plane]));
  viewer.sliceType = SLICE_TYPE.RENDER;
  toolbar.setActive('render');
  $('colorbar').hidden = false;
  $('outputSection').open = true;
  await paintTracts();
  progress.setProgress(1);
  const damaged = damagedBundles(result.tracts, result.fractions, Number.EPSILON);
  signal?.throwIfAborted();
  const noteSuffix = data.thresholded ? ' (thresholded > 0.5)' : '';
  status(`${damaged.length} of ${result.tracts.length} bundles disconnected${noteSuffix} · ${((performance.now() - started) / 1000).toFixed(1)} s`);
  const tsvNotes = data.thresholded ? (data.warnings ?? []).filter((msg) => msg.includes('> 0.5')) : [];
  const tsv = toTsv(result.tracts, [{ id: result.id, fractions: result.fractions }], { notes: tsvNotes });
  return {
    artifacts: [{ role: 'table', file: new File([tsv], tableName(result.id, runAtlas.id), { type: 'text/tab-separated-values' }) }],
    provenance: { algorithm: 'nii2tvx', atlas: { id: runAtlas.id, label: runAtlas.label, sha256: runAtlas.tvx.sha256 }, grid: GRID, elapsedMs: performance.now() - started },
    measurements: { bundles: result.tracts.map((name, index) => ({ name, fraction: Number.isFinite(result.fractions[index]) ? result.fractions[index] : null })) },
  };
}

$('runButton').onclick = () => void runTask('Starting…', () => analyze());

$('saveButton').onclick = () => {
  if (!result) return;
  const tsvNotes = result.thresholded ? (result.warnings ?? []).filter((msg) => msg.includes('> 0.5')) : [];
  const tsv = toTsv(result.tracts, [{ id: result.id, fractions: result.fractions }], { notes: tsvNotes });
  downloadBlob(new Blob([tsv], { type: 'text/tab-separated-values' }), tableName(result.id, result.atlas));
};

async function init() {
  // The template now comes over the network: until it is drawn, an example load would race it
  // for the viewer and have its status overwritten.
  setBusy(true);
  paintColorbar();
  describeAtlas();
  try {
    await attachViewer();
    await showImages();
    status('Drag and drop files');
  } catch (error) {
    $('viewerError').hidden = false;
    $('viewerError').textContent = `Visualization unavailable: ${error instanceof Error ? error.message : error}`;
  }
  setBusy(false);
}

window.addEventListener('pagehide', () => { worker?.terminate(); progress.stopTimer(true); });
const initialization = init();

registerAppAutomation({
  app: 'disconnectome',
  convertDicom: runDcm2niix,
  operations: {
    analyze: async ({ inputs, parameters, signal, progress }) => {
      await initialization;
      signal.throwIfAborted();
      if (!ready) throw new Error('The image viewer is unavailable.');
      if (busy) throw new Error('Wait for the current operation to finish.');
      exampleControl.cancel();
      setBusy(true);
      try {
        await loadChosenInputs({ lesion: inputs.lesion[0], anatomical: inputs.anatomical[0] ?? null }, 'Images loaded', { signal });
        atlas = ATLASES.find((entry) => entry.id === parameters.atlas);
        $('atlasSelect').value = atlas.id;
        describeAtlas();
        return await analyze({ scored: inputs.lesion[0], runAtlas: atlas, signal, progress });
      } finally {
        setBusy(false);
      }
    },
  },
});
registerViewer('image', createNiivueAdapter(viewer, {
  tabs: {
    list: () => [{ id: 'multiplanar', label: '3-Plane', active: viewer.sliceType === SLICE_TYPE.MULTIPLANAR }, { id: 'render', label: '3D', active: viewer.sliceType === SLICE_TYPE.RENDER }],
    select: (id) => {
      viewer.sliceType = id === 'render' ? SLICE_TYPE.RENDER : SLICE_TYPE.MULTIPLANAR;
      viewer.drawScene();
      toolbar.setActive(id);
    },
  },
  regions: { list: () => result ? result.tracts.map((name, index) => ({ id: name, name, fraction: Number.isFinite(result.fractions[index]) ? result.fractions[index] : null, atlas: result.atlas })) : [] },
}));

export default Object.freeze({ APP, viridis, paintTracts });
