// Pure-JS Magnetization Transfer Saturation (MTsat) and Magnetization Transfer Ratio (MTR) engine.
// Implements:
//   - Helms et al. (2008, MRM 60:1396; Erratum 2010, MRM 64:1856) rational small-angle MTsat & R1
//   - Edwards et al. (2026, MRM; doi:10.1002/mrm.70174) exact tangent-angle 2*tan(b*alpha/2) R1 & A
//     (matching hMRI-toolbox commit 2b7e548 small_angle_approx = false)
//   - Helms (2015/2021) & Weiskopf et al. (2013) empirical residual B1+ MTsat correction (C = 0.4)
//   - Lipp et al. (2023, MRM) empirical B1+ MTsat correction (C = 1.2)
//   - Conventional MTR = 100 * (PDw - MTw) / PDw (matching qMRLab 3.0.0 mt_ratio.m)

const DEG_TO_RAD = Math.PI / 180;
const B1_MIN = 0.3;
const B1_MAX = 2.2;
const B1_MEDIAN_MIN = 0.3;
const B1_MEDIAN_MAX = 3.0;
const POLE_EPS = 1e-3;

export const MT_MODES = Object.freeze(["mtsat", "mtr"]);
export const ANGLE_APPROX_MODES = Object.freeze(["tangent", "small_angle"]);
export const B1_CORRECTION_MODELS = Object.freeze(["helms", "lipp"]);
export const B1_UNITS = Object.freeze(["relative", "percent"]);

export function effectiveAngle(alphaRad, b1, angleApprox) {
  const theta = b1 * alphaRad;
  if (!(theta > 0) || theta >= Math.PI - 1e-4) return Number.NaN;
  return angleApprox === "small_angle" ? theta : 2 * Math.tan(0.5 * theta);
}

/**
 * Compute R1 (s^-1) and unnormalized apparent amplitude A from PDw and T1w FLASH signals
 * using either Edwards (2026) tangent-angle 2*tan(b*alpha/2) or Helms (2008) small-angle b*alpha.
 */
export function computeR1AndA(sPd, sT1, faPdRad, trPdSec, faT1Rad, trT1Sec, b1, angleApprox) {
  if (!(sPd > 0) || !(sT1 > 0) || !(b1 > 0)) return null;
  const tPd = effectiveAngle(faPdRad, b1, angleApprox);
  const tT1 = effectiveAngle(faT1Rad, b1, angleApprox);
  if (!Number.isFinite(tPd) || !Number.isFinite(tT1) || !(tPd > 0) || !(tT1 > 0)) return null;

  const numR1 = (sPd * tPd) / trPdSec - (sT1 * tT1) / trT1Sec;
  const denR1 = sT1 / tT1 - sPd / tPd;
  const scaleR1 = Math.max(Math.abs(sT1 / tT1), Math.abs(sPd / tPd), 1e-12);
  if (Math.abs(denR1) <= 1e-12 * scaleR1) return null;
  const r1 = (0.5 * numR1) / denR1;
  if (!Number.isFinite(r1) || !(r1 > 0)) return null;

  const numA = sT1 * sPd * ((trT1Sec * tPd) / tT1 - (trPdSec * tT1) / tPd);
  const denA = sPd * trT1Sec * tPd - sT1 * trPdSec * tT1;
  const scaleA = Math.max(Math.abs(sPd * trT1Sec * tPd), Math.abs(sT1 * trPdSec * tT1), 1e-12);
  if (Math.abs(denA) <= 1e-12 * scaleA) return null;
  const a = numA / denA;
  if (!Number.isFinite(a) || !(a > 0)) return null;

  return { r1, a };
}

/**
 * Compute conventional MTR (%) = 100 * (PDw - MTw) / PDw.
 * Preserves 100% when MTw == 0 & PDw > 0, and negative values when MTw > PDw > 0.
 */
export function computeMtrVoxel(sMt, sPd) {
  if (!Number.isFinite(sPd) || !(sPd > 0) || !Number.isFinite(sMt) || sMt < 0) {
    return null;
  }
  const mtr = (100 * (sPd - sMt)) / sPd;
  return Number.isFinite(mtr) && Number.isFinite(Math.fround(mtr)) ? mtr : null;
}

/**
 * Compute empirical residual B1+ MTsat correction gain factor (Helms 2015/2021 or Lipp 2023).
 * Returns null if B1 is outside [B1_MIN, B1_MAX] or denominator approaches a pole (<= 1e-3).
 */
export function computeB1MtsatGain(b1, b1CorrectionModel, b1Factor) {
  if (!Number.isFinite(b1) || b1 < B1_MIN || b1 > B1_MAX) return { gain: null, reason: "b1_bounds" };
  let gain;
  if (b1CorrectionModel === "lipp") {
    const denom = 1 + b1Factor * (b1 - 1);
    if (!(denom > POLE_EPS)) return { gain: null, reason: "b1_pole" };
    gain = 1 / denom;
  } else {
    const denom = 1 - b1Factor * b1;
    if (!(denom > POLE_EPS)) return { gain: null, reason: "b1_pole" };
    gain = (1 - b1Factor) / denom;
  }
  if (!Number.isFinite(gain) || !(gain > 0) || !Number.isFinite(Math.fround(gain))) {
    return { gain: null, reason: "b1_pole" };
  }
  return { gain, reason: null };
}

/**
 * Compute single-voxel MTsat (p.u.), T1 (s), and R1 (s^-1).
 * Keeps quantitative T1/R1 (with B1+ when supplied) and MTsat validity distinct:
 * an MTsat B1+ correction pole or missing MTw never discards a valid T1/R1 voxel.
 */
export function computeMtsatVoxel({
  sMt,
  sPd,
  sT1,
  faMtRad,
  trMtSec,
  faPdRad,
  trPdSec,
  faT1Rad,
  trT1Sec,
  b1 = 1,
  hasB1 = false,
  angleApprox = "tangent",
  b1CorrectionModel = "helms",
  b1Factor = 0.4,
}) {
  if (!Number.isFinite(sPd) || !Number.isFinite(sT1) || !(sPd > 0) || !(sT1 > 0)) {
    return { mtsat: 0, t1: 0, r1: 0, mtsatValid: false, t1Valid: false, reason: "nonpositive_signal" };
  }

  if (hasB1) {
    if (!Number.isFinite(b1) || !(b1 > 0)) {
      return { mtsat: 0, t1: 0, r1: 0, mtsatValid: false, t1Valid: false, reason: "b1_missing" };
    }
    if (b1 < B1_MIN || b1 > B1_MAX) {
      return { mtsat: 0, t1: 0, r1: 0, mtsatValid: false, t1Valid: false, reason: "b1_bounds" };
    }
  }

  // Quantitative R1 and T1 always incorporate B1+ when present, independent of the MTsat B1+ gain pole
  const bForR1 = hasB1 ? b1 : 1;
  const fitR1 = computeR1AndA(sPd, sT1, faPdRad, trPdSec, faT1Rad, trT1Sec, bForR1, angleApprox);
  if (!fitR1) {
    return { mtsat: 0, t1: 0, r1: 0, mtsatValid: false, t1Valid: false, reason: "r1_invalid" };
  }
  const r1 = fitR1.r1;
  const t1 = 1 / r1;
  const r1F32 = Math.fround(r1);
  const t1F32 = Math.fround(t1);
  if (!Number.isFinite(r1F32) || !(r1F32 > 0) || !Number.isFinite(t1F32) || !(t1F32 > 0)) {
    return { mtsat: 0, t1: 0, r1: 0, mtsatValid: false, t1Valid: false, reason: "float32_overflow" };
  }

  if (!Number.isFinite(sMt) || !(sMt > 0)) {
    return { mtsat: 0, t1, r1, mtsatValid: false, t1Valid: true, reason: "nonpositive_mtw" };
  }

  let gain = 1;
  if (hasB1) {
    const g = computeB1MtsatGain(b1, b1CorrectionModel, b1Factor);
    if (g.gain === null) {
      return { mtsat: 0, t1, r1, mtsatValid: false, t1Valid: true, reason: g.reason };
    }
    gain = g.gain;
  }

  // Helms (2008/2015/2021) computes nominal MTsat at B1 = 1 (intrinsic f_B1^2 cancellation) then multiplies by gain;
  // Lipp (2023) computes calibrated MTsat at B1 = f_B1 then multiplies by 1 / (1 + C*(f_B1 - 1)).
  const bForMt = hasB1 && b1CorrectionModel === "lipp" ? b1 : 1;
  const fitMt = bForMt === bForR1 ? fitR1 : computeR1AndA(sPd, sT1, faPdRad, trPdSec, faT1Rad, trT1Sec, bForMt, angleApprox);
  if (!fitMt) {
    return { mtsat: 0, t1, r1, mtsatValid: false, t1Valid: true, reason: "mt_r1_invalid" };
  }

  const faMtEff = bForMt * faMtRad;
  const delta = 100 * (((fitMt.a * faMtEff - sMt) / sMt) * fitMt.r1 * trMtSec - 0.5 * faMtEff * faMtEff);
  const mtsat = delta * gain;
  if (!Number.isFinite(mtsat) || !Number.isFinite(Math.fround(mtsat))) {
    return { mtsat: 0, t1, r1, mtsatValid: false, t1Valid: true, reason: "float32_overflow" };
  }
  return { mtsat, t1, r1, mtsatValid: true, t1Valid: true, reason: null };
}

function sortedStats(values) {
  if (!values.length) {
    return { count: 0, median: null, q25: null, q75: null, iqr: null, mean: null, sd: null, min: null, max: null };
  }
  const s = Float64Array.from(values).sort();
  const n = s.length;
  const qAt = (p) => {
    const idx = p * (n - 1);
    const lo = Math.floor(idx);
    const hi = Math.min(n - 1, lo + 1);
    const f = idx - lo;
    return s[lo] * (1 - f) + s[hi] * f;
  };
  let sum = 0;
  for (let i = 0; i < n; i++) sum += s[i];
  const mean = sum / n;
  let sq = 0;
  for (let i = 0; i < n; i++) {
    const d = s[i] - mean;
    sq += d * d;
  }
  const sd = n > 1 ? Math.sqrt(sq / (n - 1)) : 0;
  const q25 = qAt(0.25);
  const q75 = qAt(0.75);
  return {
    count: n,
    median: qAt(0.5),
    q25,
    q75,
    iqr: q75 - q25,
    mean,
    sd,
    min: s[0],
    max: s[n - 1],
  };
}

function buildHistogram(values, { lo, hi, bins = 24, unit, title }) {
  const counts = new Array(bins).fill(0);
  const labels = new Array(bins);
  const step = (hi - lo) / bins;
  let underflow = 0;
  let overflow = 0;
  for (let i = 0; i < bins; i++) {
    const edge = lo + i * step;
    labels[i] = i === bins - 1 ? `${edge.toFixed(1)}+` : edge.toFixed(1);
  }
  for (let i = 0; i < values.length; i++) {
    const v = values[i];
    if (!Number.isFinite(v)) continue;
    if (v < lo) {
      underflow++;
    } else if (v >= hi) {
      counts[bins - 1]++;
      overflow++;
    } else {
      const idx = Math.min(bins - 1, Math.floor((v - lo) / step));
      counts[idx]++;
    }
  }
  const notes = [];
  if (underflow > 0) notes.push(`${underflow} < ${lo} omitted`);
  if (overflow > 0) notes.push(`top bin includes ${overflow} >= ${hi}`);
  return {
    title: notes.length ? `${title} (${unit}; ${notes.join("; ")})` : `${title} (${unit})`,
    kind: "bar",
    labels,
    values: counts,
  };
}

function autoForegroundMask(pdw) {
  const n = pdw.length;
  const pos = [];
  const stride = Math.max(1, Math.floor(n / 200000));
  for (let i = 0; i < n; i += stride) {
    const v = pdw[i];
    if (Number.isFinite(v) && v > 0) pos.push(v);
  }
  if (!pos.length) return { mask: new Uint8Array(n), threshold: 0 };
  pos.sort((a, b) => a - b);
  const p99 = pos[Math.min(pos.length - 1, Math.floor(pos.length * 0.99))];
  const threshold = Math.max(0, 0.05 * p99);
  const mask = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    const v = pdw[i];
    if (Number.isFinite(v) && v > threshold) mask[i] = 1;
  }
  return { mask, threshold };
}

export function validateParameters(params) {
  const mode = params.mode ?? "mtsat";
  if (!MT_MODES.includes(mode)) throw new Error(`Unsupported MT mode "${mode}".`);

  if (mode === "mtr") {
    return { mode };
  }

  const mtFlipDeg = Number(params.mtFlipDeg);
  const mtTrMs = Number(params.mtTrMs);
  const pdFlipDeg = Number(params.pdFlipDeg);
  const pdTrMs = Number(params.pdTrMs);
  const t1FlipDeg = Number(params.t1FlipDeg);
  const t1TrMs = Number(params.t1TrMs);

  for (const [name, val, min, max] of [
    ["MTw flip angle", mtFlipDeg, 0.5, 170],
    ["MTw TR (ms)", mtTrMs, 0.5, 5000],
    ["PDw flip angle", pdFlipDeg, 0.5, 170],
    ["PDw TR (ms)", pdTrMs, 0.5, 5000],
    ["T1w flip angle", t1FlipDeg, 0.5, 170],
    ["T1w TR (ms)", t1TrMs, 0.5, 5000],
  ]) {
    if (!Number.isFinite(val) || val < min || val > max) {
      throw new Error(`${name} must be between ${min} and ${max}.`);
    }
  }

  // Degeneracy guard: PDw and T1w must have distinct Ernst weighting (alpha / sqrt(TR))
  const wPd = (pdFlipDeg * DEG_TO_RAD) / Math.sqrt(pdTrMs / 1000);
  const wT1 = (t1FlipDeg * DEG_TO_RAD) / Math.sqrt(t1TrMs / 1000);
  if (Math.abs(wT1 - wPd) / Math.max(wT1, wPd) < 1e-2) {
    throw new Error("PDw and T1w must have distinct flip-angle / TR weighting to separate R1 and signal amplitude.");
  }

  const angleApprox = params.angleApprox ?? "tangent";
  if (!ANGLE_APPROX_MODES.includes(angleApprox)) {
    throw new Error(`Unsupported angle approximation "${angleApprox}".`);
  }

  const b1CorrectionModel = params.b1CorrectionModel ?? "helms";
  if (!B1_CORRECTION_MODELS.includes(b1CorrectionModel)) {
    throw new Error(`Unsupported B1+ correction model "${b1CorrectionModel}".`);
  }

  const b1Factor = Number(params.b1Factor ?? (b1CorrectionModel === "lipp" ? 1.2 : 0.4));
  const maxFactor = b1CorrectionModel === "helms" ? 0.99 : 3;
  if (!Number.isFinite(b1Factor) || b1Factor < 0 || b1Factor > maxFactor) {
    throw new Error(
      b1CorrectionModel === "helms"
        ? "Helms B1+ correction factor C must be in [0, 0.99] (C >= 1 inverts or zeroes the correction)."
        : "B1+ correction factor C must be between 0 and 3."
    );
  }

  const b1Units = params.b1Units ?? "relative";
  if (!B1_UNITS.includes(b1Units)) {
    throw new Error(`Unsupported B1+ units "${b1Units}".`);
  }

  return {
    mode,
    mtFlipDeg,
    mtTrMs,
    pdFlipDeg,
    pdTrMs,
    t1FlipDeg,
    t1TrMs,
    angleApprox,
    b1CorrectionModel,
    b1Factor,
    b1Units,
  };
}

/**
 * Run whole-volume Magnetization Transfer analysis (`mtsat` or `mtr`).
 * Returns unclipped Float32 maps (0 at invalid voxels), validity masks, per-ROI & foreground
 * summary tables, exclusion counts, warnings, and histogram plot data.
 */
export function analyzeMtVolumes({ mtw, pdw, t1w = null, b1map = null, mask = null, params = {} }) {
  const cfg = validateParameters(params);
  const n = pdw.length;
  if (mtw.length !== n) throw new Error("MTw and PDw volumes must have identical voxel counts.");
  if (cfg.mode === "mtsat") {
    if (!t1w || t1w.length !== n) throw new Error("MTsat mode requires a T1w volume matching the PDw/MTw grid.");
  }
  if (b1map && b1map.length !== n) throw new Error("B1+ map must match the PDw/MTw grid.");
  if (mask && mask.length !== n) throw new Error("Mask volume must match the PDw/MTw grid.");

  const warnings = [];
  const hasUserMask = Boolean(mask);
  let roiLabels;
  let foregroundThreshold = null;
  if (hasUserMask) {
    roiLabels = new Int32Array(n);
    for (let i = 0; i < n; i++) {
      const v = mask[i];
      roiLabels[i] = Number.isFinite(v) && v > 0 ? Math.round(v) : 0;
    }
  } else {
    const auto = autoForegroundMask(pdw);
    roiLabels = auto.mask;
    foregroundThreshold = auto.threshold;
  }

  // Collect foreground PDw/MTw medians to guard against swapped MTon / MToff inputs
  const fgPd = [];
  const fgMt = [];
  const fgStride = Math.max(1, Math.floor(n / 100000));
  for (let i = 0; i < n; i += fgStride) {
    if (!roiLabels[i]) continue;
    const p = pdw[i];
    const m = mtw[i];
    if (Number.isFinite(p) && p > 0 && Number.isFinite(m) && m > 0) {
      fgPd.push(p);
      fgMt.push(m);
    }
  }
  const sameMtPdProtocol =
    cfg.mode === "mtr" ||
    (Math.abs(cfg.mtFlipDeg - cfg.pdFlipDeg) < 1e-6 && Math.abs(cfg.mtTrMs - cfg.pdTrMs) < 1e-6);
  if (sameMtPdProtocol && fgPd.length >= 20) {
    const medPd = sortedStats(fgPd).median;
    const medMt = sortedStats(fgMt).median;
    if (medMt > medPd) {
      warnings.push(
        `Warning: MT-weighted foreground median (${medMt.toFixed(1)}) exceeds PD-weighted reference (${medPd.toFixed(
          1
        )}). Verify that MTw and PDw are not swapped and share matched TR, flip angle, and receiver gain.`
      );
    }
  }

  // Normalize & sanity-check optional B1+ map units in MTsat mode
  const hasB1 = cfg.mode === "mtsat" && Boolean(b1map);
  let b1Scale = 1;
  if (hasB1) {
    b1Scale = cfg.b1Units === "percent" ? 0.01 : 1.0;
    const b1Sample = [];
    for (let i = 0; i < n; i += fgStride) {
      if (!roiLabels[i]) continue;
      const v = b1map[i] * b1Scale;
      if (Number.isFinite(v) && v > 0) b1Sample.push(v);
    }
    if (!b1Sample.length) {
      throw new Error("B1+ map contains no positive values inside the foreground mask.");
    }
    const medB1 = sortedStats(b1Sample).median;
    if (medB1 < B1_MEDIAN_MIN || medB1 > B1_MEDIAN_MAX) {
      throw new Error(
        `Normalized B1+ foreground median is ${medB1.toFixed(3)} (expected within [${B1_MEDIAN_MIN}, ${B1_MEDIAN_MAX}]). Check whether B1+ map units are relative (1 = nominal) or percent (100 = nominal).`
      );
    }
  }

  const exportMtr = cfg.mode === "mtr" || sameMtPdProtocol;
  const mtrMap = exportMtr ? new Float32Array(n) : null;
  const mtrValidMask = exportMtr ? new Uint8Array(n) : null;
  const mtsatMap = cfg.mode === "mtsat" ? new Float32Array(n) : null;
  const t1Map = cfg.mode === "mtsat" ? new Float32Array(n) : null;
  const r1Map = cfg.mode === "mtsat" ? new Float32Array(n) : null;
  const mtsatValidMask = cfg.mode === "mtsat" ? new Uint8Array(n) : null;
  const t1ValidMask = cfg.mode === "mtsat" ? new Uint8Array(n) : null;

  const exclusions = {
    nonpositive_signal: 0,
    nonpositive_mtw: 0,
    r1_invalid: 0,
    mt_r1_invalid: 0,
    b1_missing: 0,
    b1_bounds: 0,
    b1_pole: 0,
    float32_overflow: 0,
    t1_excluded: 0,
    mtr_invalid: 0,
  };

  const faMtRad = cfg.mode === "mtsat" ? cfg.mtFlipDeg * DEG_TO_RAD : 0;
  const trMtSec = cfg.mode === "mtsat" ? cfg.mtTrMs / 1000 : 0;
  const faPdRad = cfg.mode === "mtsat" ? cfg.pdFlipDeg * DEG_TO_RAD : 0;
  const trPdSec = cfg.mode === "mtsat" ? cfg.pdTrMs / 1000 : 0;
  const faT1Rad = cfg.mode === "mtsat" ? cfg.t1FlipDeg * DEG_TO_RAD : 0;
  const trT1Sec = cfg.mode === "mtsat" ? cfg.t1TrMs / 1000 : 0;

  let maskedCount = 0;
  const roiBuckets = new Map();
  const ensureBucket = (label) => {
    let b = roiBuckets.get(label);
    if (!b) {
      b = { total: 0, mtsat: [], t1: [], r1: [], mtr: [] };
      roiBuckets.set(label, b);
    }
    return b;
  };
  const allBucket = { total: 0, mtsat: [], t1: [], r1: [], mtr: [] };

  for (let i = 0; i < n; i++) {
    const lbl = roiLabels[i];
    if (!lbl) continue;
    maskedCount++;
    allBucket.total++;
    const bucket = hasUserMask ? ensureBucket(lbl) : null;
    if (bucket) bucket.total++;

    const sMt = mtw[i];
    const sPd = pdw[i];

    // MTR is computed independently of T1w/B1+ so an invalid T1/B1 voxel never drops a valid MTR
    if (exportMtr) {
      const mtr = computeMtrVoxel(sMt, sPd);
      if (mtr !== null) {
        mtrMap[i] = mtr;
        mtrValidMask[i] = 1;
        allBucket.mtr.push(mtr);
        if (bucket) bucket.mtr.push(mtr);
      } else {
        exclusions.mtr_invalid++;
      }
    }

    if (cfg.mode === "mtsat") {
      const sT1 = t1w[i];
      const b1Val = hasB1 ? b1map[i] * b1Scale : 1;
      const res = computeMtsatVoxel({
        sMt,
        sPd,
        sT1,
        faMtRad,
        trMtSec,
        faPdRad,
        trPdSec,
        faT1Rad,
        trT1Sec,
        b1: b1Val,
        hasB1,
        angleApprox: cfg.angleApprox,
        b1CorrectionModel: cfg.b1CorrectionModel,
        b1Factor: cfg.b1Factor,
      });
      if (res.t1Valid) {
        t1Map[i] = res.t1;
        r1Map[i] = res.r1;
        t1ValidMask[i] = 1;
        allBucket.t1.push(res.t1);
        allBucket.r1.push(res.r1);
        if (bucket) {
          bucket.t1.push(res.t1);
          bucket.r1.push(res.r1);
        }
      } else {
        exclusions.t1_excluded++;
      }
      if (res.mtsatValid) {
        mtsatMap[i] = res.mtsat;
        mtsatValidMask[i] = 1;
        allBucket.mtsat.push(res.mtsat);
        if (bucket) bucket.mtsat.push(res.mtsat);
      } else if (res.reason && Object.hasOwn(exclusions, res.reason)) {
        exclusions[res.reason]++;
      }
    }
  }

  if (maskedCount === 0) {
    throw new Error("No foreground voxels were found in the supplied mask / PDw volume.");
  }
  if (cfg.mode === "mtsat" && allBucket.mtsat.length === 0) {
    throw new Error("No valid MTsat voxels remained after signal, R1, and B1+ validity checks.");
  }
  if (cfg.mode === "mtr" && allBucket.mtr.length === 0) {
    throw new Error("No valid MTR voxels remained inside the mask.");
  }

  if (hasB1) {
    const b1Rejected = exclusions.b1_missing + exclusions.b1_bounds + exclusions.b1_pole;
    if (b1Rejected / maskedCount > 0.01) {
      warnings.push(
        `${b1Rejected} of ${maskedCount} masked voxels (${((100 * b1Rejected) / maskedCount).toFixed(
          1
        )}%) were excluded because B1+ was missing, outside [${B1_MIN}, ${B1_MAX}], or near a correction pole.`
      );
    }
  }

  const summarize = (name, b) => ({
    region: name,
    maskedVoxels: b.total,
    mtsat: cfg.mode === "mtsat" ? sortedStats(b.mtsat) : null,
    t1: cfg.mode === "mtsat" ? sortedStats(b.t1) : null,
    r1: cfg.mode === "mtsat" ? sortedStats(b.r1) : null,
    mtr: exportMtr ? sortedStats(b.mtr) : null,
  });

  const summaryScopeLabel = hasUserMask ? "All masked voxels" : "Foreground (auto-thresholded)";
  const overall = summarize(summaryScopeLabel, allBucket);
  const regions = hasUserMask
    ? [...roiBuckets.entries()]
        .sort((a, b) => a[0] - b[0])
        .map(([lbl, b]) => summarize(`ROI ${lbl}`, b))
    : [];

  const plot =
    cfg.mode === "mtsat"
      ? buildHistogram(allBucket.mtsat, { lo: 0, hi: 8, bins: 24, unit: "p.u.", title: "MTsat distribution" })
      : buildHistogram(allBucket.mtr, { lo: 0, hi: 80, bins: 24, unit: "%", title: "MTR distribution" });

  return {
    mode: cfg.mode,
    parameters: cfg,
    b1Corrected: hasB1,
    exportMtr,
    maskSource: hasUserMask ? "user" : "auto-foreground",
    foregroundThreshold,
    maskedVoxels: maskedCount,
    exclusions,
    warnings,
    maps: {
      mtsat: mtsatMap,
      t1: t1Map,
      r1: r1Map,
      mtr: mtrMap,
    },
    validMasks: {
      mtsat: mtsatValidMask,
      t1: t1ValidMask,
      mtr: mtrValidMask,
    },
    overall,
    regions,
    plot,
  };
}
