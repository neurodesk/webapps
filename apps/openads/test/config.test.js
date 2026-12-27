import assert from 'node:assert/strict';
import test from 'node:test';
import {
  APP,
  classifyFileName,
  assignRoles,
  detectMode,
  fileDirAndStem,
  filePath,
  findSidecarForRole,
  findSidecarMatchForRole,
  inferSubjectId,
  isBvalFileName,
  isBvecFileName,
  isEligibleForRole,
  matchSidecar,
} from '../src/config.js';

test('APP metadata and filename role classification cover DWI, ADC, b0, PWI, JSON and MNI masks', () => {
  assert.equal(APP.id, 'openads');
  assert.equal(classifyFileName('02e8eb42_DWI.nii.gz'), 'dwi');
  assert.equal(classifyFileName('02e8eb42_ADC.nii.gz'), 'adc');
  assert.equal(classifyFileName('02e8eb42_b0.nii.gz'), 'b0');
  assert.equal(classifyFileName('02e8eb42_PWI.nii.gz'), 'pwi');
  assert.equal(classifyFileName('02e8eb42_PWI.json'), 'pwi-json');
  assert.equal(classifyFileName('02e8eb42_DWI.json'), 'dwi-json');
  assert.equal(classifyFileName('sub-02e8eb42_stroke_space-MNI152.nii.gz'), 'mask');
  assert.equal(classifyFileName('sub-02e8eb42_brain-mask_space-MNI152.nii.gz'), 'brainmask');
});

test('assignRoles matches PWI JSON sidecar to the selected PWI scan and skips unrelated or ambiguous JSONs', () => {
  const mkFiles = (names) => names.map((name) => ({ name }));

  const paired = assignRoles(mkFiles(['case_dwi.json', 'case_pwi.nii.gz', 'case_pwi.json']));
  assert.equal(paired['pwi-json'], 2);

  const unrelatedOnly = assignRoles(mkFiles(['case_dwi.json', 'case_pwi.nii.gz']));
  assert.equal(unrelatedOnly['pwi-json'], null);

  const ambiguous = assignRoles(mkFiles(['case_dsc_run-1.json', 'case_dsc_run-2.json', 'case_perfusion.nii.gz']));
  assert.equal(ambiguous['pwi-json'], null);

  const stemWins = assignRoles(mkFiles(['case_dsc_run-1.json', 'case_dsc_run-2.json', 'case_dsc_run-2.nii.gz']));
  assert.equal(stemWins['pwi-json'], 1);

  const duplicateStem = assignRoles(mkFiles(['case_pwi.json', 'case_pwi.json', 'case_pwi.nii.gz']));
  assert.equal(duplicateStem['pwi-json'], null);

  const dwiBval = assignRoles(mkFiles(['case_dwi.nii.gz', 'case_dwi.bval']));
  assert.equal(dwiBval.bval, 1);
  assert.equal(classifyFileName('case_dwi.bval'), 'bval');

  const dwiAndB0Sidecars = mkFiles(['case_dwi.nii.gz', 'case_dwi.json', 'case_b0.nii.gz', 'case_b0.json', 'case_b0.bval']);
  const assignedSidecars = assignRoles(dwiAndB0Sidecars);
  assert.equal(assignedSidecars['dwi-json'], 1);
  assert.equal(assignedSidecars.bval, null, 'must not steal b0.bval for DWI when DWI has no matching .bval');
  assert.equal(findSidecarForRole(dwiAndB0Sidecars, assignedSidecars, 'b0', '.json')?.name, 'case_b0.json');
  assert.equal(findSidecarForRole(dwiAndB0Sidecars, assignedSidecars, 'b0', '.bval')?.name, 'case_b0.bval');

  // Unrelated lone .bval or .json must NEVER be adopted when its stem does not match the selected DWI.
  const unrelatedBval = assignRoles(mkFiles(['case_dwi.nii.gz', 'case_b0.nii.gz', 'other_scan.bval']));
  assert.equal(unrelatedBval.bval, null, 'must ignore unrelated lone .bval');

  const unrelatedJson = assignRoles(mkFiles(['case_dwi.nii.gz', 'case_b0.nii.gz', 'other_dwi.json']));
  assert.equal(unrelatedJson['dwi-json'], null, 'must ignore unrelated lone DWI .json');

  // .bvec (and .bval/.json) must NEVER be classified or selected as an image, even when listed before .nii.gz.
  assert.equal(classifyFileName('sub-01_dwi.bvec'), null);
  const bvecFirst = assignRoles(mkFiles(['sub-01_dwi.bvec', 'sub-01_dwi.nii.gz', 'sub-01_b0.nii.gz', 'sub-01_dwi.bval']));
  assert.equal(bvecFirst.dwi, 1, 'must select .nii.gz as DWI, not .bvec');
  assert.equal(bvecFirst.b0, 2);
  assert.equal(bvecFirst.bval, 3);

  // Finding 3: same-folder and case-sensitive stem matching, plus duplicate sidecar / duplicate image ambiguity detection.
  const crossFolder = [
    { name: 'scan_dwi.bval', webkitRelativePath: 'A/scan_dwi.bval' },
    { name: 'scan_dwi.nii', webkitRelativePath: 'B/scan_dwi.nii' },
  ];
  assert.equal(assignRoles(crossFolder).bval, null, 'must not match sidecar from folder A to image in folder B');
  const sameFolder = [
    { name: 'scan_dwi.bval', webkitRelativePath: 'A/scan_dwi.bval' },
    { name: 'scan_dwi.nii', webkitRelativePath: 'A/scan_dwi.nii' },
  ];
  assert.equal(assignRoles(sameFolder).bval, 0, 'must match sidecar in same folder');

  const caseMismatch = mkFiles(['B_dwi.bval', 'b_dwi.nii']);
  assert.equal(assignRoles(caseMismatch).bval, null, 'sidecar stem matching must be case-sensitive');

  const dupLowJson = mkFiles(['scan_dwi.nii', 'scan_b0.nii', 'scan_b0.json', 'scan_b0.json']);
  const dupAssigned = assignRoles(dupLowJson);
  const lowMatch = findSidecarMatchForRole(dupLowJson, dupAssigned, 'b0', '.json');
  assert.equal(lowMatch.file, null);
  assert.equal(lowMatch.ambiguous, true);
  assert.match(lowMatch.reason, /Multiple \.json sidecars/);

  const dupImages = mkFiles(['scan_dwi.nii', 'scan_dwi.nii.gz', 'scan_dwi.bval']);
  const dupImgMatch = matchSidecar(dupImages, 0, '.bval');
  assert.equal(dupImgMatch.file, null);
  assert.equal(dupImgMatch.ambiguous, true);
  assert.match(dupImgMatch.reason, /Multiple images share/);

  // Explicit automation sidecar role is honored regardless of filename.
  const explicitAuto = assignRoles(mkFiles(['sub-01_dwi.nii.gz', 'custom_shells.bval']), { dwi: 0, bval: 1 });
  assert.equal(explicitAuto.bval, 1);

  // inferSubjectId uses the selected DWI rather than files[0].
  const multi = mkFiles(['sub-first_b0.nii.gz', 'sub-selected_dwi.nii.gz']);
  assert.equal(inferSubjectId(multi, { dwi: 1, b0: 0 }), 'sub-selected');

  // Shared drop handler sets _webkitRelativePath (not webkitRelativePath): must separate folders.
  const droppedCrossFolder = [
    { name: 'scan_dwi.nii', _webkitRelativePath: 'sessionA/scan_dwi.nii' },
    { name: 'scan_dwi.bval', _webkitRelativePath: 'sessionB/scan_dwi.bval' },
  ];
  assert.equal(filePath(droppedCrossFolder[0]), 'sessionA/scan_dwi.nii');
  assert.equal(fileDirAndStem(droppedCrossFolder[0]).dir, 'sessionA');
  assert.equal(assignRoles(droppedCrossFolder).bval, null, 'must not match _webkitRelativePath across folders');
  const droppedSameFolder = [
    { name: 'scan_dwi.nii', _webkitRelativePath: 'sessionA/scan_dwi.nii' },
    { name: 'scan_dwi.bval', _webkitRelativePath: 'sessionA/scan_dwi.bval' },
  ];
  assert.equal(assignRoles(droppedSameFolder).bval, 1);

  // Plain FSL names bvals / bvecs are recognized by type; bvals still requires exact-stem match to auto-assign.
  assert.equal(isBvalFileName('bvals'), true);
  assert.equal(isBvecFileName('bvecs'), true);
  assert.equal(classifyFileName('bvals'), 'bval');
  assert.equal(classifyFileName('bvecs'), null);
  assert.equal(isEligibleForRole('bvals', 'bval'), true);
  assert.equal(isEligibleForRole('bvals', 'dwi'), false);
  assert.equal(isEligibleForRole('bvecs', 'dwi'), false);
  const plainBvalsDrop = assignRoles(mkFiles(['scan_dwi.nii.gz', 'scan_b0.nii.gz', 'bvals', 'bvecs']));
  assert.equal(plainBvalsDrop.bval, null, 'plain bvals must not auto-match scan_dwi without exact stem');
});

test('detectMode chooses dwi-pwi, dwi, or mni-report accurately', () => {
  const mkFiles = (names) => names.map((name) => ({ name }));
  const mni = assignRoles(mkFiles(['sub-02e8eb42_stroke_space-MNI152.nii.gz', 'sub-02e8eb42_ADC_space-MNI152.nii.gz']));
  assert.equal(detectMode(mni).mode, 'mni-report');

  const dwi = assignRoles(mkFiles(['02e8eb42_DWI.nii.gz', '02e8eb42_b0.nii.gz']));
  assert.equal(detectMode(dwi).mode, 'dwi');

  const pwi = assignRoles(mkFiles(['02e8eb42_DWI.nii.gz', '02e8eb42_ADC.nii.gz', '02e8eb42_PWI.nii.gz', '02e8eb42_PWI.json']));
  assert.equal(detectMode(pwi).mode, 'dwi-pwi');

  const stackedPwi = assignRoles(mkFiles(['02e8eb42_DWI.nii.gz', '02e8eb42_PWI.nii.gz']));
  assert.equal(detectMode(stackedPwi).mode, 'dwi-pwi');

  assert.equal(inferSubjectId(mkFiles(['sub-02e8eb42_DWI.nii.gz'])), 'sub-02e8eb42');
  assert.equal(inferSubjectId(mkFiles(['02e8eb42_DWI.nii.gz'])), 'sub-02e8eb42');
});
