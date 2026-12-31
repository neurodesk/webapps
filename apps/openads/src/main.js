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
  showFieldError,
  clearFieldError,
} from '@neurodesk/webapp-components/ui';
import { createMaskEditor } from '@neurodesk/webapp-components/elements/mask-editor';
import { createElement } from '@neurodesk/webapp-components/core';
import { downloadFile } from '@neurodesk/webapp-components/file-io/download';
import { readImageFiles } from '@neurodesk/runtime-support/dcm2niix-client';
import { registerAppAutomation, createNiivueAdapter, runAbortable } from '@neurodesk/webapp-components/automation';
import {
  OPENADS_LIMITATION_NOTICE,
  loadNiftiNtBytes,
  planDwiAdcSelection,
  projectSubjectOntoCohort,
  readSidecarBValues,
  summarize4DBvalShells,
  cohortSummaryCsv,
} from '@neurodesk/openads';
import {
  APP,
  ROLES,
  assignRoles,
  detectMode,
  filePath,
  findSidecarMatchForRole,
  inferSubjectId,
  isBvalFileName,
  isBvecFileName,
  isEligibleForRole,
  matchSidecar,
  matchSidecarIndex,
} from './config.js';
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
let bValueGeneration = 0;
let highTouchedGen = -1;
let lowTouchedGen = -1;
let outputs = {};
let lastResult = null;
let job = null;
let bValueState = { nt: 1, hasPerVolBvals: false, highSource: null, lowSource: null, dwiSidecars: null, b0Sidecars: null, highError: null, lowError: null };
let bValueResolution = Promise.resolve();
const view = { baseKey: null, overlayKey: null };
const rememberedAssignments = new WeakMap();
const BVALUE_ROLES = new Set(['dwi', 'adc', 'b0', 'bval', 'dwi-json']);
const SIDECAR_ROLES = new Set(['bval', 'dwi-json', 'pwi-json']);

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
    let affectsBValue = BVALUE_ROLES.has(role);
    for (const other of Object.keys(assigned)) {
      if (other !== role && idx !== null && assigned[other] === idx) {
        assigned[other] = null;
        if (BVALUE_ROLES.has(other)) affectsBValue = true;
      }
    }
    assigned[role] = idx;
    if (role === 'dwi') {
      assigned.bval = matchSidecarIndex(files, idx, '.bval');
      assigned['dwi-json'] = matchSidecarIndex(files, idx, '.json');
    } else if (role === 'pwi') {
      assigned['pwi-json'] = matchSidecarIndex(files, idx, '.json');
    }
    inputGeneration += 1;
    rememberCurrentAssignment();
    renderInputs();
    clearResults();
    if (affectsBValue) {
      bValueGeneration += 1;
      highTouchedGen = -1;
      lowTouchedGen = -1;
      bValueResolution = resolveBValueFields(bValueGeneration);
    }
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

function needsBValueFields() {
  if (assigned.dwi === null) return false;
  if (assigned.adc === null) return true;
  return bValueState.nt > 1 && !bValueState.hasPerVolBvals;
}

function refreshControls() {
  const busy = job !== null;
  const plan = detectMode(assigned);
  const needsBValue = needsBValueFields();
  exampleControl.setDisabled(busy);
  $('imageInput').disabled = busy;
  for (const select of Object.values(selects)) select.disabled = busy;
  $('bValueFields').hidden = !needsBValue;
  $('b0Value').closest('.nd-field').hidden = assigned.adc !== null;
  $('bValue').disabled = busy;
  $('b0Value').disabled = busy;
  $('runSyn').disabled = busy;
  $('runShap').disabled = busy;
  $('threshold').disabled = busy;
  $('pwiThreshold').disabled = busy;
  $('cohortK').disabled = busy;
  results.inert = job?.kind === 'running';
  $('modeHint').textContent = plan.label;
  $('runButton').disabled = busy || !plan.ready;
}

function setHintText(el, text) {
  el.textContent = text;
  el.hidden = !text;
}

function buildCurrentEnteredArgs() {
  const highEntered = highTouchedGen === bValueGeneration || bValueState.highSource === 'example';
  const lowEntered = lowTouchedGen === bValueGeneration || bValueState.lowSource === 'example';
  const rawHigh = $('bValue').value.trim();
  const rawLow = $('b0Value').value.trim();
  return {
    highEntered,
    lowEntered,
    enteredBHigh: highEntered ? (rawHigh || null) : null,
    enteredBHighSource: highEntered ? (bValueState.highSource || 'entered') : 'entered',
    enteredBLow: lowEntered ? (rawLow !== '' ? rawLow : null) : null,
    enteredBLowSource: lowEntered ? (bValueState.lowSource || 'entered') : 'entered',
  };
}

function updateBValueDisplay() {
  if (!needsBValueFields()) {
    setHintText($('bValueSource'), '');
    setHintText($('b0ValueSource'), '');
    setHintText($('bValueHint'), '');
    return;
  }
  const hasAdc = assigned.adc !== null;
  setHintText($('bValueSource'), bValueState.highSource ? `Source: ${bValueState.highSource}` : '');
  setHintText($('b0ValueSource'), !hasAdc && bValueState.lowSource ? `Source: ${bValueState.lowSource}` : '');

  if (bValueState.nt > 1) {
    try {
      const entered = buildCurrentEnteredArgs();
      const plan = planDwiAdcSelection({
        nt: bValueState.nt,
        hasSeparateB0: assigned.b0 !== null,
        hasSuppliedAdc: hasAdc,
        dwiSidecars: bValueState.dwiSidecars,
        b0Sidecars: bValueState.b0Sidecars,
        enteredBHigh: entered.enteredBHigh,
        enteredBHighSource: entered.enteredBHighSource,
        enteredBLow: entered.enteredBLow,
        enteredBLowSource: entered.enteredBLowSource,
        context: 'browser',
      });
      if (plan.shells?.length === 2) {
        setHintText($('bValueHint'), `4D shells used: b=${plan.shells[0]}, b=${plan.shells[1]} (Δb=${plan.deltaB} s/mm²)`);
        return;
      }
      if (plan.shells?.length === 1) {
        setHintText($('bValueHint'), `4D shell used: b=${plan.shells[0]} (low-b from b0, Δb=${plan.deltaB} s/mm²)`);
        return;
      }
      if (plan.frameSelection === 'first-low-rest-high') {
        const suffix = plan.deltaB != null ? `Δb=${plan.deltaB} s/mm²` : 'supplied ADC';
        setHintText($('bValueHint'), `4D without .bval: volume 1 = low-b, rest = high-b (${suffix})`);
        return;
      }
      if (plan.frameSelection === 'all-high-separate-b0') {
        const suffix = plan.deltaB != null ? `Δb=${plan.deltaB} s/mm²` : 'supplied ADC';
        setHintText($('bValueHint'), `4D without .bval: all volumes = high-b (${suffix})`);
        return;
      }
    } catch {
      // Fall through to generic prompt when inputs are incomplete or invalid.
    }
  }
  if (!bValueState.highError && $('bValue').value.trim() === '') {
    setHintText(
      $('bValueHint'),
      hasAdc
        ? '4D without .bval: enter DWI b-value, add .bval/.json, or load 3D DWI.'
        : 'Enter DWI b-value (s/mm²) or add a matching .bval/.json.',
    );
    return;
  }
  setHintText($('bValueHint'), '');
}

function collectSidecarDescriptors() {
  const b0File = assigned.b0 !== null ? files[assigned.b0] : null;
  const dwiBvalFile = assigned.bval !== null ? files[assigned.bval] : null;
  const dwiJsonFile = assigned['dwi-json'] !== null ? files[assigned['dwi-json']] : null;
  const dwiBvalMatch = dwiBvalFile ? null : matchSidecar(files, assigned.dwi, '.bval');
  const dwiJsonMatch = dwiJsonFile ? null : matchSidecar(files, assigned.dwi, '.json');
  const dwiAmbiguous = dwiBvalMatch?.reason || dwiJsonMatch?.reason || null;
  const b0BvalMatch = b0File ? findSidecarMatchForRole(files, assigned, 'b0', '.bval') : null;
  const b0JsonMatch = b0File ? findSidecarMatchForRole(files, assigned, 'b0', '.json') : null;
  const b0Ambiguous = b0BvalMatch?.reason || b0JsonMatch?.reason || null;
  return {
    dwiBvalFile,
    dwiJsonFile,
    dwiAmbiguous,
    b0BvalFile: b0BvalMatch?.file ?? null,
    b0JsonFile: b0JsonMatch?.file ?? null,
    b0Ambiguous,
  };
}

async function resolveBValueFields(expectedGen = bValueGeneration, preset = null) {
  bValueState = { nt: 1, hasPerVolBvals: false, highSource: null, lowSource: null, dwiSidecars: null, b0Sidecars: null, highError: null, lowError: null };
  $('bValue').value = '';
  $('b0Value').value = '';
  clearFieldError($('bValue'));
  clearFieldError($('b0Value'));
  refreshControls();
  updateBValueDisplay();

  if (assigned.dwi === null) return;

  const dwiFile = files[assigned.dwi];
  const b0File = assigned.b0 !== null ? files[assigned.b0] : null;
  const hasAdc = assigned.adc !== null;
  const sc = collectSidecarDescriptors();

  let nt = 1;
  try {
    nt = await loadNiftiNtBytes(new Uint8Array(await dwiFile.arrayBuffer()));
  } catch {
    nt = 1;
  }
  if (expectedGen !== bValueGeneration) return;
  if (hasAdc && nt === 1) {
    refreshControls();
    updateBValueDisplay();
    return;
  }

  const [bvalText, dwiJsonText, b0BvalText, b0JsonText] = await Promise.all([
    sc.dwiBvalFile ? sc.dwiBvalFile.text() : Promise.resolve(null),
    sc.dwiJsonFile ? sc.dwiJsonFile.text() : Promise.resolve(null),
    !hasAdc && sc.b0BvalFile ? sc.b0BvalFile.text() : Promise.resolve(null),
    !hasAdc && sc.b0JsonFile ? sc.b0JsonFile.text() : Promise.resolve(null),
  ]);
  if (expectedGen !== bValueGeneration) return;

  const dwiSidecars = {
    bvalText,
    bvalName: sc.dwiBvalFile?.name ?? null,
    jsonText: dwiJsonText,
    jsonName: sc.dwiJsonFile?.name ?? null,
    ambiguousMessage: sc.dwiAmbiguous,
  };
  const b0Sidecars = b0File
    ? {
        bvalText: b0BvalText,
        bvalName: sc.b0BvalFile?.name ?? null,
        jsonText: b0JsonText,
        jsonName: sc.b0JsonFile?.name ?? null,
        ambiguousMessage: sc.b0Ambiguous,
      }
    : null;

  bValueState.nt = nt;
  bValueState.dwiSidecars = dwiSidecars;
  bValueState.b0Sidecars = b0Sidecars;

  if (hasAdc) {
    let hasPerVolBvals = false;
    try {
      if (dwiSidecars.ambiguousMessage) throw new Error(dwiSidecars.ambiguousMessage);
      const res = readSidecarBValues({
        nt,
        bvalText,
        bvalName: dwiSidecars.bvalName,
        jsonText: dwiJsonText,
        jsonName: dwiSidecars.jsonName,
        roleLabel: 'DWI',
        context: 'browser',
      });
      hasPerVolBvals = Boolean(res);
    } catch (err) {
      if (highTouchedGen !== expectedGen) {
        bValueState.highError = err.message;
        showFieldError($('bValue'), err.message);
      }
    }
    bValueState.hasPerVolBvals = hasPerVolBvals;
    refreshControls();
    updateBValueDisplay();
    return;
  }

  let highVal = null;
  let highSource = null;
  let lowVal = null;
  let lowSource = null;
  let highError = null;
  let lowError = null;

  try {
    if (dwiSidecars.ambiguousMessage) throw new Error(dwiSidecars.ambiguousMessage);
    const res = readSidecarBValues({
      nt,
      bvalText,
      bvalName: dwiSidecars.bvalName,
      jsonText: dwiJsonText,
      jsonName: dwiSidecars.jsonName,
      roleLabel: 'DWI',
      context: 'browser',
    });
    if (res) {
      if (nt > 1) {
        const info = summarize4DBvalShells(res.values);
        highVal = Math.round(info.highB * 100) / 100;
        highSource = res.source;
        if (!b0File && info.lowB != null) {
          lowVal = Math.round(info.lowB * 100) / 100;
          lowSource = res.source;
        }
      } else {
        if (!(res.values[0] > 0)) {
          throw new Error(`Invalid DWI b-value (${res.values[0]}) in ${res.source}; expected a positive number in s/mm². Enter the DWI b-value in the input panel, or supply an ADC image.`);
        }
        highVal = res.values[0];
        highSource = res.source;
      }
    }
  } catch (err) {
    highError = err.message;
  }

  if (b0File) {
    try {
      if (b0Sidecars.ambiguousMessage) throw new Error(b0Sidecars.ambiguousMessage);
      const b0Res = readSidecarBValues({
        nt: 1,
        bvalText: b0BvalText,
        bvalName: b0Sidecars.bvalName,
        jsonText: b0JsonText,
        jsonName: b0Sidecars.jsonName,
        roleLabel: 'b0',
        context: 'browser',
      });
      lowVal = b0Res ? b0Res.values[0] : 0;
      lowSource = b0Res ? b0Res.source : 'assumed 0';
    } catch (err) {
      lowError = err.message;
    }
  } else if (nt > 1 && lowVal == null && !highError) {
    lowVal = 0;
    lowSource = 'assumed 0';
  }

  if (preset?.bValue != null && highVal == null && !highError) {
    highVal = preset.bValue;
    highSource = 'example';
  }
  if (preset?.b0Value != null && !lowError && (lowVal == null || lowSource === 'assumed 0')) {
    lowVal = preset.b0Value;
    lowSource = 'example';
  }

  // Typing wins: never overwrite a field the user (or automation) edited while this async read was in flight.
  if (highTouchedGen !== expectedGen) {
    bValueState.highSource = highSource;
    bValueState.highError = highError;
    $('bValue').value = highVal != null ? String(highVal) : '';
    if (highError) showFieldError($('bValue'), highError);
    else clearFieldError($('bValue'));
  }
  if (lowTouchedGen !== expectedGen) {
    bValueState.lowSource = lowSource;
    bValueState.lowError = lowError;
    $('b0Value').value = lowVal != null ? String(lowVal) : '';
    if (lowError) showFieldError($('b0Value'), lowError);
    else clearFieldError($('b0Value'));
  }
  updateBValueDisplay();
}

$('bValue').addEventListener('input', () => {
  highTouchedGen = bValueGeneration;
  bValueState.highError = null;
  bValueState.highSource = $('bValue').value.trim() !== '' ? 'entered' : null;
  clearFieldError($('bValue'));
  updateBValueDisplay();
});

$('b0Value').addEventListener('input', () => {
  lowTouchedGen = bValueGeneration;
  bValueState.lowError = null;
  bValueState.lowSource = $('b0Value').value.trim() !== '' ? 'entered' : null;
  clearFieldError($('b0Value'));
  updateBValueDisplay();
});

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
    const eligible = [];
    files.forEach((f, idx) => {
      if (isEligibleForRole(f.name, role) || assigned[role] === idx) {
        eligible.push(createElement('option', { value: String(idx), text: filePath(f) }));
      }
    });
    select.replaceChildren(createElement('option', { value: '', text: 'None' }), ...eligible);
    select.value = assigned[role] === null ? '' : String(assigned[role]);
  }
  $('sequenceFields').hidden = files.length === 0;
  refreshControls();
  updateOverlayControlVisibility();
}

function buildInputOutputs() {
  const next = {};
  for (const { role, label } of ROLES) {
    if (role === 'pwi-json' || role === 'dwi-json' || role === 'bval') continue;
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
  $('resultLimitationNotice').hidden = true;
  $('resultLimitationNotice').textContent = '';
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

async function loadInputFiles(incoming, explicitRoleByFile = null, signal = null, restoredRoleByFile = null, presetBValues = null) {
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
    const explicitSidecars = [];
    const sidecarFiles = [];
    const imageCandidates = [];
    for (const f of list) {
      const explicitRole = explicitRoleByFile instanceof Map ? explicitRoleByFile.get(f) : null;
      if (explicitRole) {
        if (SIDECAR_ROLES.has(explicitRole)) explicitSidecars.push(f);
        else imageCandidates.push(f);
      } else if (isBvecFileName(f.name)) {
        // Ignore .bvec / bvecs when dropped without an explicit role.
      } else if (isBvalFileName(f.name) || /\.json$/i.test(f.name)) {
        sidecarFiles.push(f);
      } else {
        imageCandidates.push(f);
      }
    }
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
    const all = [...converted, ...explicitSidecars, ...sidecarFiles].filter(
      (f) => (explicitRoleByFile instanceof Map && explicitRoleByFile.has(f)) || !isBvecFileName(f.name),
    );
    if (!all.length) throw new Error('No supported NIfTI, DICOM, JSON or bval files found.');
    const explicitRoles = {};
    if (explicitRoleByFile instanceof Map) {
      all.forEach((file, idx) => {
        const role = explicitRoleByFile.get(file);
        if (role) explicitRoles[role] = idx;
      });
      for (const [file, role] of explicitRoleByFile.entries()) {
        if (SIDECAR_ROLES.has(role) && !(role in explicitRoles)) {
          throw new Error(`Could not load file "${file.name}" for role "${role}".`);
        }
      }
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
    bValueGeneration += 1;
    highTouchedGen = -1;
    lowTouchedGen = -1;
    bValueResolution = resolveBValueFields(bValueGeneration, presetBValues);
    await bValueResolution;
    assertStillCurrent();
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
    $('imageInput').value = '';
    const roleByName = new Map(example.files.map(({ name, role }) => [name, role]));
    const explicitRoleByFile = new Map();
    for (const file of fetched) {
      const role = roleByName.get(file.name);
      if (role) explicitRoleByFile.set(file, role);
    }
    await loadInputFiles(fetched, explicitRoleByFile, signal, null, example.parameters || null);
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

async function runAnalysis(options = {}, signal = null, expectedGeneration = null) {
  const startBValGen = bValueGeneration;
  await bValueResolution;
  if (expectedGeneration !== null && inputGeneration !== expectedGeneration) {
    throw new DOMException('Inputs were replaced before analysis started.', 'AbortError');
  }
  if (bValueGeneration !== startBValGen) {
    throw new DOMException('Inputs were changed before analysis started.', 'AbortError');
  }
  const plan = detectMode(assigned);
  if (!plan.ready) {
    status('Load DWI + b0/ADC or an MNI152 lesion mask first.', true);
    throw new Error('Inputs incomplete.');
  }
  const runSyn = options.runSyn ?? $('runSyn').checked;
  const runShap = options.runShap ?? $('runShap').checked;
  const threshold = parseThreshold(options.threshold ?? $('threshold').value, 0.5);
  const pwiThreshold = parseThreshold(options.pwiThreshold ?? $('pwiThreshold').value, 0.49);
  const cohortK = Math.max(10, Math.min(250, parseInt(options.cohortK ?? $('cohortK').value, 10) || 50));
  const subjectId = inferSubjectId(files, assigned);

  const selectedFiles = {};
  for (const { role } of ROLES) {
    if (assigned[role] !== null) selectedFiles[role] = files[assigned[role]];
  }
  const sc = collectSidecarDescriptors();
  if (sc.b0BvalFile) selectedFiles['b0-bval'] = sc.b0BvalFile;
  if (sc.b0JsonFile) selectedFiles['b0-json'] = sc.b0JsonFile;

  let adcPlanArgs = null;
  if (plan.mode !== 'mni-report') {
    const failField = (el, msg) => {
      if (el) showFieldError(el, msg);
      status(msg, true);
      throw new Error(msg);
    };
    const entered = buildCurrentEnteredArgs();
    const hasAdc = assigned.adc !== null;
    if (!hasAdc) {
      if (entered.highEntered && $('bValue').value.trim() === '') {
        failField($('bValue'), 'Cannot compute ADC from DWI and b0 without a known diffusion b-value. Enter the DWI b-value (and low b-value if non-zero) in the input panel, or supply an ADC image.');
      }
      if (entered.lowEntered && $('b0Value').value.trim() === '') {
        failField($('b0Value'), 'Invalid low b-value (); expected a non-negative number in s/mm². Enter the low b-value (0 if b0) in the input panel, or supply an ADC image.');
      }
    }
    try {
      planDwiAdcSelection({
        nt: bValueState.nt,
        hasSeparateB0: Boolean(selectedFiles.b0),
        hasSuppliedAdc: hasAdc,
        dwiSidecars: bValueState.dwiSidecars,
        b0Sidecars: bValueState.b0Sidecars,
        enteredBHigh: entered.enteredBHigh,
        enteredBHighSource: entered.enteredBHighSource,
        enteredBLow: entered.enteredBLow,
        enteredBLowSource: entered.enteredBLowSource,
        context: 'browser',
      });
    } catch (err) {
      const targetField = !hasAdc && bValueState.lowError && !entered.lowEntered
        ? $('b0Value')
        : (needsBValueFields() ? $('bValue') : null);
      failField(targetField, err.message);
    }
    adcPlanArgs = {
      enteredBHigh: entered.enteredBHigh,
      enteredBHighSource: entered.enteredBHighSource,
      enteredBLow: entered.enteredBLow,
      enteredBLowSource: entered.enteredBLowSource,
      dwiAmbiguousMessage: sc.dwiAmbiguous,
      b0AmbiguousMessage: sc.b0Ambiguous,
    };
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

        const notices = reporting.notices?.length ? reporting.notices : [OPENADS_LIMITATION_NOTICE];
        const limitation = $('resultLimitationNotice');
        limitation.textContent = notices.join(' ');
        limitation.hidden = false;
        for (const notice of notices) log.log(`Notice: ${notice}`, 'info');

        renderReportView($('reportView'), {
          ...reporting,
          notices,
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
              ...(reporting.adcInfo ? { adc: reporting.adcInfo } : {}),
              notices,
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
      adcPlanArgs,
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
      $('imageInput').value = '';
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
      if (parameters?.bValue !== undefined) {
        highTouchedGen = bValueGeneration;
        $('bValue').value = String(parameters.bValue);
        bValueState.highSource = 'entered';
        bValueState.highError = null;
        clearFieldError($('bValue'));
      }
      if (parameters?.b0Value !== undefined) {
        lowTouchedGen = bValueGeneration;
        $('b0Value').value = String(parameters.b0Value);
        bValueState.lowSource = 'entered';
        bValueState.lowError = null;
        clearFieldError($('b0Value'));
      }
      updateBValueDisplay();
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
