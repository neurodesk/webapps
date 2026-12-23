import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';
import { ROLES } from '../src/config.js';

const source = await readFile(new URL('../src/main.js', import.meta.url), 'utf8');

function sliceBetween(startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  assert.notEqual(start, -1, `missing marker: ${startMarker}`);
  const end = source.indexOf(endMarker, start);
  assert.notEqual(end, -1, `missing marker: ${endMarker}`);
  return source.slice(start, end);
}

function createHarness() {
  const viewStateSrc = sliceBetween('function hasActiveOverlay()', '\nconst toolbar = createViewerToolbar(');
  const outputsSrc = sliceBetween('function buildInputOutputs()', '\nfunction renderResultList()');
  const hasLoadedSrc = sliceBetween('function hasLoadedImage()', '\nconst selects = {};');

  const elements = new Map();
  const getEl = (id) => {
    if (!elements.has(id)) {
      elements.set(id, {
        id,
        hidden: false,
        replaceChildren() { this.cleared = true; },
      });
    }
    return elements.get(id);
  };

  const overlayControl = { hidden: false };
  const activeHistory = [];
  const contrastHistory = [];
  const layoutHistory = [];
  let drawCount = 0;
  let contrastLayoutUpdates = 0;

  const toolbar = {
    contrast: {
      setAvailable(value) { contrastHistory.push(Boolean(value)); },
    },
    control(name) {
      return name === 'overlayOpacityControl' ? overlayControl : null;
    },
    setActive(id) { activeHistory.push(id); },
    updateContrastLayout() { contrastLayoutUpdates += 1; },
  };

  const viewer = {
    drawScene() { drawCount += 1; },
  };
  const layouts = {
    multiplanar: () => layoutHistory.push('multiplanar'),
    axial: () => layoutHistory.push('axial'),
    coronal: () => layoutHistory.push('coronal'),
    sagittal: () => layoutHistory.push('sagittal'),
  };

  const context = vm.createContext({
    $: getEl,
    ROLES,
    toolbar,
    viewer,
    layouts,
    renderReportView() {},
    renderResultList() {},
  });

  vm.runInContext(`
    let activeViewTab = 'multiplanar';
    let files = [];
    let assigned = Object.fromEntries(ROLES.map(({ role }) => [role, null]));
    let outputs = {};
    let lastResult = null;
    const view = { baseKey: null, overlayKey: null };
    ${hasLoadedSrc}
    ${viewStateSrc}
    ${outputsSrc}
    function __setState(patch) {
      if ('files' in patch) files = patch.files;
      if ('assigned' in patch) assigned = { ...Object.fromEntries(ROLES.map(({ role }) => [role, null])), ...patch.assigned };
      if ('outputs' in patch) outputs = patch.outputs;
      if ('baseKey' in patch) view.baseKey = patch.baseKey;
      if ('overlayKey' in patch) view.overlayKey = patch.overlayKey;
      if ('lastResult' in patch) lastResult = patch.lastResult;
    }
    function __getState() {
      return { activeViewTab, view: { ...view }, lastResult };
    }
  `, context);

  return {
    getEl,
    overlayControl,
    activeHistory,
    contrastHistory,
    layoutHistory,
    getDrawCount: () => drawCount,
    getContrastLayoutUpdates: () => contrastLayoutUpdates,
    setState: (patch) => context.__setState(patch),
    getState: () => context.__getState(),
    setViewTab: (id) => context.setViewTab(id),
    clearResults: () => context.clearResults(),
    updateOverlayControlVisibility: () => context.updateOverlayControlVisibility(),
  };
}

test('Report tab hides the overlay opacity slider and image canvas, and returning to an image tab restores them when an overlay exists', () => {
  const h = createHarness();
  h.setState({
    outputs: {
      dwi_mni: { label: 'DWI (MNI)', file: { name: 'dwi.nii.gz' }, isOverlay: false },
      stroke_mni: { label: 'Stroke core (MNI)', file: { name: 'mask.nii.gz' }, isOverlay: true },
    },
    baseKey: 'dwi_mni',
    overlayKey: 'stroke_mni',
    lastResult: { mode: 'dwi' },
  });

  h.updateOverlayControlVisibility();
  assert.equal(h.overlayControl.hidden, false, 'slider is shown on image tab with an active overlay');

  h.setViewTab('report');
  assert.equal(h.getState().activeViewTab, 'report');
  assert.equal(h.getEl('reportView').hidden, false);
  assert.equal(h.getEl('gl1').hidden, true);
  assert.equal(h.overlayControl.hidden, true, 'slider hides on the non-canvas Report tab');
  assert.equal(h.contrastHistory.at(-1), false);

  h.setViewTab('axial');
  assert.equal(h.getState().activeViewTab, 'axial');
  assert.equal(h.getEl('reportView').hidden, true);
  assert.equal(h.getEl('gl1').hidden, false);
  assert.equal(h.overlayControl.hidden, false, 'slider reappears when returning to an MRI tab with an active overlay');
  assert.equal(h.contrastHistory.at(-1), true);
  assert.equal(h.layoutHistory.at(-1), 'axial');
  assert.equal(h.getDrawCount(), 1);
  assert.ok(h.getContrastLayoutUpdates() >= 3);

  h.setState({ overlayKey: null });
  h.updateOverlayControlVisibility();
  assert.equal(h.overlayControl.hidden, true, 'slider stays hidden when no overlay is active');
});

test('clearResults resets from Report tab back to multiplanar so newly loaded scans are immediately visible', () => {
  const h = createHarness();
  h.setState({
    outputs: {
      dwi_mni: { label: 'DWI (MNI)', file: { name: 'case1_dwi.nii.gz' }, isOverlay: false },
      stroke_mni: { label: 'Stroke core (MNI)', file: { name: 'case1_mask.nii.gz' }, isOverlay: true },
    },
    baseKey: 'dwi_mni',
    overlayKey: 'stroke_mni',
    lastResult: { mode: 'dwi' },
  });
  h.setViewTab('report');
  assert.equal(h.getEl('reportView').hidden, false);
  assert.equal(h.getEl('gl1').hidden, true);

  // Simulate loading a new DWI + ADC scan (no mask overlay) and calling clearResults().
  h.setState({
    files: [{ name: 'case2_dwi.nii.gz' }, { name: 'case2_adc.nii.gz' }],
    assigned: { dwi: 0, adc: 1 },
  });
  h.clearResults();

  assert.equal(h.getState().activeViewTab, 'multiplanar');
  assert.equal(h.activeHistory.at(-1), 'multiplanar');
  assert.equal(h.getEl('reportView').hidden, true, 'new scan must not remain hidden behind empty Report placeholder');
  assert.equal(h.getEl('gl1').hidden, false);
  assert.equal(h.getEl('emptyState').hidden, true);
  assert.equal(h.overlayControl.hidden, true, 'new scan without mask overlay keeps overlay slider hidden');
  assert.equal(h.layoutHistory.at(-1), 'multiplanar');
  assert.equal(h.getState().view.baseKey, 'input_dwi');
  assert.equal(h.getState().view.overlayKey, null);

  // Loading a new scan that includes a mask overlay while on Report tab restores the slider on multiplanar.
  h.setViewTab('report');
  h.setState({
    files: [{ name: 'case3_dwi.nii.gz' }, { name: 'case3_mask.nii.gz' }],
    assigned: { dwi: 0, mask: 1 },
  });
  h.clearResults();

  assert.equal(h.getState().activeViewTab, 'multiplanar');
  assert.equal(h.getEl('reportView').hidden, true);
  assert.equal(h.getEl('gl1').hidden, false);
  assert.equal(h.overlayControl.hidden, false, 'returning from Report to a scan with a mask overlay shows the overlay slider');
});
