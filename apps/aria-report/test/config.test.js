import assert from 'node:assert/strict';
import test from 'node:test';
import {
  assignRoles,
  canRunAnalysis,
  classifyFileName,
  describeMode,
  describeRoleOrderNotice,
  detectSequenceKind,
  extractTimepointKey,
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

test('assignRoles orders date, multi-digit session, visit, week, month and sidecar pairs earliest=baseline, latest=followup', () => {
  const cases = [
    ['sub-01_ses-20230101_FLAIR.nii.gz', 'sub-01_ses-20230901_FLAIR.nii.gz'],
    ['sub-M2013_ses-208_FLAIR.nii.gz', 'sub-M2013_ses-223_FLAIR.nii.gz'],
    ['FLAIR_2023-01-10.nii.gz', 'FLAIR_2023-09-12.nii.gz'],
    ['sub-01_ses-M00_FLAIR.nii.gz', 'sub-01_ses-M06_FLAIR.nii.gz'],
    ['visit1_FLAIR.nii.gz', 'visit2_FLAIR.nii.gz'],
    ['week0_FLAIR.nii.gz', 'week14_FLAIR.nii.gz'],
  ];
  for (const [early, late] of cases) {
    const forward = assignRoles([{ name: early }, { name: late }]);
    assert.equal(forward['baseline-flair'], 0, `expected ${early} as baseline`);
    assert.equal(forward.flair, 1, `expected ${late} as follow-up`);
    const reversed = assignRoles([{ name: late }, { name: early }]);
    assert.equal(reversed['baseline-flair'], 1, `expected ${early} as baseline when passed second`);
    assert.equal(reversed.flair, 0, `expected ${late} as follow-up when passed first`);
    const notice = describeRoleOrderNotice([{ name: early }, { name: late }], forward);
    assert.equal(notice?.level, 'info');
  }

  // Sidecar AcquisitionDateTime orders scans even when filenames carry no date or session number.
  const bySidecar = [
    { name: 'scanA_FLAIR.nii.gz', sidecar: { AcquisitionDateTime: '2024-06-15T10:00:00' } },
    { name: 'scanB_FLAIR.nii.gz', sidecar: { AcquisitionDateTime: '2024-01-10T09:00:00' } },
  ];
  assert.ok(extractTimepointKey(bySidecar[0]).value > extractTimepointKey(bySidecar[1]).value);
  const sidecarAssigned = assignRoles(bySidecar);
  assert.equal(sidecarAssigned['baseline-flair'], 1);
  assert.equal(sidecarAssigned.flair, 0);

  // Two unorderable same-modality files are left unassigned with a warning instead of guessing backwards.
  const ambiguous = [{ name: 'alpha_FLAIR.nii.gz' }, { name: 'beta_FLAIR.nii.gz' }];
  const ambAssigned = assignRoles(ambiguous);
  assert.equal(ambAssigned.flair, null);
  assert.equal(ambAssigned['baseline-flair'], null);
  assert.equal(describeRoleOrderNotice(ambiguous, ambAssigned)?.level, 'warning');
});

test('assignRoles handles dates vs post-contrast, dcm2niix timestamps, ambiguous DDMMYYYY sessions, and sidecar fallthrough', () => {
  // Date outranks "post" (which often denotes post-contrast rather than follow-up).
  const datedPost = [
    { name: '2023-01-10_FLAIR_post.nii.gz' },
    { name: '2023-09-12_FLAIR.nii.gz' },
  ];
  const datedPostAssigned = assignRoles(datedPost);
  assert.equal(datedPostAssigned['baseline-flair'], 0);
  assert.equal(datedPostAssigned.flair, 1);
  assert.match(describeRoleOrderNotice(datedPost, datedPostAssigned)?.message || '', /inferred from/i);

  // Ambiguous 8-digit DDMMYYYY session tokens are not sorted numerically; leave unassigned to ask.
  const ddmmyyyy = [
    { name: 'ses-15012023_FLAIR.nii.gz' },
    { name: 'ses-02062023_FLAIR.nii.gz' },
  ];
  const ddmmyyyyAssigned = assignRoles(ddmmyyyy);
  assert.equal(ddmmyyyyAssigned.flair, null);
  assert.equal(ddmmyyyyAssigned['baseline-flair'], null);
  assert.equal(describeRoleOrderNotice(ddmmyyyy, ddmmyyyyAssigned)?.level, 'warning');

  // 14-digit dcm2niix timestamps (%p_%t_%s) and YYYYMMDDTHHMMSS are parsed chronologically.
  const dcm2niixPair = [
    { name: 'AX_FLAIR_20230110101500_5.nii.gz' },
    { name: 'AX_FLAIR_20230912093000_5.nii.gz' },
  ];
  const dcmAssigned = assignRoles(dcm2niixPair);
  assert.equal(dcmAssigned['baseline-flair'], 0);
  assert.equal(dcmAssigned.flair, 1);

  const isoPair = [
    { name: 'FLAIR_20230912T093000.nii.gz' },
    { name: 'FLAIR_20230110T101500.nii.gz' },
  ];
  const isoAssigned = assignRoles(isoPair);
  assert.equal(isoAssigned['baseline-flair'], 1);
  assert.equal(isoAssigned.flair, 0);

  // Equal sidecar dates or a sidecar on only one file fall through to session numbers.
  const tiedSidecars = [
    { name: 'sub-01_ses-02_FLAIR.nii.gz', sidecar: { AcquisitionDate: '20240101' } },
    { name: 'sub-01_ses-01_FLAIR.nii.gz', sidecar: { AcquisitionDate: '20240101' } },
  ];
  const tiedAssigned = assignRoles(tiedSidecars);
  assert.equal(tiedAssigned['baseline-flair'], 1);
  assert.equal(tiedAssigned.flair, 0);

  const singleSidecar = [
    { name: 'sub-01_ses-02_FLAIR.nii.gz', sidecar: { AcquisitionDateTime: '2024-06-15T10:00:00' } },
    { name: 'sub-01_ses-01_FLAIR.nii.gz' },
  ];
  const singleSidecarAssigned = assignRoles(singleSidecar);
  assert.equal(singleSidecarAssigned['baseline-flair'], 1);
  assert.equal(singleSidecarAssigned.flair, 0);

  // Multiple dated follow-ups: select the latest date and warn naming the unused file.
  const multiDatedFu = [
    { name: 'baseline_FLAIR_20250101.nii.gz' },
    { name: 'followup_FLAIR_20250201.nii.gz' },
    { name: 'followup_FLAIR_20250601.nii.gz' },
  ];
  const multiDatedAssigned = assignRoles(multiDatedFu);
  assert.equal(multiDatedAssigned['baseline-flair'], 0);
  assert.equal(multiDatedAssigned.flair, 2);
  const multiDatedNotice = describeRoleOrderNotice(multiDatedFu, multiDatedAssigned);
  assert.equal(multiDatedNotice?.level, 'warning');
  assert.match(multiDatedNotice?.message || '', /followup_FLAIR_20250201\.nii\.gz/);

  // Multiple undated follow-ups: warn and leave unassigned for user selection.
  const multiUndatedFu = [
    { name: 'baseline_FLAIR.nii.gz' },
    { name: 'followup_a_FLAIR.nii.gz' },
    { name: 'followup_b_FLAIR.nii.gz' },
  ];
  const multiUndatedAssigned = assignRoles(multiUndatedFu);
  assert.equal(multiUndatedAssigned.flair, null);
  const multiUndatedNotice = describeRoleOrderNotice(multiUndatedFu, multiUndatedAssigned);
  assert.equal(multiUndatedNotice?.level, 'warning');
  assert.match(multiUndatedNotice?.message || '', /followup_a_FLAIR\.nii\.gz/);
});
