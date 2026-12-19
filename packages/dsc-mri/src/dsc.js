/**
 * Streaming 2-pass quantitative DSC-MRI brain perfusion pipeline:
 * 1. Motion-outlier-rejected baseline detection & signal-to-DeltaR2*(t) conversion.
 * 2. Eroded, noise-floor-guarded, CV-filtered, early-COM sharpness automatic AIF
 *    (or custom 3D AIF mask / direct 1D AIF curve).
 * 3. Boxerman-Schmainda-Weisskoff (2006, AJNR) one-sided WBNE reference selection
 *    and leakage correction applied strictly to rCBV (never confounding flow deconvolution).
 * 4. Delay-insensitive oSVD / cSVD (Wu et al. 2003) or causal sSVD (Ostergaard 1996)
 *    deconvolution on raw DeltaR2*(t), plus Central Volume Principle MTT and Tmax.
 *
 * Memory-bounded: never allocates a full 4D Float64 DeltaR2* copy.
 */

import { prepareBswSolver, trapz } from "./bsw.js";
import { DEFAULT_OSVD_GRID, deconvolveCurve, prepareDeconvolution } from "./svd.js";

export const HEMATOCRIT_RATIO = (1.0 - 0.45) / (1.0 - 0.25); // 0.7333333333333333
export const BRAIN_DENSITY_G_ML = 1.04;
export const SIGNAL_RATIO_FLOOR = 1e-3;
export const MIN_BOLUS_DROP_FRACTION = 0.05;
export const MOTION_OUTLIER_REL_TOL = 0.015;

export const DEFAULT_OPTIONS = Object.freeze({
  deconvolutionMethod: "oSVD",
  leakageCorrection: "bsw",
  teMs: 45,
  trSec: 2.0,
  oiThreshold: 0.065,
  svdThreshold: 0.15,
  baselineMode: "auto",
  baselineStart: 1,
  baselineEnd: 10,
  maskThresholdPct: 20,
  aifVoxelCount: 8,
  hematocritRatio: HEMATOCRIT_RATIO,
  brainDensityGMl: BRAIN_DENSITY_G_ML,
});

function percentileSorted(sorted, p) {
  const n = sorted.length;
  if (n === 0) return 0.0;
  if (n === 1) return sorted[0];
  const idx = (p / 100.0) * (n - 1);
  const lo = Math.floor(idx);
  const hi = Math.min(n - 1, Math.ceil(idx));
  const frac = idx - lo;
  return sorted[lo] * (1.0 - frac) + sorted[hi] * frac;
}

function medianOf(values) {
  if (values.length === 0) return 0.0;
  const copy = Float64Array.from(values).sort();
  return percentileSorted(copy, 50);
}

function iqrSummary(values) {
  if (values.length === 0) {
    return { count: 0, median: 0.0, mean: 0.0, q25: 0.0, q75: 0.0 };
  }
  const copy = Float64Array.from(values).sort();
  let sum = 0.0;
  for (let i = 0; i < copy.length; i++) sum += copy[i];
  return {
    count: copy.length,
    median: percentileSorted(copy, 50),
    mean: sum / copy.length,
    q25: percentileSorted(copy, 25),
    q75: percentileSorted(copy, 75),
  };
}

/**
 * 2D 4-connected in-plane binary erosion repeated `steps` times.
 */
function erode2dMask(mask, nx, ny, nz, steps) {
  let cur = Uint8Array.from(mask);
  const nxy = nx * ny;
  for (let step = 0; step < steps; step++) {
    const nxt = new Uint8Array(cur.length);
    if (nx < 3 || ny < 3) return cur;
    for (let z = 0; z < nz; z++) {
      const zOff = z * nxy;
      for (let y = 1; y < ny - 1; y++) {
        const yOff = zOff + y * nx;
        for (let x = 1; x < nx - 1; x++) {
          const i = yOff + x;
          if (
            cur[i] &&
            cur[i - 1] &&
            cur[i + 1] &&
            cur[i - nx] &&
            cur[i + nx]
          ) {
            nxt[i] = 1;
          }
        }
      }
    }
    cur = nxt;
  }
  return cur;
}

function countNonZero(arr) {
  let c = 0;
  for (let i = 0; i < arr.length; i++) {
    if (arr[i]) c += 1;
  }
  return c;
}

/**
 * Validate inputs and run the full quantitative DSC-MRI analysis.
 *
 * @param {Float32Array|Float64Array|Int16Array|Uint16Array|ArrayLike<number>} signal
 *   4D volume laid out as `signal[t * nVox + v]` (standard NIfTI t-major order:
 *   v = x + nx * (y + ny * z)).
 * @param {[number, number, number, number]} dims `[nx, ny, nz, nt]`
 * @param {object} [userOptions]
 */
export function analyzeDscVolume(signal, dims, userOptions = {}) {
  if (!Array.isArray(dims) || dims.length !== 4) {
    throw new Error("DSC-MRI requires a 4D volume with dims [nx, ny, nz, nt].");
  }
  const [nx, ny, nz, nt] = dims.map((d) => Number(d));
  if (
    !Number.isInteger(nx) ||
    !Number.isInteger(ny) ||
    !Number.isInteger(nz) ||
    !Number.isInteger(nt) ||
    nx < 1 ||
    ny < 1 ||
    nz < 1 ||
    nt < 12
  ) {
    throw new Error(`Invalid 4D DSC dimensions [${dims.join(", ")}] (requires nt >= 12).`);
  }

  const nVox = nx * ny * nz;
  if (!signal || signal.length < nVox * nt) {
    throw new Error(
      `Signal buffer length ${signal?.length ?? 0} is smaller than nx*ny*nz*nt = ${nVox * nt}.`,
    );
  }

  const opts = { ...DEFAULT_OPTIONS, ...userOptions };
  const teMs = Number(opts.teMs);
  const trSec = Number(opts.trSec);
  if (!(teMs > 0) || !Number.isFinite(teMs)) {
    throw new Error(`Echo time teMs must be finite and positive (got ${opts.teMs}).`);
  }
  if (!(trSec > 0) || !Number.isFinite(trSec)) {
    throw new Error(`Repetition time trSec must be finite and positive (got ${opts.trSec}).`);
  }
  const teSec = teMs / 1000.0;
  const invTeSec = 1.0 / teSec;

  const method = opts.deconvolutionMethod;
  if (method !== "oSVD" && method !== "cSVD" && method !== "sSVD") {
    throw new Error(`Invalid deconvolutionMethod "${method}". Expected "oSVD", "cSVD", or "sSVD".`);
  }
  const leakageCorrection = opts.leakageCorrection;
  if (leakageCorrection !== "bsw" && leakageCorrection !== "none") {
    throw new Error(`Invalid leakageCorrection "${leakageCorrection}". Expected "bsw" or "none".`);
  }

  const oiThreshold = Number(opts.oiThreshold);
  const svdThreshold = Number(opts.svdThreshold);
  if (method === "oSVD" && (!(oiThreshold > 0 && oiThreshold < 1) || !Number.isFinite(oiThreshold))) {
    throw new Error(`oiThreshold must lie in (0, 1) (got ${opts.oiThreshold}).`);
  }
  if ((method === "cSVD" || method === "sSVD") && (!(svdThreshold > 0 && svdThreshold < 1) || !Number.isFinite(svdThreshold))) {
    throw new Error(`svdThreshold must lie in (0, 1) (got ${opts.svdThreshold}).`);
  }

  const maskThresholdPct = Number(opts.maskThresholdPct);
  if (!(maskThresholdPct >= 0 && maskThresholdPct < 100) || !Number.isFinite(maskThresholdPct)) {
    throw new Error(`maskThresholdPct must lie in [0, 100) (got ${opts.maskThresholdPct}).`);
  }

  const aifVoxelCountRaw = Number(opts.aifVoxelCount);
  if (!Number.isFinite(aifVoxelCountRaw) || aifVoxelCountRaw < 1) {
    throw new Error(`aifVoxelCount must be a finite number >= 1 (got ${opts.aifVoxelCount}).`);
  }
  const aifVoxelCount = Math.max(1, Math.round(aifVoxelCountRaw));
  const externalMask = opts.mask ?? null;
  const externalAifMask = opts.aifMask ?? null;
  const externalAifCurve = opts.aifCurve ?? null;
  const onProgress = typeof opts.onProgress === "function" ? opts.onProgress : null;

  if (externalMask && externalMask.length !== nVox) {
    throw new Error(`External brain mask length ${externalMask.length} does not match ${nVox}.`);
  }
  if (externalAifMask && externalAifMask.length !== nVox) {
    throw new Error(`External AIF mask length ${externalAifMask.length} does not match ${nVox}.`);
  }
  if (externalAifCurve && externalAifCurve.length !== nt) {
    throw new Error(`External AIF curve length ${externalAifCurve.length} does not match nt = ${nt}.`);
  }

  // --- Pass 1a: Finite-voxel audit & preliminary brain mask ---
  const finiteVox = new Uint8Array(nVox);
  let nonFiniteVoxelCount = 0;
  const initEnd = Math.min(10, nt);
  const initStart = nt > 5 ? 1 : 0;
  const initLen = initEnd - initStart;
  const sInit = new Float64Array(nVox);
  const initScratch = new Float64Array(initLen);

  for (let v = 0; v < nVox; v++) {
    let ok = true;
    for (let t = 0; t < nt; t++) {
      if (!Number.isFinite(signal[t * nVox + v])) {
        ok = false;
        break;
      }
    }
    if (!ok) {
      nonFiniteVoxelCount += 1;
      continue;
    }
    finiteVox[v] = 1;
    for (let k = 0; k < initLen; k++) {
      initScratch[k] = signal[(initStart + k) * nVox + v];
    }
    initScratch.sort();
    sInit[v] = percentileSorted(initScratch, 50);
  }

  const prelimMask = new Uint8Array(nVox);
  if (externalMask) {
    for (let v = 0; v < nVox; v++) {
      if (finiteVox[v] && externalMask[v] !== 0 && sInit[v] > 0.0) {
        prelimMask[v] = 1;
      }
    }
  } else {
    const posInit = [];
    for (let v = 0; v < nVox; v++) {
      if (finiteVox[v] && sInit[v] > 0.0) posInit.push(sInit[v]);
    }
    if (posInit.length === 0) {
      throw new Error("Input 4D DSC volume contains no positive finite voxels.");
    }
    const sortedPos = Float64Array.from(posInit).sort();
    const thresh0 = (maskThresholdPct / 100.0) * percentileSorted(sortedPos, 95);
    for (let v = 0; v < nVox; v++) {
      if (finiteVox[v] && sInit[v] > thresh0 && sInit[v] > 0.0) {
        prelimMask[v] = 1;
      }
    }
  }

  const prelimCount = countNonZero(prelimMask);
  if (prelimCount === 0) {
    throw new Error("Brain mask is empty; adjust mask threshold or supply a valid 3D mask.");
  }

  // Whole-brain mean signal curve over prelimMask for bolus detection.
  const wbSig = new Float64Array(nt);
  for (let t = 0; t < nt; t++) {
    const tOff = t * nVox;
    let sum = 0.0;
    for (let v = 0; v < nVox; v++) {
      if (prelimMask[v]) sum += signal[tOff + v];
    }
    wbSig[t] = sum / prelimCount;
  }

  // --- Baseline window selection + motion-outlier frame rejection ---
  let baselineStart;
  let baselineEnd;
  let cleanBaselineFrames;
  let rejectedBaselineFrames = [];
  let baselineOutlierFallbackUsed = false;
  let bolusMinIdx = 4;
  let bolusDropPct = 0.0;

  if (opts.baselineMode === "manual") {
    baselineStart = Math.round(Number(opts.baselineStart));
    baselineEnd = Math.round(Number(opts.baselineEnd));
    if (
      !Number.isInteger(baselineStart) ||
      !Number.isInteger(baselineEnd) ||
      baselineStart < 0 ||
      baselineEnd <= baselineStart ||
      baselineEnd >= nt - 3
    ) {
      throw new Error(
        `Invalid manual baseline range [${opts.baselineStart}, ${opts.baselineEnd}] for nt = ${nt}.`,
      );
    }
    cleanBaselineFrames = [];
    for (let t = baselineStart; t <= baselineEnd; t++) cleanBaselineFrames.push(t);
    // Still compute observed bolus drop for diagnostics
    const preMean =
      cleanBaselineFrames.reduce((acc, idx) => acc + wbSig[idx], 0) /
      cleanBaselineFrames.length;
    let minVal = Number.POSITIVE_INFINITY;
    bolusMinIdx = baselineEnd + 1;
    for (let t = baselineEnd + 1; t < nt; t++) {
      if (wbSig[t] < minVal) {
        minVal = wbSig[t];
        bolusMinIdx = t;
      }
    }
    bolusDropPct = preMean > 0 ? (100.0 * (preMean - minVal)) / preMean : 0.0;
  } else {
    // Auto baseline detection: bolus peak must precede the final 2 frames so recovery is observable
    const searchStart = Math.min(4, nt - 3);
    const searchEnd = Math.max(searchStart + 1, nt - 2);
    let minVal = Number.POSITIVE_INFINITY;
    bolusMinIdx = searchStart;
    for (let t = searchStart; t < searchEnd; t++) {
      if (wbSig[t] < minVal) {
        minVal = wbSig[t];
        bolusMinIdx = t;
      }
    }
    const earlyStart = bolusMinIdx > 5 ? 1 : 0;
    const earlyEnd = Math.max(earlyStart + 1, Math.min(6, bolusMinIdx - 1));
    const earlySlice = wbSig.subarray(earlyStart, earlyEnd);
    const preMed = medianOf(earlySlice);
    bolusDropPct = preMed > 0 ? (100.0 * (preMed - minVal)) / preMed : 0.0;

    if (!(preMed > 0) || bolusDropPct < MIN_BOLUS_DROP_FRACTION * 100.0) {
      throw new Error(
        `No contrast bolus passage detected (whole-brain peak signal drop ${bolusDropPct.toFixed(1)}% < ${MIN_BOLUS_DROP_FRACTION * 100}%).`,
      );
    }

    let postMinMax = minVal;
    for (let t = bolusMinIdx + 1; t < nt; t++) {
      if (wbSig[t] > postMinMax) postMinMax = wbSig[t];
    }
    const dropMag = preMed - minVal;
    const recoveryFraction = dropMag > 0 ? (postMinMax - minVal) / dropMag : 0.0;
    if (recoveryFraction < 0.25) {
      throw new Error(
        `No contrast bolus passage detected (signal does not recover after minimum; recovery ${(recoveryFraction * 100).toFixed(1)}% < 25%).`,
      );
    }

    // Walk backward from bolus minimum to last frame within 2% of pre-bolus median,
    // then leave a 2-frame safety margin before bolus arrival.
    let onset = bolusMinIdx;
    for (let t = bolusMinIdx; t >= earlyStart; t--) {
      if (wbSig[t] >= 0.98 * preMed) {
        onset = t;
        break;
      }
    }
    baselineStart = earlyStart;
    baselineEnd = Math.max(
      baselineStart + 2,
      Math.min(onset - 2, bolusMinIdx - 3),
    );
    if (baselineEnd >= bolusMinIdx - 1) {
      baselineEnd = Math.max(baselineStart + 1, bolusMinIdx - 2);
    }

    const candFrames = [];
    for (let t = baselineStart; t <= baselineEnd; t++) candFrames.push(t);
    cleanBaselineFrames = candFrames.filter(
      (t) => Math.abs(wbSig[t] - preMed) / preMed <= MOTION_OUTLIER_REL_TOL,
    );
    const minClean = Math.min(2, candFrames.length);
    if (cleanBaselineFrames.length < minClean) {
      baselineOutlierFallbackUsed = true;
      cleanBaselineFrames = [...candFrames]
        .sort((a, b) => Math.abs(wbSig[a] - preMed) - Math.abs(wbSig[b] - preMed))
        .slice(0, minClean)
        .sort((a, b) => a - b);
    }
    const cleanSet = new Set(cleanBaselineFrames);
    rejectedBaselineFrames = candFrames.filter((t) => !cleanSet.has(t));
  }

  const nBase = cleanBaselineFrames.length;
  const nTail = Math.max(3, Math.min(10, Math.floor(nt / 4)));
  const tailStart = nt - nTail;
  const bolusStart = Math.min(nt - 2, baselineEnd + 1);

  if (onProgress) onProgress(0.15, "Computing baseline and brain mask");

  // --- Pass 1b: Final S0, brain mask, air noise floor, WBNE reference & AIF stats ---
  const s0Map = new Float32Array(nVox);
  const s0F64 = new Float64Array(nVox);
  const baseSigSd = new Float64Array(nVox);
  const tailSigMean = new Float64Array(nVox);

  for (let v = 0; v < nVox; v++) {
    if (!finiteVox[v]) continue;
    let sumB = 0.0;
    for (let k = 0; k < nBase; k++) {
      sumB += signal[cleanBaselineFrames[k] * nVox + v];
    }
    const meanB = sumB / nBase;
    s0F64[v] = meanB;
    s0Map[v] = meanB;

    if (nBase > 1) {
      let varSum = 0.0;
      for (let k = 0; k < nBase; k++) {
        const d = signal[cleanBaselineFrames[k] * nVox + v] - meanB;
        varSum += d * d;
      }
      baseSigSd[v] = Math.sqrt(varSum / (nBase - 1));
    }

    let sumTail = 0.0;
    for (let t = tailStart; t < nt; t++) {
      sumTail += signal[t * nVox + v];
    }
    tailSigMean[v] = sumTail / nTail;
  }

  const brainMask = new Uint8Array(nVox);
  if (externalMask) {
    for (let v = 0; v < nVox; v++) {
      if (finiteVox[v] && externalMask[v] !== 0 && s0F64[v] > 0.0) {
        brainMask[v] = 1;
      }
    }
  } else {
    const posS0 = [];
    for (let v = 0; v < nVox; v++) {
      if (finiteVox[v] && s0F64[v] > 0.0) posS0.push(s0F64[v]);
    }
    if (posS0.length === 0) {
      throw new Error("No positive baseline S0 voxels found.");
    }
    const sortedPosS0 = Float64Array.from(posS0).sort();
    const s0Thresh = (maskThresholdPct / 100.0) * percentileSorted(sortedPosS0, 95);
    for (let v = 0; v < nVox; v++) {
      if (finiteVox[v] && s0F64[v] > s0Thresh && s0F64[v] > 0.0) {
        brainMask[v] = 1;
      }
    }
  }

  const brainVoxelIndices = [];
  const airValues = [];
  for (let v = 0; v < nVox; v++) {
    if (brainMask[v]) {
      brainVoxelIndices.push(v);
    } else if (finiteVox[v]) {
      airValues.push(s0F64[v]);
    }
  }
  const nBrain = brainVoxelIndices.length;
  if (nBrain === 0) {
    throw new Error("Brain mask contains zero valid voxels.");
  }

  let airMedian = 0.0;
  let airP95 = 0.0;
  if (airValues.length >= 20) {
    const sortedAir = Float64Array.from(airValues).sort();
    airMedian = percentileSorted(sortedAir, 50);
    airP95 = percentileSorted(sortedAir, 95);
  }

  // Boxerman (2006, AJNR) one-sided WBNE reference selection:
  // include brain voxels whose post-bolus mean signal does not overshoot baseline by > 1 SD.
  const wbneMask = new Uint8Array(nVox);
  let wbneCount = 0;
  let wbneFallbackUsed = false;
  for (let i = 0; i < nBrain; i++) {
    const v = brainVoxelIndices[i];
    if (tailSigMean[v] - s0F64[v] <= 1.0 * baseSigSd[v]) {
      wbneMask[v] = 1;
      wbneCount += 1;
    }
  }
  const minWbne = Math.min(nBrain, Math.max(20, Math.ceil(0.05 * nBrain)));
  if (wbneCount < minWbne) {
    wbneFallbackUsed = true;
    wbneMask.fill(0);
    const ranked = brainVoxelIndices
      .map((v) => ({ v, overshoot: (tailSigMean[v] - s0F64[v]) / Math.max(baseSigSd[v], 1e-6) }))
      .sort((a, b) => a.overshoot - b.overshoot || a.v - b.v);
    const take = Math.max(minWbne, Math.floor(0.5 * nBrain));
    wbneCount = Math.min(take, nBrain);
    for (let i = 0; i < wbneCount; i++) {
      wbneMask[ranked[i].v] = 1;
    }
  }

  // Accumulate whole-brain mean DeltaR2*(t) and WBNE reference mean DeltaR2*(t) in one streaming pass.
  const wbDr2 = new Float64Array(nt);
  const wbneCurve = new Float64Array(nt);
  for (let i = 0; i < nBrain; i++) {
    const v = brainVoxelIndices[i];
    const invS0 = 1.0 / s0F64[v];
    const isWbne = wbneMask[v] === 1;
    for (let t = 0; t < nt; t++) {
      const ratio = Math.max(signal[t * nVox + v] * invS0, SIGNAL_RATIO_FLOOR);
      const val = -Math.log(ratio) * invTeSec;
      wbDr2[t] += val;
      if (isWbne) wbneCurve[t] += val;
    }
  }
  for (let t = 0; t < nt; t++) {
    wbDr2[t] /= nBrain;
    wbneCurve[t] /= wbneCount;
  }

  let wbPeakIdx = bolusStart;
  let wbPeakVal = -Number.POSITIVE_INFINITY;
  for (let t = bolusStart; t < nt; t++) {
    if (wbDr2[t] > wbPeakVal) {
      wbPeakVal = wbDr2[t];
      wbPeakIdx = t;
    }
  }

  if (onProgress) onProgress(0.3, "Extracting arterial input function (AIF)");

  // --- Stage 2: Arterial Input Function (custom curve, custom 3D mask, or automatic) ---
  const aifMaskOut = new Uint8Array(nVox);
  const aifCurve = new Float64Array(nt);
  const aifCoords = [];
  let aifSource = "auto";
  let aifFallbackUsed = false;
  let aifMaskOutsideBrainCount = 0;
  let aifMaskBelowNoiseFloorCount = 0;
  const airFloor = Math.max(5.0 * airMedian, 2.0 * airP95);
  const peakFloor = -Math.log(0.65) * invTeSec; // dimensionless >= 35% signal drop

  if (externalAifCurve) {
    aifSource = "curve";
    for (let t = 0; t < nt; t++) {
      const val = Number(externalAifCurve[t]);
      if (!Number.isFinite(val)) {
        throw new Error(`External AIF curve contains non-finite value at frame ${t}.`);
      }
      aifCurve[t] = val;
    }
  } else if (externalAifMask) {
    aifSource = "mask";
    let nAif = 0;
    for (let v = 0; v < nVox; v++) {
      if (externalAifMask[v] !== 0 && finiteVox[v] && s0F64[v] > 0.0) {
        aifMaskOut[v] = 1;
        nAif += 1;
        if (!brainMask[v]) aifMaskOutsideBrainCount += 1;
        const z = Math.floor(v / (nx * ny));
        const rem = v - z * nx * ny;
        const y = Math.floor(rem / nx);
        const x = rem - y * nx;
        aifCoords.push([x, y, z]);
        const s0v = s0F64[v];
        const invS0 = 1.0 / s0v;
        let sMin = Number.POSITIVE_INFINITY;
        for (let t = 0; t < nt; t++) {
          const sv = signal[t * nVox + v];
          if (sv < sMin) sMin = sv;
          const ratio = Math.max(sv * invS0, SIGNAL_RATIO_FLOOR);
          aifCurve[t] += -Math.log(ratio) * invTeSec;
        }
        if (sMin < Math.max(0.08 * s0v, airFloor)) {
          aifMaskBelowNoiseFloorCount += 1;
        }
      }
    }
    if (nAif === 0) {
      throw new Error("Uploaded AIF mask contains zero valid positive-S0 voxels.");
    }
    for (let t = 0; t < nt; t++) aifCurve[t] /= nAif;
  } else {
    // Automatic eroded, noise-floor-guarded, CV-filtered, early-COM sharpness AIF selection
    let interiorMask = erode2dMask(brainMask, nx, ny, nz, 2);
    if (countNonZero(interiorMask) < Math.max(30, aifVoxelCount * 3)) {
      interiorMask = erode2dMask(brainMask, nx, ny, nz, 1);
    }
    if (countNonZero(interiorMask) < Math.max(12, aifVoxelCount)) {
      interiorMask = brainMask;
    }

    const interiorIndices = [];
    const interiorCvs = [];
    for (let v = 0; v < nVox; v++) {
      if (interiorMask[v]) {
        interiorIndices.push(v);
        interiorCvs.push(baseSigSd[v] / s0F64[v]);
      }
    }
    const medCv = medianOf(interiorCvs);
    const cvCap = Math.min(0.08, Math.max(0.02, 1.5 * medCv));
    const fpEnd = Math.min(nt, wbPeakIdx + 6);
    const comEnd = Math.min(nt, wbPeakIdx + 4);
    const dr2Scratch = new Float64Array(nt);

    const strictCandidates = [];
    const relaxedCandidates = [];

    for (let idx = 0; idx < interiorIndices.length; idx++) {
      const v = interiorIndices[idx];
      const s0v = s0F64[v];
      const invS0 = 1.0 / s0v;
      const cv = interiorCvs[idx];
      let sMin = Number.POSITIVE_INFINITY;
      for (let t = 0; t < nt; t++) {
        const sv = signal[t * nVox + v];
        if (sv < sMin) sMin = sv;
        const ratio = Math.max(sv * invS0, SIGNAL_RATIO_FLOOR);
        dr2Scratch[t] = -Math.log(ratio) * invTeSec;
      }

      let peak = -Number.POSITIVE_INFINITY;
      let ttpIdx = bolusStart;
      for (let t = bolusStart; t < nt; t++) {
        if (dr2Scratch[t] > peak) {
          peak = dr2Scratch[t];
          ttpIdx = t;
        }
      }
      if (!(peak > 0.0)) continue;

      let tailSum = 0.0;
      for (let t = tailStart; t < nt; t++) tailSum += dr2Scratch[t];
      const tailMean = tailSum / nTail;

      let d2Sum = 0.0;
      for (let t = 2; t < nt; t++) {
        d2Sum += Math.abs(dr2Scratch[t] - 2.0 * dr2Scratch[t - 1] + dr2Scratch[t - 2]);
      }
      const rough = d2Sum / (nt * peak);

      // First-pass positive AUC
      let fpAuc = 0.0;
      for (let t = bolusStart; t < fpEnd; t++) {
        const val = dr2Scratch[t] > 0.0 ? dr2Scratch[t] : 0.0;
        const w = t === bolusStart || t === fpEnd - 1 ? 0.5 : 1.0;
        fpAuc += w * val;
      }
      fpAuc *= trSec;

      // First-pass center-of-mass (first moment)
      let comNum = 0.0;
      let comDen = 0.0;
      for (let t = bolusStart; t < comEnd; t++) {
        const val = dr2Scratch[t] > 0.0 ? dr2Scratch[t] : 0.0;
        comNum += val * (t * trSec);
        comDen += val;
      }
      const comSec = comDen > 0.0 ? comNum / comDen : Number.POSITIVE_INFINITY;

      const minFloor = Math.max(0.08 * s0v, airFloor);
      const passesNoise = sMin >= minFloor;
      const passesCv = cv <= cvCap;

      if (
        passesNoise &&
        passesCv &&
        peak >= peakFloor &&
        ttpIdx < wbPeakIdx &&
        tailMean < 0.25 * peak &&
        tailMean > -0.1 * peak
      ) {
        strictCandidates.push({ v, peak, ttpIdx, tailMean, rough, fpAuc, comSec });
      } else if (
        passesNoise &&
        ttpIdx <= wbPeakIdx &&
        tailMean < 0.45 * peak &&
        tailMean > -0.25 * peak
      ) {
        relaxedCandidates.push({ v, peak, ttpIdx, tailMean, rough, fpAuc, comSec });
      }
    }

    let pool = strictCandidates;
    if (pool.length < Math.max(aifVoxelCount, 20)) {
      aifFallbackUsed = true;
      pool = [...strictCandidates, ...relaxedCandidates];
    }
    if (pool.length < aifVoxelCount) {
      // Deterministic fallback for small/low-dose volumes, still strictly enforcing the noise-floor guard!
      aifFallbackUsed = true;
      const seen = new Set(pool.map((c) => c.v));
      for (let idx = 0; idx < interiorIndices.length; idx++) {
        const v = interiorIndices[idx];
        if (seen.has(v)) continue;
        const s0v = s0F64[v];
        const invS0 = 1.0 / s0v;
        const minFloor = Math.max(0.08 * s0v, airFloor);
        let sMin = Number.POSITIVE_INFINITY;
        let peak = -Number.POSITIVE_INFINITY;
        let ttpIdx = bolusStart;
        let fpAuc = 0.0;
        for (let t = 0; t < nt; t++) {
          const sv = signal[t * nVox + v];
          if (sv < sMin) sMin = sv;
          const val = -Math.log(Math.max(sv * invS0, SIGNAL_RATIO_FLOOR)) * invTeSec;
          dr2Scratch[t] = val;
          if (t >= bolusStart && val > peak) {
            peak = val;
            ttpIdx = t;
          }
        }
        if (sMin < minFloor || !(peak > 0.0) || trapz(dr2Scratch, trSec) <= 0.0) continue;
        let tailSum = 0.0;
        for (let t = tailStart; t < nt; t++) tailSum += dr2Scratch[t];
        const tailMean = tailSum / nTail;
        if (tailMean <= -0.25 * peak) continue;
        for (let t = bolusStart; t < fpEnd; t++) {
          const val = dr2Scratch[t] > 0.0 ? dr2Scratch[t] : 0.0;
          fpAuc += (t === bolusStart || t === fpEnd - 1 ? 0.5 : 1.0) * val;
        }
        fpAuc *= trSec;
        pool.push({ v, peak, ttpIdx, tailMean: 0.0, rough: 0.0, fpAuc, comSec: ttpIdx * trSec });
      }
    }

    if (pool.length === 0) {
      throw new Error(
        "Automatic AIF failed: no interior brain voxels passed the noise-floor guard (upload a 3D AIF mask or verify signal quality).",
      );
    }

    // Mouridsen/Peruzzo cascade: earliest 40% first-moment COM, bottom 75% roughness
    if (pool.length > Math.max(32, aifVoxelCount * 4)) {
      const comSorted = Float64Array.from(pool.map((c) => c.comSec)).sort();
      const comCut = percentileSorted(comSorted, 40);
      const narrowed = pool.filter((c) => c.comSec <= comCut);
      if (narrowed.length >= aifVoxelCount) pool = narrowed;
    }
    if (pool.length > Math.max(24, aifVoxelCount * 3)) {
      const roughSorted = Float64Array.from(pool.map((c) => c.rough)).sort();
      const roughCut = percentileSorted(roughSorted, 75);
      const narrowed = pool.filter((c) => c.rough <= roughCut);
      if (narrowed.length >= aifVoxelCount) pool = narrowed;
    }

    // Rank by sharpness-weighted peak: peak^2 / max(fpAuc, trSec * peak)
    // Deterministic tie-break by ascending voxel index.
    pool.sort((a, b) => {
      const sa = (a.peak * a.peak) / Math.max(a.fpAuc, trSec * a.peak);
      const sb = (b.peak * b.peak) / Math.max(b.fpAuc, trSec * b.peak);
      return sb !== sa ? sb - sa : a.v - b.v;
    });

    const chosen = pool.slice(0, Math.min(aifVoxelCount, pool.length));
    for (let k = 0; k < chosen.length; k++) {
      const v = chosen[k].v;
      aifMaskOut[v] = 1;
      const z = Math.floor(v / (nx * ny));
      const rem = v - z * nx * ny;
      const y = Math.floor(rem / nx);
      const x = rem - y * nx;
      aifCoords.push([x, y, z]);
      const invS0 = 1.0 / s0F64[v];
      for (let t = 0; t < nt; t++) {
        const ratio = Math.max(signal[t * nVox + v] * invS0, SIGNAL_RATIO_FLOOR);
        aifCurve[t] += -Math.log(ratio) * invTeSec;
      }
    }
    for (let t = 0; t < nt; t++) aifCurve[t] /= chosen.length;
  }

  const timeSec = new Float64Array(nt);
  for (let t = 0; t < nt; t++) timeSec[t] = t * trSec;

  const aifAuc = trapz(aifCurve, trSec);
  if (!(aifAuc > 0.0) || !Number.isFinite(aifAuc)) {
    throw new Error("Arterial input function has non-positive area under curve.");
  }

  let aifPeak = -Number.POSITIVE_INFINITY;
  let aifPeakIdx = 0;
  for (let t = 0; t < nt; t++) {
    if (aifCurve[t] > aifPeak) {
      aifPeak = aifCurve[t];
      aifPeakIdx = t;
    }
  }
  let aifTailSum = 0.0;
  for (let t = tailStart; t < nt; t++) aifTailSum += aifCurve[t];
  const aifTail = aifTailSum / nTail;
  let aifBaseMean = 0.0;
  for (let k = 0; k < nBase; k++) aifBaseMean += aifCurve[cleanBaselineFrames[k]];
  aifBaseMean /= nBase;
  let aifBaseVar = 0.0;
  for (let k = 0; k < nBase; k++) {
    const d = aifCurve[cleanBaselineFrames[k]] - aifBaseMean;
    aifBaseVar += d * d;
  }
  const aifBaseSd = nBase > 1 ? Math.sqrt(aifBaseVar / (nBase - 1)) : 0.0;

  // --- Stage 3 & 4 setup: BSW solver (rCBV only) and SVD deconvolution (raw DeltaR2*) ---
  const bswSolver = prepareBswSolver(wbneCurve, trSec);
  const bswActive = leakageCorrection === "bsw" && bswSolver.ok;
  const bswSkipped = leakageCorrection === "bsw" && !bswSolver.ok;

  if (onProgress) onProgress(0.45, `Preparing ${method} deconvolution`);

  const preparedSvd = prepareDeconvolution(aifCurve, trSec, {
    method,
    svdThreshold,
    oiThreshold,
    osvdGrid: opts.osvdGrid ?? DEFAULT_OSVD_GRID,
  });

  // --- Pass 2: Streaming per-voxel BSW (rCBV) + SVD deconvolution (raw DeltaR2*) ---
  const rcbvMap = new Float32Array(nVox);
  const rcbvUncorrMap = new Float32Array(nVox);
  const rcbvNormMap = new Float32Array(nVox);
  const rcbfMap = new Float32Array(nVox);
  const mttMap = new Float32Array(nVox);
  const tmaxMap = new Float32Array(nVox);
  const signedDelayMap = new Float32Array(nVox);
  const ttpMap = new Float32Array(nVox);
  const k2Map = leakageCorrection === "bsw" ? new Float32Array(nVox) : null;
  const k1Map = leakageCorrection === "bsw" ? new Float32Array(nVox) : null;
  const svdThresholdMap = new Float32Array(nVox);
  const validMask = new Uint8Array(nVox);

  const scaleCbv = (100.0 * Number(opts.hematocritRatio)) / Number(opts.brainDensityGMl);
  const scaleCbf = 60.0 * scaleCbv;
  const scanDurationSec = (nt - 1) * trSec;
  const maxValidDelaySec = Math.min(30.0, 0.5 * scanDurationSec);
  const minValidDelaySec = -2.0 * trSec;

  const dr2Buf = new Float64Array(nt);
  const residueBuf = new Float64Array(preparedSvd.L);
  const coeffsBuf = preparedSvd.maxActive ? new Float64Array(preparedSvd.maxActive) : null;

  let clippedVoxelCount = 0;
  let negativeDelayCount = 0;
  let outOfWindowDelayCount = 0;
  const wbnePosRcbv = [];
  const allPosRcbv = [];
  const t1OvershootUncorrSigned = [];
  const t1OvershootCorrSigned = [];
  const t1OvershootK2 = [];

  const progressStep = Math.max(1, Math.floor(nBrain / 20));

  for (let i = 0; i < nBrain; i++) {
    if (onProgress && i > 0 && i % progressStep === 0) {
      onProgress(0.45 + 0.5 * (i / nBrain), `Deconvolving brain voxels (${i}/${nBrain})`);
    }
    const v = brainVoxelIndices[i];
    const s0v = s0F64[v];
    const invS0 = 1.0 / s0v;
    let clipped = false;
    let ttpIdx = bolusStart;
    let peakVal = -Number.POSITIVE_INFINITY;

    for (let t = 0; t < nt; t++) {
      const rawRatio = signal[t * nVox + v] * invS0;
      const ratio = rawRatio < SIGNAL_RATIO_FLOOR ? ((clipped = true), SIGNAL_RATIO_FLOOR) : rawRatio;
      const val = -Math.log(ratio) * invTeSec;
      dr2Buf[t] = val;
      if (t >= bolusStart && val > peakVal) {
        peakVal = val;
        ttpIdx = t;
      }
    }
    if (clipped) clippedVoxelCount += 1;

    const rawArea = trapz(dr2Buf, trSec);
    const rcbvUncorrSigned = (scaleCbv * rawArea) / aifAuc;
    const rcbvUncorr = rcbvUncorrSigned > 0.0 ? rcbvUncorrSigned : 0.0;
    rcbvUncorrMap[v] = rcbvUncorr;

    let k1 = 0.0;
    let k2 = 0.0;
    let rcbvSigned = rcbvUncorrSigned;
    if (bswActive) {
      const fit = bswSolver.solve(dr2Buf);
      k1 = fit.k1;
      k2 = fit.k2;
      k1Map[v] = k1;
      k2Map[v] = k2;
      // Boxerman (2006) Eq. (6): int (dR2* + K2 * I_ref) dt = int dR2* dt + K2 * int I_ref dt
      const corrArea = rawArea + k2 * bswSolver.refIntegralArea;
      rcbvSigned = (scaleCbv * corrArea) / aifAuc;
    }

    const rcbv = rcbvSigned > 0.0 ? rcbvSigned : 0.0;
    rcbvMap[v] = rcbv;
    ttpMap[v] = ttpIdx * trSec;

    if (rcbv > 0.0) {
      allPosRcbv.push(rcbv);
      if (wbneMask[v]) wbnePosRcbv.push(rcbv);
    }

    // Non-circular T1-overshoot diagnostic: voxels whose raw post-bolus signal overshoots baseline by > 2 SD
    if (tailSigMean[v] - s0v > 2.0 * Math.max(baseSigSd[v], 1.0)) {
      t1OvershootUncorrSigned.push(rcbvUncorrSigned);
      t1OvershootCorrSigned.push(rcbvSigned);
      if (bswActive) t1OvershootK2.push(k2);
    }

    // SVD deconvolution strictly on raw DeltaR2*(t) (avoids BSW transit-time confounding!)
    const dec = deconvolveCurve(preparedSvd, dr2Buf, residueBuf, coeffsBuf);
    const rcbf = scaleCbf * dec.cbfRaw;
    rcbfMap[v] = rcbf;
    signedDelayMap[v] = dec.signedDelaySec;
    tmaxMap[v] = dec.tmaxSec;
    svdThresholdMap[v] = dec.thresholdUsed;

    if (dec.cbfRaw > 0.0 && dec.signedDelaySec < 0.0) {
      negativeDelayCount += 1;
    }
    const delayInWindow =
      dec.signedDelaySec >= minValidDelaySec && dec.signedDelaySec <= maxValidDelaySec;
    if (dec.cbfRaw > 0.0 && !delayInWindow) {
      outOfWindowDelayCount += 1;
    }

    if (
      rcbv > 0.0 &&
      rcbf > 0.0 &&
      Number.isFinite(rcbv) &&
      Number.isFinite(rcbf) &&
      delayInWindow
    ) {
      const mtt = (rcbv / rcbf) * 60.0;
      if (Number.isFinite(mtt) && mtt > 0.0) {
        mttMap[v] = mtt;
        validMask[v] = 1;
      }
    }
  }

  // Slab-normalized rCBV relative to positive WBNE reference median (with fallback to all positive brain voxels)
  let wbneMedianRcbv = 0.0;
  let rcbvNormSource = "wbne_median";
  if (wbnePosRcbv.length > 0) {
    wbneMedianRcbv = medianOf(wbnePosRcbv);
  } else if (allPosRcbv.length > 0) {
    wbneMedianRcbv = medianOf(allPosRcbv);
    rcbvNormSource = "brain_median_fallback";
  }
  if (wbneMedianRcbv > 0.0) {
    const invRef = 1.0 / wbneMedianRcbv;
    for (let i = 0; i < nBrain; i++) {
      const v = brainVoxelIndices[i];
      rcbvNormMap[v] = rcbvMap[v] * invRef;
    }
  }

  // --- Collect quantitative summaries across validMask ---
  const validRcbv = [];
  const validRcbvUncorr = [];
  const validRcbvNorm = [];
  const validRcbf = [];
  const validMtt = [];
  const validTmax = [];
  const validTtp = [];
  const validK2 = [];
  const validThr = [];

  for (let i = 0; i < nBrain; i++) {
    const v = brainVoxelIndices[i];
    if (!validMask[v]) continue;
    validRcbv.push(rcbvMap[v]);
    validRcbvUncorr.push(rcbvUncorrMap[v]);
    validRcbvNorm.push(rcbvNormMap[v]);
    validRcbf.push(rcbfMap[v]);
    validMtt.push(mttMap[v]);
    validTmax.push(tmaxMap[v]);
    validTtp.push(ttpMap[v]);
    validThr.push(svdThresholdMap[v]);
    if (k2Map) validK2.push(k2Map[v]);
  }

  if (onProgress) onProgress(1.0, "Completed DSC-MRI perfusion mapping");

  return {
    dims: [nx, ny, nz, nt],
    maps: {
      s0: s0Map,
      rcbv: rcbvMap,
      rcbvUncorr: rcbvUncorrMap,
      rcbvNorm: rcbvNormMap,
      rcbf: rcbfMap,
      mtt: mttMap,
      tmax: tmaxMap,
      signedDelay: signedDelayMap,
      ttp: ttpMap,
      k2: k2Map,
      k1: k1Map,
      svdThreshold: svdThresholdMap,
      aifMask: aifMaskOut,
      wbneMask,
      brainMask,
      validMask,
    },
    curves: {
      timeSec,
      aif: aifCurve,
      wbne: wbneCurve,
      wbneIntegral: bswSolver.refIntegral,
      wholeBrainDr2: wbDr2,
      wholeBrainSignal: wbSig,
    },
    summary: {
      brainVoxelCount: nBrain,
      validVoxelCount: validRcbv.length,
      validFraction: nBrain > 0 ? validRcbv.length / nBrain : 0.0,
      wbneVoxelCount: wbneCount,
      wbneFraction: nBrain > 0 ? wbneCount / nBrain : 0.0,
      wbneFallbackUsed,
      wbneMedianRcbv,
      rcbvNormSource,
      deconvolutionMethod: method,
      leakageCorrection,
      bswApplied: bswActive,
      bswSkipped,
      bswSkipReason: bswSkipped ? bswSolver.reason : null,
      bswCondNumber: bswSolver.condNumber,
      teMs,
      trSec,
      baselineMode: opts.baselineMode,
      baselineStart,
      baselineEnd,
      cleanBaselineFrames,
      rejectedBaselineFrames,
      baselineOutlierFallbackUsed,
      bolusMinIdx,
      bolusDropPct,
      aifSource,
      aifFallbackUsed,
      aifMaskOutsideBrainCount,
      aifMaskBelowNoiseFloorCount,
      aifPeakBelowFloor: aifPeak < peakFloor,
      aifVoxelCount: aifCoords.length,
      aifCoords,
      aifPeak,
      aifTtpSec: aifPeakIdx * trSec,
      aifAuc,
      aifTail,
      aifBaseSd,
      wholeBrainTtpSec: wbPeakIdx * trSec,
      svdConverged: preparedSvd.converged,
      svdSweeps: preparedSvd.sweeps,
      clippedVoxelCount,
      nonFiniteVoxelCount,
      negativeDelayCount,
      outOfWindowDelayCount,
      rcbv: iqrSummary(validRcbv),
      rcbvUncorr: iqrSummary(validRcbvUncorr),
      rcbvNorm: iqrSummary(validRcbvNorm),
      rcbf: iqrSummary(validRcbf),
      mtt: iqrSummary(validMtt),
      tmax: iqrSummary(validTmax),
      ttp: iqrSummary(validTtp),
      k2: k2Map ? iqrSummary(validK2) : null,
      svdThreshold: iqrSummary(validThr),
      rawT1Overshoot: {
        count: t1OvershootUncorrSigned.length,
        medianUncorrSignedRcbv: medianOf(t1OvershootUncorrSigned),
        medianCorrSignedRcbv: medianOf(t1OvershootCorrSigned),
        medianK2: t1OvershootK2.length > 0 ? medianOf(t1OvershootK2) : null,
      },
    },
  };
}
