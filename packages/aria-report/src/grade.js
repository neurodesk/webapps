// Pure ARIA radiographic severity grading (FDA US Prescribing Information Table 5
// for lecanemab/Leqembi and donanemab/Kisunla) and Barkhof ARIA-E Grand Total Score (BGTS).
//
// Research use only. Not a medical device.

export const RESEARCH_NOTICE =
  'Research use only. Not a medical device. Automated candidates require expert radiologist review; do not use for clinical diagnosis or treatment decisions.';

export const ARIA_E_DETECTION_LIMIT_NOTE =
  'Automated longitudinal FLAIR change detection can miss subtle (<35% intensity increase), small (<12 mm), or thin cortical/sulcal lesions, especially on thick-slice or high-noise scans; confirm absence visually.';

export const GRADE_RANK = Object.freeze({
  not_assessed: -1,
  none: 0,
  mild: 1,
  moderate: 2,
  severe: 3,
});

export const GRADE_LABELS = Object.freeze({
  not_assessed: 'Not assessed',
  none: 'None',
  mild: 'Mild',
  moderate: 'Moderate',
  severe: 'Severe',
});

export const BGTS_REGIONS = Object.freeze([
  'left_frontal',
  'right_frontal',
  'left_parietal',
  'right_parietal',
  'left_temporal',
  'right_temporal',
  'left_occipital',
  'right_occipital',
  'left_central',
  'right_central',
  'left_infratentorial',
  'right_infratentorial',
]);

export const BGTS_REGION_LABELS = Object.freeze({
  left_frontal: 'Left frontal',
  right_frontal: 'Right frontal',
  left_parietal: 'Left parietal',
  right_parietal: 'Right parietal',
  left_temporal: 'Left temporal',
  right_temporal: 'Right temporal',
  left_occipital: 'Left occipital',
  right_occipital: 'Right occipital',
  left_central: 'Left central (basal ganglia / insula / corpus callosum)',
  right_central: 'Right central (basal ganglia / insula / corpus callosum)',
  left_infratentorial: 'Left infratentorial (brainstem / cerebellum)',
  right_infratentorial: 'Right infratentorial (brainstem / cerebellum)',
});

export const BGTS_FEATURES = Object.freeze([
  'parenchymalHyperintensity',
  'sulcalHyperintensity',
  'gyralSwelling',
]);

export const BGTS_SCORE_DEFINITIONS = Object.freeze({
  0: 'Absent',
  1: 'Single lesion <= 2 cm',
  2: 'Multiple lesions each <= 2 cm',
  3: 'Any lesion > 2 cm and < 4 cm',
  4: 'Any lesion >= 4 cm',
  5: 'Whole-region involvement',
});

function isIncluded(finding) {
  return finding && finding.reviewStatus !== 'rejected';
}

/**
 * Greatest dimension in cm used for ARIA-E grading.
 * Prefers reviewer override, then exact 3D max diameter, then axial max diameter.
 */
export function siteGreatestDimensionCm(site) {
  if (Number.isFinite(site?.overrideDiameterCm) && site.overrideDiameterCm > 0) {
    return site.overrideDiameterCm;
  }
  if (Number.isFinite(site?.maxDiameter3dMm) && site.maxDiameter3dMm >= 0) {
    return site.maxDiameter3dMm / 10;
  }
  if (Number.isFinite(site?.axialLongMm) && site.axialLongMm >= 0) {
    return site.axialLongMm / 10;
  }
  return 0;
}

/**
 * Grade reviewed ARIA-E sites according to FDA PI Table 5 (Leqembi / Kisunla).
 *
 * Exact label boundaries:
 * - None: 0 qualifying sites
 * - Mild: 1 site, greatest dimension < 5 cm
 * - Moderate: greatest dimension 5 to 10 cm (inclusive), OR > 1 site each < 10 cm
 * - Severe: greatest dimension > 10 cm (strictly > 10 cm), with associated gyral
 *   swelling and sulcal effacement (one or more sites)
 *
 * Rules:
 * - Sites marked `rejected` or `candidate` ("Unconfirmed") never enter the grade.
 * - In single-timepoint or non-comparable longitudinal mode, only explicitly
 *   reviewer-confirmed ARIA-E sites (`reviewStatus === 'confirmed'`) enter the grade.
 * - `reviewedZeroConfirmed` cannot override unreviewed `candidate` sites.
 * - Automated longitudinal sites with `reviewStatus === 'accepted'` (not yet
 *   explicitly `'confirmed'`) always set `needsAdjudication: true`.
 */
export function gradeAriaE({
  sites = [],
  hasFlair = true,
  hasBaselineFlair = true,
  longitudinalComparable = true,
  reviewedZeroConfirmed = false,
} = {}) {
  if (!hasFlair) {
    return {
      grade: 'not_assessed',
      label: GRADE_LABELS.not_assessed,
      basis: 'No follow-up FLAIR provided',
      siteCount: 0,
      maxDimensionCm: 0,
      totalVolumeMl: 0,
      sizeCriterionOnly: false,
      needsAdjudication: false,
      notes: ['No follow-up FLAIR scan was supplied.'],
    };
  }

  const longitudinalReady = hasBaselineFlair && longitudinalComparable;
  const unreviewedCandidates = sites.filter((site) => site && site.reviewStatus === 'candidate');
  const active = sites.filter((site) => {
    if (!isIncluded(site)) return false;
    if (site.reviewStatus === 'candidate') return false;
    if (longitudinalReady) {
      return site.reviewStatus === 'accepted' || site.reviewStatus === 'confirmed';
    }
    // Without a comparable baseline, only explicitly reviewer-confirmed ARIA-E sites enter grading.
    return site.reviewStatus === 'confirmed';
  });

  if (active.length === 0 && unreviewedCandidates.length > 0) {
    return {
      grade: 'not_assessed',
      label: GRADE_LABELS.not_assessed,
      basis: `${unreviewedCandidates.length} unreviewed FLAIR candidate(s) require adjudication`,
      siteCount: 0,
      maxDimensionCm: 0,
      totalVolumeMl: 0,
      sizeCriterionOnly: false,
      needsAdjudication: true,
      notes: [
        `Confirm or reject all ${unreviewedCandidates.length} unreviewed FLAIR candidate(s) before assigning a grade or confirming zero ARIA-E.`,
      ],
    };
  }

  if (!longitudinalReady && active.length === 0 && !reviewedZeroConfirmed) {
    const reason = !hasBaselineFlair
      ? 'Single-timepoint FLAIR (chronicity undetermined without baseline)'
      : 'Baseline-to-follow-up FLAIR comparison marked indeterminate';
    return {
      grade: 'not_assessed',
      label: GRADE_LABELS.not_assessed,
      basis: reason,
      siteCount: 0,
      maxDimensionCm: 0,
      totalVolumeMl: 0,
      sizeCriterionOnly: false,
      needsAdjudication: true,
      notes: [
        `${reason}. Confirm any ARIA-E sites manually or confirm zero ARIA-E after review to assign a grade.`,
      ],
    };
  }

  const count = active.length;
  const dims = active.map(siteGreatestDimensionCm);
  const maxCm = dims.length ? Math.max(...dims) : 0;
  const totalVolumeMl = active.reduce((sum, s) => sum + (Number.isFinite(s.volumeMl) ? s.volumeMl : 0), 0);
  const notes = [];
  const hasUnconfirmedAuto = longitudinalReady && active.some((s) => s.reviewStatus === 'accepted');
  if (hasUnconfirmedAuto) {
    notes.push(
      'Automated longitudinal ARIA-E candidate(s) require radiologist confirmation of site boundaries, extent, and severity.',
    );
  }
  if (unreviewedCandidates.length > 0) {
    notes.push(
      `${unreviewedCandidates.length} unreviewed FLAIR candidate(s) are excluded from the grade until confirmed or rejected.`,
    );
  }

  if (count === 0) {
    notes.push(ARIA_E_DETECTION_LIMIT_NOTE);
    return {
      grade: 'none',
      label: GRADE_LABELS.none,
      basis: longitudinalReady ? 'Longitudinal FLAIR comparison (0 qualifying sites)' : 'Reviewer-confirmed zero ARIA-E',
      siteCount: 0,
      maxDimensionCm: 0,
      totalVolumeMl: 0,
      sizeCriterionOnly: false,
      needsAdjudication: false,
      notes,
    };
  }

  const over10 = active.filter((s) => siteGreatestDimensionCm(s) > 10);
  if (over10.length > 0) {
    const anyPresent = over10.some((s) => s.severeMorphology === 'present');
    const allAbsent = over10.every((s) => s.severeMorphology === 'absent');
    if (allAbsent) {
      notes.push(
        'Site greatest dimension exceeds 10 cm, but associated gyral swelling and sulcal effacement were marked absent; graded Moderate pending radiologist adjudication.',
      );
      return {
        grade: 'moderate',
        label: GRADE_LABELS.moderate,
        basis: 'Greatest dimension > 10 cm without severe morphology (adjudicate)',
        siteCount: count,
        maxDimensionCm: maxCm,
        totalVolumeMl,
        sizeCriterionOnly: false,
        needsAdjudication: true,
        notes,
      };
    }
    const sizeCriterionOnly = !anyPresent;
    if (sizeCriterionOnly) {
      notes.push(
        'Severe grade assigned by size criterion (> 10 cm) alone; verify associated gyral swelling and sulcal effacement on FLAIR.',
      );
    }
    return {
      grade: 'severe',
      label: GRADE_LABELS.severe,
      basis: sizeCriterionOnly
        ? 'Greatest dimension > 10 cm (size criterion; confirm gyral swelling/sulcal effacement)'
        : 'Greatest dimension > 10 cm with gyral swelling and sulcal effacement',
      siteCount: count,
      maxDimensionCm: maxCm,
      totalVolumeMl,
      sizeCriterionOnly,
      needsAdjudication: sizeCriterionOnly || hasUnconfirmedAuto || unreviewedCandidates.length > 0,
      notes,
    };
  }

  if (count === 1 && maxCm < 5) {
    return {
      grade: 'mild',
      label: GRADE_LABELS.mild,
      basis: 'Single site < 5 cm',
      siteCount: count,
      maxDimensionCm: maxCm,
      totalVolumeMl,
      sizeCriterionOnly: false,
      needsAdjudication: hasUnconfirmedAuto || unreviewedCandidates.length > 0,
      notes,
    };
  }

  const atTenBoundary = count > 1 && maxCm >= 10;
  if (atTenBoundary) {
    notes.push('Multiple sites include a lesion at the 10 cm boundary; confirm exact greatest dimension and severe morphology.');
  }
  const basis = count > 1
    ? (atTenBoundary
      ? `Multiple sites (${count}), max ${maxCm.toFixed(2)} cm (adjudicate 10 cm boundary)`
      : `Multiple sites (${count}), each < 10 cm (max ${maxCm.toFixed(2)} cm)`)
    : `Single site 5 to 10 cm (${maxCm.toFixed(2)} cm)`;
  return {
    grade: 'moderate',
    label: GRADE_LABELS.moderate,
    basis,
    siteCount: count,
    maxDimensionCm: maxCm,
    totalVolumeMl,
    sizeCriterionOnly: false,
    needsAdjudication: hasUnconfirmedAuto || atTenBoundary || unreviewedCandidates.length > 0,
    notes,
  };
}

/**
 * Grade reviewed ARIA-H microhemorrhages according to FDA PI Table 5.
 *
 * Exact label boundaries (new incident microhemorrhages):
 * - None: 0 new
 * - Mild: 1 to 4 new
 * - Moderate: 5 to 9 new
 * - Severe: >= 10 new
 *
 * Candidates flagged as possible macrohemorrhages (> 10 mm) are excluded from the
 * microhemorrhage count and reported separately.
 */
function microGradeForCount(incidentCount) {
  if (incidentCount >= 10) return 'severe';
  if (incidentCount >= 5) return 'moderate';
  if (incidentCount >= 1) return 'mild';
  return 'none';
}

export function gradeAriaHMicrohemorrhages({
  findings = [],
  hasHemo = true,
  hasBaselineHemo = false,
  longitudinalComparable = true,
  baselineTotalCount = null,
} = {}) {
  if (!hasHemo) {
    return {
      grade: 'not_assessed',
      label: GRADE_LABELS.not_assessed,
      basis: 'No follow-up T2*-GRE or SWI provided',
      incidentCount: null,
      totalCount: 0,
      baselineCount: null,
      persistentCount: 0,
      ambiguousCount: 0,
      macrohemorrhageCount: 0,
      needsAdjudication: false,
      appropriateUseContext: [],
      notes: ['No follow-up susceptibility (T2*-GRE/SWI) scan was supplied.'],
    };
  }

  const active = findings.filter(isIncluded);
  const macro = active.filter((f) => Boolean(f.possibleMacrohemorrhage));
  const micro = active.filter((f) => !f.possibleMacrohemorrhage);

  const totalCount = micro.length;
  const macrohemorrhageCount = macro.length;
  const notes = [];
  const appropriateUseContext = [];

  if (totalCount > 4) {
    appropriateUseContext.push(
      `Total microhemorrhage burden (${totalCount}) exceeds the published appropriate-use reference threshold (> 4 microhemorrhages; Cummings et al. / Cogswell et al.).`,
    );
  }
  if (macrohemorrhageCount > 0) {
    appropriateUseContext.push(
      `${macrohemorrhageCount} susceptibility focus(es) exceeded 10 mm (possible macrohemorrhage; excluded from microhemorrhage count; published appropriate-use recommendations flag hemorrhage > 1 cm).`,
    );
  }

  const longitudinalReady = hasBaselineHemo && longitudinalComparable;
  if (!longitudinalReady) {
    const reason = !hasBaselineHemo
      ? 'Single-timepoint T2*/SWI (baseline required for incident microhemorrhage grading)'
      : 'Baseline-to-follow-up susceptibility comparison marked indeterminate';
    notes.push(`${reason}. Total burden (${totalCount}) is reported without an incident ARIA-H grade.`);
    return {
      grade: 'not_assessed',
      label: GRADE_LABELS.not_assessed,
      basis: reason,
      incidentCount: null,
      totalCount,
      baselineCount: Number.isInteger(baselineTotalCount) ? baselineTotalCount : null,
      persistentCount: 0,
      ambiguousCount: 0,
      macrohemorrhageCount,
      needsAdjudication: true,
      appropriateUseContext,
      notes,
    };
  }

  const incident = micro.filter((f) => f.longitudinalStatus === 'incident' || f.longitudinalStatus === 'new');
  const persistent = micro.filter((f) => f.longitudinalStatus === 'persistent');
  const unresolved = micro.filter(
    (f) => f.longitudinalStatus === 'ambiguous' || f.longitudinalStatus === 'undetermined',
  );

  const incidentCount = incident.length;
  const ambiguousCount = unresolved.length;
  const minGrade = microGradeForCount(incidentCount);
  const maxGrade = microGradeForCount(incidentCount + ambiguousCount);

  if (ambiguousCount > 0) {
    notes.push(
      `${ambiguousCount} microhemorrhage match(es) are ambiguous/undetermined and require reviewer adjudication (${incidentCount} to ${incidentCount + ambiguousCount} possible new).`,
    );
    if (minGrade !== maxGrade) {
      return {
        grade: 'not_assessed',
        label: GRADE_LABELS.not_assessed,
        basis: `${ambiguousCount} ambiguous match(es) require adjudication (${GRADE_LABELS[minGrade]} to ${GRADE_LABELS[maxGrade]})`,
        incidentCount,
        totalCount,
        baselineCount: Number.isInteger(baselineTotalCount) ? baselineTotalCount : persistent.length,
        persistentCount: persistent.length,
        ambiguousCount,
        macrohemorrhageCount,
        needsAdjudication: true,
        appropriateUseContext,
        notes,
      };
    }
  }

  let grade = 'none';
  let basis = '0 new incident microhemorrhages';
  if (incidentCount >= 10) {
    grade = 'severe';
    basis = `${incidentCount} new incident microhemorrhages (>= 10)`;
  } else if (incidentCount >= 5) {
    grade = 'moderate';
    basis = `${incidentCount} new incident microhemorrhages (5 to 9)`;
  } else if (incidentCount >= 1) {
    grade = 'mild';
    basis = `${incidentCount} new incident microhemorrhage${incidentCount === 1 ? '' : 's'} (1 to 4)`;
  }

  return {
    grade,
    label: GRADE_LABELS[grade],
    basis,
    incidentCount,
    totalCount,
    baselineCount: Number.isInteger(baselineTotalCount) ? baselineTotalCount : persistent.length,
    persistentCount: persistent.length,
    ambiguousCount,
    macrohemorrhageCount,
    needsAdjudication: ambiguousCount > 0,
    appropriateUseContext,
    notes,
  };
}

/**
 * Grade ARIA-H superficial siderosis (cSS) from reviewer-confirmed focal areas ONLY.
 *
 * Raw automated candidates never enter the grade. Until a reviewer confirms >= 1 focal
 * area or explicitly marks cSS assessed with 0 areas, grade is `not_assessed` (never `none`).
 *
 * Exact label boundaries:
 * - None: 0 focal areas (after explicit review)
 * - Mild: 1 focal area
 * - Moderate: 2 focal areas
 * - Severe: > 2 focal areas
 *
 * `referenceLabel`:
 * - `'leqembi'` (default): applies thresholds to confirmed focal areas (Leqembi PI Table 5)
 * - `'kisunla'`: applies thresholds to confirmed new incident focal areas when longitudinal
 */
export function gradeAriaHSiderosis({
  areas = [],
  hasHemo = true,
  hasBaselineHemo = false,
  longitudinalComparable = true,
  reviewedZeroConfirmed = false,
  referenceLabel = 'leqembi',
} = {}) {
  if (!hasHemo) {
    return {
      grade: 'not_assessed',
      label: GRADE_LABELS.not_assessed,
      basis: 'No follow-up T2*-GRE or SWI provided',
      confirmedTotalAreas: 0,
      confirmedIncidentAreas: null,
      candidateCount: 0,
      referenceLabel,
      needsAdjudication: false,
      appropriateUseContext: [],
      notes: ['No follow-up susceptibility scan was supplied.'],
    };
  }

  const confirmed = areas.filter((a) => a && a.reviewStatus === 'confirmed');
  const unreviewedCandidates = areas.filter((a) => a && a.reviewStatus === 'candidate');
  const confirmedTotalAreas = confirmed.length;
  const longitudinalReady = hasBaselineHemo && longitudinalComparable;
  const confirmedIncidentAreas = longitudinalReady
    ? confirmed.filter((a) => a.longitudinalStatus === 'incident' || a.longitudinalStatus === 'worsening').length
    : null;
  const confirmedUndetermined = longitudinalReady
    ? confirmed.filter(
      (a) => a.longitudinalStatus !== 'incident'
        && a.longitudinalStatus !== 'worsening'
        && a.longitudinalStatus !== 'persistent',
    )
    : [];

  const appropriateUseContext = [];
  if (confirmedTotalAreas > 0) {
    appropriateUseContext.push(
      `${confirmedTotalAreas} confirmed focal area${confirmedTotalAreas === 1 ? '' : 's'} of superficial siderosis (published appropriate-use recommendations flag any baseline superficial siderosis).`,
    );
  }

  const notes = [];
  if (unreviewedCandidates.length > 0) {
    notes.push(
      `${unreviewedCandidates.length} unreviewed superficial siderosis candidate(s) are excluded from the grade until confirmed or rejected by a reviewer.`,
    );
  }

  if (referenceLabel === 'kisunla' && !longitudinalReady) {
    const reason = !hasBaselineHemo
      ? 'Kisunla Table 5 requires a baseline scan to grade new or worsening superficial siderosis'
      : 'Baseline-to-follow-up susceptibility comparison marked indeterminate for Kisunla superficial siderosis grading';
    notes.push(reason);
    return {
      grade: 'not_assessed',
      label: GRADE_LABELS.not_assessed,
      basis: reason,
      confirmedTotalAreas,
      confirmedIncidentAreas: null,
      candidateCount: unreviewedCandidates.length,
      referenceLabel,
      needsAdjudication: true,
      appropriateUseContext,
      notes,
    };
  }

  if (confirmedTotalAreas === 0 && unreviewedCandidates.length > 0) {
    notes.push(
      `Confirm or reject all ${unreviewedCandidates.length} superficial siderosis candidate(s) before confirming zero cSS.`,
    );
    return {
      grade: 'not_assessed',
      label: GRADE_LABELS.not_assessed,
      basis: `${unreviewedCandidates.length} unreviewed cSS candidate(s) require adjudication`,
      confirmedTotalAreas: 0,
      confirmedIncidentAreas,
      candidateCount: unreviewedCandidates.length,
      referenceLabel,
      needsAdjudication: true,
      appropriateUseContext,
      notes,
    };
  }

  if (confirmedTotalAreas === 0 && !reviewedZeroConfirmed) {
    notes.push(
      'Superficial siderosis requires radiologist review; grade remains "Not assessed" until focal areas are confirmed or zero cSS is confirmed.',
    );
    return {
      grade: 'not_assessed',
      label: GRADE_LABELS.not_assessed,
      basis: 'Not reviewed (automated cSS candidates are excluded from grading)',
      confirmedTotalAreas: 0,
      confirmedIncidentAreas,
      candidateCount: unreviewedCandidates.length,
      referenceLabel,
      needsAdjudication: true,
      appropriateUseContext,
      notes,
    };
  }

  if (referenceLabel === 'kisunla' && confirmedUndetermined.length > 0) {
    notes.push(
      `${confirmedUndetermined.length} confirmed superficial siderosis area(s) have undetermined longitudinal status; mark each as new, worsening, or persistent for Kisunla Table 5 grading.`,
    );
    return {
      grade: 'not_assessed',
      label: GRADE_LABELS.not_assessed,
      basis: 'Confirmed cSS longitudinal status undetermined (adjudicate new/worsening vs persistent)',
      confirmedTotalAreas,
      confirmedIncidentAreas,
      candidateCount: unreviewedCandidates.length,
      referenceLabel,
      needsAdjudication: true,
      appropriateUseContext,
      notes,
    };
  }

  const countForGrade = referenceLabel === 'kisunla'
    ? confirmedIncidentAreas
    : confirmedTotalAreas;
  const countKind = referenceLabel === 'kisunla' ? 'new/worsening focal' : 'focal';

  if (countForGrade === 0 && unreviewedCandidates.length > 0) {
    notes.push(
      `Confirm or reject all ${unreviewedCandidates.length} unreviewed superficial siderosis candidate(s) before assigning a "None" grade.`,
    );
    return {
      grade: 'not_assessed',
      label: GRADE_LABELS.not_assessed,
      basis: `${unreviewedCandidates.length} unreviewed cSS candidate(s) require adjudication`,
      confirmedTotalAreas,
      confirmedIncidentAreas,
      candidateCount: unreviewedCandidates.length,
      referenceLabel,
      needsAdjudication: true,
      appropriateUseContext,
      notes,
    };
  }

  let grade = 'none';
  let basis = confirmedTotalAreas > 0 && referenceLabel === 'kisunla'
    ? '0 new/worsening focal areas (confirmed areas are persistent)'
    : `0 confirmed ${countKind} areas (reviewer-confirmed)`;
  if (countForGrade > 2) {
    grade = 'severe';
    basis = `${countForGrade} confirmed ${countKind} areas (> 2)`;
  } else if (countForGrade === 2) {
    grade = 'moderate';
    basis = `2 confirmed ${countKind} areas`;
  } else if (countForGrade === 1) {
    grade = 'mild';
    basis = `1 confirmed ${countKind} area`;
  }

  return {
    grade,
    label: GRADE_LABELS[grade],
    basis,
    confirmedTotalAreas,
    confirmedIncidentAreas,
    candidateCount: unreviewedCandidates.length,
    referenceLabel,
    needsAdjudication: unreviewedCandidates.length > 0,
    appropriateUseContext,
    notes,
  };
}

/**
 * Compute combined app-derived summary across ARIA-E, ARIA-H microhemorrhages,
 * and ARIA-H superficial siderosis while keeping every component grade explicit.
 */
export function computeOverallAriaGrade({ ariaE, ariaHMicro, ariaHSiderosis }) {
  const components = [
    { key: 'ariaE', label: 'ARIA-E', result: ariaE },
    { key: 'ariaHMicro', label: 'ARIA-H microhemorrhage', result: ariaHMicro },
    { key: 'ariaHSiderosis', label: 'ARIA-H superficial siderosis', result: ariaHSiderosis },
  ];
  const assessed = components.filter((c) => c.result && c.result.grade !== 'not_assessed');
  const unassessed = components.filter((c) => !c.result || c.result.grade === 'not_assessed').map((c) => c.label);

  if (assessed.length === 0) {
    return {
      grade: 'not_assessed',
      label: GRADE_LABELS.not_assessed,
      partial: true,
      assessedComponents: [],
      unassessedComponents: unassessed,
      summary: 'No ARIA components have been graded yet.',
    };
  }

  let highest = assessed[0].result.grade;
  for (const c of assessed) {
    if (GRADE_RANK[c.result.grade] > GRADE_RANK[highest]) {
      highest = c.result.grade;
    }
  }

  const partial = unassessed.length > 0;
  return {
    grade: highest,
    label: GRADE_LABELS[highest],
    partial,
    assessedComponents: assessed.map((c) => c.label),
    unassessedComponents: unassessed,
    summary: partial
      ? `Highest reviewed component grade: ${GRADE_LABELS[highest]} (partial — ${unassessed.join(', ')} not assessed).`
      : `Highest reviewed component grade: ${GRADE_LABELS[highest]}.`,
  };
}

/**
 * Compute the Barkhof ARIA-E Grand Total Score (BGTS, 0-60).
 *
 * Each of the 12 anatomical regions (6 bilateral) has 3 feature scores in 0..5:
 * parenchymalHyperintensity, sulcalHyperintensity, gyralSwelling.
 * The region score is max(parenchymal, sulcal, swelling).
 * BGTS is the sum of the 12 region scores; total is marked incomplete until all
 * 12 regions have at least all 3 features rated as integers in [0, 5].
 */
export function computeBarkhofBgts(ratings = {}) {
  const regions = {};
  let assessedCount = 0;
  let partialSum = 0;

  for (const regionId of BGTS_REGIONS) {
    const entry = ratings[regionId] || {};
    const values = {};
    let regionAssessed = true;
    let regionMax = 0;
    for (const feature of BGTS_FEATURES) {
      const v = entry[feature];
      if (Number.isInteger(v) && v >= 0 && v <= 5) {
        values[feature] = v;
        if (v > regionMax) regionMax = v;
      } else {
        values[feature] = null;
        regionAssessed = false;
      }
    }
    if (regionAssessed) {
      assessedCount++;
      partialSum += regionMax;
    }
    regions[regionId] = {
      ...values,
      assessed: regionAssessed,
      regionScore: regionAssessed ? regionMax : null,
    };
  }

  const complete = assessedCount === BGTS_REGIONS.length;
  return {
    total: complete ? partialSum : null,
    partialSum,
    assessedRegions: assessedCount,
    totalRegions: BGTS_REGIONS.length,
    complete,
    maxPossible: 60,
    regions,
  };
}

/**
 * Build an empty (unassessed) BGTS rating table ready for reviewer input.
 */
export function createEmptyBgtsRatings() {
  const out = {};
  for (const regionId of BGTS_REGIONS) {
    out[regionId] = {
      parenchymalHyperintensity: null,
      sulcalHyperintensity: null,
      gyralSwelling: null,
    };
  }
  return out;
}

/**
 * Evaluate DICOM / BIDS acquisition metadata against published ARIA MRI protocol
 * recommendations (Cogswell et al., AJNR 2022) and return non-blocking warnings.
 */
export function checkAriaProtocolWarnings({
  flairMeta = null,
  hemoMeta = null,
  baselineHemoMeta = null,
  flairSpacingMm = null,
  hemoSpacingMm = null,
} = {}) {
  const warnings = [];

  const fieldStrength = hemoMeta?.MagneticFieldStrength ?? flairMeta?.MagneticFieldStrength ?? null;
  if (Number.isFinite(fieldStrength) && fieldStrength < 1.5) {
    warnings.push(`Field strength (${fieldStrength} T) is below the 1.5 T minimum recommended for ARIA monitoring.`);
  }

  const teMs = Number.isFinite(hemoMeta?.EchoTime)
    ? (hemoMeta.EchoTime < 1 ? hemoMeta.EchoTime * 1000 : hemoMeta.EchoTime)
    : null;
  if (Number.isFinite(teMs) && Number.isFinite(fieldStrength)) {
    if (fieldStrength >= 2.5 && (teMs < 15 || teMs > 20)) {
      warnings.push(`Susceptibility TE (${teMs.toFixed(1)} ms at ${fieldStrength} T) is outside the typical 15–20 ms 3 T ARIA range.`);
    } else if (fieldStrength >= 1.4 && fieldStrength < 2.5 && (teMs < 25 || teMs > 35)) {
      warnings.push(`Susceptibility TE (${teMs.toFixed(1)} ms at ${fieldStrength} T) is outside the typical 25–35 ms 1.5 T ARIA range.`);
    }
  }

  if (Array.isArray(flairSpacingMm) && Math.max(...flairSpacingMm) > 5.05) {
    warnings.push(`Follow-up FLAIR slice thickness (${Math.max(...flairSpacingMm).toFixed(1)} mm) exceeds the 5 mm ARIA protocol recommendation.`);
  }
  if (Array.isArray(hemoSpacingMm) && Math.max(...hemoSpacingMm) > 4.05) {
    warnings.push(`Follow-up susceptibility slice thickness (${Math.max(...hemoSpacingMm).toFixed(1)} mm) exceeds the 4 mm ARIA protocol recommendation.`);
  }

  if (hemoMeta?.sequenceKind && baselineHemoMeta?.sequenceKind && hemoMeta.sequenceKind !== baselineHemoMeta.sequenceKind) {
    warnings.push(
      `Susceptibility sequence changed between baseline (${baselineHemoMeta.sequenceKind}) and follow-up (${hemoMeta.sequenceKind}); SWI typically detects more microhemorrhages than T2*-GRE.`,
    );
  }
  if (hemoMeta?.sequenceKind === 'SWI') {
    warnings.push(
      'Follow-up susceptibility scan is SWI; FDA ARIA-H microhemorrhage thresholds were established primarily on T2*-GRE and SWI can show higher counts.',
    );
  }

  return warnings;
}
