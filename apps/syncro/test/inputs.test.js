import test from 'node:test';
import assert from 'node:assert/strict';
import { applyOptionalReset, clearPrimaryState, commitSlotState, createSessionState } from '../src/inputs.js';

test('replacing the primary scan clears the previous patient lesion, pathological scan and CT flag', () => {
  const patientA = { name: 'patientA_T1w.nii.gz' };
  const lesionA = { name: 'patientA_lesion.nii.gz' };
  const pathA = { name: 'patientA_FLAIR.nii.gz' };
  const patientB = { name: 'patientB_T1w.nii.gz' };

  let session = createSessionState();
  session = commitSlotState(session, 'primary', patientA).state;
  session = commitSlotState(session, 'lesion', lesionA).state;
  session = commitSlotState(session, 'pathological', pathA).state;
  session.ct = true;

  const replaced = commitSlotState(session, 'primary', patientB);
  assert.equal(replaced.clearedOptional, true);
  assert.deepEqual(replaced.clearedSlots, ['lesion', 'pathological']);
  assert.equal(replaced.state.inputs.primary, patientB);
  assert.equal(replaced.state.inputs.lesion, null);
  assert.equal(replaced.state.inputs.pathological, null);
  assert.equal(replaced.state.ct, false);
});

test('replacing the primary scan sends nd-files only for optional slots that held a file', () => {
  const patientA = { name: 'patientA_T1w.nii.gz' };
  const patientB = { name: 'patientB_T1w.nii.gz' };
  const lesionA = { name: 'patientA_lesion.nii.gz' };

  const makeTargets = () => {
    const events = [];
    const targets = { lesion: new EventTarget(), pathological: new EventTarget() };
    for (const [slot, target] of Object.entries(targets)) {
      target.addEventListener('nd-files', (event) => events.push({ slot, files: event.detail.files }));
    }
    return { targets, events };
  };

  // Empty optional slots: replacing primary resets CT but dispatches no nd-files event.
  let emptySession = commitSlotState(createSessionState(), 'primary', patientA).state;
  emptySession.ct = true;
  const emptyReplaced = commitSlotState(emptySession, 'primary', patientB);
  assert.equal(emptyReplaced.clearedOptional, true);
  assert.deepEqual(emptyReplaced.clearedSlots, []);
  const { targets: emptyTargets, events: emptyEvents } = makeTargets();
  let ctResetCount = 0;
  applyOptionalReset(emptyReplaced.clearedSlots, {
    resetSlot: (slot) => emptyTargets[slot].dispatchEvent(new CustomEvent('nd-files', { detail: { files: [] } })),
    resetCt: () => { ctResetCount += 1; },
  });
  assert.deepEqual(emptyEvents, []);
  assert.equal(ctResetCount, 1);

  // Loaded lesion only: replacing primary dispatches exactly one nd-files event for lesion.
  let lesionSession = commitSlotState(createSessionState(), 'primary', patientA).state;
  lesionSession = commitSlotState(lesionSession, 'lesion', lesionA).state;
  const lesionReplaced = commitSlotState(lesionSession, 'primary', patientB);
  assert.deepEqual(lesionReplaced.clearedSlots, ['lesion']);
  const { targets: lesionTargets, events: lesionEvents } = makeTargets();
  applyOptionalReset(lesionReplaced.clearedSlots, {
    resetSlot: (slot) => lesionTargets[slot].dispatchEvent(new CustomEvent('nd-files', { detail: { files: [] } })),
  });
  assert.deepEqual(lesionEvents, [{ slot: 'lesion', files: [] }]);
});

test('loading the first primary scan preserves optional inputs chosen beforehand; clearing resets populated slots', () => {
  const lesion = { name: 'lesion.nii.gz' };
  const primary = { name: 'ct.nii.gz' };

  let session = createSessionState();
  session = commitSlotState(session, 'lesion', lesion).state;
  session.ct = true;

  const initial = commitSlotState(session, 'primary', primary);
  assert.equal(initial.clearedOptional, false);
  assert.deepEqual(initial.clearedSlots, []);
  assert.equal(initial.state.inputs.primary, primary);
  assert.equal(initial.state.inputs.lesion, lesion);
  assert.equal(initial.state.ct, true);

  const cleared = clearPrimaryState(initial.state);
  assert.deepEqual(cleared.clearedSlots, ['lesion']);
  assert.deepEqual(cleared.state, { inputs: { primary: null, lesion: null, pathological: null }, ct: false });
});
