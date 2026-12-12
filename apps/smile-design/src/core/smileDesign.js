import { APP, validateMmPerPx } from '../config.js';

function round(v, dp = 2) {
  if (!Number.isFinite(v)) return null;
  const f = 10 ** dp;
  return Math.round(v * f) / f;
}

function isPt(p) {
  return Boolean(p && Number.isFinite(p.x) && Number.isFinite(p.y));
}

function sub(a, b) {
  return { x: a.x - b.x, y: a.y - b.y };
}

function dot(a, b) {
  return a.x * b.x + a.y * b.y;
}

function norm(v) {
  const len = Math.hypot(v.x, v.y);
  if (len < 1e-9) return null;
  return { x: v.x / len, y: v.y / len, len };
}

/**
 * Orient perpendicular unit vector v to point anatomically inferior (toward mouth/chin),
 * preventing upside-down vertical inversion on horizontally mirrored selfies.
 */
function orientInferiorAxis(u, lm) {
  let v = { x: -u.y, y: u.x };
  let refVec = null;
  if (isPt(lm.facialMidTop) && isPt(lm.facialMidBot)) {
    refVec = sub(lm.facialMidBot, lm.facialMidTop);
  } else if (isPt(lm.tooth11Zenith) && isPt(lm.tooth11Incisal)) {
    refVec = sub(lm.tooth11Incisal, lm.tooth11Zenith);
  } else if (isPt(lm.pupilRight) && isPt(lm.pupilLeft) && isPt(lm.commissureRight) && isPt(lm.commissureLeft)) {
    const pMid = { x: 0.5 * (lm.pupilRight.x + lm.pupilLeft.x), y: 0.5 * (lm.pupilRight.y + lm.pupilLeft.y) };
    const cMid = { x: 0.5 * (lm.commissureRight.x + lm.commissureLeft.x), y: 0.5 * (lm.commissureRight.y + lm.commissureLeft.y) };
    refVec = sub(cMid, pMid);
  }
  if (refVec) {
    if (dot(v, refVec) < 0) v = { x: -v.x, y: -v.y };
  } else if (v.y < 0) {
    v = { x: -v.x, y: -v.y };
  }
  return v;
}

/**
 * Compute rotation-invariant & scale-invariant frontal dental esthetic measurements
 * (Ward 2001 RED proportion, central W/H, anterior buccal corridor, cant, midline deviation,
 * and optional Sarver 2001 smile arc consonance when canine cusps + lower-lip border are placed).
 * Millimeter offsets are strictly withheld (null) unless mmPerPx is explicitly calibrated.
 */
export function computeSmileDesign(landmarks = {}, options = {}) {
  const mmPerPx = validateMmPerPx(options.mmPerPx ?? null);
  const calibrated = mmPerPx !== null;
  const lm = landmarks || {};
  const placedCount = Object.values(lm).filter(isPt).length;
  const warnings = [];

  if (!calibrated) {
    warnings.push('No mm/px calibration supplied: millimeter offsets are withheld; rotation- and scale-invariant ratios & angles are reported.');
  }

  let u = null;
  let v = null;
  let referencePlane = null;
  if (isPt(lm.pupilRight) && isPt(lm.pupilLeft)) {
    const n = norm(sub(lm.pupilLeft, lm.pupilRight));
    if (n) {
      u = { x: n.x, y: n.y };
      v = orientInferiorAxis(u, lm);
      referencePlane = 'Interpupillary line';
    }
  } else if (isPt(lm.commissureRight) && isPt(lm.commissureLeft)) {
    const n = norm(sub(lm.commissureLeft, lm.commissureRight));
    if (n) {
      u = { x: n.x, y: n.y };
      v = orientInferiorAxis(u, lm);
      referencePlane = 'Intercommissural line (fallback)';
      warnings.push('Interpupillary landmarks not placed; using intercommissural line as horizontal reference (cant set to null).');
    }
  }

  if (!u || !v) {
    return {
      app: APP,
      calibrated,
      mmPerPx,
      placedCount,
      referencePlane: null,
      cant: { commissureCantDeg: null },
      midline: { shiftPx: null, shiftPctCentralWidth: null, shiftMm: null, direction: null },
      proportions: {
        tooth11WhPct: null,
        tooth21WhPct: null,
        centralWhRatioPct: null,
        redLateralCentralPct: null,
        redCanineLateralPct: null,
        visibleWidthsPx: null,
      },
      gingival: { zenithAsymmetryPx: null, zenithAsymmetryMm: null },
      buccalCorridor: { smileWidthPx: null, teethSpanPx: null, ratioPct: null, definition: 'Maxillary 13–23 visible span vs intercommissural width' },
      incisalDisplayProxy: { dropRatioPct: null, note: 'Vertical incisal edge offset relative to intercommissural line (display proxy only).' },
      smileArc: {
        incisalCurvatureRatioPct: null,
        lowerLipCurvatureRatioPct: null,
        sarverClassification: null,
      },
      warnings: placedCount === 0
        ? ['Not measured — place interpupillary and tooth landmarks on the photograph.']
        : [...warnings, 'Place both pupils (or commissures) to define the horizontal reference plane.'],
    };
  }

  // 1. Intercommissural cant angle relative to interpupillary line (+ = patient left inferior, - = patient left superior)
  let commissureCantDeg = null;
  let smileWidthPx = null;
  if (isPt(lm.commissureRight) && isPt(lm.commissureLeft)) {
    const dComm = sub(lm.commissureLeft, lm.commissureRight);
    smileWidthPx = Math.abs(dot(dComm, u));
    if (referencePlane === 'Interpupillary line' && Math.hypot(dComm.x, dComm.y) > 1e-6) {
      commissureCantDeg = round((Math.atan2(dot(dComm, v), dot(dComm, u)) * 180) / Math.PI, 2);
    }
  }

  // 2. Visible anterior tooth widths projected along anatomical horizontal u
  const projDistU = (a, b) => (isPt(a) && isPt(b) ? Math.abs(dot(sub(b, a), u)) : null);
  const projDistV = (a, b) => (isPt(a) && isPt(b) ? Math.abs(dot(sub(b, a), v)) : null);

  const w11 = projDistU(lm.tooth11Distal, lm.dentalMidline);
  const w21 = projDistU(lm.dentalMidline, lm.tooth21Distal);
  const w12 = projDistU(lm.tooth12Distal, lm.tooth11Distal);
  const w22 = projDistU(lm.tooth21Distal, lm.tooth22Distal);
  const w13 = projDistU(lm.tooth13Distal, lm.tooth12Distal);
  const w23 = projDistU(lm.tooth22Distal, lm.tooth23Distal);

  const h11 = projDistV(lm.tooth11Zenith, lm.tooth11Incisal);
  const h21 = projDistV(lm.tooth21Zenith, lm.tooth21Incisal);

  const wh11 = w11 && h11 && h11 > 1 ? (w11 / h11) * 100 : null;
  const wh21 = w21 && h21 && h21 > 1 ? (w21 / h21) * 100 : null;
  const centralWhRatioPct = wh11 !== null && wh21 !== null
    ? round(0.5 * (wh11 + wh21), 2)
    : (wh11 !== null ? round(wh11, 2) : wh21 !== null ? round(wh21, 2) : null);

  const redLatRight = w12 && w11 && w11 > 1 ? (w12 / w11) * 100 : null;
  const redLatLeft = w22 && w21 && w21 > 1 ? (w22 / w21) * 100 : null;
  const redLateralCentralPct = redLatRight !== null && redLatLeft !== null
    ? round(0.5 * (redLatRight + redLatLeft), 2)
    : (redLatRight !== null ? round(redLatRight, 2) : redLatLeft !== null ? round(redLatLeft, 2) : null);

  const redCanRight = w13 && w12 && w12 > 1 ? (w13 / w12) * 100 : null;
  const redCanLeft = w23 && w22 && w22 > 1 ? (w23 / w22) * 100 : null;
  const redCanineLateralPct = redCanRight !== null && redCanLeft !== null
    ? round(0.5 * (redCanRight + redCanLeft), 2)
    : (redCanRight !== null ? round(redCanRight, 2) : redCanLeft !== null ? round(redCanLeft, 2) : null);

  // 3. Facial midline vs dental midline signed deviation (+ = toward patient left along +u)
  let shiftPx = null;
  let shiftPctCentralWidth = null;
  let shiftMm = null;
  let direction = null;
  if (isPt(lm.facialMidTop) && isPt(lm.facialMidBot) && isPt(lm.dentalMidline)) {
    const fDir = norm(sub(lm.facialMidBot, lm.facialMidTop));
    if (fDir) {
      let fNorm = { x: fDir.y, y: -fDir.x };
      if (dot(fNorm, u) < 0) fNorm = { x: -fNorm.x, y: -fNorm.y };
      const signed = dot(sub(lm.dentalMidline, lm.facialMidTop), fNorm);
      shiftPx = round(signed, 2);
      const meanCentralW = w11 && w21 ? 0.5 * (w11 + w21) : (w11 || w21 || null);
      if (meanCentralW && meanCentralW > 1) {
        shiftPctCentralWidth = round((Math.abs(signed) / meanCentralW) * 100, 1);
      }
      if (calibrated) {
        shiftMm = round(signed * mmPerPx, 2);
      }
      direction = Math.abs(signed) < 0.5 ? 'Coincident' : (signed > 0 ? 'Patient Left' : 'Patient Right');
    }
  }

  // 4. Gingival zenith vertical asymmetry (11 vs 21 along anatomical inferior axis v)
  let zenithAsymmetryPx = null;
  let zenithAsymmetryMm = null;
  if (isPt(lm.tooth11Zenith) && isPt(lm.tooth21Zenith)) {
    const dz = dot(sub(lm.tooth21Zenith, lm.tooth11Zenith), v);
    zenithAsymmetryPx = round(dz, 2);
    if (calibrated) zenithAsymmetryMm = round(dz * mmPerPx, 2);
  }

  // 5. Anterior buccal corridor ratio (visible 13–23 span vs intercommissural smile width)
  let teethSpanPx = null;
  let buccalCorridorPct = null;
  if (isPt(lm.tooth13Distal) && isPt(lm.tooth23Distal)) {
    teethSpanPx = projDistU(lm.tooth13Distal, lm.tooth23Distal);
    if (smileWidthPx && smileWidthPx > 1) {
      const ratio = ((smileWidthPx - teethSpanPx) / smileWidthPx) * 100;
      buccalCorridorPct = round(Math.max(0, Math.min(100, ratio)), 2);
    }
  }

  // 6a. Vertical incisal display proxy (central incisal edges relative to commissural line — NOT Sarver curvature)
  let dropRatioPct = null;
  if (
    isPt(lm.commissureRight) && isPt(lm.commissureLeft)
    && isPt(lm.tooth11Incisal) && isPt(lm.tooth21Incisal)
    && smileWidthPx && smileWidthPx > 1
  ) {
    const commMid = {
      x: 0.5 * (lm.commissureRight.x + lm.commissureLeft.x),
      y: 0.5 * (lm.commissureRight.y + lm.commissureLeft.y),
    };
    const incMid = {
      x: 0.5 * (lm.tooth11Incisal.x + lm.tooth21Incisal.x),
      y: 0.5 * (lm.tooth11Incisal.y + lm.tooth21Incisal.y),
    };
    dropRatioPct = round((dot(sub(incMid, commMid), v) / smileWidthPx) * 100, 2);
  }

  // 6b. True Sarver (2001) smile arc consonance: requires canine cusp tips (13/23) + central incisal edges + lower lip border
  let incisalCurvatureRatioPct = null;
  let lowerLipCurvatureRatioPct = null;
  let sarverClassification = null;
  if (
    isPt(lm.tooth13Incisal) && isPt(lm.tooth23Incisal)
    && isPt(lm.tooth11Incisal) && isPt(lm.tooth21Incisal)
    && isPt(lm.commissureRight) && isPt(lm.commissureLeft)
    && isPt(lm.lowerLipMid)
  ) {
    const canineSpan = projDistU(lm.tooth13Incisal, lm.tooth23Incisal);
    const canineMid = {
      x: 0.5 * (lm.tooth13Incisal.x + lm.tooth23Incisal.x),
      y: 0.5 * (lm.tooth13Incisal.y + lm.tooth23Incisal.y),
    };
    const incMid = {
      x: 0.5 * (lm.tooth11Incisal.x + lm.tooth21Incisal.x),
      y: 0.5 * (lm.tooth11Incisal.y + lm.tooth21Incisal.y),
    };
    const commMid = {
      x: 0.5 * (lm.commissureRight.x + lm.commissureLeft.x),
      y: 0.5 * (lm.commissureRight.y + lm.commissureLeft.y),
    };
    if (canineSpan && canineSpan > 1 && smileWidthPx && smileWidthPx > 1) {
      const incSagitta = dot(sub(incMid, canineMid), v) / canineSpan;
      const lipSagitta = dot(sub(lm.lowerLipMid, commMid), v) / smileWidthPx;
      incisalCurvatureRatioPct = round(incSagitta * 100, 2);
      lowerLipCurvatureRatioPct = round(lipSagitta * 100, 2);
      if (incisalCurvatureRatioPct < -1.0) {
        sarverClassification = 'Reverse smile arc (incisal arc concave relative to canines)';
      } else if (incisalCurvatureRatioPct < 1.5) {
        sarverClassification = 'Flat smile arc';
      } else if (lowerLipCurvatureRatioPct > 1.0 && Math.abs(incisalCurvatureRatioPct - lowerLipCurvatureRatioPct) <= 6.0) {
        sarverClassification = 'Consonant smile arc (parallel to lower lip curvature)';
      } else {
        sarverClassification = 'Convex incisal arc (non-parallel to lower lip curvature)';
      }
    }
  }

  return {
    app: APP,
    calibrated,
    mmPerPx,
    placedCount,
    referencePlane,
    cant: { commissureCantDeg },
    midline: { shiftPx, shiftPctCentralWidth, shiftMm, direction },
    proportions: {
      tooth11WhPct: wh11 !== null ? round(wh11, 2) : null,
      tooth21WhPct: wh21 !== null ? round(wh21, 2) : null,
      centralWhRatioPct,
      redLateralCentralPct,
      redCanineLateralPct,
      visibleWidthsPx: {
        '13': w13 !== null ? round(w13, 2) : null,
        '12': w12 !== null ? round(w12, 2) : null,
        '11': w11 !== null ? round(w11, 2) : null,
        '21': w21 !== null ? round(w21, 2) : null,
        '22': w22 !== null ? round(w22, 2) : null,
        '23': w23 !== null ? round(w23, 2) : null,
      },
    },
    gingival: { zenithAsymmetryPx, zenithAsymmetryMm },
    buccalCorridor: {
      smileWidthPx: smileWidthPx !== null ? round(smileWidthPx, 2) : null,
      teethSpanPx: teethSpanPx !== null ? round(teethSpanPx, 2) : null,
      ratioPct: buccalCorridorPct,
      definition: 'Maxillary 13–23 visible span vs intercommissural width',
    },
    incisalDisplayProxy: {
      dropRatioPct,
      note: 'Vertical incisal edge offset relative to intercommissural line (display proxy only; not a Sarver curvature grade).',
    },
    smileArc: {
      incisalCurvatureRatioPct,
      lowerLipCurvatureRatioPct,
      sarverClassification,
    },
    warnings,
  };
}

export function buildSmileDesignReportJson(result, provenance = {}) {
  return JSON.stringify(
    {
      app: result.app,
      generatedAt: new Date().toISOString(),
      disclaimer: 'Research and educational frontal smile proportion analysis only — not a cleared clinical treatment planning device.',
      provenance,
      calibrated: result.calibrated,
      mmPerPx: result.mmPerPx,
      placedCount: result.placedCount,
      referencePlane: result.referencePlane,
      cant: result.cant,
      midline: result.midline,
      proportions: result.proportions,
      gingival: result.gingival,
      buccalCorridor: result.buccalCorridor,
      incisalDisplayProxy: result.incisalDisplayProxy,
      smileArc: result.smileArc,
      warnings: result.warnings,
    },
    null,
    2,
  );
}

export function buildSmileDesignCsv(result) {
  const rows = [
    ['metric', 'value', 'unit', 'reference_target'],
    ['central_wh_ratio_pct', result.proportions.centralWhRatioPct ?? '', '%', '75–85%'],
    ['red_lateral_central_pct', result.proportions.redLateralCentralPct ?? '', '%', '68–72% (Ward 2001)'],
    ['red_canine_lateral_pct', result.proportions.redCanineLateralPct ?? '', '%', '68–72% (Ward 2001)'],
    ['commissure_cant_deg', result.cant.commissureCantDeg ?? '', 'deg', '0° ± 2°'],
    ['midline_shift_pct_central', result.midline.shiftPctCentralWidth ?? '', '%', '< 25%'],
    ['midline_shift_mm', result.midline.shiftMm ?? '', 'mm', '0 ± 2.0 mm (calibrated)'],
    ['zenith_asymmetry_mm', result.gingival.zenithAsymmetryMm ?? '', 'mm', '< 1.0 mm (calibrated)'],
    ['anterior_buccal_corridor_pct', result.buccalCorridor.ratioPct ?? '', '%', '13–23 span vs commissure width'],
    ['incisal_display_proxy_pct', result.incisalDisplayProxy.dropRatioPct ?? '', '%', 'Vertical display proxy only'],
    ['sarver_smile_arc', result.smileArc.sarverClassification ? `"${result.smileArc.sarverClassification}"` : '', '', 'Requires 13/23 tips + lower lip'],
  ];
  return `${rows.map((r) => r.join(',')).join('\n')}\n`;
}
