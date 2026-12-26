import assert from 'node:assert/strict';
import test from 'node:test';
import {
  BGTS_REGIONS,
  checkAriaProtocolWarnings,
  computeBarkhofBgts,
  computeOverallAriaGrade,
  createEmptyBgtsRatings,
  gradeAriaE,
  gradeAriaHMicrohemorrhages,
  gradeAriaHSiderosis,
} from '../src/grade.js';

const site = (diameterMm, overrides = {}) => ({
  id: 'E1',
  maxDiameter3dMm: diameterMm,
  axialLongMm: diameterMm,
  volumeMl: 1.5,
  reviewStatus: 'accepted',
  severeMorphology: 'not_assessed',
  ...overrides,
});

test('ARIA-E exact FDA boundary thresholds: <5 cm mild, 5..10 cm moderate, >10 cm severe', () => {
  // 0 sites -> none, with explicit detection-limit caveat
  const noneGrade = gradeAriaE({ sites: [], hasFlair: true, hasBaselineFlair: true });
  assert.equal(noneGrade.grade, 'none');
  assert.ok(noneGrade.notes.some((note) => /<35%.*<12 mm|miss/i.test(note)), 'None grade must state detection limit');

  // Single site < 5 cm -> mild
  assert.equal(gradeAriaE({ sites: [site(20)], hasFlair: true, hasBaselineFlair: true }).grade, 'mild');
  assert.equal(gradeAriaE({ sites: [site(40)], hasFlair: true, hasBaselineFlair: true }).grade, 'mild');
  assert.equal(gradeAriaE({ sites: [site(49.9)], hasFlair: true, hasBaselineFlair: true }).grade, 'mild');

  // Exactly 5.0 cm -> moderate
  assert.equal(gradeAriaE({ sites: [site(50.0)], hasFlair: true, hasBaselineFlair: true }).grade, 'moderate');
  assert.equal(gradeAriaE({ sites: [site(99.9)], hasFlair: true, hasBaselineFlair: true }).grade, 'moderate');
  // Exactly 10.0 cm -> moderate (NOT severe; label requires > 10 cm)
  assert.equal(gradeAriaE({ sites: [site(100.0)], hasFlair: true, hasBaselineFlair: true }).grade, 'moderate');

  // Multiple sites each <= 10 cm -> moderate even if each is < 5 cm
  assert.equal(gradeAriaE({ sites: [site(15), site(20)], hasFlair: true, hasBaselineFlair: true }).grade, 'moderate');
  assert.equal(gradeAriaE({ sites: [site(100.0), site(25)], hasFlair: true, hasBaselineFlair: true }).grade, 'moderate');

  // > 10 cm with morphology confirmed AND reviewStatus confirmed -> severe (no adjudication needed)
  const sevConfirmed = gradeAriaE({
    sites: [site(100.1, { reviewStatus: 'confirmed', severeMorphology: 'present' })],
    hasFlair: true,
    hasBaselineFlair: true,
  });
  assert.equal(sevConfirmed.grade, 'severe');
  assert.equal(sevConfirmed.sizeCriterionOnly, false);
  assert.equal(sevConfirmed.needsAdjudication, false);

  // Automated longitudinal accepted site always sets needsAdjudication until confirmed
  const autoMild = gradeAriaE({
    sites: [site(30, { reviewStatus: 'accepted' })],
    hasFlair: true,
    hasBaselineFlair: true,
  });
  assert.equal(autoMild.grade, 'mild');
  assert.equal(autoMild.needsAdjudication, true);

  // Unconfirmed ('candidate') longitudinal site is excluded from grade and prevents 'none'
  const candLong = gradeAriaE({
    sites: [site(45, { reviewStatus: 'candidate' })],
    hasFlair: true,
    hasBaselineFlair: true,
  });
  assert.equal(candLong.grade, 'not_assessed');
  assert.equal(candLong.needsAdjudication, true);

  // Multifocal basis uses strict '< 10 cm' wording
  const multifocal = gradeAriaE({
    sites: [site(15, { reviewStatus: 'confirmed' }), site(20, { reviewStatus: 'confirmed' })],
    hasFlair: true,
    hasBaselineFlair: true,
  });
  assert.equal(multifocal.grade, 'moderate');
  assert.ok(multifocal.basis.includes('< 10 cm'));
  assert.equal(multifocal.needsAdjudication, false);

  // > 10 cm with morphology not_assessed -> severe by size criterion only, flagged for adjudication
  const sevSizeOnly = gradeAriaE({
    sites: [site(105, { severeMorphology: 'not_assessed' })],
    hasFlair: true,
    hasBaselineFlair: true,
  });
  assert.equal(sevSizeOnly.grade, 'severe');
  assert.equal(sevSizeOnly.sizeCriterionOnly, true);
  assert.equal(sevSizeOnly.needsAdjudication, true);

  // > 10 cm with morphology explicitly absent -> moderate, flagged for adjudication
  const sevMorphAbsent = gradeAriaE({
    sites: [site(105, { severeMorphology: 'absent' })],
    hasFlair: true,
    hasBaselineFlair: true,
  });
  assert.equal(sevMorphAbsent.grade, 'moderate');
  assert.equal(sevMorphAbsent.needsAdjudication, true);

  // Reviewer override diameter takes precedence
  const overridden = gradeAriaE({
    sites: [site(30, { overrideDiameterCm: 6.2 })],
    hasFlair: true,
    hasBaselineFlair: true,
  });
  assert.equal(overridden.grade, 'moderate');
  assert.equal(overridden.maxDimensionCm, 6.2);

  // Rejected sites are excluded
  assert.equal(
    gradeAriaE({ sites: [site(120, { reviewStatus: 'rejected' })], hasFlair: true, hasBaselineFlair: true }).grade,
    'none',
  );
});

test('ARIA-E single-timepoint and indeterminate baseline stay not_assessed unless explicitly confirmed', () => {
  const single = gradeAriaE({
    sites: [site(35, { reviewStatus: 'candidate' })],
    hasFlair: true,
    hasBaselineFlair: false,
  });
  assert.equal(single.grade, 'not_assessed');

  const singleConfirmed = gradeAriaE({
    sites: [site(35, { reviewStatus: 'confirmed' })],
    hasFlair: true,
    hasBaselineFlair: false,
  });
  assert.equal(singleConfirmed.grade, 'mild');

  const singleZeroBlockedByCand = gradeAriaE({
    sites: [site(35, { reviewStatus: 'candidate' })],
    hasFlair: true,
    hasBaselineFlair: false,
    reviewedZeroConfirmed: true,
  });
  assert.equal(singleZeroBlockedByCand.grade, 'not_assessed');
  assert.equal(singleZeroBlockedByCand.needsAdjudication, true);

  const singleZero = gradeAriaE({
    sites: [site(35, { reviewStatus: 'rejected' })],
    hasFlair: true,
    hasBaselineFlair: false,
    reviewedZeroConfirmed: true,
  });
  assert.equal(singleZero.grade, 'none');

  const indeterminate = gradeAriaE({
    sites: [site(45, { reviewStatus: 'accepted' })],
    hasFlair: true,
    hasBaselineFlair: true,
    longitudinalComparable: false,
  });
  assert.equal(indeterminate.grade, 'not_assessed');
});

test('ARIA-H microhemorrhage exact FDA incident boundaries: 0, 1-4, 5-9, >=10 + macrohemorrhage exclusion', () => {
  const mk = (count, status = 'incident') =>
    Array.from({ length: count }, (_, i) => ({
      id: `H${i + 1}`,
      reviewStatus: 'accepted',
      longitudinalStatus: status,
      possibleMacrohemorrhage: false,
    }));

  const check = (n, expected) => {
    const r = gradeAriaHMicrohemorrhages({
      findings: [...mk(n, 'incident'), ...mk(2, 'persistent')],
      hasHemo: true,
      hasBaselineHemo: true,
      baselineTotalCount: 2,
    });
    assert.equal(r.grade, expected, `expected ${expected} for ${n} incident CMBs`);
    assert.equal(r.incidentCount, n);
    assert.equal(r.totalCount, n + 2);
  };

  check(0, 'none');
  check(1, 'mild');
  check(4, 'mild');
  check(5, 'moderate');
  check(9, 'moderate');
  check(10, 'severe');
  check(14, 'severe');

  // Macrohemorrhage (>10 mm) excluded from microhemorrhage count
  const withMacro = gradeAriaHMicrohemorrhages({
    findings: [
      ...mk(4, 'incident'),
      { id: 'H5', reviewStatus: 'accepted', longitudinalStatus: 'incident', possibleMacrohemorrhage: true },
    ],
    hasHemo: true,
    hasBaselineHemo: true,
  });
  assert.equal(withMacro.grade, 'mild');
  assert.equal(withMacro.incidentCount, 4);
  assert.equal(withMacro.macrohemorrhageCount, 1);
  assert.ok(withMacro.appropriateUseContext.some((msg) => msg.includes('macrohemorrhage')));

  // Ambiguous microhemorrhages must block definitive 'none' / lower grade when they can alter tier
  const allAmbiguous = gradeAriaHMicrohemorrhages({
    findings: mk(3, 'ambiguous'),
    hasHemo: true,
    hasBaselineHemo: true,
  });
  assert.equal(allAmbiguous.grade, 'not_assessed');
  assert.equal(allAmbiguous.needsAdjudication, true);
  assert.equal(allAmbiguous.ambiguousCount, 3);

  // When already >= 10 incident (Severe), ambiguous matches still flag needsAdjudication
  const severePlusAmbig = gradeAriaHMicrohemorrhages({
    findings: [...mk(10, 'incident'), ...mk(2, 'ambiguous')],
    hasHemo: true,
    hasBaselineHemo: true,
  });
  assert.equal(severePlusAmbig.grade, 'severe');
  assert.equal(severePlusAmbig.needsAdjudication, true);
  assert.equal(severePlusAmbig.ambiguousCount, 2);

  // Single-timepoint without baseline -> not_assessed, still reports totalCount
  const single = gradeAriaHMicrohemorrhages({
    findings: mk(6, 'undetermined'),
    hasHemo: true,
    hasBaselineHemo: false,
  });
  assert.equal(single.grade, 'not_assessed');
  assert.equal(single.incidentCount, null);
  assert.equal(single.totalCount, 6);
  assert.ok(single.appropriateUseContext.some((msg) => msg.includes('> 4')));
});

test('ARIA-H superficial siderosis ignores unreviewed candidates and grades confirmed areas only', () => {
  const cand = (id, status = 'candidate', longStatus = 'incident') => ({
    id,
    reviewStatus: status,
    longitudinalStatus: longStatus,
  });

  // Unreviewed candidates -> not_assessed (never 'none')
  const unreviewed = gradeAriaHSiderosis({
    areas: [cand('S1', 'candidate'), cand('S2', 'candidate')],
    hasHemo: true,
    hasBaselineHemo: true,
  });
  assert.equal(unreviewed.grade, 'not_assessed');
  assert.equal(unreviewed.candidateCount, 2);

  // Confirm zero MUST NOT override unreviewed candidates
  const zeroBlocked = gradeAriaHSiderosis({
    areas: [cand('S1', 'candidate')],
    hasHemo: true,
    hasBaselineHemo: true,
    reviewedZeroConfirmed: true,
  });
  assert.equal(zeroBlocked.grade, 'not_assessed');
  assert.equal(zeroBlocked.needsAdjudication, true);

  // Explicitly reviewed zero after rejecting candidates -> none
  const zero = gradeAriaHSiderosis({
    areas: [cand('S1', 'rejected')],
    hasHemo: true,
    hasBaselineHemo: true,
    reviewedZeroConfirmed: true,
  });
  assert.equal(zero.grade, 'none');

  // 1 -> mild, 2 -> moderate, 3 -> severe (Leqembi)
  assert.equal(gradeAriaHSiderosis({ areas: [cand('S1', 'confirmed')], hasHemo: true }).grade, 'mild');
  assert.equal(
    gradeAriaHSiderosis({ areas: [cand('S1', 'confirmed'), cand('S2', 'confirmed')], hasHemo: true }).grade,
    'moderate',
  );
  assert.equal(
    gradeAriaHSiderosis({
      areas: [cand('S1', 'confirmed'), cand('S2', 'confirmed'), cand('S3', 'confirmed')],
      hasHemo: true,
    }).grade,
    'severe',
  );

  // Kisunla without baseline MUST stay not_assessed (never grades pre-existing burden as incident)
  const kisunlaNoBl = gradeAriaHSiderosis({
    areas: [cand('S1', 'confirmed', 'undetermined')],
    hasHemo: true,
    hasBaselineHemo: false,
    referenceLabel: 'kisunla',
  });
  assert.equal(kisunlaNoBl.grade, 'not_assessed');
  assert.equal(kisunlaNoBl.needsAdjudication, true);

  // Kisunla with baseline and undetermined confirmed area stays not_assessed until adjudicated
  const kisunlaUndet = gradeAriaHSiderosis({
    areas: [cand('S1', 'confirmed', 'undetermined')],
    hasHemo: true,
    hasBaselineHemo: true,
    referenceLabel: 'kisunla',
  });
  assert.equal(kisunlaUndet.grade, 'not_assessed');
  assert.equal(kisunlaUndet.needsAdjudication, true);

  // Kisunla with baseline, 1 persistent confirmed area, and 1 unreviewed candidate MUST withhold None
  const kisunlaPersistentPlusCand = gradeAriaHSiderosis({
    areas: [
      cand('S1', 'confirmed', 'persistent'),
      cand('S2', 'candidate', 'incident'),
    ],
    hasHemo: true,
    hasBaselineHemo: true,
    referenceLabel: 'kisunla',
  });
  assert.equal(kisunlaPersistentPlusCand.grade, 'not_assessed');
  assert.equal(kisunlaPersistentPlusCand.needsAdjudication, true);

  // Kisunla with baseline counts new AND worsening focal areas only (ignores persistent)
  const kisunla = gradeAriaHSiderosis({
    areas: [
      cand('S1', 'confirmed', 'persistent'),
      cand('S2', 'confirmed', 'incident'),
      cand('S3', 'confirmed', 'worsening'),
    ],
    hasHemo: true,
    hasBaselineHemo: true,
    referenceLabel: 'kisunla',
  });
  assert.equal(kisunla.grade, 'moderate');
  assert.equal(kisunla.confirmedTotalAreas, 3);
  assert.equal(kisunla.confirmedIncidentAreas, 2);
});

test('Overall summary grade reports highest reviewed component and flags partial assessments', () => {
  const overall = computeOverallAriaGrade({
    ariaE: gradeAriaE({ sites: [site(60)], hasFlair: true, hasBaselineFlair: true }),
    ariaHMicro: gradeAriaHMicrohemorrhages({ findings: [], hasHemo: true, hasBaselineHemo: true }),
    ariaHSiderosis: gradeAriaHSiderosis({ areas: [], hasHemo: true, hasBaselineHemo: true }),
  });
  assert.equal(overall.grade, 'moderate');
  assert.equal(overall.partial, true);
  assert.deepEqual(overall.unassessedComponents, ['ARIA-H superficial siderosis']);
});

test('Barkhof BGTS computes max-per-region across 12 regions (0..60) and tracks completeness', () => {
  const empty = computeBarkhofBgts(createEmptyBgtsRatings());
  assert.equal(empty.complete, false);
  assert.equal(empty.total, null);
  assert.equal(empty.assessedRegions, 0);

  const allZero = {};
  const allMax = {};
  for (const r of BGTS_REGIONS) {
    allZero[r] = { parenchymalHyperintensity: 0, sulcalHyperintensity: 0, gyralSwelling: 0 };
    allMax[r] = { parenchymalHyperintensity: 3, sulcalHyperintensity: 5, gyralSwelling: 4 };
  }
  assert.equal(computeBarkhofBgts(allZero).total, 0);
  assert.equal(computeBarkhofBgts(allZero).complete, true);

  const maxRes = computeBarkhofBgts(allMax);
  assert.equal(maxRes.complete, true);
  assert.equal(maxRes.total, 60);
  assert.equal(maxRes.regions.left_frontal.regionScore, 5);
});

test('Protocol warnings flag field strength <1.5T, off-range TE, thick slices, and SWI vs GRE switches', () => {
  const warnings = checkAriaProtocolWarnings({
    hemoMeta: { MagneticFieldStrength: 3, EchoTime: 0.008, sequenceKind: 'SWI' },
    baselineHemoMeta: { MagneticFieldStrength: 3, EchoTime: 0.018, sequenceKind: 'T2*-GRE' },
    flairSpacingMm: [1, 1, 6.0],
    hemoSpacingMm: [0.5, 0.5, 5.0],
  });
  assert.ok(warnings.some((w) => w.includes('TE')));
  assert.ok(warnings.some((w) => w.includes('FLAIR slice thickness')));
  assert.ok(warnings.some((w) => w.includes('susceptibility slice thickness')));
  assert.ok(warnings.some((w) => w.includes('sequence changed')));
  assert.ok(warnings.some((w) => w.includes('SWI')));
});
