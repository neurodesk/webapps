import test from 'node:test';
import assert from 'node:assert/strict';
import { clearPrimaryState, commitSlotState, createSessionState } from '../src/inputs.js';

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
  assert.equal(replaced.state.inputs.primary, patientB);
  assert.equal(replaced.state.inputs.lesion, null);
  assert.equal(replaced.state.inputs.pathological, null);
  assert.equal(replaced.state.ct, false);
});

test('loading the first primary scan preserves optional inputs chosen beforehand; clearing resets them', () => {
  const lesion = { name: 'lesion.nii.gz' };
  const primary = { name: 'ct.nii.gz' };

  let session = createSessionState();
  session = commitSlotState(session, 'lesion', lesion).state;
  session.ct = true;

  const initial = commitSlotState(session, 'primary', primary);
  assert.equal(initial.clearedOptional, false);
  assert.equal(initial.state.inputs.primary, primary);
  assert.equal(initial.state.inputs.lesion, lesion);
  assert.equal(initial.state.ct, true);

  const cleared = clearPrimaryState();
  assert.deepEqual(cleared, { inputs: { primary: null, lesion: null, pathological: null }, ct: false });
});
