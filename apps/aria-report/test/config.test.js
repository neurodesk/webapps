import assert from 'node:assert/strict';
import test from 'node:test';
import {
  assignRoles,
  canRunAnalysis,
  classifyFileName,
  describeMode,
  detectSequenceKind,
  statusSummary,
} from '../src/config.js';

test('classifyFileName distinguishes follow-up vs baseline FLAIR and T2*/SWI and ignores phase images', () => {
  assert.equal(classifyFileName('sub-01_ses-01_FLAIR.nii.gz'), 'baseline-flair');
  assert.equal(classifyFileName('sub-01_ses-02_FLAIR.nii.gz'), 'flair');
  assert.equal(classifyFileName('synthetic_baseline_T2starw.nii.gz'), 'baseline-hemo');
  assert.equal(classifyFileName('synthetic_followup_SWI.nii.gz'), 'hemo');
  assert.equal(classifyFileName('sub-01_part-phase_T2starw.nii.gz'), null);
  assert.equal(detectSequenceKind('patient_SWI.nii.gz'), 'SWI');
  assert.equal(detectSequenceKind('patient_echo-4_T2starw.nii.gz'), 'T2*-GRE');
  assert.equal(detectSequenceKind('scan01.nii.gz', { SeriesDescription: 'Ax 3D SWI Mag' }), 'SWI');
});

test('assignRoles enforces 1-to-1 slots and honors explicit unused marks', () => {
  const files = [
    { name: 'followup_FLAIR.nii.gz', explicitRole: 'unused' },
    { name: 'baseline_FLAIR.nii.gz', explicitRole: 'baseline-flair' },
  ];
  const assigned = assignRoles(files, { 'baseline-flair': 1, flair: 1 });
  // Duplicate explicit index is rejected, unused stays unused, explicit baseline stays baseline
  assert.equal(assigned.flair, null);
  assert.equal(assigned['baseline-flair'], 1);
});

test('assignRoles handles longitudinal four-scan bundles and promotes single baseline scan to follow-up', () => {
  const four = [
    { name: 'synthetic_followup_FLAIR.nii.gz' },
    { name: 'synthetic_baseline_FLAIR.nii.gz' },
    { name: 'synthetic_followup_T2starw.nii.gz' },
    { name: 'synthetic_baseline_T2starw.nii.gz' },
  ];
  const assigned = assignRoles(four);
  assert.deepEqual(assigned, { flair: 0, 'baseline-flair': 1, hemo: 2, 'baseline-hemo': 3 });
  assert.equal(canRunAnalysis(assigned), true);
  assert.equal(describeMode(assigned), 'Ready: Longitudinal ARIA-E + Longitudinal ARIA-H.');

  const singleBaseline = assignRoles([{ name: 'sub-01_ses-01_FLAIR.nii.gz' }]);
  assert.equal(singleBaseline.flair, 0);
  assert.equal(singleBaseline['baseline-flair'], null);
  assert.equal(describeMode(singleBaseline), 'Ready: Single-scan FLAIR.');
});

test('statusSummary summarizes assessed ARIA-E and ARIA-H grades', () => {
  const txt = statusSummary({
    inputs: { hasFlair: true, hasHemo: true },
    grades: {
      ariaE: { label: 'Moderate' },
      ariaHMicrohemorrhages: { label: 'Mild' },
      overall: { label: 'Moderate' },
    },
  });
  assert.equal(txt, 'Report ready · ARIA-E: Moderate · ARIA-H: Mild');
});
