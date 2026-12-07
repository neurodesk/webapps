// Structured ARIA report generation: JSON, Markdown, and TSV (repo convention).
// Screen and downloaded reports are derived from the exact same pure grading functions.

import {
  BGTS_REGIONS,
  BGTS_REGION_LABELS,
  GRADE_LABELS,
  RESEARCH_NOTICE,
  computeBarkhofBgts,
  computeOverallAriaGrade,
  createEmptyBgtsRatings,
  gradeAriaE,
  gradeAriaHMicrohemorrhages,
  gradeAriaHSiderosis,
  siteGreatestDimensionCm,
} from './grade.js';

export const REPORT_SCHEMA_VERSION = 'aria-report-v1';

export function caseName(filename) {
  return String(filename || 'aria-case')
    .replace(/\.nii\.gz$|\.nii$|\.dcm$/i, '')
    .replace(/[^A-Za-z0-9._-]+/g, '_')
    .replace(/^_+|_+$/g, '') || 'aria-case';
}

/**
 * Generate a non-identifying pseudonymous case identifier (`aria-case-<8-hex>`)
 * from opaque input characteristics so raw filenames or folder/patient strings
 * are never written into exported reports or download filenames.
 */
export function pseudonymousCaseId(seed = '') {
  const str = String(seed || 'aria-case');
  let hash = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    hash ^= str.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return `aria-case-${hash.toString(16).padStart(8, '0')}`;
}

function tsvCell(value) {
  if (value === null || value === undefined) return '';
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : '';
  const cleaned = String(value).replace(/[\t\r\n]+/g, ' ');
  if (/^[=+\-@]/.test(cleaned) && !/^-?\d+(\.\d+)?$/.test(cleaned)) {
    return `'${cleaned}`;
  }
  return cleaned;
}

function toTsv(headers, rows) {
  const lines = [headers.map(tsvCell).join('\t')];
  for (const row of rows) {
    lines.push(row.map(tsvCell).join('\t'));
  }
  return `${lines.join('\n')}\n`;
}

function formatLocation(loc) {
  if (!loc) return 'Unmapped';
  return `${loc.hemisphere} ${loc.lobe}`.trim();
}

/**
 * Recompute all ARIA grades, BGTS, summary TSV, findings TSV, and Markdown from
 * a report object's current findings and review state.
 */
export function recomputeReviewedReport(report) {
  const inputs = report.inputs || {};
  const review = {
    referenceLabel: 'leqembi',
    flairComparable: true,
    hemoComparable: true,
    flairReviewedZero: false,
    siderosisReviewedZero: false,
    bgtsRatings: createEmptyBgtsRatings(),
    ...(report.review || {}),
  };

  const ariaESites = (report.findings?.ariaE || []).map((s) => ({ ...s }));
  const ariaHMicro = (report.findings?.ariaHMicrohemorrhages || []).map((f) => ({ ...f }));
  const ariaHSiderosis = (report.findings?.ariaHSiderosis || []).map((s) => ({ ...s }));

  const flairComparisonRun = inputs.flairComparisonRun ?? Boolean(inputs.hasBaselineFlair);
  const hemoMatchingRun = inputs.hemoMatchingRun ?? Boolean(inputs.hasBaselineHemo);

  const ariaE = gradeAriaE({
    sites: ariaESites,
    hasFlair: Boolean(inputs.hasFlair),
    hasBaselineFlair: Boolean(inputs.hasBaselineFlair),
    longitudinalComparable: Boolean(review.flairComparable) && Boolean(flairComparisonRun),
    reviewedZeroConfirmed: Boolean(review.flairReviewedZero),
  });

  const ariaHMicroGrade = gradeAriaHMicrohemorrhages({
    findings: ariaHMicro,
    hasHemo: Boolean(inputs.hasHemo),
    hasBaselineHemo: Boolean(inputs.hasBaselineHemo),
    longitudinalComparable: Boolean(review.hemoComparable) && Boolean(hemoMatchingRun),
    baselineTotalCount: inputs.baselineMicrobleedCount ?? null,
  });

  const ariaHSiderosisGrade = gradeAriaHSiderosis({
    areas: ariaHSiderosis,
    hasHemo: Boolean(inputs.hasHemo),
    hasBaselineHemo: Boolean(inputs.hasBaselineHemo),
    longitudinalComparable: Boolean(review.hemoComparable) && Boolean(hemoMatchingRun),
    reviewedZeroConfirmed: Boolean(review.siderosisReviewedZero),
    referenceLabel: review.referenceLabel,
  });

  const overall = computeOverallAriaGrade({
    ariaE,
    ariaHMicro: ariaHMicroGrade,
    ariaHSiderosis: ariaHSiderosisGrade,
  });

  const bgts = computeBarkhofBgts(review.bgtsRatings);

  const updated = {
    ...report,
    schemaVersion: REPORT_SCHEMA_VERSION,
    notice: RESEARCH_NOTICE,
    modelLicenseNotice:
      'SHIVA-CMB v5 microbleed segmentation weights are provided under CC BY-NC-SA 4.0 (research use only; not for clinical use). FLAMeS white-matter lesion weights are CC-BY-4.0 (trained on MS lesions, not ARIA-E).',
    review,
    findings: {
      ariaE: ariaESites,
      ariaHMicrohemorrhages: ariaHMicro,
      ariaHSiderosis,
    },
    grades: {
      referenceLabel: review.referenceLabel,
      ariaE,
      ariaHMicrohemorrhages: ariaHMicroGrade,
      ariaHSiderosis: ariaHSiderosisGrade,
      overall,
    },
    bgts,
  };

  return {
    report: updated,
    findingsTsv: formatFindingsTsv(updated),
    summaryTsv: formatSummaryTsv(updated),
    markdown: formatMarkdownReport(updated),
  };
}

export function buildAriaReport({
  caseId = 'aria-case',
  inputs = {},
  findings = {},
  review = {},
  warnings = [],
  models = [],
  parameters = {},
  registration = {},
  mniUsed = false,
} = {}) {
  const base = {
    schemaVersion: REPORT_SCHEMA_VERSION,
    generatedAt: new Date().toISOString(),
    caseId,
    inputs: {
      hasFlair: Boolean(inputs.hasFlair),
      hasBaselineFlair: Boolean(inputs.hasBaselineFlair),
      hasHemo: Boolean(inputs.hasHemo),
      hasBaselineHemo: Boolean(inputs.hasBaselineHemo),
      flairComparisonRun: inputs.flairComparisonRun ?? Boolean(inputs.hasBaselineFlair),
      hemoMatchingRun: inputs.hemoMatchingRun ?? Boolean(inputs.hasBaselineHemo),
      baselineMicrobleedCount: inputs.baselineMicrobleedCount ?? null,
      rolesPresent: {
        flair: Boolean(inputs.hasFlair),
        baselineFlair: Boolean(inputs.hasBaselineFlair),
        hemo: Boolean(inputs.hasHemo),
        baselineHemo: Boolean(inputs.hasBaselineHemo),
      },
      geometry: inputs.geometry || {},
    },
    findings: {
      ariaE: findings.ariaE || [],
      ariaHMicrohemorrhages: findings.ariaHMicrohemorrhages || [],
      ariaHSiderosis: findings.ariaHSiderosis || [],
    },
    review,
    warnings: [...warnings],
    models: [...models],
    parameters: { ...parameters },
    registration: { ...registration },
    mniUsed: Boolean(mniUsed),
  };
  return recomputeReviewedReport(base);
}

export function formatFindingsTsv(report) {
  const headers = [
    'finding_id',
    'category',
    'review_status',
    'longitudinal_status',
    'source',
    'greatest_dimension_cm',
    'max_3d_diameter_mm',
    'axial_long_mm',
    'volume_ml',
    'voxels',
    'peak_score',
    'matched_baseline_id',
    'match_distance_mm',
    'possible_macrohemorrhage',
    'severe_morphology',
    'hemisphere',
    'lobe',
    'ras_x_mm',
    'ras_y_mm',
    'ras_z_mm',
  ];
  const rows = [];
  for (const s of report.findings.ariaE) {
    rows.push([
      s.id,
      'ARIA-E',
      s.reviewStatus,
      s.longitudinalStatus,
      s.source,
      siteGreatestDimensionCm(s).toFixed(2),
      s.maxDiameter3dMm,
      s.axialLongMm,
      s.volumeMl,
      s.voxels,
      s.peakChangeZ ?? '',
      '',
      '',
      '',
      s.severeMorphology ?? 'not_assessed',
      s.location?.hemisphere ?? '',
      s.location?.lobe ?? '',
      s.centroidMm[0],
      s.centroidMm[1],
      s.centroidMm[2],
    ]);
  }
  for (const h of report.findings.ariaHMicrohemorrhages) {
    rows.push([
      h.id,
      h.possibleMacrohemorrhage ? 'ARIA-H_macrohemorrhage_candidate' : 'ARIA-H_microhemorrhage',
      h.reviewStatus,
      h.longitudinalStatus,
      h.source,
      (h.maxDiameter3dMm / 10).toFixed(2),
      h.maxDiameter3dMm,
      h.axialLongMm,
      h.volumeMl,
      h.voxels,
      h.peakProbability ?? '',
      h.matchedBaselineId ?? '',
      h.matchDistanceMm ?? '',
      h.possibleMacrohemorrhage ? 'yes' : 'no',
      '',
      h.location?.hemisphere ?? '',
      h.location?.lobe ?? '',
      h.centroidMm[0],
      h.centroidMm[1],
      h.centroidMm[2],
    ]);
  }
  for (const c of report.findings.ariaHSiderosis) {
    rows.push([
      c.id,
      'ARIA-H_superficial_siderosis',
      c.reviewStatus,
      c.longitudinalStatus,
      c.source,
      (c.maxDiameter3dMm / 10).toFixed(2),
      c.maxDiameter3dMm,
      c.axialLongMm,
      c.volumeMl,
      c.voxels,
      c.elongation ?? '',
      '',
      '',
      '',
      '',
      c.location?.hemisphere ?? '',
      c.location?.lobe ?? '',
      c.centroidMm[0],
      c.centroidMm[1],
      c.centroidMm[2],
    ]);
  }
  return toTsv(headers, rows);
}

export function formatSummaryTsv(report) {
  const { ariaE, ariaHMicrohemorrhages: hMicro, ariaHSiderosis: hCss, overall } = report.grades;
  const rows = [
    ['case_id', report.caseId],
    ['schema_version', report.schemaVersion],
    ['reference_label', report.grades.referenceLabel],
    ['highest_reviewed_component_grade', overall.label],
    ['assessment_partial', overall.partial ? 'yes' : 'no'],
    ['aria_e_grade', ariaE.label],
    ['aria_e_basis', ariaE.basis],
    ['aria_e_site_count', ariaE.siteCount],
    ['aria_e_max_dimension_cm', ariaE.maxDimensionCm.toFixed(2)],
    ['aria_e_total_volume_ml', ariaE.totalVolumeMl.toFixed(3)],
    ['aria_h_micro_grade', hMicro.label],
    ['aria_h_micro_basis', hMicro.basis],
    ['aria_h_micro_incident_count', hMicro.incidentCount ?? 'not_assessed'],
    ['aria_h_micro_ambiguous_count', hMicro.ambiguousCount ?? 0],
    ['aria_h_micro_total_count', hMicro.totalCount],
    ['aria_h_micro_baseline_count', hMicro.baselineCount ?? 'not_assessed'],
    ['aria_h_macrohemorrhage_candidates', hMicro.macrohemorrhageCount],
    ['aria_h_siderosis_grade', hCss.label],
    ['aria_h_siderosis_basis', hCss.basis],
    ['aria_h_siderosis_confirmed_total', hCss.confirmedTotalAreas],
    ['aria_h_siderosis_confirmed_incident', hCss.confirmedIncidentAreas ?? 'not_assessed'],
    ['aria_h_siderosis_unreviewed_candidates', hCss.candidateCount],
    ['barkhof_bgts_total', report.bgts.complete ? report.bgts.total : 'incomplete'],
    ['barkhof_bgts_assessed_regions', `${report.bgts.assessedRegions}/${report.bgts.totalRegions}`],
  ];
  return toTsv(['metric', 'value'], rows);
}

export function formatMarkdownReport(report) {
  const { ariaE, ariaHMicrohemorrhages: hMicro, ariaHSiderosis: hCss, overall } = report.grades;
  const labelTitle = report.grades.referenceLabel === 'kisunla'
    ? 'Kisunla (donanemab) US Prescribing Information Table 5'
    : 'Leqembi (lecanemab) US Prescribing Information Table 5';

  const lines = [
    `# ARIA Report — ${report.caseId}`,
    '',
    `> **${report.notice}**`,
    `> ${report.modelLicenseNotice}`,
    '',
    `Generated: ${report.generatedAt} · Grading reference: ${labelTitle}`,
    '',
    '## Radiographic Severity Summary',
    '',
    '| Component | Grade | Basis | Key Metrics |',
    '|---|---|---|---|',
    `| **ARIA-E** | **${ariaE.label}** | ${ariaE.basis} | ${ariaE.siteCount} site(s), max ${ariaE.maxDimensionCm.toFixed(2)} cm, ${ariaE.totalVolumeMl.toFixed(2)} mL |`,
    `| **ARIA-H Microhemorrhages** | **${hMicro.label}** | ${hMicro.basis} | Incident: ${hMicro.incidentCount ?? 'N/A'} · Total: ${hMicro.totalCount} · Baseline: ${hMicro.baselineCount ?? 'N/A'} |`,
    `| **ARIA-H Superficial Siderosis** | **${hCss.label}** | ${hCss.basis} | Confirmed areas: ${hCss.confirmedTotalAreas} · Unreviewed candidates: ${hCss.candidateCount} |`,
    `| **Highest Reviewed Component** | **${overall.label}** | ${overall.summary} | Barkhof BGTS: ${report.bgts.complete ? `${report.bgts.total}/60` : `Incomplete (${report.bgts.assessedRegions}/12 regions)`} |`,
    '',
  ];

  const allWarnings = [
    ...(report.warnings || []),
    ...(ariaE.notes || []),
    ...(hMicro.notes || []),
    ...(hMicro.appropriateUseContext || []),
    ...(hCss.notes || []),
    ...(hCss.appropriateUseContext || []),
  ];
  if (allWarnings.length) {
    lines.push('## Notes & Protocol Warnings', '');
    for (const w of allWarnings) lines.push(`- ${w}`);
    lines.push('');
  }

  lines.push('## ARIA-E Sites (FLAIR)', '');
  if (report.findings.ariaE.length) {
    lines.push('| ID | Review | Status | Greatest Ø (cm) | 3D Ø (mm) | Volume (mL) | Location | RAS (mm) |');
    lines.push('|---|---|---|---:|---:|---:|---|---|');
    for (const s of report.findings.ariaE) {
      lines.push(
        `| ${s.id} | ${s.reviewStatus} | ${s.longitudinalStatus} | ${siteGreatestDimensionCm(s).toFixed(2)} | ${s.maxDiameter3dMm.toFixed(1)} | ${s.volumeMl.toFixed(2)} | ${formatLocation(s.location)} | ${s.centroidMm.map((v) => v.toFixed(1)).join(', ')} |`,
      );
    }
  } else {
    lines.push('No ARIA-E candidate sites.');
  }
  lines.push('');

  lines.push('## ARIA-H Microhemorrhages (T2*-GRE / SWI)', '');
  if (report.findings.ariaHMicrohemorrhages.length) {
    lines.push('| ID | Review | Status | 3D Ø (mm) | Peak Prob | Match | Location | RAS (mm) |');
    lines.push('|---|---|---|---:|---:|---|---|---|');
    for (const h of report.findings.ariaHMicrohemorrhages) {
      const matchText = h.matchedBaselineId ? `${h.matchedBaselineId} (${h.matchDistanceMm} mm)` : '—';
      const macroTag = h.possibleMacrohemorrhage ? ' (>10 mm macro)' : '';
      lines.push(
        `| ${h.id}${macroTag} | ${h.reviewStatus} | ${h.longitudinalStatus} | ${h.maxDiameter3dMm.toFixed(1)} | ${h.peakProbability ?? '—'} | ${matchText} | ${formatLocation(h.location)} | ${h.centroidMm.map((v) => v.toFixed(1)).join(', ')} |`,
      );
    }
  } else {
    lines.push('No microhemorrhage candidates detected.');
  }
  lines.push('');

  lines.push('## ARIA-H Superficial Siderosis Candidates & Confirmed Areas', '');
  if (report.findings.ariaHSiderosis.length) {
    lines.push('| ID | Review | Status | Length (mm) | Elongation | Location | RAS (mm) |');
    lines.push('|---|---|---|---:|---:|---|---|');
    for (const c of report.findings.ariaHSiderosis) {
      lines.push(
        `| ${c.id} | ${c.reviewStatus} | ${c.longitudinalStatus} | ${c.maxDiameter3dMm.toFixed(1)} | ${c.elongation ?? '—'} | ${formatLocation(c.location)} | ${c.centroidMm.map((v) => v.toFixed(1)).join(', ')} |`,
      );
    }
  } else {
    lines.push('No superficial siderosis candidates or confirmed areas.');
  }
  lines.push('');

  if (report.bgts.assessedRegions > 0) {
    lines.push('## Barkhof ARIA-E Grand Total Score (BGTS)', '');
    lines.push('| Region | Parenchymal | Sulcal | Swelling | Region Max |');
    lines.push('|---|---:|---:|---:|---:|');
    for (const regionId of BGTS_REGIONS) {
      const r = report.bgts.regions[regionId];
      if (!r.assessed) continue;
      lines.push(
        `| ${BGTS_REGION_LABELS[regionId]} | ${r.parenchymalHyperintensity} | ${r.sulcalHyperintensity} | ${r.gyralSwelling} | **${r.regionScore}** |`,
      );
    }
    lines.push('');
  }

  return `${lines.join('\n')}\n`;
}

export { GRADE_LABELS };
