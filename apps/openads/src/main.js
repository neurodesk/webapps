// OpenADS + StrokeView in the browser: canonical Neurodesk imaging workspace.
import '@neurodesk/webapp-components/styles/imaging-workspace.css';
import './openads.css';
import NiiVue, { MULTIPLANAR_TYPE, SLICE_TYPE, SHOW_RENDER } from '@niivue/niivue';
import { mountImagingWorkspace } from '@neurodesk/webapp-components/core/mount-imaging-workspace';
import {
  createResultList,
  createInfoDialog,
  createConsole,
  createViewerToolbar,
  createExampleSelector,
  bindInfoTooltips,
  ProgressManager,
} from '@neurodesk/webapp-components/ui';
import { createMaskEditor } from '@neurodesk/webapp-components/elements/mask-editor';
import { createElement } from '@neurodesk/webapp-components/core';
import { downloadFile } from '@neurodesk/webapp-components/file-io';
import { readImageFiles } from '@neurodesk/runtime-support/dcm2niix-client';
import { registerAppAutomation, createNiivueAdapter, runAbortable } from '@neurodesk/webapp-components/automation';
import { projectSubjectOntoCohort, cohortSummaryCsv } from '@neurodesk/openads';
import { APP, ROLES, assignRoles, detectMode, inferSubjectId } from './config.js';
import { renderReportView } from './report.js';
import examples from '../examples.json';

const $ = (id) => document.getElementById(id);

mountImagingWorkspace({
  controls: '#controls',
  viewer: '#viewer',
  status: '#status',
  title: APP.title,
  controlsContract: { privacy: '#privacyBtn' },
});

let viewer = null;
let viewerReady = null;
let maskEditor = null;
let automation = null;
let viewQueue = Promise.resolve();
let viewRevision = 0;
let activeViewTab = 'multiplanar';
let overlayOpacity = 0.65;

const layouts = {
  multiplanar: () => {
    viewer.sliceType = SLICE_TYPE.MULTIPLANAR;
    viewer.multiplanarType = MULTIPLANAR_TYPE.GRID;
    viewer.showRender = SHOW_RENDER.ALWAYS;
  },
  axial: () => {
    viewer.sliceType = SLICE_TYPE.AXIAL;
  },
  coronal: () => {
    viewer.sliceType = SLICE_TYPE.CORONAL;
  },
  sagittal: () => {
    viewer.sliceType = SLICE_TYPE.SAGITTAL;
  },
};

function hasActiveOverlay() {
  return Boolean(view.overlayKey && view.overlayKey !== view.baseKey && outputs[view.overlayKey]);
}

function updateOverlayControlVisibility() {
  const control = toolbar.control('overlayOpacityControl');
  if (control) {
    control.hidden = activeViewTab === 'report' || !hasActiveOverlay();
  }
  toolbar.updateContrastLayout?.();
}

function setReportVisible(visible) {
  $('reportView').hidden = !visible;
  $('gl1').hidden = visible;
  toolbar.contrast?.setAvailable(!visible);
  updateOverlayControlVisibility();
  $('emptyState').hidden = visible || hasLoadedImage();
}

function setViewTab(id) {
  activeViewTab = id;
  toolbar.setActive(id);
  if (id === 'report') {
    setReportVisible(true);
    return;
  }
  setReportVisible(false);
  if (viewer && layouts[id]) {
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
    { id: 'report', label: 'Report' },
  ].map((view) => ({
    ...view,
    onClick: () => setViewTab(view.id),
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

let files = [];
let assigned = Object.fromEntries(ROLES.map(({ role }) => [role, null]));
let inputGeneration = 0;
let outputs = {};
let lastResult = null;
let job = null;
const view = { baseKey: null, overlayKey: null };
const rememberedAssignments = new WeakMap();

function sameFileSet(a, b) {
  if (a.length !== b.length) return false;
  const remaining = new Set(a);
  return b.every((file) => remaining.delete(file));
}

function rememberCurrentAssignment() {
  if (!files.length) return;
  const roleByFile = new Map();
  for (const { role } of ROLES) {
    const idx = assigned[role];
    if (idx !== null && files[idx]) roleByFile.set(files[idx], role);
  }
  const next = { files: [...files], roleByFile };
  for (const key of files) {
    const entries = rememberedAssignments.get(key) || [];
    const idx = entries.findIndex((entry) => sameFileSet(entry.files, next.files));
    if (idx >= 0) entries[idx] = next;
    else entries.push(next);
    rememberedAssignments.set(key, entries);
  }
}

function findRememberedAssignment(list) {
  if (!list.length) return null;
  const entries = rememberedAssignments.get(list[0]);
  if (!entries) return null;
  const match = entries.find((entry) => sameFileSet(entry.files, list));
  return match ? match.roleByFile : null;
}

function hasLoadedImage() {
  return Boolean(view.baseKey && outputs[view.baseKey]);
}

const selects = {};
for (const { role, label, name } of ROLES) {
  const select = createElement('select', { id: `${role}Select`, 'aria-label': name });
  select.addEventListener('change', () => {
    const idx = select.value === '' ? null : Number(select.value);
    for (const other of Object.keys(assigned)) {
      if (other !== role && idx !== null && assigned[other] === idx) assigned[other] = null;
    }
    assigned[role] = idx;
    inputGeneration += 1;
    rememberCurrentAssignment();
    renderInputs();
    clearResults();
    void show();
  });
  selects[role] = select;
  $('sequenceFields').append(
    createElement('div', { className: 'nd-field' }, [
      createElement('label', { for: select.id, text: label }),
      select,
    ]),
  );
}

const results = createResultList({
  element: $('resultList'),
  onView: (key) => {
    if (job?.kind === 'running') return;
    const entry = outputs[key];
    if (!entry) return;
    if (entry.isOverlay) {
      view.overlayKey = view.overlayKey === key ? null : key;
    } else {
      view.baseKey = key;
    }
    if (activeViewTab === 'report') {
      setViewTab('multiplanar');
    }
    void show();
  },
  onEdit: (key, entry) => {
    if (!entry?.file || job?.kind === 'running') return;
    if (key === 'stroke_native' && outputs.input_dwi) view.baseKey = 'input_dwi';
    else if (key === 'hp_native' && outputs.input_pwi) view.baseKey = 'input_pwi';
    else if ((key === 'stroke_mni' || key === 'hp_mni') && (outputs.dwi_mni || outputs.adc_mni)) {
      view.baseKey = outputs.dwi_mni ? 'dwi_mni' : 'adc_mni';
    }
    view.overlayKey = key;
    if (activeViewTab === 'report') {
      setViewTab('multiplanar');
    }
    results.setEditingEnabled(false);
    void show().then(async () => {
      if (!viewer) throw new Error('Viewer is not ready for mask editing.');
      if (!maskEditor) {
        maskEditor = createMaskEditor({
          nv: viewer,
          labelNames: { 1: 'Lesion' },
          onApply: (stage, editedFile) => {
            results.setEditingEnabled(true);
            if (!stage || !outputs[stage]) return;
            outputs[stage].file = editedFile;
            outputs[stage].edited = true;
            const reusedDirectly = stage === 'stroke_mni'
              && lastResult?.mode === 'mni-report'
              && assigned.mask !== null
              && detectMode(assigned).mode === 'mni-report';
            if (reusedDirectly) {
              inputGeneration += 1;
              files[assigned.mask] = editedFile;
              if (outputs.input_mask) outputs.input_mask.file = editedFile;
              rememberCurrentAssignment();
              syncInputFiles(files);
              renderInputs();
            }
            const note = $('reportView').querySelector('.openads-edit-note');
            if (!note && lastResult) {
              $('reportView').prepend(
                createElement('p', {
                  className: 'nd-report-notes openads-edit-note',
                  text: reusedDirectly
                    ? 'Mask edited after report generation — click Run analysis to refresh volumes, RF calls and StrokeView cohort.'
                    : 'Mask edited after report generation — download or assign the edited mask under MNI lesion mask (without DWI) to refresh reporting.',
                }),
              );
            }
            status(`Updated ${outputs[stage].label} mask.`);
            void show();
          },
          onCancel: () => {
            results.setEditingEnabled(true);
            status('Mask editing cancelled.');
          },
          onError: (_stage, err) => {
            results.setEditingEnabled(true);
            status(err?.message || 'Mask editing failed.', true);
          },
        });
        toolbar.after(maskEditor);
      }
      await maskEditor.start({
        stage: key,
        file: outputs[key].file,
        label: outputs[key].label,
        overlayIndex: viewer.volumes.length > 1 ? 1 : null,
      });
    }).catch((err) => {
      results.setEditingEnabled(true);
      status(err?.message || 'Could not open mask editor.', true);
    });
  },
  onDownload: (_key, entry) => downloadFile(entry.file),
});

function status(message, error = false) {
  $('statusText').textContent = message;
  $('statusText').classList.toggle('error', error);
  log.log(message, error ? 'error' : 'info');
}

function refreshControls() {
  const busy = job !== null;
  const plan = detectMode(assigned);
  exampleControl.setDisabled(busy);
  $('imageInput').disabled = busy;
  for (const select of Object.values(selects)) select.disabled = busy;
  $('runSyn').disabled = busy;
  $('runShap').disabled = busy;
  $('threshold').disabled = busy;
  $('pwiThreshold').disabled = busy;
  $('cohortK').disabled = busy;
  results.inert = job?.kind === 'running';
  $('modeHint').textContent = plan.label;
  $('runButton').disabled = busy || !plan.ready;
}

function syncInputFiles(list) {
  $('imageInput').dispatchEvent(new CustomEvent('nd-files', { bubbles: true, detail: { files: list } }));
}

function begin(kind, message, signal = null) {
  if (signal?.aborted) {
    throw signal.reason || new DOMException('Aborted.', 'AbortError');
  }
  if (job) {
    const previous = job;
    previous.controller.abort(new DOMException('Superseded by a new operation.', 'AbortError'));
    end(previous, 'Superseded by a new operation.', { success: false });
  }
  void maskEditor?.cancel();
  const controller = new AbortController();
  const current = { kind, controller, worker: null, detachSignal: null };
  if (signal) {
    const onAbort = () => {
      if (job !== current) return;
      current.controller.abort(signal.reason || new DOMException('Aborted.', 'AbortError'));
      end(current, 'Cancelled.', { success: false });
    };
    signal.addEventListener('abort', onAbort, { once: true });
    current.detachSignal = () => signal.removeEventListener('abort', onAbort);
  }
  job = current;
  progress.begin(message);
  status(message);
  refreshControls();
  updateOverlayControlVisibility();
  return current;
}

function end(current, message, { success = true, error = false, value } = {}) {
  if (job !== current) return false;
  current.detachSignal?.();
  current.worker?.terminate();
  job = null;
  progress.end(message, { success });
  status(message, error);
  refreshControls();
  updateOverlayControlVisibility();
  if (current.completion) {
    if (success) current.completion.resolve(value);
    else current.completion.reject(current.controller.signal.aborted ? current.controller.signal.reason : new Error(message));
  }
  return true;
}

function renderInputs() {
  for (const { role } of ROLES) {
    const select = selects[role];
    select.replaceChildren(
      createElement('option', { value: '', text: 'None' }),
      ...files.map((f, idx) => createElement('option', { value: String(idx), text: f.name })),
    );
    select.value = assigned[role] === null ? '' : String(assigned[role]);
  }
  $('sequenceFields').hidden = files.length === 0;
  refreshControls();
  updateOverlayControlVisibility();
}

function buildInputOutputs() {
  const next = {};
  for (const { role, label } of ROLES) {
    if (role === 'pwi-json' || role === 'bval') continue;
    const idx = assigned[role];
    if (idx === null) continue;
    next[`input_${role}`] = {
      label: `${label} (input)`,
      file: files[idx],
      isOverlay: role === 'mask' || role === 'brainmask',
      editable: false,
    };
  }
  return next;
}

function rebuildInputOutputs() {
  outputs = buildInputOutputs();
  const basePreference = ['input_dwi', 'input_adc', 'input_b0', 'input_pwi', 'input_mask'];
  view.baseKey = basePreference.find((k) => outputs[k]) || null;
  view.overlayKey = outputs.input_mask && view.baseKey !== 'input_mask' ? 'input_mask' : null;
  renderResultList();
}

function clearResults() {
  lastResult = null;
  $('summaryMetrics').hidden = true;
  $('summaryMetrics').replaceChildren();
  renderReportView($('reportView'), null);
  rebuildInputOutputs();
  if (activeViewTab === 'report') {
    setViewTab('multiplanar');
  } else {
    updateOverlayControlVisibility();
  }
}

function renderResultList() {
  const items = {};
  const order = [];
  for (const [key, entry] of Object.entries(outputs)) {
    order.push(key);
    items[key] = {
      description: entry.label,
      file: entry.file,
      editable: Boolean(entry.editable),
      edited: Boolean(entry.edited),
      viewable: entry.viewable !== false,
    };
  }
  results.render(items, order);
}

async function ensureViewer() {
  if (!viewerReady) {
    viewerReady = (async () => {
      const nv = new NiiVue({
        dragAndDropEnabled: false,
        backColor: [0, 0, 0, 1],
        show3Dcrosshair: true,
        onLocationChange: (data) => {
          $('location').textContent = data?.string || '';
        },
      });
      await nv.attachToCanvas($('gl1'));
      viewer = nv;
      toolbar.contrast?.attach(nv);
      layouts.multiplanar();
      automation?.registerViewer('main', createNiivueAdapter(nv));
      return nv;
    })().catch((err) => {
      viewerReady = null;
      viewer = null;
      throw err;
    });
  }
  return viewerReady;
}

function show() {
  const rev = ++viewRevision;
  renderResultList();
  updateOverlayControlVisibility();
  const base = view.baseKey ? outputs[view.baseKey] : null;
  const overlay = view.overlayKey && view.overlayKey !== view.baseKey ? outputs[view.overlayKey] : null;
  if (!base) {
    $('emptyState').hidden = activeViewTab === 'report';
    return Promise.resolve();
  }
  $('emptyState').hidden = true;
  viewQueue = viewQueue.catch(() => {}).then(async () => {
    if (rev !== viewRevision) return;
    const nv = await ensureViewer();
    const list = [{ file: base.file, colormap: 'gray', opacity: 1 }];
    if (overlay) {
      list.push({
        file: overlay.file,
        colormap: overlay.label.toLowerCase().includes('hypoperfusion') ? 'winter' : 'warm',
        opacity: overlayOpacity,
        cal_min: 0.5,
        cal_max: 1.0,
      });
    }
    const volumes = [];
    for (const item of list) {
      const url = URL.createObjectURL(item.file);
      volumes.push({ ...item, url, name: item.file.name });
    }
    try {
      await nv.loadVolumes(volumes);
      if (activeViewTab !== 'report' && layouts[activeViewTab]) {
        layouts[activeViewTab]();
        nv.drawScene();
      }
    } finally {
      for (const v of volumes) URL.revokeObjectURL(v.url);
    }
  });
  return viewQueue;
}

toolbar.control('overlayOpacity').addEventListener('input', (event) => {
  overlayOpacity = Number(event.target.value);
  toolbar.control('overlayOpacityValue').textContent = `${Math.round(overlayOpacity * 100)}%`;
  if (viewer && viewer.volumes.length > 1) {
    viewer.setOpacity(1, overlayOpacity);
  }
});

async function loadInputFiles(incoming, explicitRoleByFile = null, signal = null, restoredRoleByFile = null) {
  const list = Array.from((await incoming) || []);
  if (!list.length) return inputGeneration;
  const current = begin('loading', 'Reading input files…', signal);
  const generation = ++inputGeneration;
  const assertStillCurrent = () => {
    if (job !== current || current.controller.signal.aborted) {
      throw current.controller.signal.reason || new DOMException('Import superseded.', 'AbortError');
    }
  };
  try {
    const isSidecar = (f) => /\.(json|bval)$/i.test(f.name);
    const sidecarFiles = list.filter(isSidecar);
    const imageCandidates = list.filter((f) => !isSidecar(f));
    const converted = [];
    if (imageCandidates.length) {
      const niftiOnly = imageCandidates.every((f) => /\.nii(\.gz)?$/i.test(f.name));
      if (niftiOnly) {
        converted.push(...imageCandidates);
      } else {
        const result = await readImageFiles(imageCandidates, { niftiOnly: false });
        assertStillCurrent();
        for (const item of result) converted.push(item);
      }
    }
    assertStillCurrent();
    const all = [...converted, ...sidecarFiles];
    if (!all.length) throw new Error('No supported NIfTI, DICOM, JSON or bval files found.');
    const explicitRoles = {};
    if (explicitRoleByFile instanceof Map) {
      all.forEach((file, idx) => {
        const role = explicitRoleByFile.get(file);
        if (role) explicitRoles[role] = idx;
      });
    }
    files = all;
    if (restoredRoleByFile instanceof Map) {
      assigned = Object.fromEntries(ROLES.map(({ role }) => [role, null]));
      all.forEach((file, idx) => {
        const role = restoredRoleByFile.get(file);
        if (role && role in assigned && assigned[role] === null) assigned[role] = idx;
      });
    } else {
      assigned = assignRoles(files, explicitRoles);
    }
    rememberCurrentAssignment();
    syncInputFiles(files);
    renderInputs();
    clearResults();
    end(current, `Loaded ${files.length} file${files.length === 1 ? '' : 's'}.`);
    try {
      await show();
    } catch (viewerErr) {
      log.log(`Viewer preview unavailable: ${viewerErr?.message || viewerErr}`, 'error');
    }
    return generation;
  } catch (err) {
    if (job === current) {
      end(current, err.message || 'Could not read input files.', { success: false, error: err?.name !== 'AbortError' });
    }
    throw err;
  }
}

const exampleControl = createExampleSelector({
  examples,
  scope: $('inputSection'),
  onStatus: status,
  onLoad: async (example, { fetchFiles, assertCurrent, signal }) => {
    const fetched = await fetchFiles();
    assertCurrent();
    const roleByName = new Map(example.files.map(({ name, role }) => [name, role]));
    const explicitRoleByFile = new Map();
    for (const file of fetched) {
      const role = roleByName.get(file.name);
      if (role) explicitRoleByFile.set(file, role);
    }
    await loadInputFiles(fetched, explicitRoleByFile, signal);
    assertCurrent();
  },
});
$('exampleControl').append(exampleControl);

$('imageInput').addEventListener('change', (event) => {
  const picked = event.target.files;
  if (picked?.length) {
    const list = Array.from(picked);
    const restored = findRememberedAssignment(list);
    void loadInputFiles(list, null, null, restored).catch(() => {});
  }
});

function buildDownloads(reporting) {
  const list = [
    {
      label: 'Report (.txt)',
      file: new File([reporting.report.text], `${reporting.subjectId}_automatic_radiological_report.txt`, { type: 'text/plain' }),
    },
  ];
  for (const [name, content] of Object.entries(reporting.csvFiles || {})) {
    const short = name.replace(`${reporting.subjectId}_`, '');
    list.push({ label: short, file: new File([content], name, { type: 'text/csv' }) });
  }
  return list;
}

function parseThreshold(raw, fallback) {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 && value <= 1 ? value : fallback;
}

function runAnalysis(options = {}, signal = null, expectedGeneration = null) {
  if (expectedGeneration !== null && inputGeneration !== expectedGeneration) {
    return Promise.reject(new DOMException('Inputs were replaced before analysis started.', 'AbortError'));
  }
  const plan = detectMode(assigned);
  if (!plan.ready) {
    status('Load DWI + b0/ADC or an MNI152 lesion mask first.', true);
    return Promise.reject(new Error('Inputs incomplete.'));
  }
  const runSyn = options.runSyn ?? $('runSyn').checked;
  const runShap = options.runShap ?? $('runShap').checked;
  const threshold = parseThreshold(options.threshold ?? $('threshold').value, 0.5);
  const pwiThreshold = parseThreshold(options.pwiThreshold ?? $('pwiThreshold').value, 0.49);
  const cohortK = Math.max(10, Math.min(250, parseInt(options.cohortK ?? $('cohortK').value, 10) || 50));
  const subjectId = inferSubjectId(files);

  const selectedFiles = {};
  for (const { role } of ROLES) {
    if (assigned[role] !== null) selectedFiles[role] = files[assigned[role]];
  }

  let current;
  try {
    current = begin('running', `Running OpenADS (${plan.mode})…`, signal);
  } catch (err) {
    return Promise.reject(err);
  }
  let resolveCompletion;
  let rejectCompletion;
  const completion = new Promise((res, rej) => {
    resolveCompletion = res;
    rejectCompletion = rej;
  });
  current.completion = { resolve: resolveCompletion, reject: rejectCompletion };

  let worker;
  try {
    worker = new Worker(new URL('./worker.js', import.meta.url), { type: 'module' });
  } catch (err) {
    end(current, err?.message || 'Could not start OpenADS worker.', { success: false, error: true });
    return completion;
  }
  current.worker = worker;

  worker.onmessage = async ({ data: msg }) => {
    if (job !== current) return;
    if (msg.type === 'progress') {
      progress.setProgress(msg.value, msg.message);
      $('statusText').textContent = msg.message;
      return;
    }
    if (msg.type === 'log') {
      log.log(msg.message, 'info');
      return;
    }
    if (msg.type === 'error') {
      end(current, msg.message || 'OpenADS processing failed.', { success: false, error: true });
      return;
    }
    if (msg.type === 'result') {
      try {
        const { reporting, outputVolumes, elapsedSeconds } = msg.result;
        lastResult = { ...msg.result, mode: plan.mode };
        const nextOutputs = buildInputOutputs();
        for (const vol of outputVolumes) {
          nextOutputs[vol.key] = {
            label: vol.label,
            file: new File([vol.bytes], vol.filename, { type: 'application/gzip' }),
            isOverlay: Boolean(vol.isOverlay),
            editable: Boolean(vol.editable),
          };
        }
        outputs = nextOutputs;
        const downloads = buildDownloads(reporting);
        const reportFile = downloads[0].file;
        const vascCsvFile = downloads.find((d) => d.file.name.includes('VASCULAR_QFV'))?.file;
        let cohortCsvFile = null;
        if (reporting.cohortRefs?.lobe && reporting.qfv?.lobe) {
          const proj = projectSubjectOntoCohort({
            qfvByRegion: reporting.qfv.lobe.byRegion,
            refData: reporting.cohortRefs.lobe,
            kNeighbors: cohortK,
          });
          cohortCsvFile = new File(
            [cohortSummaryCsv(proj.summary)],
            `${subjectId}_strokeview_lobe_neighbors.csv`,
            { type: 'text/csv' },
          );
        }

        const summary = $('summaryMetrics');
        summary.hidden = false;
        summary.replaceChildren(
          createElement('p', {
            className: 'nd-hint',
            text: `Core ${reporting.volumes.totalMl.toFixed(1)} mL · ASPECTS ${reporting.report.aspectsScore ?? 'N.A.'}/10${reporting.mismatch ? ` · HP ${reporting.mismatch.hpMl.toFixed(1)} mL` : ''}`,
          }),
        );

        renderReportView($('reportView'), {
          ...reporting,
          defaultK: cohortK,
          downloads,
        });

        if (outputs.dwi_mni) view.baseKey = 'dwi_mni';
        else if (outputs.adc_mni) view.baseKey = 'adc_mni';
        if (outputs.stroke_mni) view.overlayKey = 'stroke_mni';

        $('outputSection').open = true;
        renderResultList();
        setViewTab('report');
        try {
          await show();
        } catch (viewerErr) {
          log.log(`Viewer preview unavailable: ${viewerErr?.message || viewerErr}`, 'error');
        }

        const lesionFile = outputs.stroke_mni?.file || outputs.input_mask?.file;
        const artifacts = [
          ...(lesionFile ? [{ role: 'lesion_mask', file: lesionFile }] : []),
          { role: 'radiological_report', file: reportFile },
          ...(vascCsvFile ? [{ role: 'qfv_vascular', file: vascCsvFile }] : []),
          ...(cohortCsvFile ? [{ role: 'cohort_summary', file: cohortCsvFile }] : []),
        ];

        end(current, `Done in ${elapsedSeconds}s — ${reporting.volumes.totalMl.toFixed(2)} mL, ASPECTS ${reporting.report.aspectsScore ?? 'N.A.'}.`, {
          success: true,
          value: {
            artifacts,
            measurements: {
              subjectId,
              lesionVolumeMl: reporting.volumes.totalMl,
              aspectsScore: reporting.report.aspectsScore,
              hydrocephalus: reporting.hydrocephalus?.predict ?? null,
              mismatchVolumeMl: reporting.mismatch?.mismatchVolumeMl ?? null,
            },
          },
        });
      } catch (err) {
        end(current, err?.message || 'Failed to publish OpenADS results.', { success: false, error: true });
      }
    }
  };

  worker.onerror = (event) => {
    end(current, event.message || 'OpenADS worker crashed.', { success: false, error: true });
  };

  try {
    worker.postMessage({
      mode: plan.mode,
      subjectId,
      files: selectedFiles,
      runSyn,
      runShap,
      threshold,
      pwiThreshold,
      assetBase: new URL('./', window.location.href).href,
    });
  } catch (err) {
    end(current, err?.message || 'Could not send inputs to OpenADS worker.', { success: false, error: true });
  }

  return completion;
}

$('runButton').addEventListener('click', () => {
  void runAnalysis().catch(() => {});
});

$('cancelButton').addEventListener('click', () => {
  if (!job) return;
  job.controller.abort(new DOMException('Cancelled by user.', 'AbortError'));
  end(job, 'Cancelled.', { success: false });
});

automation = registerAppAutomation({
  app: APP.id,
  operations: {
    analyze: async ({ inputs, parameters, signal }) => {
      exampleControl.cancel();
      const incoming = [];
      const explicitRoleByFile = new Map();
      for (const { role } of ROLES) {
        const list = inputs?.[role];
        if (list?.length) {
          explicitRoleByFile.set(list[0], role);
          incoming.push(list[0]);
        }
      }
      if (!incoming.length) throw new Error('Supply DWI+b0/ADC or an MNI152 stroke mask.');
      const generation = await loadInputFiles(incoming, explicitRoleByFile, signal);
      signal?.throwIfAborted();
      if (generation !== inputGeneration) {
        throw new DOMException('Inputs were replaced before analysis started.', 'AbortError');
      }
      if (parameters?.runSyn !== undefined) $('runSyn').checked = Boolean(parameters.runSyn);
      if (parameters?.runShap !== undefined) $('runShap').checked = Boolean(parameters.runShap);
      if (parameters?.threshold !== undefined) $('threshold').value = String(parameters.threshold);
      if (parameters?.pwiThreshold !== undefined) $('pwiThreshold').value = String(parameters.pwiThreshold);
      if (parameters?.cohortK !== undefined) $('cohortK').value = String(parameters.cohortK);
      return runAbortable(signal, () => runAnalysis(parameters || {}, signal, generation));
    },
  },
});

refreshControls();
updateOverlayControlVisibility();
