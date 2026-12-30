import examples from '../examples.json';
import { applyLabelColormap, createExampleSelector } from '@neurodesk/webapp-components/ui';
import { SLICE_TYPE } from '@niivue/niivue';
import { mountViewer } from '@neurodesk/runtime-support/freebrowse-viewer';
import '@neurodesk/webapp-components/styles/imaging-workspace.css';
import { runDcm2niix, readImageFiles } from '@neurodesk/runtime-support/dcm2niix-client';
import { mountImagingWorkspace } from '@neurodesk/webapp-components/core/mount-imaging-workspace';
import { createElement } from '@neurodesk/webapp-components/core';
import { downloadArrayBuffer, downloadFile } from '@neurodesk/webapp-components/file-io/download';
import { writeMz3 } from '@neurodesk/webapp-components/file-io/mesh';
import { Niimath } from '@niivue/niimath';
import {
  bindInfoTooltips,
  createResultList,
  bindFileDrop,
  createInfoDialog,
  createConsole,
  createViewerToolbar,
} from '@neurodesk/webapp-components/ui';
import { registerAppAutomation, registerViewer, createNiivueAdapter } from '@neurodesk/webapp-components/automation';
import { automationArtifacts } from './automation-results.js';
import manifest from '@neurodesk/topofit/manifest';
import { REGIONS, REGION_ATLASES } from '@neurodesk/topofit/regions';
import { parcellationMesh, regionMaskColormap } from './region-view.js';
import { alignViewerVolumes, inflateGzipFile, readFileWorldAffine } from './viewer-geometry.js';

const $ = (id) => document.getElementById(id);
const assetBase = import.meta.env.VITE_TOPOFIT_ASSET_BASE || manifest.base_url;
mountImagingWorkspace({
  controls: '#controls',
  viewer: '#viewer',
  status: '#status',
  title: 'TopoFit',
  subtitle: 'Cortical surfaces, locally in your browser',
  mark: 'T',
  controlsContract: { about: '#aboutBtn', privacy: '#privacyBtn' },
});
const log = createConsole({ id: 'technicalLog' });
$('viewer').append(log);
bindInfoTooltips(document);
const info = createInfoDialog({ id: 'infoDialog' });
$('aboutBtn').onclick = () => info.open('About TopoFit', $('aboutContent'));
$('privacyBtn').onclick = () => info.open('Privacy', $('privacyContent'));

let viewer;
let viewerReady;
let embeddedViewer;
let source;
let sourceAffine = null;
let worker;
let cancelRun;
let busy = false;
let outputs = new Map();
let importedImages = [];
let timer;
let started;
let surfaceAnalysis;
let selectedPatch;
let displayedResult;
let reconstruction;
let operation = 'Reconstruction';
let preparation;
let meshSceneReady = false;
let anatomyIn3D = false;
let viewerBusy = false;
let loadToken = 0;
let viewerLoadChain = Promise.resolve();
let normalArrowWorker;
let normalArrowKey = '';
const visibleMeshes = new Set();
const loadedSurfaces = new Map();
const surfaceStages = new Set(['lh-white', 'rh-white', 'lh-mid', 'rh-mid', 'lh-pial', 'rh-pial']);
const volumeStages = new Set(['qc', 'patch-qc', 'region-mask']);
const isParcellation = (stage) => /^(lh|rh)-\w+-annot$/.test(stage);
const stageLabels = {
  qc: 'Source-grid QC overlay',
  'lh-white': 'Left white surface',
  'rh-white': 'Right white surface',
  'lh-mid': 'Left mid-surface',
  'rh-mid': 'Right mid-surface',
  'lh-pial': 'Left pial surface',
  'rh-pial': 'Right pial surface',
  'lh-normals': 'Left mid-surface normals',
  'rh-normals': 'Right mid-surface normals',
  'patch-qc': 'Cortical patches and normals',
  'patch-coordinates': 'Patch coordinates and normals (RAS)',
  'patch-geometry': 'Paired patch geometry and local normals',
};
const meshColors = {
  'lh-white': [0.35, 0.7, 1, 1],
  'rh-white': [1, 0.7, 0.3, 1],
  'lh-mid': [0.2, 0.85, 0.75, 1],
  'rh-mid': [1, 0.55, 0.65, 1],
  'lh-pial': [0.15, 0.35, 1, 1],
  'rh-pial': [1, 0.25, 0.15, 1],
};
const xrayValue = createElement('span', { id: 'meshXRayValue', text: '0%' });
const xrayInput = createElement('input', {
  id: 'meshXRay',
  type: 'range',
  min: 0,
  max: 1,
  step: 0.05,
  value: 0,
  'aria-label': 'Mesh X-ray',
  oninput: (event) => {
    const value = Number(event.currentTarget.value);
    xrayValue.textContent = `${Math.round(value * 100)}%`;
    if (viewer) viewer.meshXRay = value;
  },
});
const xrayControl = createElement('label', { className: 'nd-opacity-control', hidden: true }, [
  'X-ray',
  xrayInput,
  xrayValue,
]);

const toolbar = createViewerToolbar({
  window: false,
  overlay: false,
  colormap: false,
  download: false,
  screenshot: false,
  views: [],
  actions: [xrayControl],
});
$('viewer').prepend(toolbar);
toolbar.hidden = true;

const results = createResultList({
  element: $('resultList'),
  stageLabels,
  onView: (stage) => void showResult(stage),
  onVisibilityChange: (stage, visible, _result, input) => void setMeshVisible(stage, visible, input),
  onDownload: (stage) => {
    const file = outputs.get(stage);
    if (file) downloadFile(file);
  },
});

for (const id of ['showNormalArrows', 'normalArrowDensity', 'normalArrowLength']) {
  $(id).onchange = () => {
    if ($('normalArrowLength').reportValidity()) void refreshNormalArrows();
  };
}

const arrowName = (hemisphere) => `${hemisphere}.normals-arrows.mz3`;
const isNormalArrow = (mesh) => ['lh', 'rh'].some((hemisphere) => mesh.name === arrowName(hemisphere));

async function removeNormalArrows() {
  for (let index = viewer.meshes.length - 1; index >= 0; index -= 1) {
    if (isNormalArrow(viewer.meshes[index])) await viewer.removeMesh(index);
  }
}

async function refreshNormalArrows() {
  if (!viewer || viewerBusy || busy || !$('normalArrowLength').checkValidity()) return;
  const hemispheres = ['lh', 'rh'].filter((side) => visibleMeshes.has(`${side}-mid`));
  const spacing = Number($('normalArrowDensity').value);
  const length = Number($('normalArrowLength').value);
  const key = $('showNormalArrows').checked && hemispheres.length ? `${hemispheres}:${spacing}:${length}` : '';
  if (key === normalArrowKey) return;
  normalArrowKey = key;
  setViewerBusy(true);
  try {
    await removeNormalArrows();
    if (!key) {
      $('normalArrowStatus').textContent = hemispheres.length ? 'Normal arrows hidden.' : 'Select a mid-surface to plot its normals.';
      return;
    }
    $('normalArrowStatus').textContent = 'Preparing normal arrows…';
    const initialize = !normalArrowWorker;
    normalArrowWorker ||= new Worker(new URL('./normal-arrows-worker.js', import.meta.url), { type: 'module' });
    const arrows = await new Promise((resolve, reject) => {
      normalArrowWorker.onmessage = ({ data }) => data.error ? reject(new Error(data.error)) : resolve(data.arrows);
      normalArrowWorker.onerror = (event) => reject(new Error(event.message || 'Normal arrow worker failed.'));
      normalArrowWorker.postMessage({ hemispheres, spacing, length, ...(initialize ? { surfaces: reconstruction.surfaces } : {}) });
    });
    for (const { hemisphere, bytes } of arrows) {
      const name = arrowName(hemisphere);
      await viewer.addMesh({ url: new File([bytes], name), name, color: [1, 0.85, 0.15, 1], sliceShaderType: 'crosscut' });
    }
    const count = arrows.reduce((sum, arrow) => sum + arrow.count, 0);
    $('normalArrowStatus').textContent = `${count.toLocaleString()} outward ${count === 1 ? 'arrow' : 'arrows'} · ${spacing} mm spacing · ${length} mm length`;
  } catch (error) {
    normalArrowWorker?.terminate();
    normalArrowWorker = null;
    await removeNormalArrows();
    normalArrowKey = '';
    $('showNormalArrows').checked = false;
    $('normalArrowStatus').textContent = `Normal arrows unavailable: ${error.message}`;
  } finally {
    setViewerBusy(false);
  }
}

// Printable STL: niimath simplifies and smooths each surface and writes binary STL directly.
function stlStages() {
  const available = [...surfaceStages].filter((stage) => reconstruction?.surfaces?.vertices[stage.replace('-', '.')]);
  const ticked = available.filter((stage) => visibleMeshes.has(stage));
  return ticked.length ? ticked : available;
}

async function exportStl(stages, reduce, smooth) {
  if (busy || viewerBusy) return;
  operation = 'STL export';
  setBusy(true);
  status(`Preparing ${stages.length} printable ${stages.length === 1 ? 'surface' : 'surfaces'}…`);
  const niimath = new Niimath();
  let cancelled = false;
  const cancel = () => {
    cancelled = true;
    niimath.dispose('STL export cancelled');
  };
  cancelRun = cancel;
  try {
    await niimath.init();
    const files = [];
    for (const stage of stages) {
      if (cancelled) return;
      const surfaceName = stage.replace('-', '.');
      const name = `${surfaceName}.stl`;
      const mz3 = writeMz3(
        reconstruction.surfaces.vertices[surfaceName],
        reconstruction.surfaces.faces[stage.slice(0, 2)],
      );
      const output = await niimath
        .image(mz3, 'in.mz3')
        .args(['-r', String(reduce), '-s', String(smooth), '-v', '0'])
        .run('out.stl');
      if (cancelled) return;
      const bytes = await output.arrayBuffer();
      if (cancelled) return;
      const triangles = bytes.byteLength >= 84 ? new DataView(bytes).getUint32(80, true) : 0;
      if (!triangles || bytes.byteLength !== 84 + triangles * 50) {
        throw new Error(`Simplifying ${name} left no triangles. Keep a larger fraction.`);
      }
      files.push({ name, bytes, triangles });
      status(`Simplifying surface ${files.length} of ${stages.length}…`);
    }
    if (cancelled) return;
    for (const file of files) downloadArrayBuffer(file.bytes, file.name, 'model/stl');
    status(`Saved ${files.map((file) => `${file.name} · ${file.triangles.toLocaleString()} triangles`).join(', ')}`);
  } catch (error) {
    if (!cancelled) status(`STL export failed: ${error instanceof Error ? error.message : String(error)}`, true);
  } finally {
    niimath.dispose();
    if (cancelRun === cancel) cancelRun = null;
    if (!cancelled) setBusy(false);
  }
}

$('stlButton').onclick = () => {
  const stages = stlStages();
  if (!stages.length) return;
  info.open('Save printable STL', $('stlContent'));
  info.body.querySelector('#stlSurfaceList').textContent = stages.map((stage) => stageLabels[stage].toLowerCase()).join(', ');
  info.body.querySelector('#stlSaveButton').onclick = () => {
    const reduce = info.body.querySelector('#stlReduce');
    const smooth = info.body.querySelector('#stlSmooth');
    if (!reduce.reportValidity() || !smooth.reportValidity()) return;
    info.close();
    void exportStl(stages, Number(reduce.value) / 100, Number(smooth.value));
  };
};

const resultControls = () => [...$('resultList').querySelectorAll('button, input')];

function resultLabel(stage) {
  const patch = /^(LH|RH)(\d+)$/.exec(stage);
  if (patch) return `${patch[1] === 'LH' ? 'Left' : 'Right'} flat patch ${Number(patch[2])}`;
  const parcellation = /^(lh|rh)-(\w+)-annot$/.exec(stage);
  if (parcellation) return `${parcellation[1] === 'lh' ? 'Left' : 'Right'} ${REGION_ATLASES[parcellation[2]].name} parcellation`;
  if (stage === 'region-mask') return `${searchRegion()?.name ?? 'Search region'} mask in the cortical ribbon`;
  return stageLabels[stage] || stage;
}

function showPatchMeasurements(patch) {
  selectedPatch = patch;
  $('patchMeasurements').hidden = !patch;
  $('patchCopyStatus').textContent = '';
  $('patchMeasurementTitle').textContent = patch ? resultLabel(patch.patch_id) : '';
  const format = (values, decimals) => values.map((value, axis) => `${'RAS'[axis]} ${value.toFixed(decimals)}`).join(' · ');
  $('patchCenter').value = patch ? format(patch.center_ras_mm, 3) : '';
  $('patchNormal').value = patch ? format(patch.normal_ras, 6) : '';
}

$('copyPatchCoordinates').onclick = async () => {
  if (!selectedPatch) return;
  const patch = selectedPatch;
  try {
    await navigator.clipboard.writeText(JSON.stringify({
      coordinate_system: 'Scanner RAS',
      normal_method: 'Unit fitted-plane normal, oriented white-to-pial',
      ...patch,
    }, null, 2));
    if (selectedPatch === patch) $('patchCopyStatus').textContent = 'Copied full-precision patch measurements.';
  } catch {
    if (selectedPatch === patch) $('patchCopyStatus').textContent = 'Clipboard unavailable. Download Patch coordinates and normals (RAS) instead.';
  }
};

function status(message, error = false) {
  $('statusText').textContent = message;
  $('statusText').classList.toggle('error', error);
  log.log(message, error ? 'error' : 'info');
}

function setBusy(value) {
  busy = value;
  $('freebrowseViewer').inert = value || viewerBusy;
  exampleControl.setDisabled(value);
  for (const input of $('controls').querySelectorAll('input, select')) input.disabled = value || viewerBusy;
  for (const control of resultControls()) control.disabled = value || viewerBusy;
  $('copyPatchCoordinates').disabled = value;
  $('runButton').disabled = value || viewerBusy || !source;
  $('analyzeButton').disabled = value || viewerBusy || !reconstruction;
  $('stlButton').disabled = value || viewerBusy;
  $('cancelButton').hidden = !value;
  if (!value) clearInterval(timer);
}

function setViewerBusy(value) {
  viewerBusy = value;
  if (!value && viewer) syncMeshControls();
  $('freebrowseViewer').inert = value || busy;
  exampleControl.setDisabled(value || busy);
  for (const input of $('controls').querySelectorAll('input, select')) input.disabled = value || busy;
  for (const control of resultControls()) control.disabled = value || busy;
  $('runButton').disabled = value || busy || !source;
  $('analyzeButton').disabled = value || busy || !reconstruction;
  $('stlButton').disabled = value || busy;
}

async function ensureViewer() {
  if (!viewerReady) {
    viewerReady = (async () => {
      embeddedViewer = mountViewer($('freebrowseViewer'), {
        isDragDropEnabled: false,
        backgroundColor: [0.04, 0.06, 0.08, 1],
        meshXRay: Number(xrayInput.value),
        backend: 'webgl2',
      }, { canvasLabel: 'Brain image and cortical surface viewer' });
      viewer = await embeddedViewer.ready;
      toolbar.hidden = false;
      viewer.addEventListener('change', (event) => {
        if (event.detail.property === 'meshXRay') {
          xrayInput.value = String(viewer.meshXRay);
          xrayValue.textContent = `${Math.round(viewer.meshXRay * 100)}%`;
        }
      });
      viewer.addEventListener('volumeRemoved', () => { meshSceneReady = false; });
      viewer.addEventListener('documentLoaded', () => { meshSceneReady = false; });
      for (const event of ['meshRemoved', 'meshUpdated']) {
        viewer.addEventListener(event, ({ detail }) => {
          if (!viewerBusy && isNormalArrow(detail.mesh) && (event === 'meshRemoved' || detail.mesh.opacity === 0)) $('showNormalArrows').checked = false;
        });
      }
      viewer.addEventListener('volumeUpdated', ({ detail: { volume, changes } }) => {
        if (viewerBusy || busy || !viewer.meshes.length || volume.name !== source?.name || (changes.opacity === undefined && changes.visible === undefined)) return;
        anatomyIn3D = volume.visible !== false && volume.opacity > 0;
        viewer.setClipPlane([anatomyIn3D ? 2 : -1, 0, 0]);
      });
      viewer.addEventListener('locationChange', (event) => {
        $('location').textContent = event.detail.string;
      });
      for (const event of ['meshLoaded', 'meshRemoved', 'meshUpdated', 'volumeLoaded', 'volumeRemoved', 'volumeUpdated']) {
        viewer.addEventListener(event, () => queueMicrotask(syncMeshControls));
      }
      registerViewer('image', createNiivueAdapter(viewer, {
        tabs: {
          list: () => [{ id: 'source', label: 'Source image', active: !displayedResult && !meshSceneReady }, ...[...outputs.keys()].filter((id) => volumeStages.has(id) || isParcellation(id) || surfaceStages.has(id)).map((id) => ({ id, label: resultLabel(id), active: surfaceStages.has(id) ? visibleMeshes.has(id) : displayedResult === id }))],
          select: (id) => id === 'source' ? showSource() : showResult(id),
        },
        regions: { list: () => Object.values(surfaceAnalysis?.flat_patches ?? {}).map((patch) => ({ id: patch.patch_id, name: patch.patch_id, ...patch })) },
      }));
      return viewer;
    })().catch((error) => {
      embeddedViewer?.destroy();
      viewerReady = null;
      viewer = null;
      throw error;
    });
  }
  return viewerReady;
}

function syncMeshControls() {
  if (viewerBusy) return;
  visibleMeshes.clear();
  for (const stage of surfaceStages) {
    const mesh = viewer.meshes.find((mesh) => mesh.name === outputs.get(stage)?.name);
    const visible = !!mesh && mesh.opacity > 0;
    if (visible) visibleMeshes.add(stage);
    const input = $('resultList').querySelector(`input[aria-label="Show ${stageLabels[stage]}"]`);
    if (input) input.checked = visible;
  }
  xrayControl.hidden = visibleMeshes.size === 0;
  if (!displayedResult) {
    $('imageLabel').textContent = visibleMeshes.size
      ? Object.keys(meshColors).filter((id) => visibleMeshes.has(id)).map((id) => stageLabels[id]).join(' · ').toUpperCase()
      : viewer.volumes.some((volume) => volume.name === source?.name) ? 'ORIGINAL IMAGE' : 'VIEWER SCENE';
  }
  if (displayedResult) {
    const files = volumeStages.has(displayedResult) ? viewer.volumes : viewer.meshes;
    const displayed = files.find((file) => file.name === outputs.get(displayedResult)?.name);
    if (!displayed || displayed.opacity === 0 || displayed.visible === false) {
      showPatchMeasurements(null);
      displayedResult = null;
      $('imageLabel').textContent = 'VIEWER SCENE';
    }
  }
  queueMicrotask(() => void refreshNormalArrows());
}

async function resetMeshes(nv) {
  displayedResult = null;
  showPatchMeasurements(null);
  await nv.removeAllMeshes();
  loadedSurfaces.clear();
  normalArrowKey = '';
  $('normalArrowStatus').textContent = 'Select a mid-surface to plot its normals.';
  visibleMeshes.clear();
  meshSceneReady = false;
  xrayControl.hidden = true;
  for (const input of $('resultList').querySelectorAll('.nd-result-visibility input')) input.checked = false;
}

async function loadResultSurfaces() {
  const nv = await ensureViewer();
  setViewerBusy(true);
  try {
    const surfaceFiles = new Map([...outputs.values()]
      .filter((file) => file.type === 'application/vnd.freesurfer.surface')
      .map((file) => [file.name, file]));
    for (const name of nv.meshes.map((mesh) => mesh.name).filter((name) => name.endsWith('.annot'))) {
      await nv.removeMesh(nv.meshes.findIndex((mesh) => mesh.name === name));
    }
    for (let index = nv.meshes.length - 1; index >= 0; index -= 1) {
      const name = nv.meshes[index].name;
      if (loadedSurfaces.has(name) && loadedSurfaces.get(name) !== surfaceFiles.get(name)) {
        await nv.removeMesh(index);
        loadedSurfaces.delete(name);
      }
    }
    nv.meshThicknessOn2D = 1;
    for (const [stage, file] of outputs) {
      if (file.type !== 'application/vnd.freesurfer.surface' || nv.meshes.some((mesh) => mesh.name === file.name)) continue;
      await nv.addMesh({
        url: file,
        name: file.name,
        opacity: 0,
        sliceShaderType: 'crosscut',
        color: meshColors[stage] || [1, 0.85, 0, 1],
      });
      loadedSurfaces.set(file.name, file);
    }
  } catch (error) {
    $('viewerError').hidden = false;
    $('viewerError').textContent = `Visualization unavailable: ${error.message}. Downloads remain available.`;
  } finally {
    setViewerBusy(false);
  }
}

function serializeViewerLoad(task) {
  const queued = viewerLoadChain.catch(() => {}).then(task);
  viewerLoadChain = queued.catch(() => {});
  return queued;
}

function volumeOverlayEntry(stage, file) {
  const overlay = stage === 'patch-qc' ? { colormap: 'hot', calMin: 1, calMax: 4095, isTransparentBelowCalMin: true } : {};
  return { url: file, name: file.name, opacity: stage === 'region-mask' ? 0.6 : 0.75, ...overlay };
}

const inflatedViewerFiles = new WeakMap();
const GZIP_DECODE_ERROR_PATTERN = /decompress|gzip|crc|data check|incorrect|zlib|deflate|corrupt|invalid/i;

async function loadVolumesWithGzipFallback(nv, entries, isCurrent = () => true) {
  const resolveEntries = () => entries.map((entry) => (
    entry?.url instanceof Blob && inflatedViewerFiles.has(entry.url)
      ? { ...entry, url: inflatedViewerFiles.get(entry.url) }
      : entry
  ));
  try {
    await nv.loadVolumes(resolveEntries());
  } catch (error) {
    if (!isCurrent() || !GZIP_DECODE_ERROR_PATTERN.test(String(error?.message ?? error))) throw error;
    let recovered = false;
    for (const entry of entries) {
      if (!(entry?.url instanceof Blob) || inflatedViewerFiles.has(entry.url)) continue;
      let inflated = null;
      try {
        inflated = await inflateGzipFile(entry.url, { isCurrent });
      } catch {
        inflated = null;
      }
      if (!isCurrent()) throw error;
      if (inflated) {
        inflatedViewerFiles.set(entry.url, inflated);
        recovered = true;
      }
    }
    if (!recovered) throw error;
    await nv.loadVolumes(resolveEntries());
  }
}

async function restorePreviousSource(nv, snapshot = null) {
  const previousResult = snapshot?.displayedResult ?? null;
  const overlayFile = previousResult && volumeStages.has(previousResult) ? outputs.get(previousResult) : null;
  if (source) {
    const entries = overlayFile
      ? [{ url: source, name: source.name }, volumeOverlayEntry(previousResult, overlayFile)]
      : [{ url: source, name: source.name }];
    await loadVolumesWithGzipFallback(nv, entries, () => true);
    await alignViewerVolumes(nv, () => true, sourceAffine ? [sourceAffine] : []);
    if (overlayFile && previousResult === 'region-mask') {
      await applyLabelColormap(nv, 1, regionMaskColormap(searchRegion().name));
    }
    if (snapshot) {
      const keepLabel = Boolean(overlayFile || !snapshot.meshesCleared);
      anatomyIn3D = snapshot.anatomyIn3D;
      displayedResult = overlayFile ? previousResult : (snapshot.meshesCleared ? null : snapshot.displayedResult);
      $('imageLabel').textContent = keepLabel ? snapshot.imageLabel : 'ORIGINAL IMAGE';
      if (overlayFile && previousResult === 'patch-qc') {
        const firstPatch = Object.values(surfaceAnalysis?.flat_patches || {})[0];
        if (firstPatch) showPatchMeasurements(firstPatch);
      }
    }
  } else {
    await nv.removeAllVolumes();
  }
  nv.drawScene();
  nv.createOnLocationChange?.();
}

function loadSceneVolumes(nv, entries, { isCurrent = () => true, expectedAffines = sourceAffine ? [sourceAffine] : [] } = {}) {
  return serializeViewerLoad(async () => {
    if (!isCurrent()) return false;
    await loadVolumesWithGzipFallback(nv, entries, isCurrent);
    if (!isCurrent()) return false;
    return alignViewerVolumes(nv, isCurrent, expectedAffines);
  });
}

// The parcellation meshes lie on the mid-surface, so any other scene hides them.
async function hideParcellations(nv, except = null) {
  for (const [index, mesh] of nv.meshes.entries()) {
    if (mesh.name.endsWith('.annot') && mesh.name !== except && mesh.opacity > 0) await nv.setMesh(index, { opacity: 0 });
  }
}

async function showSource({
  file = source,
  affine = sourceAffine,
  reset = false,
  isCurrent = () => true,
  restoreOnAbort = false,
  onCommit = null,
} = {}) {
  const nv = await ensureViewer();
  if (!isCurrent()) return false;
  return serializeViewerLoad(async () => {
    if (!isCurrent()) return false;
    const snapshot = {
      displayedResult,
      imageLabel: $('imageLabel').textContent,
      anatomyIn3D,
      meshesCleared: false,
    };
    const rollbackOnCancel = async () => {
      if (restoreOnAbort) await restorePreviousSource(nv, snapshot);
      return false;
    };
    try {
      await loadVolumesWithGzipFallback(nv, [{ url: file, name: file.name }], isCurrent);
      if (!isCurrent()) return rollbackOnCancel();
      if (!await alignViewerVolumes(nv, isCurrent, affine ? [affine] : [])) return rollbackOnCancel();
      if (reset) {
        snapshot.meshesCleared = true;
        anatomyIn3D = false;
        await resetMeshes(nv);
        if (!isCurrent()) return rollbackOnCancel();
      }
      await hideParcellations(nv);
      if (!isCurrent()) return rollbackOnCancel();
      if (volumeStages.has(displayedResult)) showPatchMeasurements(null);
      if (isParcellation(displayedResult) || volumeStages.has(displayedResult)) displayedResult = null;
      nv.setClipPlane([2, 0, 0]);
      nv.drawScene();
      nv.createOnLocationChange?.();
      $('emptyState').hidden = true;
      $('imageLabel').textContent = 'ORIGINAL IMAGE';
      onCommit?.();
      return true;
    } catch (error) {
      if (restoreOnAbort) {
        await restorePreviousSource(nv, snapshot).catch(() => {});
      }
      throw error;
    }
  });
}

async function setMeshVisible(stage, visible, input) {
  const file = outputs.get(stage);
  if (!file || !surfaceStages.has(stage) || viewerBusy || busy) {
    input.checked = !visible;
    return;
  }
  setViewerBusy(true);
  try {
    const nv = await ensureViewer();
    if (visible) {
      if (volumeStages.has(displayedResult)) {
        await loadSceneVolumes(nv, [{ url: source, name: source.name }]);
      }
      await hideParcellations(nv);
      displayedResult = null;
      showPatchMeasurements(null);
      nv.meshThicknessOn2D = 1;
      nv.setClipPlane([anatomyIn3D ? 2 : -1, 0, 0]);
      meshSceneReady = true;
    }
    const index = nv.meshes.findIndex((mesh) => mesh.name === file.name);
    if (index < 0) {
      if (visible) await nv.addMesh({ url: file, name: file.name, color: meshColors[stage], sliceShaderType: 'crosscut' });
    } else {
      await nv.setMesh(index, { opacity: visible ? 1 : 0 });
    }
    nv.drawScene();
    $('emptyState').hidden = true;
    $('viewerError').hidden = true;
  } catch (error) {
    input.checked = !visible;
    $('viewerError').hidden = false;
    $('viewerError').textContent = `Visualization unavailable: ${error.message}. Downloads remain available.`;
  } finally {
    setViewerBusy(false);
  }
}

async function showResult(stage, { duringRun = false } = {}) {
  const file = outputs.get(stage);
  if (!file || (busy && !duringRun)) return;
  if (file.type === 'application/json' || file.type === 'text/csv') {
    const content = document.createElement('pre');
    content.className = 'nd-console-output';
    const text = await file.text();
    content.textContent = text.length > 16000 ? `${text.slice(0, 16000)}\n\nPreview truncated. Download the complete file.` : file.type === 'application/json' ? JSON.stringify(JSON.parse(text), null, 2) : text;
    info.open(resultLabel(stage), content, { wide: true });
    return;
  }
  if (viewerBusy) return;
  setViewerBusy(true);
  try {
    const nv = await ensureViewer();
    showPatchMeasurements(null);
    await hideParcellations(nv, isParcellation(stage) ? file.name : null);
    if (volumeStages.has(stage)) {
      nv.setClipPlane([2, 0, 0]);
      await loadSceneVolumes(nv, [{ url: source, name: source.name }, volumeOverlayEntry(stage, file)]);
      if (stage === 'region-mask') await applyLabelColormap(nv, 1, regionMaskColormap(searchRegion().name));
      nv.sliceType = SLICE_TYPE.MULTIPLANAR;
      $('imageLabel').textContent = stage === 'region-mask' ? `${searchRegion().name} SEARCH REGION · LEFT BLUE · RIGHT ORANGE`
        : stage === 'patch-qc' ? 'PATCHES · WHITE 2400 · PIAL 2700 · MID 3000 · NORMAL 4095' : 'ORIGINAL IMAGE · TOPOFIT QC';
      displayedResult = stage;
      const firstPatch = stage === 'patch-qc' && Object.values(surfaceAnalysis?.flat_patches || {})[0];
      if (firstPatch) {
        nv.setCrosshairPos(firstPatch.center_ras_mm);
        showPatchMeasurements(firstPatch);
      }
      if (stage === 'region-mask') {
        const views = await Promise.all(['lh', 'rh'].map(parcellationView));
        const centroid = views.map((view) => view?.centroid).find(Boolean);
        if (centroid) nv.setCrosshairPos(centroid);
      }
    } else if (isParcellation(stage)) {
      const hemisphere = stage.slice(0, 2);
      const view = await parcellationView(hemisphere);
      nv.meshThicknessOn2D = 1;
      nv.setClipPlane([anatomyIn3D ? 2 : -1, 0, 0]);
      await loadSceneVolumes(nv, [{ url: source, name: source.name }]);
      let index = nv.meshes.findIndex((mesh) => mesh.name === file.name);
      if (index >= 0 && parcellationMeshFiles.get(file.name) !== file) {
        await nv.removeMesh(index);
        index = -1;
      }
      if (index < 0) {
        await nv.addMesh({ url: new File([view.bytes], `${file.name}.mz3`), name: file.name, sliceShaderType: 'crosscut' });
        index = nv.meshes.findIndex((mesh) => mesh.name === file.name);
        // NiiVue logs a mesh it cannot decode and resolves without adding it.
        if (index < 0 || !nv.meshes[index].positions?.length) throw new Error('the viewer could not draw the parcellation');
        parcellationMeshFiles.set(file.name, file);
      }
      await nv.setMesh(index, { opacity: 1 });
      // The hemisphere's own surfaces would cover the parcellation; their checkboxes follow.
      for (const surface of ['white', 'mid', 'pial']) {
        const covering = nv.meshes.findIndex((mesh) => mesh.name === outputs.get(`${hemisphere}-${surface}`)?.name);
        if (covering >= 0 && nv.meshes[covering].opacity > 0) await nv.setMesh(covering, { opacity: 0 });
      }
      meshSceneReady = true;
      displayedResult = stage;
      if (view.centroid) nv.setCrosshairPos(view.centroid);
      if (view.camera) {
        nv.azimuth = view.camera.azimuth;
        nv.elevation = view.camera.elevation;
      }
      $('imageLabel').textContent = `${resultLabel(stage)} · ${searchRegion().name} in full colour · patches white`;
    } else {
      const patch = surfaceAnalysis?.flat_patches?.[stage];
      nv.meshThicknessOn2D = 1;
      // Hide the MRI in 3D until the user explicitly shows it in FreeBrowse.
      nv.setClipPlane([anatomyIn3D ? 2 : -1, 0, 0]);
      await loadSceneVolumes(nv, [{ url: source, name: source.name }]);
      let index = nv.meshes.findIndex((mesh) => mesh.name === file.name);
      if (index < 0) {
        await nv.addMesh({
          url: file,
          name: file.name,
          sliceShaderType: 'crosscut',
          ...(meshColors[stage] ? { color: meshColors[stage] } : {}),
          ...(patch ? { color: [1, 0.85, 0, 1] } : {}),
        });
        index = nv.meshes.findIndex((mesh) => mesh.name === file.name);
      }
      await nv.setMesh(index, { opacity: 1 });
      meshSceneReady = surfaceStages.has(stage);
      displayedResult = surfaceStages.has(stage) ? null : stage;
      if (surfaceStages.has(stage)) {
        const mesh = nv.meshes[index];
        nv.setCrosshairPos([0, 1, 2].map((axis) => (mesh.extentsMin[axis] + mesh.extentsMax[axis]) / 2));
      }
      $('imageLabel').textContent = resultLabel(stage);
      if (patch) {
        showPatchMeasurements(patch);
        nv.setCrosshairPos(patch.center_ras_mm);
        $('imageLabel').textContent = `${resultLabel(stage)} · ${patch.area_mm2.toFixed(1)} mm² · RMS ${patch.rms_distance_mm.toFixed(3)} mm`;
      }
    }
    nv.drawScene();
    $('viewerError').hidden = true;
  } catch (error) {
    $('viewerError').hidden = false;
    $('viewerError').textContent = `Visualization unavailable: ${error.message}. Downloads remain available.`;
  } finally {
    setViewerBusy(false);
  }
}

async function load(file, { signal } = {}) {
  if (!file || busy || viewerBusy) return false;
  const token = ++loadToken;
  const isCurrent = () => token === loadToken && !signal?.aborted;
  const onAbort = () => {
    if (token === loadToken) {
      loadToken += 1;
      setBusy(false);
    }
  };
  signal?.addEventListener('abort', onAbort, { once: true });
  operation = 'Image load';
  setBusy(true);
  try {
    if (!/\.nii(\.gz)?$/i.test(file.name)) throw new Error('Choose a .nii or .nii.gz image.');
    const affine = await readFileWorldAffine(file, { isCurrent });
    if (!isCurrent() || !affine) return false;
    const committed = await showSource({
      file,
      affine,
      reset: true,
      isCurrent,
      restoreOnAbort: true,
      onCommit: () => {
        showPatchMeasurements(null);
        source = file;
        sourceAffine = affine;
        reconstruction = null;
        normalArrowWorker?.terminate();
        normalArrowWorker = null;
        $('showNormalArrows').checked = false;
        $('normalArrowStatus').textContent = 'Select a mid-surface to plot its normals.';
        outputs = new Map();
        results.render();
        $('stlButton').hidden = true;
        $('outputSection').open = false;
        $('fileInfo').hidden = false;
        $('fileInfo').textContent = file.name;
        $('dropZone').classList.add('has-files');
        $('progress').value = 0;
        $('imageLabel').textContent = 'ORIGINAL IMAGE';
        status('Image loaded · ready to reconstruct');
      },
    });
    return committed;
  } catch (error) {
    if (isCurrent()) status(error.message, true);
    return false;
  } finally {
    signal?.removeEventListener('abort', onAbort);
    if (token === loadToken) setBusy(false);
  }
}

async function importFiles(filesPromise) {
  exampleControl.cancel();
  if (busy || viewerBusy) return;
  const token = ++loadToken;
  const isCurrent = () => token === loadToken;
  operation = 'Image load';
  setBusy(true);
  status('Reading images · converting DICOM if needed…');
  try {
    const images = await readImageFiles(await filesPromise);
    if (!isCurrent()) return;
    if (!images.length) throw new Error('Choose a NIfTI image or complete DICOM series.');
    importedImages = images;
    $('seriesSelect').replaceChildren(...images.map((file, index) => new Option(file.name, String(index))));
    $('seriesSelect').hidden = images.length < 2;
    setBusy(false);
    await load(images[0]);
  } catch (error) {
    if (!isCurrent()) return;
    status(error.message, true);
    setBusy(false);
  }
}

$('imageInput').onchange = () => {
  const files = Array.from($('imageInput').files);
  $('imageInput').value = '';
  if (files.length) void importFiles(Promise.resolve(files));
};
$('seriesSelect').onchange = () => void load(importedImages[Number($('seriesSelect').value)]);
bindFileDrop($('dropZone'), (files) => void importFiles(files));
const exampleControl = createExampleSelector({
  examples,
  onLoad: async (_example, { fetchFiles, assertCurrent, signal }) => {
    const files = await fetchFiles();
    assertCurrent();
    const loaded = await load(files[0], { signal });
    assertCurrent();
    if (!loaded) throw new Error('The example image could not be loaded.');
  },
  onStatus: status,
});
$('exampleControl').replaceWith(exampleControl);


$('findPatches').onchange = () => { $('patchSettings').hidden = !$('findPatches').checked; };
$('patchRegion').onchange = () => { $('patchRoiField').hidden = $('patchRegion').value !== 'roi'; };
{
  const groups = new Map();
  for (const region of REGIONS) {
    if (!groups.has(region.group)) groups.set(region.group, createElement('optgroup', { label: region.group }));
    groups.get(region.group).append(createElement('option', { value: region.id, text: region.name }));
  }
  $('patchRegion').append(...groups.values());
}
// The named region of the displayed results, or undefined for a whole-cortex or ROI search.
const searchRegion = () => REGIONS.find(({ id }) => id === surfaceAnalysis?.flat_patch_definition?.region);
const parcellationViews = new Map();
const parcellationMeshFiles = new Map();

// A hemisphere's parcellation mesh, built once per set of results.
async function parcellationView(hemisphere) {
  const stage = [...outputs.keys()].find((id) => isParcellation(id) && id.startsWith(`${hemisphere}-`));
  const region = searchRegion();
  if (!stage || !region || !reconstruction) return null;
  const file = outputs.get(stage);
  if (parcellationViews.get(stage)?.file !== file) {
    const geometry = outputs.get('patch-geometry');
    const patches = geometry ? JSON.parse(await geometry.text()).patches : {};
    const patchVertices = new Set(Object.entries(patches)
      .filter(([id]) => id.startsWith(hemisphere.toUpperCase()))
      .flatMap(([, patch]) => patch.vertex_indices));
    parcellationViews.set(stage, {
      file,
      ...parcellationMesh({
        annotation: await file.arrayBuffer(),
        white: reconstruction.surfaces.vertices[`${hemisphere}.white`],
        pial: reconstruction.surfaces.vertices[`${hemisphere}.pial`],
        faces: reconstruction.surfaces.faces[hemisphere],
        region: new Set(region.labels),
        patchVertices,
      }),
    });
  }
  return parcellationViews.get(stage);
}
const namedRegion = () => $('findPatches').checked && !['cortex', 'roi'].includes($('patchRegion').value) ? $('patchRegion').value : 'cortex';

// localStorage may be unavailable (privacy modes); the app then keeps defaults.
const stored = {
  get: (key) => { try { return localStorage.getItem(key); } catch { return null; } },
  set: (key, value) => { try { localStorage.setItem(key, value); } catch { /* unavailable */ } },
  remove: (key) => { try { localStorage.removeItem(key); } catch { /* unavailable */ } },
};
const PARALLEL_PREFERENCE = 'topofit.parallelHemispheres';
// Every running parallel reconstruction writes its own key and holds a Web Lock of the
// same id. An out-of-memory crash kills the tab before anything in-page can react, but
// the browser then releases its locks: a key whose lock nobody holds belongs to a crashed
// run, while one whose lock is held is still running in another tab. One key per run
// keeps every write a single set or remove, so tabs never overwrite each other's runs.
const PARALLEL_RUN_PREFIX = 'topofit.parallelRun.';
const parallelRunLock = (id) => `topofit-parallel-run-${id}`;
let parallelRun = null;

function listedParallelRuns() {
  try {
    return Object.keys(localStorage).filter((key) => key.startsWith(PARALLEL_RUN_PREFIX)).map((key) => key.slice(PARALLEL_RUN_PREFIX.length));
  } catch {
    return [];
  }
}

// The lock is taken before the key is written and released after it is removed, so a
// tab that sees a key without a held lock is looking at a run that cannot finish.
async function startParallelRun() {
  const id = crypto.randomUUID();
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  if (navigator.locks) await new Promise((acquired) => navigator.locks.request(parallelRunLock(id), () => { acquired(); return held; }));
  stored.set(PARALLEL_RUN_PREFIX + id, String(Date.now()));
  parallelRun = { id, release };
}

function endParallelRun() {
  if (!parallelRun) return;
  stored.remove(PARALLEL_RUN_PREFIX + parallelRun.id);
  parallelRun.release();
  parallelRun = null;
}

async function recoverFromCrashedParallelRun(option) {
  const listed = listedParallelRuns();
  if (!listed.length) return;
  const held = new Set(navigator.locks ? (await navigator.locks.query()).held.map((lock) => lock.name) : []);
  const crashed = listed.filter((id) => !held.has(parallelRunLock(id)) && stored.get(PARALLEL_RUN_PREFIX + id) !== null);
  if (!crashed.length) return;
  for (const id of crashed) stored.remove(PARALLEL_RUN_PREFIX + id);
  option.checked = false;
  stored.set(PARALLEL_PREFERENCE, 'false');
  status('The last parallel reconstruction did not finish; hemispheres now run one at a time (Advanced settings).');
}

{
  const option = $('parallelHemispheres');
  const saved = stored.get(PARALLEL_PREFERENCE);
  option.checked = saved === null ? !(navigator.deviceMemory < 8) : saved === 'true';
  option.onchange = () => stored.set(PARALLEL_PREFERENCE, String(option.checked));
  void recoverFromCrashedParallelRun(option);
}

async function run(analysisOnly = false, { signal, progress = () => {}, roiFile } = {}) {
  signal?.throwIfAborted();
  if (!source || busy || viewerBusy || (analysisOnly && !reconstruction)) throw new Error('Load an image and wait for the current operation to finish.');
  if (analysisOnly && !$('estimateNormals').checked && !$('findPatches').checked) {
    $('surfaceAnalysisSettings').open = true;
    status('Choose normals, flat patches, or both.', true);
    return;
  }
  if ($('findPatches').checked) {
    const invalid = [...$('surfaceAnalysisSettings').querySelectorAll('input[type="number"]')].find((input) => !input.checkValidity());
    if (invalid) {
      for (let section = invalid.closest('details'); section; section = section.parentElement.closest('details')) section.open = true;
      invalid.reportValidity();
      return;
    }
  }
  const currentPreparation = {};
  preparation = currentPreparation;
  operation = analysisOnly ? 'Surface analysis' : 'Reconstruction';
  let roiBuffer;
  if ($('findPatches').checked && $('patchRegion').value === 'roi') {
    setBusy(true);
    try {
      const images = roiFile ? [roiFile] : await readImageFiles(Array.from($('patchRoi').files));
      if (images.length !== 1) throw new Error('Choose one ROI mask on the input image grid.');
      roiBuffer = await images[0].arrayBuffer();
    } catch (error) {
      if (preparation !== currentPreparation) return;
      $('surfaceAnalysisSettings').open = true;
      $('patchQuality').open = true;
      status(error.message, true);
      setBusy(false);
      throw error;
    }
  }
  if (signal?.aborted) {
    setBusy(false);
    signal.throwIfAborted();
  }
  if (preparation !== currentPreparation) throw new DOMException('Cancelled', 'AbortError');
  if (!analysisOnly) {
    reconstruction = null;
    outputs = new Map();
    results.render();
    $('stlButton').hidden = true;
  }
  setBusy(true);
  $('progress').value = 0;
  $('elapsed').textContent = '0 s';
  started = performance.now();
  timer = setInterval(() => {
    $('elapsed').textContent = `${Math.round((performance.now() - started) / 1000)} s`;
  }, 1000);
  try {
    if (!analysisOnly) await showSource({ reset: true, isCurrent: () => busy && preparation === currentPreparation });
  } catch (error) {
    $('viewerError').hidden = false;
    $('viewerError').textContent = `Visualization unavailable: ${error.message}. Reconstruction can continue.`;
  }
  if (!busy || preparation !== currentPreparation) throw new DOMException('Cancelled', 'AbortError');
  if (signal?.aborted) {
    setBusy(false);
    signal.throwIfAborted();
  }
  const hemispheres = $('parallelHemispheres').checked ? 'parallel' : 'sequential';
  const attempt = (mode) => new Promise((resolve, reject) => {
    worker = analysisOnly
      ? new Worker(new URL('./analysis-worker.js', import.meta.url), { type: 'module' })
      : new Worker(new URL('./inference-worker.js', import.meta.url), { type: 'module' });
    const active = worker;
    let settled = false;
    const finish = (error, data) => {
      if (settled) return;
      settled = true;
      active.terminate();
      if (worker === active) worker = null;
      signal?.removeEventListener('abort', cancel);
      cancelRun = null;
      if (error) reject(error);
      else resolve(data);
    };
    const cancel = () => {
      status(`${operation} cancelled.`);
      finish(signal?.reason ?? new DOMException('Cancelled', 'AbortError'));
    };
    cancelRun = cancel;
    signal?.addEventListener('abort', cancel, { once: true });
    worker.onmessage = async ({ data }) => {
      if (worker !== active) return;
      try {
        if (data.type === 'progress') {
          $('progress').value = data.value;
          status(data.message);
          progress({ message: data.message, value: data.value });
        }
        if (data.type === 'error') {
          status(data.message, true);
          finish(Object.assign(new Error(data.message), { hemisphereFailure: Boolean(data.hemisphereFailure) }));
        }
        if (data.type === 'result') {
          showPatchMeasurements(null);
          surfaceAnalysis = data.provenance.surfaceAnalysis;
          if (analysisOnly) outputs = new Map(reconstruction.files);
          for (const output of data.files) {
            if (output.id.endsWith('-registration')) continue;
            if (output.id === 'surface-analysis' || output.id === 'provenance') {
              const title = output.id === 'surface-analysis' ? 'Surface analysis measurements' : 'Processing manifest';
              log.log(`${title}\n${new TextDecoder().decode(output.bytes)}`);
              continue;
            }
            outputs.set(output.id, new File([output.bytes], output.name, { type: output.mediaType }));
          }
          if (!analysisOnly && data.surfaces) {
            normalArrowWorker?.terminate();
            normalArrowWorker = null;
            reconstruction = {
              surfaces: data.surfaces,
              provenance: data.provenance,
              files: new Map([...outputs].filter(([id]) => surfaceStages.has(id) || id === 'qc')),
            };
          }
          results.render(Object.fromEntries([...outputs.keys()].map((id) => [
            id,
            surfaceStages.has(id) ? { visible: false, viewable: true } : { description: resultLabel(id) },
          ])));
          $('stlButton').hidden = !reconstruction;
          $('outputSection').open = true;
          $('progress').value = 1;
          status(analysisOnly ? `Surface analysis ready · ${Math.round(data.elapsedSeconds)} s` : `Surfaces ready · ${data.provenance.surfaceVertices.toLocaleString()} vertices per hemisphere · ${Math.round(data.elapsedSeconds)} s`);
          if (surfaceAnalysis?.flat_patch_status === 'NO_PATCH_MEETS_CRITERIA') status(['cortex', 'roi'].includes(surfaceAnalysis.flat_patch_definition.region) ? 'Surfaces ready · no cortical patch meets the selected criteria' : 'Surfaces ready · no patch fits the search region; try a smaller patch radius');
          await loadResultSurfaces();
          await showResult(outputs.has('patch-qc') ? 'patch-qc' : 'qc', { duringRun: true });
          finish(null, { artifacts: automationArtifacts(data.files), provenance: data.provenance, measurements: { elapsedSeconds: data.elapsedSeconds, ...(data.provenance.surfaceAnalysis ? { surfaceAnalysis: data.provenance.surfaceAnalysis } : {}) } });
        }
      } catch (error) {
        status(error.message, true);
        finish(error);
      }
    };
    worker.onerror = (event) => {
      if (worker !== active) return;
      status(`${operation} stopped: ${event.message || 'worker failure'}`, true);
      finish(new Error(event.message || 'Worker failure'));
    };
    worker.onmessageerror = () => finish(new Error('Worker returned an unreadable result'));
    worker.postMessage({
      file: source,
      ...(analysisOnly ? { surfaces: reconstruction.surfaces, provenance: reconstruction.provenance } : {}),
      model: $('model').value,
      conform: $('conform').checked,
      hemispheres: mode,
      overlayThickness: Number($('thickness').value),
      estimateNormals: $('estimateNormals').checked,
      patches: $('findPatches').checked ? {
        count: Number($('patchCount').value),
        radius: Number($('patchRadius').value),
        hemisphere: $('patchHemisphere').value,
        maxRms: Number($('patchMaxRms').value),
        minAreaFraction: Number($('patchMinArea').value),
      } : null,
      roiBuffer,
      region: namedRegion(),
      assetBase,
    });
  });
  try {
    try {
      if (!analysisOnly && hemispheres === 'parallel') await startParallelRun();
      return await attempt(hemispheres);
    } catch (error) {
      // A hemisphere worker died mid-run (typically a wasm allocation failure). The
      // saved preference is left alone because the failure may be transient.
      if (!error.hemisphereFailure || hemispheres !== 'parallel' || preparation !== currentPreparation) throw error;
      signal?.throwIfAborted();
      endParallelRun();
      $('progress').value = 0;
      status('Parallel reconstruction failed; retrying one hemisphere at a time…');
      return await attempt('sequential');
    }
  } finally {
    endParallelRun();
    setBusy(false);
  }
}

$('runButton').onclick = () => void run().catch((error) => { if (error.name !== 'AbortError') status(error.message, true); });
$('analyzeButton').onclick = () => void run(true).catch((error) => { if (error.name !== 'AbortError') status(error.message, true); });

$('cancelButton').onclick = () => {
  exampleControl.cancel();
  loadToken += 1;
  cancelRun?.();
  preparation = null;
  worker?.terminate();
  worker = null;
  setBusy(false);
  $('progress').value = 0;
  status(`${operation} cancelled. ${reconstruction ? 'Your reconstructed surfaces remain available.' : 'Your original image is unchanged.'}`);
};
window.addEventListener('pagehide', (event) => {
  if (event.persisted) return;
  endParallelRun();
  cancelRun?.();
  normalArrowWorker?.terminate();
  exampleControl.destroy();
  worker?.terminate();
  embeddedViewer?.destroy();
});


registerAppAutomation({
  app: 'topofit',
  convertDicom: runDcm2niix,
  operations: {
    reconstruct: async ({ inputs, parameters, signal, progress }) => {
      signal.throwIfAborted();
      if (busy || viewerBusy) throw new Error('Wait for the current operation to finish.');
      exampleControl.cancel();
      const loaded = await load(inputs.image[0], { signal });
      signal.throwIfAborted();
      if (!loaded) throw new Error('The image could not be loaded.');
      for (const id of ['conform', 'estimateNormals', 'findPatches']) $(id).checked = parameters[id];
      if (parameters.parallelHemispheres !== undefined) $('parallelHemispheres').checked = parameters.parallelHemispheres;
      for (const id of ['model', 'thickness', 'patchCount', 'patchRadius', 'patchHemisphere', 'patchMaxRms', 'patchMinArea']) $(id).value = String(parameters[id]);
      $('patchRegion').value = inputs.roi.length ? 'roi' : parameters.patchRegion;
      $('patchSettings').hidden = !parameters.findPatches;
      $('patchRoiField').hidden = !inputs.roi.length;
      if (inputs.roi.length && !parameters.findPatches) throw new Error('An ROI requires findPatches to be enabled.');
      if (parameters.patchRegion !== 'cortex' && !parameters.findPatches) throw new Error('A named patchRegion requires findPatches to be enabled.');
      if (parameters.patchRegion !== 'cortex' && inputs.roi.length) throw new Error('Choose a named patchRegion or an ROI, not both.');
      return run(false, { signal, progress, roiFile: inputs.roi[0] });
    },
  },
});
