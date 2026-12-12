import { APP, validateT1MmPerPx } from '../config.js';

function round(v, dp = 2) {
  if (!Number.isFinite(v)) return null;
  const f = 10 ** dp;
  return Math.round(v * f) / f;
}

function dist2(a, b) {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

function isPoint(p) {
  return Boolean(p && Number.isFinite(p.x) && Number.isFinite(p.y));
}

function hasCompleteTooth(entry) {
  return Boolean(entry && isPoint(entry.incisal) && isPoint(entry.cej) && isPoint(entry.apex));
}

/**
 * Malmgren et al. (1982) EARR severity grading strictly from published thresholds:
 * - Grade 4: > 1/3 original root length (scale-invariant!)
 * - Grade 3: >= 2.0 mm up to 1/3 original root length (requires mm calibration)
 * - Grades 0 / 1 / 2: Grade 1 is a qualitative irregular root contour (not a fixed length cut-off),
 *   and Grade 2 is minor apical shortening < 2.0 mm. From linear length alone without contour scoring,
 *   shortening < 2.0 mm is reported as a length band (not an invented 0.1/0.5 mm cut-off).
 */
export function classifyMalmgrenGrade(shorteningMm, shorteningPct) {
  if (shorteningPct > (100 / 3)) {
    return {
      grade: 4,
      gradeBand: '4',
      label: 'Grade 4 (Extreme, >1/3 root)',
      requiresCalibration: false,
      requiresContourReview: false,
    };
  }
  if (shorteningMm === null) {
    return {
      grade: null,
      gradeBand: null,
      label: 'Requires mm calibration (Grades 0–3 depend on 2 mm threshold)',
      requiresCalibration: true,
      requiresContourReview: true,
    };
  }
  if (shorteningMm >= 2.0) {
    return {
      grade: 3,
      gradeBand: '3',
      label: 'Grade 3 (Severe, ≥2 mm to 1/3 root)',
      requiresCalibration: false,
      requiresContourReview: false,
    };
  }
  if (shorteningMm > 0) {
    return {
      grade: null,
      gradeBand: '0-2',
      label: 'Linear shortening < 2 mm (Malmgren Grade 2 if apical loss; confirm contour for Grade 0/1)',
      requiresCalibration: false,
      requiresContourReview: true,
    };
  }
  return {
    grade: null,
    gradeBand: '0-1',
    label: 'No net shortening (Grade 0 if contour intact; confirm contour for Grade 1)',
    requiresCalibration: false,
    requiresContourReview: true,
  };
}

/**
 * Compute Linge & Linge (1983) magnification-corrected root resorption metrics for all paired teeth.
 * Percentage shortening is strictly scale-invariant; millimeter metrics are reported ONLY when t1MmPerPx is calibrated.
 */
export function computeRootResorption(t1Landmarks = {}, t2Landmarks = {}, options = {}) {
  const t1MmPerPx = validateT1MmPerPx(options.t1MmPerPx ?? null);
  const calibrated = t1MmPerPx !== null;
  const toothIds = Array.from(new Set([...Object.keys(t1Landmarks || {}), ...Object.keys(t2Landmarks || {})])).sort();

  const teeth = [];
  const warnings = [];

  if (!calibrated) {
    warnings.push('No T1 mm/px calibration supplied: millimeter shortening and Malmgren Grade 3 threshold (2 mm) are withheld; scale-invariant % shortening and Grade 4 (>1/3) are reported.');
  }

  for (const toothId of toothIds) {
    const l1 = t1Landmarks?.[toothId];
    const l2 = t2Landmarks?.[toothId];
    if (!hasCompleteTooth(l1) || !hasCompleteTooth(l2)) continue;

    const c1Px = dist2(l1.incisal, l1.cej);
    const r1Px = dist2(l1.cej, l1.apex);
    const c2Px = dist2(l2.incisal, l2.cej);
    const r2Px = dist2(l2.cej, l2.apex);

    if (c1Px < 2 || c2Px < 2 || r1Px < 2) {
      warnings.push(`Tooth ${toothId}: crown or root length is too small (< 2 px) for reliable ratio calculation.`);
      continue;
    }

    const correctionFactor = c1Px / c2Px;
    const t2MagnificationRatio = c2Px / c1Px;
    const correctedR2Px = r2Px * correctionFactor;
    const shorteningPx = r1Px - correctedR2Px;
    const shorteningPct = (shorteningPx / r1Px) * 100;

    const baselineRootMm = calibrated ? r1Px * t1MmPerPx : null;
    const correctedFollowupRootMm = calibrated ? correctedR2Px * t1MmPerPx : null;
    const shorteningMm = calibrated ? shorteningPx * t1MmPerPx : null;
    const malmgren = classifyMalmgrenGrade(shorteningMm, shorteningPct);

    if (Math.abs(t2MagnificationRatio - 1) > 0.25) {
      warnings.push(`Tooth ${toothId}: large T2/T1 crown magnification ratio (${t2MagnificationRatio.toFixed(2)}×); verify CEJ/incisal placement.`);
    }
    if (shorteningPct < -3.0) {
      warnings.push(`Tooth ${toothId}: negative corrected shortening (${shorteningPct.toFixed(1)}%, apparent lengthening) — check CEJ/apex landmark consistency or projection foreshortening.`);
    }

    teeth.push({
      toothId,
      crownT1Px: round(c1Px, 2),
      crownT2Px: round(c2Px, 2),
      rootT1Px: round(r1Px, 2),
      rootT2Px: round(r2Px, 2),
      correctionFactor: round(correctionFactor, 4),
      t2MagnificationRatio: round(t2MagnificationRatio, 4),
      correctedRootT2Px: round(correctedR2Px, 2),
      shorteningPx: round(shorteningPx, 2),
      shorteningPct: round(shorteningPct, 2),
      baselineRootMm: calibrated ? round(baselineRootMm, 2) : null,
      correctedFollowupRootMm: calibrated ? round(correctedFollowupRootMm, 2) : null,
      shorteningMm: calibrated ? round(shorteningMm, 2) : null,
      malmgren,
    });
  }

  const maxShorteningPct = teeth.length ? Math.max(...teeth.map((t) => t.shorteningPct)) : null;
  const maxShorteningMm = teeth.length && calibrated ? Math.max(...teeth.map((t) => t.shorteningMm)) : null;
  const worstGrade = teeth.some((t) => t.malmgren.grade !== null)
    ? Math.max(...teeth.filter((t) => t.malmgren.grade !== null).map((t) => t.malmgren.grade))
    : null;

  return {
    app: APP,
    calibrated,
    t1MmPerPx,
    measuredCount: teeth.length,
    teeth,
    summary: {
      maxShorteningPct: maxShorteningPct !== null ? round(maxShorteningPct, 2) : null,
      maxShorteningMm: maxShorteningMm !== null ? round(maxShorteningMm, 2) : null,
      worstMalmgrenGrade: worstGrade,
    },
    warnings,
  };
}

export function buildRootResorptionReportJson(result, provenance = {}) {
  return JSON.stringify(
    {
      app: result.app,
      generatedAt: new Date().toISOString(),
      disclaimer: 'Research and educational Linge & Linge (1983) / Malmgren (1982) EARR measurement only — not a cleared clinical device.',
      provenance,
      calibrated: result.calibrated,
      t1MmPerPx: result.t1MmPerPx,
      measuredCount: result.measuredCount,
      summary: result.summary,
      teeth: result.teeth,
      warnings: result.warnings,
    },
    null,
    2,
  );
}

export function buildRootResorptionCsv(result) {
  const rows = [
    [
      'tooth_fdi',
      't2_magnification_ratio',
      'correction_factor',
      'shortening_pct',
      'shortening_mm',
      'baseline_root_mm',
      'corrected_followup_root_mm',
      'malmgren_grade',
      'malmgren_band',
      'malmgren_label',
    ],
  ];
  for (const t of result.teeth) {
    rows.push([
      t.toothId,
      t.t2MagnificationRatio,
      t.correctionFactor,
      t.shorteningPct,
      t.shorteningMm ?? '',
      t.baselineRootMm ?? '',
      t.correctedFollowupRootMm ?? '',
      t.malmgren.grade ?? '',
      t.malmgren.gradeBand ?? '',
      `"${t.malmgren.label}"`,
    ]);
  }
  return `${rows.map((r) => r.join(',')).join('\n')}\n`;
}
