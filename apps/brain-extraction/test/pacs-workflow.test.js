import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';

function sliceBetween(source, startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  assert.notEqual(start, -1, `missing marker: ${startMarker}`);
  const end = source.indexOf(endMarker, start);
  assert.notEqual(end, -1, `missing marker: ${endMarker}`);
  return source.slice(start, end);
}

async function createBrainExtractionPacsHarness() {
  const source = await readFile(new URL('../src/main.js', import.meta.url), 'utf8');
  const sendRefreshSrc = sliceBetween(source, 'function refreshPacsSendButtons()', '\nfunction start(');
  const editResetSrc = sliceBetween(source, 'function closeEdit()', '\nasync function ensureViewer(');
  const pacsSetupSrc = sliceBetween(source, 'function flatAffineToMatrix4(', '\nsetupPacsPanel();');

  const elements = new Map();
  const getEl = id => {
    if (!elements.has(id)) {
      elements.set(id, {
        id,
        hidden: false,
        disabled: false,
        value: '',
        textContent: '',
        open: false,
        classList: { add() {}, remove() {}, toggle() {} },
        append() {},
        onclick: null,
      });
    }
    return elements.get(id);
  };

  let panelCallbacks = null;
  let segOpenBehavior = null;
  const srCalls = [];
  const editingStates = [];
  let showBehavior = async () => {};

  const mockPanel = {
    busy: false,
    canSendToNode: () => true,
    openSendSegReview: async opts => segOpenBehavior(opts),
    openSendSrReview: async opts => {
      srCalls.push(opts);
      return { sealed: { exportId: 'exp-sr' }, serialized: {} };
    },
  };

  const context = vm.createContext({
    $: getEl,
    File: class MockFile {
      constructor(parts, name) {
        this.parts = parts;
        this.name = name;
      }
      async arrayBuffer() {
        return new ArrayBuffer(8);
      }
    },
    METHOD_LABELS: { bet: 'BET', mindgrab: 'MindGrab', synthstrip: 'SynthStrip' },
    DEFAULT_BRAIN_SEGMENT: {
      segmentNumber: 1,
      label: 'Brain',
      type: { codeValue: '12738006', codingSchemeDesignator: 'SCT', codeMeaning: 'Brain' },
      anatomicRegion: { codeValue: '12738006', codingSchemeDesignator: 'SCT', codeMeaning: 'Brain' },
    },
    SR_CODE_VOLUME: { codeValue: '118565006', codingSchemeDesignator: 'SCT', codeMeaning: 'Volume' },
    SR_UNIT_MM3: { codeValue: 'mm3', codingSchemeDesignator: 'UCUM', codeMeaning: 'mm3' },
    SR_UNIT_CM3: { codeValue: 'cm3', codingSchemeDesignator: 'UCUM', codeMeaning: 'cm3' },
    appPackage: { version: '0.6.20261124' },
    log: { log() {}, open() {} },
    status() {},
    exampleControl: { setDisabled() {} },
    picker: { disabled: false, setHasFiles() {} },
    runs: { snapshot: () => ({ state: 'succeeded' }) },
    results: {
      setEditingEnabled(v) { editingStates.push(Boolean(v)); },
      render() {},
    },
    editor: {
      session: { state: 'idle' },
      cancel: async () => {},
      start: async () => true,
    },
    writeVolume: () => new ArrayBuffer(16),
    readVolume: () => ({ data: new Uint8Array(8), dims: [2, 2, 2], affine: [[1, 0, 0, 0], [0, 1, 0, 0], [0, 0, 1, 0], [0, 0, 0, 1]] }),
    computeSegmentVolumes: () => ({ segments: [{ volumeMm3: 1000, volumeCm3: 1 }] }),
    show: async (...args) => showBehavior(...args),
    createPacsPanel: opts => {
      panelCallbacks = opts;
      return mockPanel;
    },
  });

  vm.runInContext(`
    let source = null;
    let outputs = {};
    let state = { phase: 'idle' };
    let editing = null;
    let displayedStage = 'original';
    let pacsPanel = null;
    let pacsCancelFn = null;
    let activePacsContext = null;
    let lastExtraction = null;
    let pendingSegCandidate = null;
    let lastDeliveredSeg = null;
    ${sendRefreshSrc}
    ${editResetSrc}
    ${pacsSetupSrc}
    setupPacsPanel();
    function __setState(patch) {
      if ('source' in patch) source = patch.source;
      if ('outputs' in patch) outputs = patch.outputs;
      if ('activePacsContext' in patch) activePacsContext = patch.activePacsContext;
      if ('lastExtraction' in patch) lastExtraction = patch.lastExtraction;
    }
    function __getState() {
      return { activePacsContext, pendingSegCandidate, lastDeliveredSeg, editing };
    }
  `, context);

  return {
    getEl,
    mockPanel,
    srCalls,
    editingStates,
    getCallbacks: () => panelCallbacks,
    setSegOpenBehavior: fn => { segOpenBehavior = fn; },
    setShowBehavior: fn => { showBehavior = fn; },
    setState: patch => context.__setState(patch),
    getState: () => context.__getState(),
    editResult: (stage, res) => context.editResult(stage, res),
  };
}

test('brain-extraction links SR to companion SEG only after accepted delivery, blocks edit while PACS busy, and prevents stale mask binding', async () => {
  const h = await createBrainExtractionPacsHarness();
  const maskA = { name: 'mask_A.nii', async arrayBuffer() { return new ArrayBuffer(8); } };
  const maskB = { name: 'mask_B.nii', async arrayBuffer() { return new ArrayBuffer(8); } };
  const ctx = {
    retrievalId: 'ret-1',
    nodeId: 'orthanc',
    roles: { image: { data: new Float32Array(8), dims: [2, 2, 2], affine: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1], seriesDescription: 'T1' } },
  };
  h.setState({
    source: { name: 'orig.nii' },
    activePacsContext: ctx,
    lastExtraction: { method: 'bet', parameters: { threshold: 0.5 }, edited: false },
    outputs: { mask: { file: maskA, description: 'Brain mask' } },
  });

  // 1. Sealing SEG without accepting delivery (e.g. user cancels review modal) MUST NOT link next SR!
  h.setSegOpenBehavior(async () => ({
    sealed: { exportId: 'exp-seg-1' },
    serialized: { seriesInstanceUid: '2.25.1001', sopInstanceUid: '2.25.1002' },
  }));
  await h.getEl('sendPacsSegBtn').onclick();
  assert.equal(h.getState().lastDeliveredSeg, null);
  await h.getEl('sendPacsSrBtn').onclick();
  assert.equal(h.srCalls[0].referencedExportId, null, 'undelivered SEG must not be linked to SR');
  assert.equal(h.srCalls[0].referencedSeg, null);

  // 2. Once SEG delivery reaches state === 'accepted' (with real gateway transfer_snapshot `resourceId`), next SR links that companion SEG!
  h.getCallbacks().onDeliveryState({ state: 'accepted', resourceId: 'exp-seg-1' });
  assert.equal(h.getState().lastDeliveredSeg?.exportId, 'exp-seg-1');
  await h.getEl('sendPacsSrBtn').onclick();
  assert.equal(h.srCalls[1].referencedExportId, 'exp-seg-1');
  assert.equal(h.srCalls[1].referencedSeg?.sopInstanceUid, '2.25.1002');

  // 3. Editing is blocked while pacsPanel.busy === true, AND mutating mask during SEG await drops stale candidate!
  h.mockPanel.busy = true;
  h.getCallbacks().onBusyChange(true);
  assert.equal(h.editingStates.at(-1), false, 'editing must be disabled while PACS panel is busy');
  await h.editResult('mask', { file: maskA, description: 'Brain mask' });
  assert.equal(h.getState().editing, null, 'editResult must refuse to start while PACS panel is busy');
  h.mockPanel.busy = false;

  h.setSegOpenBehavior(async () => {
    // Simulate mask replacement mid-preparation before SEG review resolves.
    h.setState({ outputs: { mask: { file: maskB, description: 'Brain mask (edited)' } } });
    return {
      sealed: { exportId: 'exp-seg-stale' },
      serialized: { seriesInstanceUid: '2.25.2001', sopInstanceUid: '2.25.2002' },
    };
  });
  await h.getEl('sendPacsSegBtn').onclick();
  assert.equal(h.getState().pendingSegCandidate, null, 'stale SEG must not bind to replaced mask file');
  await h.getEl('sendPacsSrBtn').onclick();
  assert.equal(h.srCalls[2].referencedExportId, null, 'SR for mask B must not link mask A SEG');

  // 4. Starting edit disables pacsPanel and a refused onRetrieved preserves activePacsContext!
  await h.editResult('mask', { file: maskB, description: 'Brain mask (edited)' });
  assert.equal(h.mockPanel.disabled, true, 'editing must disable pacsPanel');
  await assert.rejects(
    h.getCallbacks().onRetrieved({ sourceContext: { ...ctx, retrievalId: 'ret-other' }, signal: new AbortController().signal }),
    /Finish or cancel the active operation/,
  );
  assert.equal(h.getState().activePacsContext?.retrievalId, 'ret-1', 'refused load during edit must keep current study context');
  h.setState({ outputs: { mask: { file: maskB, description: 'Brain mask (edited)' } } });
  // Close edit and verify aborting during onRetrieved show() clears activePacsContext!
  const abortController = new AbortController();
  h.setShowBehavior(async () => { abortController.abort(); });
  // Clear editing before testing onRetrieved abort.
  await h.getCallbacks().onDiscarded();
  h.setState({ activePacsContext: ctx });
  h.mockPanel.disabled = false;
  // Reset editing via closeEdit helper is covered; re-run with fresh harness for abort check.
  const h2 = await createBrainExtractionPacsHarness();
  h2.setShowBehavior(async () => { abortController.abort(); });
  await h2.getCallbacks().onRetrieved({ sourceContext: ctx, signal: abortController.signal });
  assert.equal(h2.getState().activePacsContext, null, 'cancelled retrieval during show() must clear activePacsContext');
});
