import examples from '../examples.json';
import NiiVue, { MULTIPLANAR_TYPE, SLICE_TYPE, SHOW_RENDER } from '@niivue/niivue';
import { mountImagingWorkspace } from '@neurodesk/webapp-components/core/mount-imaging-workspace';
import {
  bindFileDrop,
  createConsole,
  createExampleSelector,
  createInfoDialog,
  createNiivueWorkspace,
  createStatusReporter,
  createViewerToolbar,
  NIIVUE_5_VIEWS,
  ProgressManager,
} from '@neurodesk/webapp-components/ui';
import { downloadBlob, downloadFile } from '@neurodesk/webapp-components/file-io/download';
import { readImageFiles, runDcm2niix } from '@neurodesk/runtime-support/dcm2niix-client';
import { registerAppAutomation, registerViewer, createNiivueAdapter } from '@neurodesk/webapp-components/automation';
import { chooseBrowserBackend } from '@neurodesk/synthsr/browser';
import { readVolume } from './volume.js';
import { configureNativeDownloads, nativeDownloads } from './native-release.js';
import manifest from '../../../models/synthsr.manifest.json';
import './styles.css';

const PACKAGE_VERSION = __SYNTHSR_NATIVE_VERSION__;

mountImagingWorkspace({
  controls: '#controls',
  viewer: '#viewer',
  status: '#status',
  title: 'SynthSR',
  subtitle: 'Brain image synthesis, in your browser',
  mark: 'S',
  controlsContract: { about: '#aboutBtn', privacy: '#privacyBtn', standalone: '#standaloneBtn' },
});

const $ = (id) => document.getElementById(id);
const viewerRegion = $('viewer');

// ---- Shared chrome: layout tabs, technical log, information dialog ----
const toolbar = createViewerToolbar({
  contrast: true, overlay: false, colormap: false, download: false, screenshot: false,
  views: NIIVUE_5_VIEWS,
});
viewerRegion.prepend(toolbar);
const log = createConsole({ id: 'technicalLog' });
viewerRegion.append(log);
const progress = new ProgressManager({ cancelId: 'cancelBtn' });
const status = createStatusReporter({ progress, log });
const info = createInfoDialog({ id: 'infoDialog' });
const dialogContent = (kind) => $(`${kind}Content`);
$('aboutBtn').onclick = () => info.open('About SynthSR', dialogContent('about'));
$('privacyBtn').onclick = () => info.open('Privacy', dialogContent('privacy'));
$('standaloneBtn').onclick = () => {
  info.open('Standalone', dialogContent('standalone'), { wide: true });
  configureNativeDownloads(nativeDownloads(PACKAGE_VERSION), info.body);
  info.body.querySelector('#standalonePackage').href = `${import.meta.env.BASE_URL}downloads/neurodesk-synthsr-${PACKAGE_VERSION}.tgz`;
  const node = info.body.querySelector('#nodeCommands');
  node.textContent = node.textContent.replace('__PACKAGE_VERSION__', PACKAGE_VERSION);
};
info.body.addEventListener('click', async (event) => {
  const button = event.target.closest('[data-copy-target]');
  if (!button) return;
  const text = info.body.querySelector(`#${button.dataset.copyTarget}`)?.textContent ?? '';
  let copied = false;
  try { await navigator.clipboard.writeText(text); copied = true; } catch { copied = false; }
  button.textContent = copied ? 'Copied' : 'Select and copy';
  setTimeout(() => { button.textContent = 'Copy'; }, 1200);
});

// ---- Workflow state ----
let source, output, provenance, worker, busy = false;
let importAbort, processingAbort, importedImages = [];
let displayedOutput = false;
const assetBase = import.meta.env.VITE_SYNTHSR_ASSET_BASE || manifest.base_url || `${import.meta.env.BASE_URL}model-assets/`;

function setBusy(value) {
  busy = value;
  exampleControl.setDisabled(value);
  for (const id of ['imageInput', 'seriesSelect', 'modality', 'backend', 'mode', 'flip', 'sharpen', 'modelInput']) $(id).disabled = value;
  $('processButton').disabled = value || !source;
  progress.setCancellable(value);
  $('saveBtn').disabled = value || !output;
  $('reportBtn').disabled = value || !provenance;
  if (!value) { progress.stopTimer(); worker?.terminate(); worker = null; }
}

const viewerWorkspace = createNiivueWorkspace({
  createViewer: () => new NiiVue({ isDragDropEnabled: false, backgroundColor: [0, 0, 0, 1] }),
  canvas: 'gl1',
  toolbar,
  locationEl: 'location',
  noticeEl: 'viewerError',
  enums: { SLICE_TYPE, MULTIPLANAR_TYPE, SHOW_RENDER },
  unavailableNotice: (error) => `Visualization unavailable: ${error.message}. Processing and NIfTI download remain available.`,
  configure: (nv) => {
    registerViewer('image', createNiivueAdapter(nv, {
      tabs: {
        list: () => [
          ...(source ? [{ id: 'input', label: 'Original image', active: !displayedOutput }] : []),
          ...(output ? [{ id: 'synthetic', label: 'Synthetic T1', active: displayedOutput }] : []),
        ],
        select: (id) => id === 'synthetic' ? show(output, true) : show(source),
      },
    }));
  },
});

function setDisplayed(isOutput) {
  displayedOutput = isOutput;
  $('inputTab').classList.toggle('active', !isOutput);
  $('outputTab').classList.toggle('active', isOutput);
  $('imageLabel').textContent = isOutput ? 'Synthetic T1 · 1 mm' : (source?.name ?? '');
}

async function show(file, isOutput = false) {
  return viewerWorkspace.loadLayers([{ url: file, name: file.name }], {
    onBefore: () => {
      $('emptyState').hidden = true;
      setDisplayed(isOutput);
    },
  });
}

function clearOutput() {
  output = null;
  provenance = null;
  $('outputSection').open = false;
  $('outputResult').hidden = true;
  $('outputTab').disabled = true;
  $('saveBtn').disabled = true;
  $('reportBtn').disabled = true;
}

async function load(file, signal) {
  if (busy || !file) return;
  setBusy(true);
  try {
    if (!/\.nii(\.gz)?$/i.test(file.name)) throw new Error('Choose a .nii or .nii.gz image.');
    status('Reading image…');
    const volume = readVolume(await file.arrayBuffer());
    signal?.throwIfAborted();
    source = file;
    clearOutput();
    $('modality').value = volume.data.some((value) => value < 0) ? 'ct' : 'mr';
    $('inputTab').disabled = false;
    progress.stopTimer(true);
    progress.setProgress(0);
    $('fileInfo').hidden = false;
    $('fileInfo').innerHTML = `<strong></strong> · ${volume.dims.join(' × ')} voxels`;
    $('fileInfo').querySelector('strong').textContent = file.name;
    $('dropZone').classList.add('has-files');
    await show(source);
    status('Image loaded · ready to synthesize');
    return true;
  } catch (error) {
    status(error.message, true);
    return false;
  } finally {
    setBusy(false);
  }
}

async function importImages(filesPromise) {
  exampleControl.cancel();
  if (busy) return;
  const controller = new AbortController();
  importAbort = controller;
  setBusy(true);
  status('Reading images · converting DICOM if needed…');
  try {
    const files = await filesPromise;
    const images = await readImageFiles(files, { signal: controller.signal });
    controller.signal.throwIfAborted();
    if (!images.length) throw new Error('Choose NIfTI files or a complete DICOM series.');
    setBusy(false);
    if (!await load(images[0])) return;
    importedImages = images;
    $('seriesSelect').replaceChildren(...images.map((file, index) => new Option(file.name, String(index))));
    $('seriesField').hidden = images.length < 2;
  } catch (error) {
    if (!controller.signal.aborted) { setBusy(false); status(error.message, true); }
  } finally {
    if (importAbort === controller) importAbort = null;
  }
}

$('imageInput').onchange = () => {
  const files = Array.from($('imageInput').files);
  $('imageInput').value = '';
  if (files.length) void importImages(Promise.resolve(files));
};
bindFileDrop($('dropZone'), (files) => { if (!busy) void importImages(files); });
$('seriesSelect').onchange = async () => {
  if (!await load(importedImages[Number($('seriesSelect').value)])) $('seriesSelect').value = String(importedImages.indexOf(source));
};

const exampleControl = createExampleSelector({
  examples,
  onLoad: async (_example, { fetchFiles, assertCurrent, signal }) => {
    const files = await fetchFiles();
    assertCurrent();
    if (!await load(files[0], signal)) throw new Error('The example image could not be loaded.');
    assertCurrent();
  },
  onStatus: status,
});
exampleControl.select.id = 'exampleSelect';
exampleControl.querySelector('label').htmlFor = 'exampleSelect';
$('exampleControl').replaceWith(exampleControl);


$('mode').onchange = () => {
  $('modeHelp').textContent = $('mode').value === 'tiled'
    ? 'Approximate: 96³ tiles use less memory but can change the output and add seams.'
    : 'Full-volume synthesis can require several GB of memory.';
};
$('modelInput').onchange = () => { $('modelInfo').textContent = $('modelInput').files[0]?.name || 'SynthSR v2 · downloads once and is cached'; };

async function synthesize({
  file = source,
  options = { ct: $('modality').value === 'ct', backend: $('backend').value, tiled: $('mode').value === 'tiled', flip: $('flip').checked, sharpen: $('sharpen').checked },
  modelFile = $('modelInput').files[0],
  signal,
  progress: reportProgress = () => {},
} = {}) {
  if (!file) throw new Error('Choose an input image.');
  if (busy) throw new Error('Wait for the current operation to finish.');
  signal?.throwIfAborted();
  const controller = new AbortController();
  const abort = () => controller.abort(signal.reason);
  signal?.addEventListener('abort', abort, { once: true });
  processingAbort = controller;
  clearOutput();
  setBusy(true);
  progress.begin('Starting SynthSR…');
  try {
    await show(file);
    controller.signal.throwIfAborted();
    const data = await new Promise((resolve, reject) => {
      const active = new Worker(new URL('./inference-worker.js', import.meta.url), { type: 'module' });
      worker = active;
      let closed = false;
      const finish = (error, result) => {
        if (closed) return;
        closed = true;
        controller.signal.removeEventListener('abort', cancel);
        active.terminate();
        if (worker === active) worker = null;
        if (error) reject(error);
        else resolve(result);
      };
      const cancel = () => finish(controller.signal.reason ?? new DOMException('Cancelled', 'AbortError'));
      controller.signal.addEventListener('abort', cancel, { once: true });
      active.onmessage = ({ data }) => {
        if (closed) return;
        if (data.type === 'progress') {
          progress.setProgress(data.value, data.message);
          log.log(data.message, 'info');
          reportProgress({ message: data.message, value: data.value });
        } else if (data.type === 'error') finish(new Error(data.message));
        else if (data.type === 'result') finish(null, data);
      };
      active.onerror = (event) => finish(new Error(`Processing stopped: ${event.message || 'The inference worker could not run. Reload the app and try again.'}`));
      active.onmessageerror = () => finish(new Error('The inference worker returned unreadable data.'));
      const asset = manifest.assets.find((item) => item.filename === 'synthsr-v2.onnx');
      active.postMessage({ file, options, model: { ...asset, url: `${asset.url || `${assetBase}${asset.filename}`}?sha256=${asset.sha256}`, file: modelFile } });
    });
    controller.signal.throwIfAborted();
    const stem = file.name.replace(/\.nii(\.gz)?$/i, '');
    const result = new File([data.buffer], `${stem}_synthsr${options.tiled ? '_tiled' : ''}.nii`, { type: 'application/octet-stream' });
    provenance = data.provenance;
    output = result;
    $('outputSection').open = true;
    $('outputResult').hidden = false;
    $('outputTab').disabled = false;
    await show(result, true);
    controller.signal.throwIfAborted();
    const doneMessage = `Synthetic T1 ready · ${provenance.outputShape.join(' × ')} · ${Math.round(provenance.seconds)} s${options.tiled ? ' · approximate tiled mode' : ''}`;
    progress.end(doneMessage);
    log.log(doneMessage, 'info');
    return { artifacts: [{ role: 'synthetic', file: result }], provenance };
  } catch (error) {
    clearOutput();
    if (controller.signal.aborted) {
      progress.end('Processing cancelled. Your original image is unchanged.', { success: false });
      log.log('Processing cancelled. Your original image is unchanged.', 'info');
    } else {
      progress.end(error.message, { success: false });
      status(error.message, true);
    }
    throw error;
  } finally {
    signal?.removeEventListener('abort', abort);
    if (processingAbort === controller) processingAbort = null;
    setBusy(false);
  }
}

$('processButton').onclick = () => {
  if (!source || busy) return;
  void synthesize().catch(() => {});
};

$('cancelBtn').onclick = () => {
  exampleControl.cancel();
  importAbort?.abort();
  if (processingAbort) {
    processingAbort.abort();
    return;
  }
  setBusy(false);
  progress.setProgress(0);
  status('Processing cancelled. Your original image is unchanged.');
};
$('inputTab').onclick = () => source && show(source);
$('outputTab').onclick = () => output && show(output, true);

$('saveBtn').onclick = () => output && downloadFile(output);
$('reportBtn').onclick = () => provenance && downloadBlob(new Blob([JSON.stringify(provenance, null, 2)], { type: 'application/json' }), output.name.replace('.nii', '.json'));

const initialization = (async () => {
  // navigator.gpu can exist without a usable adapter (headless or blocklisted GPUs); check the adapter, not the API.
  const adapter = navigator.gpu ? await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' }).catch(() => null) : null;
  if (chooseBrowserBackend(adapter) === 'webgpu') return;
  $('backend').value = 'wasm';
  status('Ready · WebGPU unavailable or software-only; CPU processing selected');
})();
window.addEventListener('pagehide', () => { exampleControl.cancel(); importAbort?.abort(); processingAbort?.abort(); worker?.terminate(); progress.stopTimer(true); viewerWorkspace.destroy(); });


registerAppAutomation({
  app: 'synthsr',
  convertDicom: runDcm2niix,
  operations: {
    synthesize: async ({ inputs, parameters, signal, progress }) => {
      await initialization;
      signal.throwIfAborted();
      if (busy) throw new Error('Wait for the current operation to finish.');
      exampleControl.cancel();
      if (!await load(inputs.image[0], signal)) throw new Error('The input image could not be loaded.');
      signal.throwIfAborted();
      $('modality').value = parameters.ct ? 'ct' : 'mr';
      $('backend').value = parameters.backend;
      $('mode').value = parameters.tiled ? 'tiled' : 'full';
      $('flip').checked = parameters.flip;
      $('sharpen').checked = parameters.sharpen;
      const options = { ct: parameters.ct, backend: parameters.backend, tiled: parameters.tiled, flip: parameters.flip, sharpen: parameters.sharpen };
      return synthesize({ file: inputs.image[0], options, modelFile: inputs.model[0] ?? null, signal, progress });
    },
  },
});
