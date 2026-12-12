import { isCalibrated } from '@neurodesk/dental-core';
import { APP, MODEL, validateCephAiOptions } from '../config.js';

export const CEPHA29_LANDMARKS = Object.freeze([
  { index: 0, symbol: 'A', name: 'A-point (Subspinale)', group: 'skeletal' },
  { index: 1, symbol: 'ANS', name: 'Anterior Nasal Spine', group: 'skeletal' },
  { index: 2, symbol: 'Ar', name: 'Articulare', group: 'skeletal' },
  { index: 3, symbol: 'B', name: 'B-point (Supramentale)', group: 'skeletal' },
  { index: 4, symbol: 'Co', name: 'Condylion', group: 'skeletal' },
  { index: 5, symbol: 'Gn', name: 'Gnathion', group: 'skeletal' },
  { index: 6, symbol: 'Go', name: 'Gonion', group: 'skeletal' },
  { index: 7, symbol: 'LIA', name: 'Lower Incisor Apex', group: 'dental' },
  { index: 8, symbol: 'LIT', name: 'Lower Incisor Tip', group: 'dental' },
  { index: 9, symbol: 'LMT', name: 'Lower Molar Cusp Tip', group: 'dental' },
  { index: 10, symbol: 'LPM', name: 'Lower 2nd Premolar Cusp Tip', group: 'dental' },
  { index: 11, symbol: 'Li', name: 'Labrale inferius', group: 'soft-tissue' },
  { index: 12, symbol: 'Ls', name: 'Labrale superius', group: 'soft-tissue' },
  { index: 13, symbol: 'Me', name: 'Menton', group: 'skeletal' },
  { index: 14, symbol: 'N', name: 'Nasion', group: 'skeletal' },
  { index: 15, symbol: 'N`', name: 'Soft Tissue Nasion', group: 'soft-tissue' },
  { index: 16, symbol: 'Or', name: 'Orbitale', group: 'skeletal' },
  { index: 17, symbol: 'PNS', name: 'Posterior Nasal Spine', group: 'skeletal' },
  { index: 18, symbol: 'Pn', name: 'Pronasale', group: 'soft-tissue' },
  { index: 19, symbol: 'Po', name: 'Porion', group: 'skeletal' },
  { index: 20, symbol: 'Pog', name: 'Pogonion', group: 'skeletal' },
  { index: 21, symbol: 'Pog`', name: 'Soft Tissue Pogonion', group: 'soft-tissue' },
  { index: 22, symbol: 'R', name: 'Ramus', group: 'skeletal' },
  { index: 23, symbol: 'S', name: 'Sella', group: 'skeletal' },
  { index: 24, symbol: 'Sn', name: 'Subnasale', group: 'soft-tissue' },
  { index: 25, symbol: 'UIA', name: 'Upper Incisor Apex', group: 'dental' },
  { index: 26, symbol: 'UIT', name: 'Upper Incisor Tip', group: 'dental' },
  { index: 27, symbol: 'UMT', name: 'Upper Molar Cusp Tip', group: 'dental' },
  { index: 28, symbol: 'UPM', name: 'Upper 2nd Premolar Cusp Tip', group: 'dental' },
]);

export const CEPH_TRACING_LINES = Object.freeze([
  ['S', 'N'],
  ['Po', 'Or'],
  ['N', 'A'],
  ['N', 'B'],
  ['Go', 'Gn'],
  ['Go', 'Me'],
  ['Ar', 'Go'],
  ['UIA', 'UIT'],
  ['LIA', 'LIT'],
  ['Pn', 'Pog`'],
  ['S', 'Gn'],
  ['ANS', 'PNS'],
]);

function round(v, dp = 1) {
  if (!Number.isFinite(v)) return null;
  const f = 10 ** dp;
  return Math.round(v * f) / f;
}

/**
 * Exact bilinear resize to [targetSize x targetSize] RGB + ImageNet normalization -> Float32 NCHW.
 * Matches CephaloHRNet `predict.py` (PIL BILINEAR resize, /255, ImageNet mean/std).
 */
export function preprocessCephalogramToTensor(rgba, width, height, {
  targetSize = MODEL.imageSize,
  mean = MODEL.mean,
  std = MODEL.std,
  flipHorizontal = false,
} = {}) {
  if (!rgba || width < 2 || height < 2) {
    throw new Error('Radiograph image is empty or too small for cephalometric inference.');
  }
  const plane = targetSize * targetSize;
  const out = new Float32Array(3 * plane);
  const scaleX = width / targetSize;
  const scaleY = height / targetSize;

  for (let dy = 0; dy < targetSize; dy++) {
    const sy = Math.max(0, Math.min(height - 1, (dy + 0.5) * scaleY - 0.5));
    const y0 = Math.floor(sy);
    const y1 = Math.min(height - 1, y0 + 1);
    const wy1 = sy - y0;
    const wy0 = 1 - wy1;
    const rowOff = dy * targetSize;

    for (let dx = 0; dx < targetSize; dx++) {
      const sampleDx = flipHorizontal ? (targetSize - 1 - dx) : dx;
      const sx = Math.max(0, Math.min(width - 1, (sampleDx + 0.5) * scaleX - 0.5));
      const x0 = Math.floor(sx);
      const x1 = Math.min(width - 1, x0 + 1);
      const wx1 = sx - x0;
      const wx0 = 1 - wx1;

      const i00 = (y0 * width + x0) * 4;
      const i10 = (y0 * width + x1) * 4;
      const i01 = (y1 * width + x0) * 4;
      const i11 = (y1 * width + x1) * 4;

      const dst = rowOff + dx;
      for (let c = 0; c < 3; c++) {
        const v0 = rgba[i00 + c] * wx0 + rgba[i10 + c] * wx1;
        const v1 = rgba[i01 + c] * wx0 + rgba[i11 + c] * wx1;
        const norm = (v0 * wy0 + v1 * wy1) / 255.0;
        out[c * plane + dst] = (norm - mean[c]) / std[c];
      }
    }
  }
  return out;
}

/**
 * Decode [29, hmSize, hmSize] HRNet heatmaps to original pixel coordinates with 1D parabolic
 * sub-pixel peak refinement and per-landmark confidence screening.
 */
export function decodeCepha29Heatmaps(heatmaps, origWidth, origHeight, {
  hmSize = MODEL.heatmapSize,
  inputSize = MODEL.imageSize,
  confidenceThreshold = 0.25,
  flipHorizontal = false,
} = {}) {
  const nLandmarks = CEPHA29_LANDMARKS.length;
  const hmPlane = hmSize * hmSize;
  if (!heatmaps || heatmaps.length < nLandmarks * hmPlane) {
    throw new Error(`Invalid CEPHA29 heatmap tensor length (${heatmaps?.length ?? 0}).`);
  }
  const stride = inputSize / hmSize;
  const scaleX = origWidth / inputSize;
  const scaleY = origHeight / inputSize;
  const landmarks = {};
  const landmarkList = [];
  const lowConfidenceSymbols = [];

  for (let c = 0; c < nLandmarks; c++) {
    const def = CEPHA29_LANDMARKS[c];
    const base = c * hmPlane;
    let peakVal = -Infinity;
    let peakIdx = 0;
    for (let i = 0; i < hmPlane; i++) {
      const v = heatmaps[base + i];
      if (v > peakVal) {
        peakVal = v;
        peakIdx = i;
      }
    }
    const hy = Math.floor(peakIdx / hmSize);
    const hx = peakIdx - hy * hmSize;

    // 1D parabolic sub-pixel refinement along X and Y (only when peak is strictly concave)
    let offX = 0;
    let offY = 0;
    if (hx > 0 && hx < hmSize - 1) {
      const l = heatmaps[base + hy * hmSize + (hx - 1)];
      const m = heatmaps[base + peakIdx];
      const r = heatmaps[base + hy * hmSize + (hx + 1)];
      const denom = l - 2 * m + r;
      if (denom < -1e-6) {
        offX = Math.max(-0.5, Math.min(0.5, (0.5 * (l - r)) / denom));
      }
    }
    if (hy > 0 && hy < hmSize - 1) {
      const u = heatmaps[base + (hy - 1) * hmSize + hx];
      const m = heatmaps[base + peakIdx];
      const d = heatmaps[base + (hy + 1) * hmSize + hx];
      const denom = u - 2 * m + d;
      if (denom < -1e-6) {
        offY = Math.max(-0.5, Math.min(0.5, (0.5 * (u - d)) / denom));
      }
    }

    let x = (hx + offX) * stride * scaleX;
    const y = Math.max(0, Math.min(origHeight - 1, (hy + offY) * stride * scaleY));
    if (flipHorizontal) {
      x = origWidth - 1 - x;
    }
    x = Math.max(0, Math.min(origWidth - 1, x));

    const confidence = Number.isFinite(peakVal) ? Math.max(0, Math.min(1, peakVal)) : 0;
    const lowConfidence = confidence < confidenceThreshold;
    if (lowConfidence) lowConfidenceSymbols.push(def.symbol);

    const entry = {
      symbol: def.symbol,
      name: def.name,
      group: def.group,
      x: round(x, 2),
      y: round(y, 2),
      confidence: round(confidence, 3),
      lowConfidence,
      refined: false,
    };
    landmarks[def.symbol] = entry;
    landmarkList.push(entry);
  }

  return { landmarks, landmarkList, lowConfidenceSymbols };
}

function sub2(a, b) {
  return { x: a.x - b.x, y: a.y - b.y };
}

function len2(v) {
  return Math.hypot(v.x, v.y);
}

function unit2(a, b) {
  const v = sub2(b, a);
  const l = len2(v);
  if (l < 1e-4) return null;
  return { x: v.x / l, y: v.y / l, length: l };
}

function angleBetweenDeg(u, v) {
  if (!u || !v) return null;
  const dot = Math.max(-1, Math.min(1, u.x * v.x + u.y * v.y));
  return (Math.acos(dot) * 180) / Math.PI;
}

function signedAngleDeg(u, v) {
  if (!u || !v) return null;
  return (Math.atan2(u.x * v.y - u.y * v.x, u.x * v.x + u.y * v.y) * 180) / Math.PI;
}

function classifyNorm(value, norm, sd, lowLabel, normalLabel, highLabel) {
  if (!Number.isFinite(value)) return 'Not measured';
  if (value < norm - sd) return lowLabel;
  if (value > norm + sd) return highLabel;
  return normalLabel;
}

/**
 * Compute comprehensive Steiner, Downs, Tweed, McNamara, Jacobson Wits, and Ricketts E-line
 * cephalometric metrics from 29 landmarks. Facing-direction invariant (auto-handles right- or
 * left-facing lateral cephalograms) and strictly withholds linear mm metrics when uncalibrated.
 */
export function computeCephalometricMeasurements(landmarksMap, calibration = null, options = {}) {
  const warnings = [];
  const calOk = isCalibrated(calibration);
  const mmPerPx = calOk ? calibration.mmPerPixel : null;
  if (!calOk) {
    warnings.push('No pixel-spacing calibration supplied: angular metrics are exact, while linear metrics (mm) are withheld until pixel spacing is provided.');
  }

  const S = landmarksMap.S;
  const N = landmarksMap.N;
  if (!S || !N || Math.hypot(N.x - S.x, N.y - S.y) < 1e-4) {
    throw new Error('Landmarks Sella (S) and Nasion (N) must be distinct to establish the cranial base reference.');
  }

  // Normalize coordinates into right-facing frame (+x anterior, +y inferior) so signed metrics are mirror-invariant
  const facingSign = N.x >= S.x ? 1 : -1;
  const facingDirection = facingSign > 0 ? 'right' : 'left';
  const pt = (sym) => {
    const p = landmarksMap[sym];
    if (!p || !Number.isFinite(p.x) || !Number.isFinite(p.y)) return null;
    return { x: p.x * facingSign, y: p.y };
  };

  const pS = pt('S');
  const pN = pt('N');
  const pA = pt('A');
  const pB = pt('B');
  const pPo = pt('Po');
  const pOr = pt('Or');
  const pGo = pt('Go');
  const pGn = pt('Gn');
  const pMe = pt('Me');
  const pAr = pt('Ar');
  const pCo = pt('Co');
  const pANS = pt('ANS');
  const pUIT = pt('UIT');
  const pUIA = pt('UIA');
  const pLIT = pt('LIT');
  const pLIA = pt('LIA');
  const pUMT = pt('UMT');
  const pLMT = pt('LMT');
  const pUPM = pt('UPM');
  const pLPM = pt('LPM');
  const pPn = pt('Pn');
  const pSn = pt('Sn');
  const pLs = pt('Ls');
  const pLi = pt('Li');
  const pPogS = pt('Pog`');

  // Unit vectors in right-facing frame (+x anterior, +y inferior)
  const uNS = pN && pS ? unit2(pN, pS) : null;
  const uSN = pS && pN ? unit2(pS, pN) : null;
  const uNA = pN && pA ? unit2(pN, pA) : null;
  const uNB = pN && pB ? unit2(pN, pB) : null;
  const uBN = pB && pN ? unit2(pB, pN) : null;
  const uFH = pPo && pOr ? unit2(pPo, pOr) : null;
  const uGoGn = pGo && pGn ? unit2(pGo, pGn) : null;
  const uGoMe = pGo && pMe ? unit2(pGo, pMe) : null;
  const uMeGo = pMe && pGo ? unit2(pMe, pGo) : null;
  const uGoAr = pGo && pAr ? unit2(pGo, pAr) : null;
  const uSGn = pS && pGn ? unit2(pS, pGn) : null;
  const uU1 = pUIA && pUIT ? unit2(pUIA, pUIT) : null;
  const uU1Rev = pUIT && pUIA ? unit2(pUIT, pUIA) : null;
  const uL1 = pLIA && pLIT ? unit2(pLIA, pLIT) : null;
  const uL1Rev = pLIT && pLIA ? unit2(pLIT, pLIA) : null;
  const uSnPn = pSn && pPn ? unit2(pSn, pPn) : null;
  const uSnLs = pSn && pLs ? unit2(pSn, pLs) : null;

  // Angular metrics (exact even without pixel calibration)
  // SNA/SNB: interior angle at N from N->S (posterior) toward N->A / N->B (inferior-anterior)
  const snaRaw = uNS && uNA ? -signedAngleDeg(uNS, uNA) : null;
  const snbRaw = uNS && uNB ? -signedAngleDeg(uNS, uNB) : null;
  const anbRaw = Number.isFinite(snaRaw) && Number.isFinite(snbRaw) ? snaRaw - snbRaw : null;
  const snGoGnRaw = uSN && uGoGn ? signedAngleDeg(uSN, uGoGn) : null;
  const fmaRaw = uFH && uGoMe ? signedAngleDeg(uFH, uGoMe) : null;
  const impaRaw = uMeGo && uL1 ? signedAngleDeg(uMeGo, uL1) : null;
  // Exact Tweed triangle: FMA + IMPA + FMIA = 180°
  const fmiaRaw = Number.isFinite(fmaRaw) && Number.isFinite(impaRaw) ? 180 - fmaRaw - impaRaw : null;
  const u1SnRaw = uNS && uU1 ? -signedAngleDeg(uNS, uU1) : null;
  const u1NaRaw = uU1 && uNA ? signedAngleDeg(uU1, uNA) : null;
  const l1NbRaw = uBN && uL1 ? signedAngleDeg(uBN, uL1) : null;
  const interincisalRaw = uU1Rev && uL1Rev ? angleBetweenDeg(uU1Rev, uL1Rev) : null;
  const gonialRaw = uGoAr && uGoMe ? angleBetweenDeg(uGoAr, uGoMe) : null;
  const yAxisRaw = uFH && uSGn ? signedAngleDeg(uFH, uSGn) : null;
  const nasolabialRaw = uSnPn && uSnLs ? angleBetweenDeg(uSnPn, uSnLs) : null;

  // Linear metrics (mm — strictly null when uncalibrated)
  let witsRaw = null;
  if (calOk && pA && pB && pUMT && pLMT && pUPM && pLPM) {
    const mMolar = { x: 0.5 * (pUMT.x + pLMT.x), y: 0.5 * (pUMT.y + pLMT.y) };
    const mPremolar = { x: 0.5 * (pUPM.x + pLPM.x), y: 0.5 * (pUPM.y + pLPM.y) };
    const uOP = unit2(mMolar, mPremolar);
    if (uOP) {
      witsRaw = ((pA.x - pB.x) * uOP.x + (pA.y - pB.y) * uOP.y) * mmPerPx;
    }
  }
  const coARaw = calOk && pCo && pA ? len2(sub2(pA, pCo)) * mmPerPx : null;
  const coGnRaw = calOk && pCo && pGn ? len2(sub2(pGn, pCo)) * mmPerPx : null;
  const ansMeRaw = calOk && pANS && pMe ? len2(sub2(pMe, pANS)) * mmPerPx : null;

  let overjetRaw = null;
  let overbiteRaw = null;
  if (calOk && pUIT && pLIT && uFH) {
    const nFHInf = { x: -uFH.y, y: uFH.x }; // inferior normal in (+x right, +y down)
    const dInc = sub2(pUIT, pLIT);
    overjetRaw = (dInc.x * uFH.x + dInc.y * uFH.y) * mmPerPx;
    overbiteRaw = (dInc.x * nFHInf.x + dInc.y * nFHInf.y) * mmPerPx;
  }

  let lsElineRaw = null;
  let liElineRaw = null;
  if (calOk && pPn && pPogS) {
    const uE = unit2(pPn, pPogS);
    if (uE) {
      const nEAnt = { x: uE.y, y: -uE.x }; // outward anterior normal
      if (pLs) lsElineRaw = ((pLs.x - pPn.x) * nEAnt.x + (pLs.y - pPn.y) * nEAnt.y) * mmPerPx;
      if (pLi) liElineRaw = ((pLi.x - pPn.x) * nEAnt.x + (pLi.y - pPn.y) * nEAnt.y) * mmPerPx;
    }
  }

  const lowConfidenceSymbols = Object.values(landmarksMap)
    .filter((lm) => lm.lowConfidence && !lm.refined)
    .map((lm) => lm.symbol);
  if (lowConfidenceSymbols.length > 0) {
    warnings.push(
      `Low model confidence (< ${options.confidenceThreshold ?? 0.25}) on ${lowConfidenceSymbols.length} landmark(s): ${lowConfidenceSymbols.join(', ')}. Drag markers on the radiograph to verify.`,
    );
  }

  const measurements = [
    {
      id: 'sna',
      domain: 'Steiner Skeletal',
      label: 'SNA',
      value: round(snaRaw, 1),
      unit: '°',
      norm: '82.0 ± 2.0°',
      interpretation: classifyNorm(snaRaw, 82.0, 2.0, 'Maxillary retrusion', 'Orthognathic maxilla', 'Maxillary protrusion'),
    },
    {
      id: 'snb',
      domain: 'Steiner Skeletal',
      label: 'SNB',
      value: round(snbRaw, 1),
      unit: '°',
      norm: '80.0 ± 2.0°',
      interpretation: classifyNorm(snbRaw, 80.0, 2.0, 'Mandibular retrusion', 'Orthognathic mandible', 'Mandibular protrusion'),
    },
    {
      id: 'anb',
      domain: 'Steiner Skeletal',
      label: 'ANB',
      value: round(anbRaw, 1),
      unit: '°',
      norm: '2.0 ± 2.0°',
      interpretation: classifyNorm(anbRaw, 2.0, 2.0, 'Skeletal Class III', 'Skeletal Class I', 'Skeletal Class II'),
    },
    {
      id: 'sn_gogn',
      domain: 'Steiner Vertical',
      label: 'SN–GoGn',
      value: round(snGoGnRaw, 1),
      unit: '°',
      norm: '32.0 ± 4.0°',
      interpretation: classifyNorm(snGoGnRaw, 32.0, 4.0, 'Hypodivergent (low angle)', 'Normodivergent', 'Hyperdivergent (high angle)'),
    },
    {
      id: 'fma',
      domain: 'Tweed Triangle',
      label: 'FMA (FH–GoMe)',
      value: round(fmaRaw, 1),
      unit: '°',
      norm: '25.0 ± 4.0°',
      interpretation: classifyNorm(fmaRaw, 25.0, 4.0, 'Low mandibular plane angle', 'Normodivergent', 'High mandibular plane angle'),
    },
    {
      id: 'impa',
      domain: 'Tweed Triangle',
      label: 'IMPA (L1–GoMe)',
      value: round(impaRaw, 1),
      unit: '°',
      norm: '90.0 ± 5.0°',
      interpretation: classifyNorm(impaRaw, 90.0, 5.0, 'Retroclined lower incisor', 'Upright lower incisor', 'Proclined lower incisor'),
    },
    {
      id: 'fmia',
      domain: 'Tweed Triangle',
      label: 'FMIA (180° − FMA − IMPA)',
      value: round(fmiaRaw, 1),
      unit: '°',
      norm: '65.0 ± 5.0°',
      interpretation: classifyNorm(fmiaRaw, 65.0, 5.0, 'Proclined / high-angle', 'Balanced Tweed triangle', 'Retroclined / low-angle'),
    },
    {
      id: 'u1_sn',
      domain: 'Dental Inclination',
      label: 'U1–SN',
      value: round(u1SnRaw, 1),
      unit: '°',
      norm: '103.0 ± 6.0°',
      interpretation: classifyNorm(u1SnRaw, 103.0, 6.0, 'Retroclined upper incisor', 'Normal inclination', 'Proclined upper incisor'),
    },
    {
      id: 'u1_na',
      domain: 'Dental Inclination',
      label: 'U1–NA',
      value: round(u1NaRaw, 1),
      unit: '°',
      norm: '22.0 ± 5.0°',
      interpretation: classifyNorm(u1NaRaw, 22.0, 5.0, 'Retroclined U1', 'Normal U1–NA', 'Proclined U1'),
    },
    {
      id: 'l1_nb',
      domain: 'Dental Inclination',
      label: 'L1–NB',
      value: round(l1NbRaw, 1),
      unit: '°',
      norm: '25.0 ± 5.0°',
      interpretation: classifyNorm(l1NbRaw, 25.0, 5.0, 'Retroclined L1', 'Normal L1–NB', 'Proclined L1'),
    },
    {
      id: 'interincisal',
      domain: 'Downs Dental',
      label: 'Interincisal (U1–L1)',
      value: round(interincisalRaw, 1),
      unit: '°',
      norm: '131.0 ± 6.0°',
      interpretation: classifyNorm(interincisalRaw, 131.0, 6.0, 'Bimaxillary protrusion', 'Normal interincisal angle', 'Upright / deep-bite tendency'),
    },
    {
      id: 'gonial',
      domain: 'Mandibular Form',
      label: 'Gonial Angle (Ar–Go–Me)',
      value: round(gonialRaw, 1),
      unit: '°',
      norm: '126.0 ± 6.0°',
      interpretation: classifyNorm(gonialRaw, 126.0, 6.0, 'Acute gonial angle', 'Normal gonial angle', 'Obtuse gonial angle'),
    },
    {
      id: 'y_axis',
      domain: 'Downs Growth',
      label: 'Y-Axis (S–Gn to FH)',
      value: round(yAxisRaw, 1),
      unit: '°',
      norm: '59.4 ± 3.8°',
      interpretation: classifyNorm(yAxisRaw, 59.4, 3.8, 'Horizontal growth pattern', 'Normal growth axis', 'Vertical growth pattern'),
    },
    {
      id: 'nasolabial',
      domain: 'Soft Tissue',
      label: 'Nasolabial (Pn–Sn–Ls)',
      value: round(nasolabialRaw, 1),
      unit: '°',
      norm: '102.0 ± 8.0°',
      interpretation: classifyNorm(nasolabialRaw, 102.0, 8.0, 'Acute (protrusive upper lip)', 'Normal nasolabial angle', 'Obtuse (retrusive upper lip)'),
    },
    {
      id: 'wits',
      domain: 'Jacobson Linear',
      label: 'Wits Appraisal',
      value: round(witsRaw, 1),
      unit: 'mm',
      norm: '0.0 ± 2.0 mm',
      interpretation: classifyNorm(witsRaw, 0.0, 2.0, 'Class III jaw discrepancy', 'Class I jaw relationship', 'Class II jaw discrepancy'),
    },
    {
      id: 'co_a',
      domain: 'McNamara Linear',
      label: 'Maxillary Length (Co–A)',
      value: round(coARaw, 1),
      unit: 'mm',
      norm: '91.0 ± 4.0 mm',
      interpretation: calOk ? 'Measured (age/sex dependent)' : 'Requires calibration',
    },
    {
      id: 'co_gn',
      domain: 'McNamara Linear',
      label: 'Mandibular Length (Co–Gn)',
      value: round(coGnRaw, 1),
      unit: 'mm',
      norm: '121.0 ± 5.0 mm',
      interpretation: calOk ? 'Measured (age/sex dependent)' : 'Requires calibration',
    },
    {
      id: 'ans_me',
      domain: 'McNamara Linear',
      label: 'Lower Anterior Facial Height (ANS–Me)',
      value: round(ansMeRaw, 1),
      unit: 'mm',
      norm: '66.0 ± 5.0 mm',
      interpretation: calOk ? 'Measured (age/sex dependent)' : 'Requires calibration',
    },
    {
      id: 'overjet',
      domain: 'Dental Linear',
      label: 'Overjet (FH projection)',
      value: round(overjetRaw, 1),
      unit: 'mm',
      norm: '2.5 ± 1.0 mm',
      interpretation: classifyNorm(overjetRaw, 2.5, 1.0, 'Reduced / reverse overjet', 'Normal overjet', 'Increased overjet'),
    },
    {
      id: 'overbite',
      domain: 'Dental Linear',
      label: 'Overbite (FH normal)',
      value: round(overbiteRaw, 1),
      unit: 'mm',
      norm: '2.5 ± 1.0 mm',
      interpretation: classifyNorm(overbiteRaw, 2.5, 1.0, 'Reduced / open bite', 'Normal overbite', 'Deep overbite'),
    },
    {
      id: 'ls_eline',
      domain: 'Ricketts Soft Tissue',
      label: 'Upper Lip to E-line (Ls)',
      value: round(lsElineRaw, 1),
      unit: 'mm',
      norm: '−4.0 ± 2.0 mm',
      interpretation: classifyNorm(lsElineRaw, -4.0, 2.0, 'Retrusive upper lip', 'Balanced to E-line', 'Protrusive upper lip'),
    },
    {
      id: 'li_eline',
      domain: 'Ricketts Soft Tissue',
      label: 'Lower Lip to E-line (Li)',
      value: round(liElineRaw, 1),
      unit: 'mm',
      norm: '−2.0 ± 2.0 mm',
      interpretation: classifyNorm(liElineRaw, -2.0, 2.0, 'Retrusive lower lip', 'Balanced to E-line', 'Protrusive lower lip'),
    },
  ];

  const byId = Object.fromEntries(measurements.map((m) => [m.id, m.value]));

  return {
    app: APP,
    model: {
      name: MODEL.name,
      architecture: MODEL.architecture,
      filename: MODEL.filename,
      sha256: MODEL.sha256,
      license: MODEL.license,
    },
    options: validateCephAiOptions(options),
    facingDirection,
    calibrated: calOk,
    mmPerPixel: mmPerPx,
    summary: {
      detectedLandmarks: Object.keys(landmarksMap).length,
      lowConfidenceCount: lowConfidenceSymbols.length,
      snaDeg: byId.sna,
      snbDeg: byId.snb,
      anbDeg: byId.anb,
      fmaDeg: byId.fma,
      impaDeg: byId.impa,
      fmiaDeg: byId.fmia,
      witsMm: byId.wits,
      skeletalClass: measurements.find((m) => m.id === 'anb')?.interpretation ?? 'Not measured',
    },
    measurements,
    landmarks: landmarksMap,
    warnings,
  };
}

export function buildCephAiReportJson(result, provenance = {}) {
  return JSON.stringify(
    {
      app: result.app,
      generatedAt: new Date().toISOString(),
      researchOnly: true,
      disclaimer: 'Research and educational automatic cephalometric tracing only — not a cleared clinical diagnostic device. Verify all landmarks visually before clinical use.',
      model: result.model,
      provenance,
      options: result.options,
      facingDirection: result.facingDirection,
      calibrated: result.calibrated,
      mmPerPixel: result.mmPerPixel,
      summary: result.summary,
      measurements: result.measurements,
      landmarks: Object.values(result.landmarks),
      warnings: result.warnings,
    },
    null,
    2,
  );
}

function csvEscape(val) {
  const s = val === null || val === undefined ? '' : String(val);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function buildCephAiCsv(result) {
  const rows = [
    ['# Research & educational use only — not a medical device; verify all AI landmarks visually.'],
    ['section', 'id', 'label', 'value', 'unit', 'norm', 'note'],
  ];
  for (const m of result.measurements) {
    rows.push(['measurement', m.id, m.label, m.value ?? '', m.unit, m.norm, m.interpretation]);
  }
  for (const lm of Object.values(result.landmarks)) {
    rows.push([
      'landmark',
      lm.symbol,
      lm.name,
      `${lm.x};${lm.y}`,
      'px',
      `conf=${lm.confidence}`,
      lm.refined ? 'manually_refined' : lm.lowConfidence ? 'low_confidence_verify' : 'ai_detected',
    ]);
  }
  return `${rows.map((r) => r.map(csvEscape).join(',')).join('\n')}\n`;
}
