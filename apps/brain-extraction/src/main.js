import { createExampleSelector } from '@neurodesk/webapp-components/ui';
import '@neurodesk/webapp-components/styles/imaging-workspace.css';
import { mountImagingWorkspace } from '@neurodesk/webapp-components/core/mount-imaging-workspace';
import { createAgentControl, createResultList, createInfoDialog, createConsole, createFileField, createViewerToolbar } from '@neurodesk/webapp-components/ui';
import { downloadBlob, downloadFile } from '@neurodesk/webapp-components/file-io';
import { readImageFiles, runDcm2niix } from '@neurodesk/runtime-support/dcm2niix-client';
import { outputNames } from '@neurodesk/brain-extraction/outputs';
import examples from '../examples.json';
import { editedResult, extractionOutputs } from './outputs.js';
import appPackage from '../package.json';
import { createRunState, registerAppAutomation, createNiivueAdapter } from '@neurodesk/webapp-components/automation';

const $ = id => document.getElementById(id);
mountImagingWorkspace({
  controls: '#controls', viewer: '#viewer', status: '#status', title: 'Brain extraction',
  controlsContract: { about: '#aboutBtn', privacy: '#privacyBtn' },
});
const info = createInfoDialog({ id: 'infoDialog' });
$('aboutBtn').onclick = () => info.open('About Brain extraction', $('aboutContent'));
$('privacyBtn').onclick = () => info.open('Privacy', $('privacyContent'));
const log = createConsole({ id: 'technicalLog' });
$('viewer').append(log);
const runs = createRunState({ app: 'brain-extraction', appVersion: appPackage.version });
// The NIfTI reader, the mask editor and the PACS archive load with their first use.
const loadVolumeIo = () => import('@neurodesk/synthsr');
const readVolume = async buffer => (await loadVolumeIo()).readVolume(buffer);
const writeVolume = async (volume, description) => (await loadVolumeIo()).writeVolume(volume, description);
let SLICE_TYPE, MULTIPLANAR_TYPE, SHOW_RENDER;
let createPacsPanel, DEFAULT_BRAIN_SEGMENT, SR_CODE_VOLUME, SR_UNIT_CM3, SR_UNIT_MM3, computeSegmentVolumes;
let viewer;
let viewerReady;
let viewQueue = Promise.resolve();
let viewRevision = 0;
let displayedStage = null;
let editor = null;
// { previous }: the stage shown before the open edit, restored when it closes.
let editing = null;
const layouts = {
  multiplanar: () => {
    viewer.sliceType = SLICE_TYPE.MULTIPLANAR;
    viewer.multiplanarType = MULTIPLANAR_TYPE.GRID;
    viewer.showRender = SHOW_RENDER.ALWAYS;
  },
  axial: () => { viewer.sliceType = SLICE_TYPE.AXIAL; },
  coronal: () => { viewer.sliceType = SLICE_TYPE.CORONAL; },
  sagittal: () => { viewer.sliceType = SLICE_TYPE.SAGITTAL; },
  render: () => { viewer.sliceType = SLICE_TYPE.RENDER; },
};
const toolbar = createViewerToolbar({
  contrast: true, overlay: false, colormap: false, download: false, screenshot: false,
  views: [
    { id: 'multiplanar', label: '3-Plane', active: true },
    { id: 'axial', label: 'Axial' },
    { id: 'coronal', label: 'Coronal' },
    { id: 'sagittal', label: 'Sagittal' },
    { id: 'render', label: '3D' },
  ].map(view => ({ ...view, onClick: () => {
    if (!viewer) return;
    layouts[view.id]();
    viewer.drawScene();
    toolbar.setActive(view.id);
  } })),
});
$('viewer').prepend(toolbar);
const picker = createFileField({ id: 'imageInput', rootId: 'dropZone', text: 'Drop NIfTI or DICOM files or folder' });
$('filePicker').append(picker);
const exampleControl = createExampleSelector({
  examples,
  onLoad: async (_example, { fetchFiles, assertCurrent, signal }) => {
    if (!await importImages(fetchFiles, signal)) throw new Error('The example image could not be loaded.');
    assertCurrent();
  },
  onStatus: status,
});
exampleControl.select.id = 'example';
exampleControl.querySelector('label').htmlFor = 'example';
$('exampleControl').replaceWith(exampleControl);

const results = createResultList({
  element: $('resultList'),
  onView: (stage, result) => {
    if (editing) return;
    show(result.file, stage);
  },
  onDownload: (_stage, result) => downloadFile(result.file),
  onEdit: (stage, result) => void editResult(stage, result),
});
let source = null;
let outputs = {};
let state = { phase: 'idle' };
let pacsPanel = null;
let pacsCancelFn = null;
let activePacsContext = null;
let lastExtraction = null;
let pendingSegCandidate = null;
let lastDeliveredSeg = null;
const METHOD_LABELS = {
  bet: 'BET',
  mindgrab: 'MindGrab',
  synthstrip: 'SynthStrip',
};
const methodHints = {
  mindgrab: 'Brainchop neural network. Runs on the GPU when available, with a CPU fallback.',
  synthstrip: 'SynthStrip runs on the CPU and can need several GB of memory.',
};
function methodChanged() {
  $('methodHint').textContent = methodHints[$('method').value] || '';
  $('methodHint').hidden = $('method').value === 'bet';
  $('betSettings').hidden = $('method').value !== 'bet';
  $('mindgrabSettings').hidden = $('method').value !== 'mindgrab';
  $('synthstripSettings').hidden = $('method').value !== 'synthstrip';
}
$('method').onchange = methodChanged;
methodChanged();

function status(message, error = false) {
  $('statusText').textContent = message;
  $('statusText').classList.toggle('error', error);
  log.log(message, error ? 'error' : 'info');
  runs.message(message);
}
function refreshPacsSendButtons() {
  const segBtn = $('sendPacsSegBtn');
  const srBtn = $('sendPacsSrBtn');
  if (!segBtn || !srBtn) return;
  const ready = Boolean(activePacsContext && lastExtraction && outputs.mask?.file && state.phase === 'idle' && !editing);
  const canSeg = Boolean(ready && pacsPanel?.canSendToNode(activePacsContext.nodeId, 'seg'));
  const canSr = Boolean(ready && pacsPanel?.canSendToNode(activePacsContext.nodeId, 'sr'));
  const lock = Boolean(pacsPanel?.busy);
  segBtn.hidden = !canSeg;
  segBtn.disabled = !canSeg || lock;
  srBtn.hidden = !canSr;
  srBtn.disabled = !canSr || lock;
}
function refreshControls() {
  const busy = state.phase !== 'idle' || Boolean(pacsPanel?.busy);
  exampleControl.setDisabled(busy);
  picker.disabled = busy;
  for (const id of ['folderInput', 'folderButton', 'method', 'threshold', 'mindgrabBackend', 'noCsf']) $(id).disabled = busy;
  $('runButton').disabled = busy || !source;
  $('cancelButton').hidden = state.phase === 'idle' && !pacsCancelFn;
  $('reportBtn').disabled = busy || runs.snapshot().state !== 'succeeded';
  results.setEditingEnabled(!busy && !editing && (!editor || editor.session.state === 'idle'));
  if (pacsPanel) pacsPanel.disabled = state.phase !== 'idle' || Boolean(editing);
  refreshPacsSendButtons();
}
function start(phase, context) {
  const job = { phase, run: runs.begin(phase, context), worker: null, started: performance.now() };
  state = job;
  $('elapsed').textContent = '';
  $('progress').value = 0;
  job.timer = setInterval(() => {
    $('elapsed').textContent = `${Math.round((performance.now() - job.started) / 1000)} s`;
  }, 1000);
  refreshControls();
  return job;
}
function finish(job) {
  if (state !== job) return false;
  clearInterval(job.timer);
  job.worker?.terminate();
  $('elapsed').textContent = `${Math.round((performance.now() - job.started) / 1000)} s`;
  state = { phase: 'idle' };
  refreshControls();
  return true;
}
function closeEdit() {
  const previous = editing?.previous;
  editing = null;
  results.setEditingEnabled(!pacsPanel?.busy && (!editor || editor.session.state === 'idle'));
  if (pacsPanel) pacsPanel.disabled = state.phase !== 'idle';
  if (outputs[previous]) show(outputs[previous].file, previous);
  refreshPacsSendButtons();
}
async function editResult(stage, result) {
  if (state.phase !== 'idle' || editing || !source || pacsPanel?.busy) return;
  const session = { previous: displayedStage ?? 'original' };
  editing = session;
  results.setEditingEnabled(false);
  if (pacsPanel) pacsPanel.disabled = true;
  refreshPacsSendButtons();
  try {
    await show(source, stage, { overlay: result.file, throwOnError: true });
    if (editing !== session) return;
    const maskEditor = await ensureEditor();
    if (editing !== session) return;
    if (pacsPanel?.busy) {
      closeEdit();
      return;
    }
    if (!await maskEditor.start({ stage, file: result.file, label: result.description, overlayIndex: 1 })) closeEdit();
  } catch (error) {
    if (editing !== session) return;
    status(error.message, true);
    closeEdit();
  }
}
function resetOutputs() {
  editing = null;
  lastExtraction = null;
  pendingSegCandidate = null;
  lastDeliveredSeg = null;
  const cancelled = editor?.cancel();
  results.setEditingEnabled(!pacsPanel?.busy && (!editor || editor.session.state === 'idle'));
  if (pacsPanel) pacsPanel.disabled = state.phase !== 'idle';
  outputs = source ? { original: { description: 'Original', isInput: true, file: source } } : {};
  results.render(outputs);
  $('outputSection').open = false;
  $('reportBtn').disabled = true;
  refreshPacsSendButtons();
  return cancelled;
}
function clearLoadedInput() {
  source = null;
  ++viewRevision;
  $('gl1').hidden = true;
  toolbar.contrast?.setAvailable(false);
  $('emptyState').hidden = false;
  $('viewerNotice').hidden = true;
  $('location').textContent = '';
  const cancelled = resetOutputs();
  $('fileInfo').hidden = true;
  picker.setHasFiles(false);
  return cancelled;
}
async function ensureViewer() {
  if (!viewerReady) {
    viewerReady = (async () => {
      const niivue = await import('@niivue/niivue');
      ({ SLICE_TYPE, MULTIPLANAR_TYPE, SHOW_RENDER } = niivue);
      viewer = new niivue.default({ isDragDropEnabled: false });
      await viewer.attachTo('gl1');
      toolbar.contrast?.attach(viewer);
      layouts.multiplanar();
      viewer.isLegendVisible = false;
      viewer.createExtensionContext().on('locationChange', event => { $('location').textContent = event.detail.string; });
      automation.registerViewer('main', createNiivueAdapter(viewer, {
        tabs: {
          list: () => Object.entries(outputs).map(([id, entry]) => ({ id, label: entry.description, active: displayedStage === id })),
          select: id => show(outputs[id].file, id, { throwOnError: true }),
        },
      }));
      return viewer;
    })().catch(error => {
      viewerReady = null;
      throw error;
    });
  }
  return viewerReady;
}
// Call after show(), which has created the viewer the editor draws on.
async function ensureEditor() {
  const { createMaskEditor } = await import('@neurodesk/webapp-components/elements/mask-editor');
  if (editor) return editor;
  editor = createMaskEditor({
    nv: viewer,
    onApply: (stage, file, { original }) => {
      outputs[stage] = editedResult(outputs[stage], file, original);
      if (stage === 'mask' && lastExtraction) {
        lastExtraction.edited = true;
        pendingSegCandidate = null;
        lastDeliveredSeg = null;
      }
      results.render(outputs);
      status(`${outputs[stage].description} edited`);
      closeEdit();
    },
    onCancel: () => {
      if (!editing) return;
      status('Edit discarded');
      closeEdit();
    },
    onError: (_stage, error) => status(error.message, true),
  });
  editor.addEventListener('nd-mask-edit-end', () => results.setEditingEnabled(!pacsPanel?.busy && state.phase === 'idle'));
  editor.addEventListener('nd-mask-edit-start', ({ detail }) => status(detail.message));
  toolbar.after(editor);
  return editor;
}
function show(file, stage, { throwOnError = false, overlay = null } = {}) {
  const revision = ++viewRevision;
  viewQueue = viewQueue.catch(() => {}).then(async () => {
    if (revision !== viewRevision) return;
    const nv = await ensureViewer();
    if (revision !== viewRevision) return;
    const layers = [{ url: file, name: file.name }];
    if (overlay) layers.push({ url: overlay, name: overlay.name, colormap: 'red', opacity: 0.7 });
    await nv.loadVolumes(layers);
    if (revision !== viewRevision) return;
    displayedStage = stage;
    $('gl1').hidden = false;
    toolbar.contrast?.setAvailable(true);
    $('emptyState').hidden = true;
    $('viewerNotice').hidden = true;
    for (const [index, key] of Object.keys(outputs).entries()) {
      $('resultList').children[index]?.querySelector('.nd-view-btn').classList.toggle('active', key === stage);
    }
  }).catch(error => {
    if (revision !== viewRevision) return;
    $('viewerNotice').hidden = false;
    $('viewerNotice').textContent = `Visualization unavailable. ${error.message}. NIfTI downloads remain available.`;
    log.log(error.message, 'error');
    if (throwOnError) throw error;
  });
  return viewQueue;
}
async function importImages(filesSource, signal) {
  if (!signal) exampleControl.cancel();
  if (state.phase !== 'idle' || pacsPanel?.busy) return;
  activePacsContext = null;
  lastExtraction = null;
  pendingSegCandidate = null;
  lastDeliveredSeg = null;
  const job = start('loading');
  const abort = () => {
    if (state !== job) return;
    clearLoadedInput();
    runs.cancel();
    finish(job);
    status('Cancelled');
  };
  signal?.addEventListener('abort', abort, { once: true });
  const cancelled = clearLoadedInput();
  status('Reading images and converting DICOM if needed…');
  try {
    await cancelled;
    signal?.throwIfAborted();
    job.run.signal.throwIfAborted();
    const files = await (typeof filesSource === 'function' ? filesSource(job.run.signal) : filesSource);
    job.run.signal.throwIfAborted();
    const images = await readImageFiles(files, { signal: job.run.signal });
    job.run.signal.throwIfAborted();
    if (images.length !== 1) throw new Error('Choose one NIfTI image or one DICOM series at a time.');
    const volume = await readVolume(await images[0].arrayBuffer());
    job.run.signal.throwIfAborted();
    if (!job.run.current) return;
    source = images[0];
    resetOutputs();
    $('fileInfo').hidden = false;
    $('fileInfo').textContent = `${source.name} · ${volume.dims.join(' × ')} voxels`;
    picker.setHasFiles(true);
    await show(source, 'original');
    signal?.throwIfAborted();
    job.run.signal.throwIfAborted();
    if (!job.run.current || state !== job) return;
    job.run.ready('Image loaded · ready to extract brain');
    finish(job);
    status('Image loaded · ready to extract brain');
    return true;
  } catch (error) {
    job.run.fail(error);
    if (finish(job)) status(error.message, true);
    if (signal) throw error;
  } finally {
    signal?.removeEventListener('abort', abort);
  }
}
picker.onFiles(importImages);
$('folderButton').onclick = () => $('folderInput').click();
$('folderInput').onchange = event => {
  const files = [...event.target.files];
  event.target.value = '';
  if (files.length) importImages(Promise.resolve(files));
};
async function extractBrain(parameters, { signal, progress = () => {} } = {}) {
  if (!source || state.phase !== 'idle' || pacsPanel?.busy) throw new Error('Load an image before starting brain extraction.');
  signal?.throwIfAborted();
  const cancelled = resetOutputs();
  const { method, threshold = 0.5, backend: requestedBackend = 'auto' } = parameters;
  const noCsf = method === 'synthstrip' && parameters.noCsf === true;
  const effective = { method };
  if (method === 'bet') effective.threshold = threshold;
  if (method === 'mindgrab') effective.backend = requestedBackend;
  if (method === 'synthstrip') effective.noCsf = noCsf;
  const job = start('running', { inputs: { image: source }, parameters: effective });
  const names = outputNames(source.name, method, { noCsf });
  status(`Starting ${method}…`);
  const abort = () => cancel();
  signal?.addEventListener('abort', abort, { once: true });
  try {
    await cancelled;
    signal?.throwIfAborted();
    job.run.signal.throwIfAborted();
    void show(source, 'original');
    return await new Promise((resolve, reject) => {
      job.run.signal.addEventListener('abort', () => {
        queueMicrotask(() => {
          const snapshot = runs.snapshot();
          reject(snapshot.state === 'failed' ? new Error(snapshot.message) : job.run.signal.reason ?? new DOMException('Cancelled', 'AbortError'));
        });
      }, { once: true });
      const fail = error => {
        job.run.fail(error);
        if (finish(job)) status(error.message || String(error), true);
        reject(error instanceof Error ? error : new Error(String(error)));
      };
      try {
        job.worker = new Worker(new URL('./worker.js', import.meta.url), { type: 'module' });
        job.worker.onmessage = async ({ data }) => {
          if (!job.run.current) return;
          if (data.type === 'progress') {
            job.run.progress(data);
            progress(data);
            status(data.message);
            $('progress').value = data.value;
          } else if (data.type === 'log') {
            log.log(data.message);
          } else if (data.type === 'error') {
            fail(new Error(data.message));
          } else if (data.type === 'result') {
            try {
              const brain = new File([data.brain], names.brain);
              const mask = new File([data.mask], names.mask);
              const succeeded = await job.run.succeed({
                artifacts: {
                  brain: { file: brain, type: 'neuro:volume', mediaType: 'application/x-nifti', space: 'input' },
                  mask: { file: mask, type: 'neuro:mask', mediaType: 'application/x-nifti', space: 'input' },
                },
                provenance: data.provenance,
              });
              if (!succeeded) throw new DOMException('Cancelled', 'AbortError');
              Object.assign(outputs, extractionOutputs(brain, mask));
              lastExtraction = { method, parameters: effective, edited: false };
              pendingSegCandidate = null;
              lastDeliveredSeg = null;
              results.render(outputs);
              $('outputSection').open = true;
              $('progress').value = 1;
              log.log(JSON.stringify(data.provenance));
              finish(job);
              await show(brain, 'brain');
              signal?.throwIfAborted();
              status('Brain image and mask ready');
              resolve({ artifacts: [{ role: 'brain', file: brain }, { role: 'mask', file: mask }], provenance: data.provenance });
            } catch (error) { fail(error); }
          }
        };
        job.worker.onerror = event => fail(new Error(event.message || 'The processing worker failed. Reload and try again.'));
        job.worker.postMessage({ file: source, method, backend: requestedBackend, fractionalIntensity: threshold, noCsf, assetBase: new URL(import.meta.env.BASE_URL, location.href).href });
      } catch (error) { fail(error); }
    });
  } finally {
    signal?.removeEventListener('abort', abort);
  }
}
$('runButton').onclick = () => {
  if ($('method').value === 'bet' && !$('threshold').reportValidity()) {
    const message = 'Choose a BET threshold from 0 to 1 in steps of 0.05.';
    runs.fail(message);
    status(message, true);
    return;
  }
  void extractBrain({ method: $('method').value, threshold: Number($('threshold').value), backend: $('mindgrabBackend').value, noCsf: $('noCsf').checked }).catch(error => {
    if (error.name !== 'AbortError') status(error.message, true);
  });
};
const automation = registerAppAutomation({
  app: 'brain-extraction',
  convertDicom: runDcm2niix,
  operations: {
    extract: async ({ inputs, parameters, signal, progress }) => {
      exampleControl.cancel();
      if (!await importImages(inputs.image, signal)) throw new Error('The input image could not be loaded.');
      return extractBrain(parameters, { signal, progress });
    },
  },
});
// An agent on this computer may drive the viewer through neurodesk-mcp; opt in with ?agent, or ?agent=<port> for a
// server not on the default port, while this is a preview.
const agentParam = new URLSearchParams(location.search).get('agent');
if (agentParam !== null) toolbar.after(createAgentControl(automation.agentConnection({ port: Number(agentParam) || undefined }), { onStatus: status }));
function cancel() {
  exampleControl.cancel();
  if (state.phase === 'idle') {
    if (pacsCancelFn) void pacsCancelFn();
    return;
  }
  const job = state;
  if (job.phase === 'loading') clearLoadedInput();
  runs.cancel();
  finish(job);
  $('progress').value = 0;
  status('Cancelled');
}
$('cancelButton').onclick = cancel;
$('reportBtn').onclick = () => {
  const { report } = runs.snapshot();
  if (!report || state.phase !== 'idle') return;
  const filename = report.artifacts.brain.filename.replace(/\.nii$/, '.json');
  downloadBlob(new Blob([JSON.stringify(report, null, 2)], { type: 'application/json' }), filename);
};

function flatAffineToMatrix4(flat) {
  return [
    [flat[0], flat[1], flat[2], flat[3]],
    [flat[4], flat[5], flat[6], flat[7]],
    [flat[8], flat[9], flat[10], flat[11]],
    [flat[12], flat[13], flat[14], flat[15]],
  ];
}

function buildPacsSegmentSpec() {
  const methodLabel = METHOD_LABELS[lastExtraction?.method] || lastExtraction?.method || 'Neurodesk';
  return {
    ...DEFAULT_BRAIN_SEGMENT,
    algorithmType: lastExtraction?.edited ? 'SEMIAUTOMATIC' : 'AUTOMATIC',
    algorithmName: `Neurodesk Brain Extraction (${methodLabel})`,
  };
}

function setupPacsPanel() {
  const host = $('pacsPanelHost');
  if (!host) return;
  pacsPanel = createPacsPanel({
    id: 'brainExtractionPacs',
    storageKey: 'brain-extraction.pacs',
    roles: [{ id: 'image', label: 'MR image' }],
    onLog: message => log.log(message),
    onStatus: message => {
      $('statusText').textContent = message;
      $('statusText').classList.remove('error');
    },
    onProgress: fraction => {
      $('progress').value = Math.max(0, Math.min(1, Number(fraction) || 0));
    },
    onCancelHandler: handler => {
      pacsCancelFn = handler || null;
      refreshControls();
    },
    onBusyChange: () => refreshControls(),
    onDeliveryState: snap => {
      const deliveredExportId = snap?.resourceId || snap?.exportId;
      if (
        snap?.state === 'accepted'
        && pendingSegCandidate
        && deliveredExportId === pendingSegCandidate.exportId
        && activePacsContext?.retrievalId === pendingSegCandidate.retrievalId
        && lastExtraction === pendingSegCandidate.extraction
        && outputs.mask?.file === pendingSegCandidate.maskFile
      ) {
        lastDeliveredSeg = pendingSegCandidate;
        pendingSegCandidate = null;
      }
      refreshPacsSendButtons();
    },
    onRetrieved: async ({ sourceContext, signal }) => {
      if (state.phase !== 'idle' || editing) {
        throw new Error('Finish or cancel the active operation before loading a PACS study.');
      }
      const series = sourceContext.roles.image;
      if (!series || series.dims.length !== 3) {
        throw new Error('Brain extraction requires a single 3D MR series from PACS.');
      }
      const niftiBuffer = await writeVolume(
        { data: series.data, dims: series.dims, affine: flatAffineToMatrix4(series.affine) },
        series.seriesDescription || 'PACS MR',
      );
      const safeStem = (series.seriesDescription || 'pacs_mr').replace(/[^A-Za-z0-9_-]+/g, '_').slice(0, 48) || 'pacs_mr';
      const file = new File([niftiBuffer], `${safeStem}.nii`);
      source = file;
      await resetOutputs();
      activePacsContext = sourceContext;
      if (signal?.aborted) {
        activePacsContext = null;
        refreshControls();
        return;
      }
      $('fileInfo').hidden = false;
      $('fileInfo').textContent = `${series.seriesDescription || file.name} [PACS] · ${series.dims.join(' × ')} voxels`;
      picker.setHasFiles(true);
      await show(source, 'original');
      if (signal?.aborted) {
        activePacsContext = null;
        refreshControls();
        return;
      }
      refreshControls();
      status('PACS image loaded · ready to extract brain');
    },
    onDiscarded: () => {
      activePacsContext = null;
      pendingSegCandidate = null;
      lastDeliveredSeg = null;
      refreshPacsSendButtons();
    },
    onCapabilityChange: ({ enabled }) => {
      if (!enabled) {
        activePacsContext = null;
        pendingSegCandidate = null;
        lastDeliveredSeg = null;
      }
      refreshPacsSendButtons();
    },
  });
  host.append(pacsPanel);

  $('sendPacsSegBtn').onclick = async () => {
    const ctx = activePacsContext;
    const extraction = lastExtraction;
    const maskFile = outputs.mask?.file;
    if (!ctx || !extraction || !maskFile || state.phase !== 'idle' || editing || pacsPanel?.busy) return;
    try {
      const maskVol = await readVolume(await maskFile.arrayBuffer());
      if (activePacsContext !== ctx || lastExtraction !== extraction || outputs.mask?.file !== maskFile) return;
      const segSpec = buildPacsSegmentSpec();
      const methodLabel = METHOD_LABELS[extraction.method] || extraction.method;
      const prepared = await pacsPanel.openSendSegReview({
        data: maskVol.data,
        dims: maskVol.dims,
        affine: maskVol.affine,
        sourceContext: ctx,
        spatialReferenceRole: 'image',
        segments: [segSpec],
        method: {
          app: 'brain-extraction',
          version: appPackage.version,
          method: extraction.method,
          edited: extraction.edited,
          parameters: extraction.parameters,
        },
        seriesDescription: `Brain mask (${methodLabel}) - Neurodesk`,
        contentLabel: 'BRAIN_MASK',
        contentDescription: `Brain extraction mask (${methodLabel}${extraction.edited ? ', edited' : ''})`,
      });
      if (
        prepared?.sealed
        && prepared?.serialized
        && activePacsContext === ctx
        && lastExtraction === extraction
        && outputs.mask?.file === maskFile
      ) {
        pendingSegCandidate = {
          exportId: prepared.sealed.exportId,
          seriesInstanceUid: prepared.serialized.seriesInstanceUid,
          sopInstanceUid: prepared.serialized.sopInstanceUid,
          maskFile,
          extraction,
          retrievalId: ctx.retrievalId,
        };
      }
    } catch (error) {
      if (error?.name !== 'AbortError') {
        status(`PACS SEG export failed: ${error.message}`, true);
        log.open();
      }
    } finally {
      refreshPacsSendButtons();
    }
  };

  $('sendPacsSrBtn').onclick = async () => {
    const ctx = activePacsContext;
    const extraction = lastExtraction;
    const maskFile = outputs.mask?.file;
    if (!ctx || !extraction || !maskFile || state.phase !== 'idle' || editing || pacsPanel?.busy) return;
    try {
      const maskVol = await readVolume(await maskFile.arrayBuffer());
      if (activePacsContext !== ctx || lastExtraction !== extraction || outputs.mask?.file !== maskFile) return;
      const segSpec = buildPacsSegmentSpec();
      const volumes = computeSegmentVolumes({
        data: maskVol.data,
        dims: maskVol.dims,
        affine: maskVol.affine,
        segments: [segSpec],
      });
      const brainMetrics = volumes.segments[0];
      const methodLabel = METHOD_LABELS[extraction.method] || extraction.method;
      const linkedSeg = lastDeliveredSeg
        && lastDeliveredSeg.maskFile === maskFile
        && lastDeliveredSeg.extraction === extraction
        && lastDeliveredSeg.retrievalId === ctx.retrievalId
        ? lastDeliveredSeg
        : null;
      const paramStr = Object.entries(extraction.parameters || {})
        .map(([k, v]) => `${k}=${v}`)
        .join(', ');
      await pacsPanel.openSendSrReview({
        sourceContext: ctx,
        spatialReferenceRole: 'image',
        referencedSeg: linkedSeg
          ? { seriesInstanceUid: linkedSeg.seriesInstanceUid, sopInstanceUid: linkedSeg.sopInstanceUid }
          : null,
        referencedExportId: linkedSeg ? linkedSeg.exportId : null,
        measurementGroups: [{
          trackingId: 'Brain',
          finding: segSpec.type,
          findingSite: segSpec.anatomicRegion,
          referencedSegmentNumber: 1,
          measurements: [
            { quantity: SR_CODE_VOLUME, value: brainMetrics.volumeMm3, unit: SR_UNIT_MM3 },
            { quantity: SR_CODE_VOLUME, value: brainMetrics.volumeCm3, unit: SR_UNIT_CM3 },
          ],
        }],
        method: {
          app: 'brain-extraction',
          version: appPackage.version,
          algorithmName: `${methodLabel}${extraction.edited ? ' (edited)' : ''}`,
          parameters: paramStr,
        },
        seriesDescription: `Brain volume SR (${methodLabel}) - Neurodesk`,
      });
    } catch (error) {
      if (error?.name !== 'AbortError') {
        status(`PACS SR export failed: ${error.message}`, true);
        log.open();
      }
    } finally {
      refreshPacsSendButtons();
    }
  };
}
let pacsLoading = null;
function loadPacs() {
  pacsLoading ??= Promise.all([
    import('@neurodesk/webapp-components/elements/pacs-panel'),
    import('@neurodesk/webapp-components/pacs'),
  ]).then(([panel, pacs]) => {
    ({ createPacsPanel } = panel);
    ({ DEFAULT_BRAIN_SEGMENT, SR_CODE_VOLUME, SR_UNIT_CM3, SR_UNIT_MM3, computeSegmentVolumes } = pacs);
    setupPacsPanel();
    refreshControls();
  }).catch(error => status(`PACS archive unavailable: ${error.message}. Reload the page to retry.`, true));
}
$('pacsSection').addEventListener('toggle', () => { if ($('pacsSection').open) loadPacs(); });
if ($('pacsSection').open) loadPacs();
window.addEventListener('pagehide', cancel);
// Warm NiiVue only when the user shows intent to open or drop data (never on Save-Data).
let niivuePrefetched = false;
function prefetchNiivue() {
  if (niivuePrefetched || navigator.connection?.saveData) return;
  niivuePrefetched = true;
  void import('@niivue/niivue').catch(() => { niivuePrefetched = false; });
}
window.addEventListener('dragenter', prefetchNiivue, { once: true, passive: true });
for (const target of [picker, exampleControl]) {
  target?.addEventListener('pointerdown', prefetchNiivue, { once: true, passive: true });
  target?.addEventListener('focusin', prefetchNiivue, { once: true });
}
