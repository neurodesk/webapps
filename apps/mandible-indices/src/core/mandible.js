// Pure, DOM-independent panoramic mandibular radiomorphometry & asymmetry engine.
// Implements:
// - Mental Index / Mandibular Cortical Width (MCW; Ledgerton et al. 1999)
// - Panoramic Mandibular Index (PMI; Benson et al. 1991)
// - Klemetti Mandibular Cortical Index classification (MCI C1/C2/C3; Klemetti et al. 1994)
// - Ramus height asymmetry (Co–Go, Habets-type index; formula from Habets et al. 1988)
// - Optional perpendicular 1D gradient-extrema cortical border refinement
//
// Radiological laterality convention:
//   Patient Right = Image Left  (x < width / 2)
//   Patient Left  = Image Right (x > width / 2)

import { evaluateMeasureSet } from "@neurodesk/dental-core/analysis";
import {
  calibrationFromPixelsPerMm,
  isCalibrated,
  pxToMm,
  uncalibrated,
} from "@neurodesk/dental-core/calibration";
import {
  asymmetryIndexPercent,
  dist2d,
  dot2d,
  sub2d,
  unit2d,
} from "@neurodesk/dental-core/geometry2d";
import { sampleLineProfile } from "@neurodesk/dental-core/raster";
import {
  HABETS_POSITIONING_CAVEAT,
  LANDMARK_IDS,
  LATERALITY,
  MCI_CLASSES,
  PANORAMIC_MAGNIFICATION_CAVEAT,
  REFERENCE_THRESHOLDS,
  readSettings,
} from "../config.js";

const GAUSSIAN_5 = [0.0625, 0.25, 0.375, 0.25, 0.0625];

function cloneLandmarks(landmarks) {
  const out = {};
  if (!landmarks) return out;
  for (const id of LANDMARK_IDS) {
    const pt = landmarks[id];
    if (pt && Number.isFinite(pt.x) && Number.isFinite(pt.y)) {
      out[id] = { x: Number(pt.x), y: Number(pt.y) };
    }
  }
  return out;
}

function smoothSeries(values) {
  const n = values.length;
  const out = new Array(n);
  for (let i = 0; i < n; i++) {
    let acc = 0;
    for (let k = -2; k <= 2; k++) {
      const idx = Math.max(0, Math.min(n - 1, i + k));
      acc += values[idx] * GAUSSIAN_5[k + 2];
    }
    out[i] = acc;
  }
  return out;
}

function parabolicPeakT(samples, idx) {
  if (idx <= 0 || idx >= samples.length - 1) return samples[idx].t;
  const gPrev = samples[idx - 1].gradient;
  const gMid = samples[idx].gradient;
  const gNext = samples[idx + 1].gradient;
  const denom = gPrev - 2 * gMid + gNext;
  if (!Number.isFinite(denom) || Math.abs(denom) <= 1e-6) return samples[idx].t;
  const delta = Math.max(-0.5, Math.min(0.5, (0.5 * (gPrev - gNext)) / denom));
  const step = samples[idx + 1].t - samples[idx].t;
  return samples[idx].t + delta * step;
}

function meanInTRange(samples, t0, t1) {
  let sum = 0;
  let count = 0;
  for (const s of samples) {
    if (s.t >= t0 && s.t <= t1) {
      sum += s.value;
      count++;
    }
  }
  return count > 0 ? sum / count : null;
}

/**
 * Sample a perpendicular 1D intensity profile downward from a mental foramen landmark
 * through the inferior mandibular cortex, with Gaussian smoothing and central-difference
 * gradient dI/dt.
 */
export function sampleCorticalProfile(gray, width, height, { mf, mcIn = null, mcOut = null, stepPx = 0.5 } = {}) {
  if (!gray || !mf || !Number.isFinite(mf.x) || !Number.isFinite(mf.y)) {
    return null;
  }
  let dir = null;
  if (mcOut && dist2d(mf, mcOut) > 2) {
    dir = unit2d(sub2d(mcOut, mf));
  } else if (mcIn && dist2d(mf, mcIn) > 2) {
    dir = unit2d(sub2d(mcIn, mf));
  }
  if (!dir) dir = { x: 0, y: 1 };

  const dOut = mcOut ? dist2d(mf, mcOut) : 52;
  const maxRay = Math.hypot(width, height);
  const tMax = Math.min(maxRay, Math.max(dOut + 24, dOut * 1.4, 72));
  const raw = sampleLineProfile(gray, width, height, mf, dir, 0, tMax, stepPx);
  if (raw.length < 5) return null;

  const smoothed = smoothSeries(raw.map((s) => s.value));
  const samples = raw.map((s, i) => {
    let grad = 0;
    if (i === 0) {
      const dt = raw[1].t - raw[0].t || stepPx;
      grad = (smoothed[1] - smoothed[0]) / dt;
    } else if (i === raw.length - 1) {
      const dt = raw[i].t - raw[i - 1].t || stepPx;
      grad = (smoothed[i] - smoothed[i - 1]) / dt;
    } else {
      const dt = raw[i + 1].t - raw[i - 1].t || 2 * stepPx;
      grad = (smoothed[i + 1] - smoothed[i - 1]) / dt;
    }
    return {
      t: Number(s.t.toFixed(3)),
      x: Number(s.x.toFixed(3)),
      y: Number(s.y.toFixed(3)),
      value: Number(s.value.toFixed(3)),
      smoothed: Number(smoothed[i].toFixed(3)),
      gradient: Number(grad.toFixed(4)),
    };
  });

  const tManualIn = mcIn ? dot2d(sub2d(mcIn, mf), dir) : null;
  const tManualOut = mcOut ? dot2d(sub2d(mcOut, mf), dir) : null;

  return {
    origin: { x: mf.x, y: mf.y },
    direction: { x: Number(dir.x.toFixed(6)), y: Number(dir.y.toFixed(6)) },
    stepPx,
    tManualIn: tManualIn !== null ? Number(tManualIn.toFixed(3)) : null,
    tManualOut: tManualOut !== null ? Number(tManualOut.toFixed(3)) : null,
    samples,
  };
}

/**
 * Detect the radiopaque inferior mandibular cortical band along a sampled perpendicular
 * profile by locating the strong falling outer (periosteal) gradient extremum and the
 * preceding strong rising inner (endosteal) gradient extremum.
 */
export function detectCorticalBand(profile) {
  if (!profile || !Array.isArray(profile.samples) || profile.samples.length < 10) {
    return { detected: false, reason: "Profile has too few samples for gradient edge detection." };
  }
  const { origin, direction, samples, tManualIn, tManualOut } = profile;
  const tLast = samples[samples.length - 1].t;
  const tEnd = Math.max(20, tLast - 1.5);

  // Skip the mental foramen's own inferior rim (typically within ~10-12 px of MF).
  const manualMin =
    tManualIn !== null && tManualOut !== null
      ? Math.min(tManualIn, tManualOut)
      : tManualIn ?? tManualOut;
  const tStart = Math.max(12, manualMin !== null ? manualMin - 18 : 14);
  if (tEnd <= tStart + 4) {
    return { detected: false, reason: "Insufficient cortical search depth below mental foramen." };
  }

  // 1. Locate outer (periosteal) falling edge (strongest negative dI/dt).
  const findMinGrad = (lo, hi) => {
    let bestIdx = -1;
    let bestVal = Infinity;
    for (let i = 1; i < samples.length - 1; i++) {
      const t = samples[i].t;
      if (t < lo || t > hi) continue;
      if (samples[i].gradient < bestVal) {
        bestVal = samples[i].gradient;
        bestIdx = i;
      }
    }
    return { idx: bestIdx, grad: bestVal };
  };

  let outer = { idx: -1, grad: Infinity };
  if (tManualOut !== null && Number.isFinite(tManualOut)) {
    const lo = Math.max(tStart + 3, tManualOut - 22);
    const hi = Math.min(tEnd, tManualOut + 22);
    if (hi > lo) outer = findMinGrad(lo, hi);
  }
  if (outer.idx < 0 || outer.grad >= -0.5) {
    outer = findMinGrad(tStart + 3, tEnd);
  }
  if (outer.idx < 0 || outer.grad >= -0.5) {
    return { detected: false, reason: "No clear outer (periosteal) cortical drop detected." };
  }

  const tOuter = parabolicPeakT(samples, outer.idx);

  // 2. Locate inner (endosteal) rising edge (strongest positive dI/dt) superior to tOuter.
  const manualWidth =
    tManualIn !== null && tManualOut !== null && tManualOut > tManualIn
      ? tManualOut - tManualIn
      : null;
  const maxWidthPx = Math.max(28, manualWidth ? manualWidth * 2.5 : 32);
  const minWidthPx = 2.5;
  const innerLo = Math.max(tStart, tOuter - maxWidthPx);
  const innerHi = tOuter - minWidthPx;
  if (innerHi <= innerLo) {
    return { detected: false, reason: "Outer cortical edge is too close to mental foramen." };
  }

  let innerIdx = -1;
  let innerGrad = -Infinity;
  for (let i = 1; i < outer.idx; i++) {
    const t = samples[i].t;
    if (t < innerLo || t > innerHi) continue;
    if (samples[i].gradient > innerGrad) {
      innerGrad = samples[i].gradient;
      innerIdx = i;
    }
  }
  if (innerIdx < 0 || innerGrad <= 0.5) {
    return { detected: false, reason: "No clear inner (endosteal) cortical rise detected." };
  }

  const tInner = parabolicPeakT(samples, innerIdx);
  const widthPx = tOuter - tInner;
  if (!Number.isFinite(widthPx) || widthPx < 2.0) {
    return { detected: false, reason: "Detected cortical band width is below minimum (< 2 px)." };
  }

  const bandMean = meanInTRange(samples, tInner + 0.5, tOuter - 0.5) ?? meanInTRange(samples, tInner, tOuter);
  const outsideMean = meanInTRange(samples, tOuter + 1.5, Math.min(tLast, tOuter + 10));
  const superiorMean = meanInTRange(samples, Math.max(0, tInner - 10), Math.max(0, tInner - 1.5));

  if (bandMean === null || (outsideMean !== null && bandMean <= outsideMean + 4)) {
    return { detected: false, reason: "Candidate band is not radiopaque relative to submandibular background." };
  }
  if (superiorMean !== null && bandMean <= superiorMean + 2) {
    return { detected: false, reason: "Candidate band does not rise above superior trabecular bone." };
  }

  const pointAt = (t) => ({
    x: Number((origin.x + direction.x * t).toFixed(2)),
    y: Number((origin.y + direction.y * t).toFixed(2)),
  });

  return {
    detected: true,
    tInner: Number(tInner.toFixed(3)),
    tOuter: Number(tOuter.toFixed(3)),
    widthPx: Number(widthPx.toFixed(3)),
    mcIn: pointAt(tInner),
    mcOut: pointAt(tOuter),
    peakRiseGradient: Number(innerGrad.toFixed(3)),
    peakFallGradient: Number(outer.grad.toFixed(3)),
    bandMeanIntensity: Number(bandMean.toFixed(2)),
    outsideMeanIntensity: outsideMean !== null ? Number(outsideMean.toFixed(2)) : null,
    superiorMeanIntensity: superiorMean !== null ? Number(superiorMean.toFixed(2)) : null,
  };
}

function buildMeasureSpecs() {
  return [
    {
      id: "mi_right",
      label: `Mental Index / MCW — ${LATERALITY.R.label}`,
      group: "Cortical Width (MI / MCW)",
      kind: "distance",
      points: ["R_MC_IN", "R_MC_OUT"],
      citation: "Ledgerton et al. 1999; Klemetti et al. 1994; Taguchi et al. 2006",
    },
    {
      id: "mi_left",
      label: `Mental Index / MCW — ${LATERALITY.L.label}`,
      group: "Cortical Width (MI / MCW)",
      kind: "distance",
      points: ["L_MC_IN", "L_MC_OUT"],
      citation: "Ledgerton et al. 1999; Klemetti et al. 1994; Taguchi et al. 2006",
    },
    {
      id: "mi_mean",
      label: "Bilateral Mean Mental Index (MCW)",
      group: "Cortical Width (MI / MCW)",
      citation: "Ledgerton et al. 1999; Taguchi et al. 2006",
      compute: (lm, cal) => {
        if (!lm.R_MC_IN || !lm.R_MC_OUT || !lm.L_MC_IN || !lm.L_MC_OUT) return null;
        const rPx = dist2d(lm.R_MC_IN, lm.R_MC_OUT);
        const lPx = dist2d(lm.L_MC_IN, lm.L_MC_OUT);
        const meanPx = 0.5 * (rPx + lPx);
        if (isCalibrated(cal)) {
          return { value: pxToMm(meanPx, cal), valuePx: meanPx, unit: "mm" };
        }
        return { value: meanPx, valuePx: meanPx, unit: "px" };
      },
    },
    {
      id: "mf_border_right",
      label: `Mental Foramen to Inferior Border — ${LATERALITY.R.label}`,
      group: "Panoramic Mandibular Index (PMI)",
      kind: "distance",
      points: ["R_MF", "R_MC_OUT"],
      citation: "Benson et al. 1991",
    },
    {
      id: "mf_border_left",
      label: `Mental Foramen to Inferior Border — ${LATERALITY.L.label}`,
      group: "Panoramic Mandibular Index (PMI)",
      kind: "distance",
      points: ["L_MF", "L_MC_OUT"],
      citation: "Benson et al. 1991",
    },
    {
      id: "pmi_right",
      label: `Panoramic Mandibular Index (PMI) — ${LATERALITY.R.label}`,
      group: "Panoramic Mandibular Index (PMI)",
      unit: "ratio",
      citation: "Benson et al. 1991",
      compute: (lm) => {
        if (!lm.R_MC_IN || !lm.R_MC_OUT || !lm.R_MF) return null;
        const cortex = dist2d(lm.R_MC_IN, lm.R_MC_OUT);
        const mfToOuter = dist2d(lm.R_MF, lm.R_MC_OUT);
        if (mfToOuter <= 1e-9) return null;
        return { value: cortex / mfToOuter, unit: "ratio" };
      },
    },
    {
      id: "pmi_left",
      label: `Panoramic Mandibular Index (PMI) — ${LATERALITY.L.label}`,
      group: "Panoramic Mandibular Index (PMI)",
      unit: "ratio",
      citation: "Benson et al. 1991",
      compute: (lm) => {
        if (!lm.L_MC_IN || !lm.L_MC_OUT || !lm.L_MF) return null;
        const cortex = dist2d(lm.L_MC_IN, lm.L_MC_OUT);
        const mfToOuter = dist2d(lm.L_MF, lm.L_MC_OUT);
        if (mfToOuter <= 1e-9) return null;
        return { value: cortex / mfToOuter, unit: "ratio" };
      },
    },
    {
      id: "pmi_mean",
      label: "Bilateral Mean Panoramic Mandibular Index (PMI)",
      group: "Panoramic Mandibular Index (PMI)",
      unit: "ratio",
      citation: "Benson et al. 1991",
      compute: (lm) => {
        if (!lm.R_MC_IN || !lm.R_MC_OUT || !lm.R_MF || !lm.L_MC_IN || !lm.L_MC_OUT || !lm.L_MF) {
          return null;
        }
        const rDen = dist2d(lm.R_MF, lm.R_MC_OUT);
        const lDen = dist2d(lm.L_MF, lm.L_MC_OUT);
        if (rDen <= 1e-9 || lDen <= 1e-9) return null;
        const rPmi = dist2d(lm.R_MC_IN, lm.R_MC_OUT) / rDen;
        const lPmi = dist2d(lm.L_MC_IN, lm.L_MC_OUT) / lDen;
        return { value: 0.5 * (rPmi + lPmi), unit: "ratio" };
      },
    },
    {
      id: "ramus_right",
      label: `Ramus Height (Co–Go) — ${LATERALITY.R.label}`,
      group: "Ramus height asymmetry (Co–Go, Habets-type index)",
      kind: "distance",
      points: ["R_CO", "R_GO"],
      citation: "Habets et al. 1988",
    },
    {
      id: "ramus_left",
      label: `Ramus Height (Co–Go) — ${LATERALITY.L.label}`,
      group: "Ramus height asymmetry (Co–Go, Habets-type index)",
      kind: "distance",
      points: ["L_CO", "L_GO"],
      citation: "Habets et al. 1988",
    },
    {
      id: "habets_asymmetry_signed",
      label: "Ramus height asymmetry (Co–Go, Habets-type index) — Signed 100·(R−L)/(R+L)",
      group: "Ramus height asymmetry (Co–Go, Habets-type index)",
      kind: "asymmetry",
      points: ["R_CO", "R_GO", "L_CO", "L_GO"],
      unit: "%",
      citation: "Habets et al. 1988",
    },
    {
      id: "habets_asymmetry_abs",
      label: "Ramus height asymmetry (Co–Go, Habets-type index) — Absolute |100·(R−L)/(R+L)|",
      group: "Ramus height asymmetry (Co–Go, Habets-type index)",
      unit: "%",
      citation: "Habets et al. 1988",
      compute: (lm) => {
        if (!lm.R_CO || !lm.R_GO || !lm.L_CO || !lm.L_GO) return null;
        const signed = asymmetryIndexPercent(dist2d(lm.R_CO, lm.R_GO), dist2d(lm.L_CO, lm.L_GO));
        if (signed === null) return null;
        return { value: Math.abs(signed), unit: "%" };
      },
    },
  ];
}

function annotateMeasureStatuses(measures, calibrated) {
  return measures.map((m) => {
    if (m.status === "missing-landmarks" || !Number.isFinite(m.value)) return m;
    if (m.id === "mi_right" || m.id === "mi_left" || m.id === "mi_mean") {
      if (!calibrated) {
        return { ...m, status: "uncalibrated-px" };
      }
      return {
        ...m,
        status: m.value < REFERENCE_THRESHOLDS.mentalIndexMm ? "below-3mm-ref" : "at-or-above-3mm-ref",
      };
    }
    if (m.id === "habets_asymmetry_abs" || m.id === "habets_asymmetry_signed") {
      const absVal = Math.abs(m.value);
      return {
        ...m,
        status: absVal > REFERENCE_THRESHOLDS.habetsAsymmetryPct ? "above-3pct-habets-ref" : "within-3pct-habets-ref",
      };
    }
    if ((m.id === "ramus_right" || m.id === "ramus_left" || m.id === "mf_border_right" || m.id === "mf_border_left") && !calibrated) {
      return { ...m, status: "uncalibrated-px" };
    }
    return m;
  });
}

function checkLateralityWarnings(landmarks, width) {
  const warnings = [];
  if (!Number.isFinite(width) || width <= 0) return warnings;
  const midX = width * 0.5;
  const misplacedRight = [];
  const misplacedLeft = [];
  for (const id of LANDMARK_IDS) {
    const pt = landmarks[id];
    if (!pt) continue;
    if (id.startsWith("R_") && pt.x > midX) misplacedRight.push(id);
    if (id.startsWith("L_") && pt.x < midX) misplacedLeft.push(id);
  }
  if (misplacedRight.length) {
    warnings.push(
      `Patient Right landmarks (${misplacedRight.join(", ")}) lie on image right (x > width/2); verify radiological orientation (Patient Right = Image Left).`,
    );
  }
  if (misplacedLeft.length) {
    warnings.push(
      `Patient Left landmarks (${misplacedLeft.join(", ")}) lie on image left (x < width/2); verify radiological orientation (Patient Left = Image Right).`,
    );
  }
  return warnings;
}

/**
 * Run the full panoramic mandibular radiomorphometry and asymmetry pipeline.
 */
export function analyzeMandibleIndices({
  gray = null,
  width = 0,
  height = 0,
  landmarks = {},
  calibration: inputCalibration = null,
  settings: rawSettings = {},
  onProgress = null,
} = {}) {
  const settings = readSettings(rawSettings);
  onProgress?.(0.1, "Validating landmarks and calibration…");

  const manualLandmarks = cloneLandmarks(landmarks);
  const placedCount = Object.keys(manualLandmarks).length;
  if (placedCount === 0) {
    throw new Error("Place bilateral mandibular landmarks (or use Place defaults) before computing indices.");
  }

  // Resolve calibration: explicit settings.pixelsPerMm overrides input/DICOM calibration.
  let calibration;
  if (settings.pixelsPerMm > 0) {
    calibration = calibrationFromPixelsPerMm(settings.pixelsPerMm, {
      plane: "vertical panoramic calibration",
      note: `Vertical scale ${settings.pixelsPerMm} px/mm (panoramic magnification caveat applies horizontally)`,
    });
  } else if (isCalibrated(inputCalibration)) {
    calibration = inputCalibration;
  } else {
    calibration = uncalibrated(
      "Uncalibrated panoramic radiograph; linear measurements are in pixels. Dimensionless PMI and Ramus height asymmetry (Co–Go, Habets-type index) remain valid.",
    );
  }
  const calibrated = isCalibrated(calibration);

  const effectiveLandmarks = cloneLandmarks(manualLandmarks);
  const warnings = [PANORAMIC_MAGNIFICATION_CAVEAT, HABETS_POSITIONING_CAVEAT];
  if (!calibrated) {
    warnings.push(
      "No spatial calibration supplied: Mental Index (MCW) and Ramus Heights are reported in pixels (px); calibrated ~3.0 mm reference threshold does not apply.",
    );
  }

  onProgress?.(0.35, "Sampling bilateral perpendicular cortical intensity profiles…");

  const profiles = { R: null, L: null };
  const refinement = {
    enabled: settings.autoRefineCortex,
    R: { applied: false, detected: false, reason: null, shiftInPx: 0, shiftOutPx: 0 },
    L: { applied: false, detected: false, reason: null, shiftInPx: 0, shiftOutPx: 0 },
  };

  for (const side of ["R", "L"]) {
    const mfId = `${side}_MF`;
    const inId = `${side}_MC_IN`;
    const outId = `${side}_MC_OUT`;
    const mf = manualLandmarks[mfId];
    if (!gray || !mf) continue;

    const profile = sampleCorticalProfile(gray, width, height, {
      mf,
      mcIn: manualLandmarks[inId] ?? null,
      mcOut: manualLandmarks[outId] ?? null,
    });
    if (!profile) continue;

    const detection = detectCorticalBand(profile);
    profiles[side] = {
      side,
      laterality: LATERALITY[side].label,
      ...profile,
      detectedBand: detection,
    };

    if (settings.autoRefineCortex) {
      if (detection.detected) {
        const prevIn = manualLandmarks[inId];
        const prevOut = manualLandmarks[outId];
        effectiveLandmarks[inId] = detection.mcIn;
        effectiveLandmarks[outId] = detection.mcOut;
        refinement[side] = {
          applied: true,
          detected: true,
          reason: null,
          shiftInPx: prevIn ? Number(dist2d(prevIn, detection.mcIn).toFixed(2)) : 0,
          shiftOutPx: prevOut ? Number(dist2d(prevOut, detection.mcOut).toFixed(2)) : 0,
          widthPx: detection.widthPx,
        };
      } else {
        refinement[side] = {
          applied: false,
          detected: false,
          reason: detection.reason,
          shiftInPx: 0,
          shiftOutPx: 0,
        };
        warnings.push(
          `Automatic cortical refinement on ${LATERALITY[side].label} kept manual landmarks: ${detection.reason}`,
        );
      }
    }
  }

  warnings.push(...checkLateralityWarnings(effectiveLandmarks, width));

  onProgress?.(0.75, "Computing bilateral MI, PMI, and Ramus height asymmetry (Co–Go, Habets-type index)…");

  const rawMeasures = evaluateMeasureSet(buildMeasureSpecs(), effectiveLandmarks, calibration);
  const measures = annotateMeasureStatuses(rawMeasures, calibrated);
  const byId = Object.fromEntries(measures.map((m) => [m.id, m]));

  const mci = {
    R: MCI_CLASSES[settings.mciRight],
    L: MCI_CLASSES[settings.mciLeft],
  };

  const summary = {
    calibrated,
    unit: calibrated ? "mm" : "px",
    lateralityConvention: "Patient Right = Image Left (x < width/2); Patient Left = Image Right (x > width/2)",
    placedLandmarks: Object.keys(effectiveLandmarks).length,
    totalLandmarks: LANDMARK_IDS.length,
    right: {
      laterality: LATERALITY.R.label,
      mentalIndex: byId.mi_right?.value ?? null,
      mentalIndexPx: byId.mi_right?.valuePx ?? null,
      pmi: byId.pmi_right?.value ?? null,
      mfToBorder: byId.mf_border_right?.value ?? null,
      ramusHeight: byId.ramus_right?.value ?? null,
      ramusHeightPx: byId.ramus_right?.valuePx ?? null,
      mciClass: mci.R.id,
      mciLabel: mci.R.label,
      below3mmRef: calibrated && byId.mi_right?.value !== null ? byId.mi_right.value < REFERENCE_THRESHOLDS.mentalIndexMm : null,
    },
    left: {
      laterality: LATERALITY.L.label,
      mentalIndex: byId.mi_left?.value ?? null,
      mentalIndexPx: byId.mi_left?.valuePx ?? null,
      pmi: byId.pmi_left?.value ?? null,
      mfToBorder: byId.mf_border_left?.value ?? null,
      ramusHeight: byId.ramus_left?.value ?? null,
      ramusHeightPx: byId.ramus_left?.valuePx ?? null,
      mciClass: mci.L.id,
      mciLabel: mci.L.label,
      below3mmRef: calibrated && byId.mi_left?.value !== null ? byId.mi_left.value < REFERENCE_THRESHOLDS.mentalIndexMm : null,
    },
    bilateral: {
      meanMentalIndex: byId.mi_mean?.value ?? null,
      meanPmi: byId.pmi_mean?.value ?? null,
      habetsSignedPct: byId.habets_asymmetry_signed?.value ?? null,
      habetsAbsPct: byId.habets_asymmetry_abs?.value ?? null,
      exceedsHabets3Pct:
        byId.habets_asymmetry_abs?.value !== null
          ? byId.habets_asymmetry_abs.value > REFERENCE_THRESHOLDS.habetsAsymmetryPct
          : null,
    },
  };

  onProgress?.(1, "Mandibular indices computed.");

  return {
    width,
    height,
    settings,
    calibration,
    manualLandmarks,
    landmarks: effectiveLandmarks,
    refinement,
    profiles,
    measures,
    mci,
    summary,
    warnings,
  };
}
