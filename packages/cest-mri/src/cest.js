import {
  prepareSmoothingSpline,
  createSplineWorkspace,
  fitSmoothingSpline,
  evalSmoothingSpline,
  findSplineMinimum,
} from "./spline.js";
import {
  fitWaterLorentzianB0,
  fitMultiPoolLorentzian,
  evalMultiPoolLorentzian,
  getMultiPoolSpec,
} from "./lorentzian.js";

const MIN_REX_Z = 0.02;
const DEFAULT_M0_OFFSET_MIN_PPM = 200;
const DEFAULT_DUPLICATE_TOL_PPM = 1e-4;
const EXTERNAL_B0_MAX_MEDIAN_PPM = 15.0;

/**
 * Parse comma-, semicolon-, or whitespace-separated frequency offsets (ppm).
 */
export function parseOffsetsPpm(raw) {
  if (Array.isArray(raw) || ArrayBuffer.isView(raw)) {
    const out = Float64Array.from(raw, Number);
    for (let i = 0; i < out.length; i++) {
      if (!Number.isFinite(out[i])) {
        throw new Error(`Frequency offset at index ${i} is not a finite number.`);
      }
    }
    return out;
  }
  if (typeof raw !== "string") {
    throw new Error("Frequency offsets (ppm) must be provided as a list of numbers.");
  }
  const tokens = raw
    .trim()
    .split(/[\s,;]+/)
    .filter(Boolean);
  if (!tokens.length) {
    throw new Error("Frequency offsets (ppm) are required (one value per 4D frame).");
  }
  const out = new Float64Array(tokens.length);
  for (let i = 0; i < tokens.length; i++) {
    const v = Number(tokens[i]);
    if (!Number.isFinite(v)) {
      throw new Error(`Invalid frequency offset "${tokens[i]}" at position ${i + 1}.`);
    }
    out[i] = v;
  }
  return out;
}

/**
 * Partition acquisition frames into M0 reference frames and sorted, duplicate-merged
 * saturation offset groups.
 */
export function prepareOffsets(offsetsRaw, opts = {}) {
  const offsets = parseOffsetsPpm(offsetsRaw);
  const m0OffsetMinPpm = opts.m0OffsetMinPpm ?? DEFAULT_M0_OFFSET_MIN_PPM;
  const duplicateTolPpm = opts.duplicateTolPpm ?? DEFAULT_DUPLICATE_TOL_PPM;

  if (!Number.isFinite(m0OffsetMinPpm) || m0OffsetMinPpm <= 0) {
    throw new Error(`M0 offset threshold must be positive (got ${m0OffsetMinPpm}).`);
  }

  // Check offset units before splitting M0 frames so high-field Hz lists (e.g. 7–11.7 T)
  // are rejected as Hz rather than failing with "At least 5 unique saturation offsets".
  // Deduplicate signed offsets within duplicateTolPpm first so repeated M0 reference frames
  // (e.g. interleaved 300 ppm references) cannot dominate the median.
  const sortedOffsets = Array.from(offsets).sort((a, b) => a - b);
  const uniqueSigned = [];
  for (let i = 0; i < sortedOffsets.length; i++) {
    const w = sortedOffsets[i];
    if (uniqueSigned.length === 0 || Math.abs(w - uniqueSigned[uniqueSigned.length - 1]) > duplicateTolPpm) {
      uniqueSigned.push(w);
    }
  }
  const nonZeroAbs = [];
  for (let i = 0; i < uniqueSigned.length; i++) {
    const a = Math.abs(uniqueSigned[i]);
    if (a > 1e-6) nonZeroAbs.push(a);
  }
  if (nonZeroAbs.length > 0) {
    const medAbs = summarizeValues(nonZeroAbs).median;
    if (medAbs > 100) {
      throw new Error(
        `Saturation frequency offsets appear to be in Hz rather than ppm (median |offset| = ${medAbs.toFixed(1)}, > 100 ppm). ` +
          `Convert Hz offsets to ppm by dividing by the scanner Larmor frequency in MHz (e.g. 127.7 MHz at 3 T).`
      );
    }
  }

  const m0Indices = [];
  const m0Offsets = [];
  const satEntries = [];
  let maxAbsOffset = 0;

  for (let i = 0; i < offsets.length; i++) {
    const w = offsets[i];
    const absW = Math.abs(w);
    if (absW > maxAbsOffset) maxAbsOffset = absW;
    if (absW >= m0OffsetMinPpm) {
      m0Indices.push(i);
      m0Offsets.push(w);
    } else {
      satEntries.push({ w, idx: i });
    }
  }

  if (m0Indices.length === 0) {
    throw new Error(
      `No M0 reference frame found with |offset| >= ${m0OffsetMinPpm} ppm ` +
        `(largest |offset| is ${maxAbsOffset} ppm). Lower the M0 offset threshold or include an M0 reference frame.`
    );
  }

  satEntries.sort((a, b) => a.w - b.w || a.idx - b.idx);

  // Merge duplicates / near-duplicates within duplicateTolPpm
  const groups = [];
  for (const entry of satEntries) {
    const prev = groups[groups.length - 1];
    if (prev && Math.abs(entry.w - prev.wSum / prev.indices.length) <= duplicateTolPpm) {
      prev.wSum += entry.w;
      prev.indices.push(entry.idx);
    } else {
      groups.push({ wSum: entry.w, indices: [entry.idx] });
    }
  }

  if (groups.length < 5) {
    throw new Error(
      `At least 5 unique saturation offsets are required after separating M0 frames (found ${groups.length}).`
    );
  }

  const uniqueOffsets = new Float64Array(groups.length);
  const frameGroups = groups.map((g, i) => {
    uniqueOffsets[i] = g.wSum / g.indices.length;
    return Int32Array.from(g.indices);
  });

  return {
    totalFrames: offsets.length,
    m0Indices: Int32Array.from(m0Indices),
    m0Offsets,
    uniqueOffsets,
    frameGroups,
    minOffsetPpm: uniqueOffsets[0],
    maxOffsetPpm: uniqueOffsets[uniqueOffsets.length - 1],
    mergedDuplicateFrames: satEntries.length - groups.length,
  };
}

/**
 * Validate spectral coverage and identifiability before running multi-pool Lorentzian fitting.
 */
export function validateLorentzianCoverage(uniqueOffsets, opts = {}) {
  const model = opts.lorentzianModel ?? "4pool";
  const fixedB0 = Boolean(opts.fixedB0);
  const spec = getMultiPoolSpec(model);
  const nFreeParams = fixedB0 ? spec.p0.length - 1 : spec.p0.length;
  const n = uniqueOffsets.length;
  const minW = uniqueOffsets[0];
  const maxW = uniqueOffsets[n - 1];
  const maxAbs = Math.max(Math.abs(minW), Math.abs(maxW));

  let nearWater = 0;
  let mtAnchors = 0;
  let within10 = 0;
  for (let i = 0; i < n; i++) {
    const w = uniqueOffsets[i];
    if (w >= -1.5 && w <= 1.5) nearWater++;
    if (Math.abs(w) >= 10.0) mtAnchors++;
    if (Math.abs(w) <= 10.0 + 1e-9) within10++;
  }

  if (nearWater < 3) {
    throw new Error(
      `Multi-pool Lorentzian fitting requires at least 3 offsets near water ([-1.5, +1.5] ppm); found ${nearWater}.`
    );
  }
  if (minW > -5.0 + 1e-9 || maxW < 5.0 - 1e-9) {
    throw new Error(
      `Multi-pool Lorentzian (${model}) requires saturation offsets covering at least [-5, +5] ppm ` +
        `to constrain amide (+3.5 ppm) and rNOE (-3.5 ppm) baselines (acquired [${minW}, ${maxW}] ppm). ` +
        `Use Asymmetry (MTRasym / MTRrex) mode for narrow-range APTw scans.`
    );
  }

  const effectiveSamples = model === "3pool" && maxAbs > 10.0 ? within10 : n;
  if (effectiveSamples < nFreeParams + 2) {
    throw new Error(
      `Multi-pool Lorentzian (${model}) requires at least ${nFreeParams + 2} distinct offsets ` +
        `for ${nFreeParams} free parameters (found ${effectiveSamples}).`
    );
  }

  if (model === "4pool") {
    if (maxAbs < 20.0 - 1e-9 || mtAnchors < 2) {
      throw new Error(
        `4-pool Lorentzian fitting (with broad semisolid MT) requires wide off-resonance sampling ` +
          `(max |offset| >= 20 ppm and at least 2 anchors with |offset| >= 10 ppm; acquired [${minW}, ${maxW}] ppm, ` +
          `${mtAnchors} anchor(s)). Switch to 3-pool Lorentzian or Asymmetry (MTRasym / MTRrex) mode.`
      );
    }
  }
}

function summarizeValues(values) {
  const n = values.length;
  if (!n) return { count: 0, mean: NaN, sd: NaN, median: NaN, iqr: NaN, q25: NaN, q75: NaN };
  const sorted = Float64Array.from(values).sort();
  let sum = 0;
  for (let i = 0; i < n; i++) sum += sorted[i];
  const mean = sum / n;
  let sq = 0;
  for (let i = 0; i < n; i++) {
    const d = sorted[i] - mean;
    sq += d * d;
  }
  const sd = n > 1 ? Math.sqrt(sq / (n - 1)) : 0;
  const quantile = (q) => {
    const pos = q * (n - 1);
    const lo = Math.floor(pos);
    const hi = Math.ceil(pos);
    return lo === hi ? sorted[lo] : sorted[lo] + (pos - lo) * (sorted[hi] - sorted[lo]);
  };
  const q25 = quantile(0.25);
  const median = quantile(0.5);
  const q75 = quantile(0.75);
  return { count: n, mean, sd, median, iqr: q75 - q25, q25, q75 };
}

/**
 * Build a uniform ppm grid for plotting so index-spaced SVG charts never distort
 * non-uniformly sampled Z-spectra. Uniform grids are preserved verbatim.
 */
function buildUniformPlotGrid(uniqueOffsets) {
  const n = uniqueOffsets.length;
  const diffs = [];
  for (let i = 0; i < n - 1; i++) diffs.push(uniqueOffsets[i + 1] - uniqueOffsets[i]);
  const minD = Math.min(...diffs);
  const maxD = Math.max(...diffs);
  if (maxD - minD <= 1e-4 * Math.max(1, maxD)) {
    return Float64Array.from(uniqueOffsets);
  }
  // Resample to a clean uniform grid over the inner CEST window or full range
  const minW = uniqueOffsets[0];
  const maxW = uniqueOffsets[n - 1];
  const spanLo = Math.max(minW, -10);
  const spanHi = Math.min(maxW, 10);
  const lo = spanHi - spanLo >= 4 ? spanLo : minW;
  const hi = spanHi - spanLo >= 4 ? spanHi : maxW;
  const nPts = 41;
  const grid = new Float64Array(nPts);
  for (let i = 0; i < nPts; i++) {
    grid[i] = lo + ((hi - lo) * i) / (nPts - 1);
  }
  return grid;
}

/**
 * Main CEST-MRI volumetric analysis entry point.
 *
 * @param {object} input
 * @param {Float32Array|Float64Array|Int16Array|Uint16Array} input.data Flat 4D NIfTI array in frame-major layout (frame * nVoxels + voxel)
 * @param {[number, number, number, number]} input.dims [nx, ny, nz, nt]
 * @param {Float32Array|Float64Array|number[]|null} [input.b0Map] Optional 3D external B0 map in ppm
 * @param {Uint8Array|Int16Array|Float32Array|number[]|null} [input.mask] Optional 3D ROI label mask (>0 analyzed)
 * @param {object} options
 */
export function analyzeCestVolume(input, options = {}) {
  const { data, dims, b0Map = null, mask = null } = input;
  if (!dims || dims.length < 4) {
    throw new Error("CEST-MRI input must be a 4D volume (nx x ny x nz x nt).");
  }
  const [nx, ny, nz, nt] = dims;
  const nVoxels = nx * ny * nz;
  if (nt < 6) {
    throw new Error(`4D CEST series must contain at least 6 frames (M0 + >=5 offsets); got ${nt}.`);
  }
  if (!data || data.length < nVoxels * nt) {
    throw new Error("Input 4D data buffer is shorter than nx * ny * nz * nt.");
  }

  const analysisMode = options.analysisMode ?? "asymmetry";
  if (analysisMode !== "asymmetry" && analysisMode !== "lorentzian") {
    throw new Error(`Unsupported analysisMode "${analysisMode}".`);
  }

  const b0Method = options.b0Method ?? "smoothing_spline";
  if (!["smoothing_spline", "lorentzian_water", "external", "none"].includes(b0Method)) {
    throw new Error(`Unsupported b0Method "${b0Method}".`);
  }
  if (b0Method === "external" && !b0Map) {
    throw new Error('External B0 map (ppm) is required when B0 correction is set to "External B0 map".');
  }
  if (b0Map && b0Map.length < nVoxels) {
    throw new Error("External B0 map dimensions do not match the 3D spatial grid of the CEST volume.");
  }
  if (mask && mask.length < nVoxels) {
    throw new Error("ROI mask dimensions do not match the 3D spatial grid of the CEST volume.");
  }

  const smoothingParam = Number(options.smoothingParam ?? 0.95);
  const b0SearchRangePpm = Number(options.b0SearchRangePpm ?? 1.0);
  const b0GridStepPpm = Number(options.b0GridStepPpm ?? 0.005);
  const m0OffsetMinPpm = Number(options.m0OffsetMinPpm ?? DEFAULT_M0_OFFSET_MIN_PPM);
  const targetOffsetPpm = Number(options.targetOffsetPpm ?? 3.5);
  const maskThresholdPct = Number(options.maskThresholdPct ?? 20);
  const lorentzianModel = options.lorentzianModel ?? "4pool";
  const onProgress = typeof options.onProgress === "function" ? options.onProgress : null;

  if (!Number.isFinite(b0SearchRangePpm) || b0SearchRangePpm <= 0 || b0SearchRangePpm > 10) {
    throw new Error(`B0 search range must be in (0, 10] ppm (got ${b0SearchRangePpm}).`);
  }
  if (!Number.isFinite(b0GridStepPpm) || b0GridStepPpm <= 0) {
    throw new Error(`B0 search grid step must be finite and positive (got ${b0GridStepPpm}).`);
  }
  if (!Number.isFinite(targetOffsetPpm) || targetOffsetPpm <= 0) {
    throw new Error(`Target offset must be positive (got ${targetOffsetPpm} ppm).`);
  }
  if (!Number.isFinite(maskThresholdPct) || maskThresholdPct < 0 || maskThresholdPct >= 100) {
    throw new Error(`Mask threshold must be in [0, 100)% (got ${maskThresholdPct}).`);
  }

  const parsedOffsets = parseOffsetsPpm(options.offsetsPpm);
  if (parsedOffsets.length !== nt) {
    throw new Error(
      `Frequency offset count (${parsedOffsets.length}) does not match 4D volume frame count (${nt}).`
    );
  }
  const offsetPlan = prepareOffsets(parsedOffsets, { m0OffsetMinPpm });
  const { m0Indices, uniqueOffsets, frameGroups, minOffsetPpm, maxOffsetPpm } = offsetPlan;
  const nUnique = uniqueOffsets.length;

  if (analysisMode === "asymmetry") {
    if (b0Method === "none") {
      if (-targetOffsetPpm < minOffsetPpm - 1e-9 || targetOffsetPpm > maxOffsetPpm + 1e-9) {
        throw new Error(
          `Target offset ±${targetOffsetPpm} ppm lies outside the acquired saturation range ` +
            `[${minOffsetPpm}, ${maxOffsetPpm}] ppm.`
        );
      }
    } else if (maxOffsetPpm - minOffsetPpm < 2 * targetOffsetPpm - 1e-9) {
      throw new Error(
        `Acquired saturation span [${minOffsetPpm}, ${maxOffsetPpm}] ppm is narrower than ` +
          `2 × target offset (${2 * targetOffsetPpm} ppm).`
      );
    }
  } else {
    validateLorentzianCoverage(uniqueOffsets, {
      lorentzianModel,
      fixedB0: b0Method === "external" || b0Method === "none",
    });
  }

  if (b0Method === "lorentzian_water") {
    let maxNearWater = 0;
    for (let i = 0; i < nUnique; i++) {
      const wc = uniqueOffsets[i];
      if (wc < -b0SearchRangePpm - 1e-9 || wc > b0SearchRangePpm + 1e-9) continue;
      let count = 0;
      for (let j = 0; j < nUnique; j++) {
        if (Math.abs(uniqueOffsets[j] - wc) <= 1.5 + 1e-9) count++;
      }
      if (count > maxNearWater) maxNearWater = count;
    }
    if (maxNearWater < 5) {
      throw new Error(
        `Water Lorentzian B0 estimation requires at least 5 saturation offsets within ±1.5 ppm of a water-range sample ` +
          `(best window has ${maxNearWater}). Use Smoothing spline B0 instead.`
      );
    }
  }

  // Pass 1: Compute M0 reference volume and finite-positive maxM0 for auto-masking.
  const m0Out = new Float32Array(nVoxels);
  let maxFinitePosM0 = 0;
  const nM0 = m0Indices.length;

  for (let v = 0; v < nVoxels; v++) {
    let sum = 0;
    let ok = true;
    for (let k = 0; k < nM0; k++) {
      const s = data[m0Indices[k] * nVoxels + v];
      if (!Number.isFinite(s)) {
        ok = false;
        break;
      }
      sum += s;
    }
    if (ok) {
      const m0Val = sum / nM0;
      if (m0Val > 0) {
        m0Out[v] = m0Val;
        if (m0Val > maxFinitePosM0) maxFinitePosM0 = m0Val;
      }
    }
  }

  if (!(maxFinitePosM0 > 0)) {
    throw new Error("No voxels have finite positive M0 reference intensity.");
  }

  const autoThreshold = (maskThresholdPct / 100) * maxFinitePosM0;
  const selectedVoxels = [];
  const roiLabels = new Int32Array(nVoxels);

  for (let v = 0; v < nVoxels; v++) {
    const maskLabel = mask ? (Number.isFinite(mask[v]) ? Math.round(mask[v]) : 0) : 1;
    const inMask = mask ? maskLabel > 0 : m0Out[v] >= autoThreshold;
    if (inMask && m0Out[v] > 0) {
      selectedVoxels.push(v);
      roiLabels[v] = maskLabel;
    }
  }

  if (selectedVoxels.length === 0) {
    throw new Error(
      mask
        ? "No voxels inside the supplied ROI mask have finite positive M0 intensity."
        : `No voxels passed the ${maskThresholdPct}% M0 auto-mask threshold.`
    );
  }

  // External B0 unit plausibility check (reject Hz accidentally passed as ppm)
  if (b0Method === "external") {
    const absB0Sample = [];
    for (let i = 0; i < selectedVoxels.length; i++) {
      const val = b0Map[selectedVoxels[i]];
      if (Number.isFinite(val)) absB0Sample.push(Math.abs(val));
    }
    if (!absB0Sample.length) {
      throw new Error("External B0 map has no finite values inside the analyzed mask.");
    }
    const medAbs = summarizeValues(absB0Sample).median;
    if (medAbs > EXTERNAL_B0_MAX_MEDIAN_PPM) {
      throw new Error(
        `External B0 map has median |ΔB0| = ${medAbs.toFixed(2)} (expected ppm, typically < 5 ppm). ` +
          `Convert Hz maps to ppm by dividing by the Larmor frequency (MHz) before uploading.`
      );
    }
  }

  // Prepare smoothing spline once for the entire volume
  const preparedSpline = prepareSmoothingSpline(uniqueOffsets, smoothingParam);
  const splineWs = createSplineWorkspace(preparedSpline);

  // Allocate output maps
  const b0Out = new Float32Array(nVoxels);
  const mtrAsymOut = new Float32Array(nVoxels);
  const mtrRexOut = new Float32Array(nVoxels);
  const zTargetOut = new Float32Array(nVoxels);

  const isLorentzian = analysisMode === "lorentzian";
  const is4Pool = isLorentzian && lorentzianModel === "4pool";
  const amideAmpOut = isLorentzian ? new Float32Array(nVoxels) : null;
  const noeAmpOut = isLorentzian ? new Float32Array(nVoxels) : null;
  const mtAmpOut = is4Pool ? new Float32Array(nVoxels) : null;
  const waterFwhmOut = isLorentzian ? new Float32Array(nVoxels) : null;
  const fitRmseOut = isLorentzian ? new Float32Array(nVoxels) : null;
  const mtrRexAmideOut = isLorentzian ? new Float32Array(nVoxels) : null;

  // Plot accumulators on uniform ppm grid (strictly paired for MTRasym)
  const plotGrid = buildUniformPlotGrid(uniqueOffsets);
  const nPlot = plotGrid.length;
  const zPlotSum = new Float64Array(nPlot);
  const zPlotCount = new Int32Array(nPlot);
  const fitPlotSum = isLorentzian ? new Float64Array(nPlot) : null;
  const fitPlotCount = isLorentzian ? new Int32Array(nPlot) : null;

  const posOffsets = [];
  for (let i = 0; i < nPlot; i++) {
    if (plotGrid[i] > 1e-6) posOffsets.push(plotGrid[i]);
  }
  const nPos = posOffsets.length;
  const asymPlotSum = new Float64Array(nPos);
  const asymPlotCount = new Int32Array(nPos);

  // Per-ROI metric collectors
  const roiBuckets = new Map();
  const getBucket = (label) => {
    let b = roiBuckets.get(label);
    if (!b) {
      b = {
        label,
        maskVoxels: 0,
        b0: [],
        mtrAsym: [],
        mtrRex: [],
        zTarget: [],
        amideAmp: [],
        noeAmp: [],
        mtAmp: [],
        mtrRexAmide: [],
        waterFwhm: [],
        fitRmse: [],
      };
      roiBuckets.set(label, b);
    }
    return b;
  };
  const wholeBucket = getBucket(0);

  let validCount = 0;
  let rexValidCount = 0;
  let outOfRangeCount = 0;
  let rexExcludedCount = 0;
  let nonFiniteSampleCount = 0;
  let invalidB0Count = 0;
  let edgePinnedB0Count = 0;
  let invalidFitCount = 0;
  let boundHitCount = 0;
  let nonConvergedCount = 0;

  const zBuf = new Float64Array(nUnique);
  const totalSelected = selectedVoxels.length;
  const progressInterval = Math.max(256, Math.floor(totalSelected / 40));

  for (let idx = 0; idx < totalSelected; idx++) {
    if (onProgress && idx % progressInterval === 0) {
      onProgress(idx / totalSelected);
    }
    const v = selectedVoxels[idx];
    const m0Val = m0Out[v];
    const label = roiLabels[v];
    const roiBucket = mask ? getBucket(label) : null;
    wholeBucket.maskVoxels++;
    if (roiBucket) roiBucket.maskVoxels++;

    // Gather duplicate-averaged normalized Z-spectrum for this voxel
    let samplesOk = true;
    for (let u = 0; u < nUnique; u++) {
      const grp = frameGroups[u];
      let sum = 0;
      for (let g = 0; g < grp.length; g++) {
        const s = data[grp[g] * nVoxels + v];
        if (!Number.isFinite(s)) {
          samplesOk = false;
          break;
        }
        sum += s;
      }
      if (!samplesOk) break;
      zBuf[u] = sum / grp.length / m0Val;
    }
    if (!samplesOk) {
      nonFiniteSampleCount++;
      continue;
    }

    // Fit smoothing spline (needed for spline B0, asymmetry shift evaluation, and Z-spectrum plot)
    fitSmoothingSpline(preparedSpline, zBuf, splineWs);

    // Estimate or read B0 shift (ppm)
    let shiftPpm = 0;
    let b0AtEdge = false;
    if (b0Method === "smoothing_spline") {
      const minRes = findSplineMinimum(uniqueOffsets, splineWs, b0SearchRangePpm, b0GridStepPpm);
      shiftPpm = minRes.shiftPpm;
      b0AtEdge = minRes.atEdge;
    } else if (b0Method === "lorentzian_water") {
      const waterFit = fitWaterLorentzianB0(uniqueOffsets, zBuf, { searchRangePpm: b0SearchRangePpm });
      shiftPpm = waterFit.shiftPpm;
      b0AtEdge =
        Number.isFinite(shiftPpm) &&
        Math.abs(Math.abs(shiftPpm) - b0SearchRangePpm) <= 1e-5;
    } else if (b0Method === "external") {
      shiftPpm = Number(b0Map[v]);
    } else {
      shiftPpm = 0;
    }

    if (!Number.isFinite(shiftPpm)) {
      invalidB0Count++;
      continue;
    }
    if (b0AtEdge) edgePinnedB0Count++;

    if (analysisMode === "asymmetry") {
      const wPos = targetOffsetPpm + shiftPpm;
      const wNeg = -targetOffsetPpm + shiftPpm;
      if (
        wNeg < minOffsetPpm - 1e-9 ||
        wPos > maxOffsetPpm + 1e-9 ||
        wPos < minOffsetPpm - 1e-9 ||
        wNeg > maxOffsetPpm + 1e-9
      ) {
        outOfRangeCount++;
        continue;
      }

      const zPos = evalSmoothingSpline(uniqueOffsets, splineWs, wPos);
      const zNeg = evalSmoothingSpline(uniqueOffsets, splineWs, wNeg);
      if (!Number.isFinite(zPos) || !Number.isFinite(zNeg)) {
        nonFiniteSampleCount++;
        continue;
      }

      const mtrAsymPct = 100 * (zNeg - zPos);
      b0Out[v] = shiftPpm;
      mtrAsymOut[v] = mtrAsymPct;
      zTargetOut[v] = zPos;
      validCount++;

      wholeBucket.b0.push(shiftPpm);
      wholeBucket.mtrAsym.push(mtrAsymPct);
      wholeBucket.zTarget.push(zPos);
      if (roiBucket) {
        roiBucket.b0.push(shiftPpm);
        roiBucket.mtrAsym.push(mtrAsymPct);
        roiBucket.zTarget.push(zPos);
      }

      if (zPos >= MIN_REX_Z && zNeg >= MIN_REX_Z) {
        const mtrRexPct = 100 * (1 / zPos - 1 / zNeg);
        mtrRexOut[v] = mtrRexPct;
        rexValidCount++;
        wholeBucket.mtrRex.push(mtrRexPct);
        if (roiBucket) roiBucket.mtrRex.push(mtrRexPct);
      } else {
        rexExcludedCount++;
      }

      // Accumulate Z-spectrum & paired MTRasym spectrum within acquired shifted domain
      for (let i = 0; i < nPlot; i++) {
        const wq = plotGrid[i] + shiftPpm;
        if (wq >= minOffsetPpm - 1e-9 && wq <= maxOffsetPpm + 1e-9) {
          zPlotSum[i] += evalSmoothingSpline(uniqueOffsets, splineWs, wq);
          zPlotCount[i]++;
        }
      }
      for (let i = 0; i < nPos; i++) {
        const wp = posOffsets[i];
        const qPos = wp + shiftPpm;
        const qNeg = -wp + shiftPpm;
        if (qNeg >= minOffsetPpm - 1e-9 && qPos <= maxOffsetPpm + 1e-9) {
          const zp = evalSmoothingSpline(uniqueOffsets, splineWs, qPos);
          const zn = evalSmoothingSpline(uniqueOffsets, splineWs, qNeg);
          asymPlotSum[i] += 100 * (zn - zp);
          asymPlotCount[i]++;
        }
      }
    } else {
      // Multi-pool Lorentzian mode
      const fitOpts = {
        model: lorentzianModel,
        b0SearchRangePpm,
      };
      if (b0Method === "external" || b0Method === "none") {
        fitOpts.fixedB0 = shiftPpm;
      } else {
        fitOpts.initialB0 = shiftPpm;
      }

      const fit = fitMultiPoolLorentzian(uniqueOffsets, zBuf, fitOpts);
      if (!Number.isFinite(fit.rmse)) {
        invalidFitCount++;
        continue;
      }
      if (!fit.converged) nonConvergedCount++;
      if (fit.hitBound) boundHitCount++;

      const finalB0 = fit.b0Ppm;
      b0Out[v] = finalB0;
      amideAmpOut[v] = fit.amideAmpPct;
      noeAmpOut[v] = fit.noeAmpPct;
      if (is4Pool) mtAmpOut[v] = fit.mtAmpPct;
      waterFwhmOut[v] = fit.waterFwhmPpm;
      fitRmseOut[v] = fit.rmse;
      validCount++;

      wholeBucket.b0.push(finalB0);
      wholeBucket.amideAmp.push(fit.amideAmpPct);
      wholeBucket.noeAmp.push(fit.noeAmpPct);
      if (is4Pool) wholeBucket.mtAmp.push(fit.mtAmpPct);
      wholeBucket.waterFwhm.push(fit.waterFwhmPpm);
      wholeBucket.fitRmse.push(fit.rmse);

      if (roiBucket) {
        roiBucket.b0.push(finalB0);
        roiBucket.amideAmp.push(fit.amideAmpPct);
        roiBucket.noeAmp.push(fit.noeAmpPct);
        if (is4Pool) roiBucket.mtAmp.push(fit.mtAmpPct);
        roiBucket.waterFwhm.push(fit.waterFwhmPpm);
        roiBucket.fitRmse.push(fit.rmse);
      }

      if (Number.isFinite(fit.mtrRexAmidePct)) {
        mtrRexAmideOut[v] = fit.mtrRexAmidePct;
        rexValidCount++;
        wholeBucket.mtrRexAmide.push(fit.mtrRexAmidePct);
        if (roiBucket) roiBucket.mtrRexAmide.push(fit.mtrRexAmidePct);
      } else {
        rexExcludedCount++;
      }

      // Companion B0-corrected MTRasym at +3.5 ppm using final model B0
      const wPos = 3.5 + finalB0;
      const wNeg = -3.5 + finalB0;
      if (wNeg >= minOffsetPpm - 1e-9 && wPos <= maxOffsetPpm + 1e-9) {
        const zp = evalSmoothingSpline(uniqueOffsets, splineWs, wPos);
        const zn = evalSmoothingSpline(uniqueOffsets, splineWs, wNeg);
        const mtr35 = 100 * (zn - zp);
        mtrAsymOut[v] = mtr35;
        wholeBucket.mtrAsym.push(mtr35);
        if (roiBucket) roiBucket.mtrAsym.push(mtr35);
      }

      // Accumulate measured B0-corrected Z-spectrum & B0-centered model curve on plotGrid
      const shiftedModelGrid = new Float64Array(nPlot);
      for (let i = 0; i < nPlot; i++) {
        const wq = plotGrid[i] + finalB0;
        shiftedModelGrid[i] = wq;
        if (wq >= minOffsetPpm - 1e-9 && wq <= maxOffsetPpm + 1e-9) {
          zPlotSum[i] += evalSmoothingSpline(uniqueOffsets, splineWs, wq);
          zPlotCount[i]++;
        }
      }
      const modelVals = evalMultiPoolLorentzian(shiftedModelGrid, fit.params, lorentzianModel);
      for (let i = 0; i < nPlot; i++) {
        fitPlotSum[i] += modelVals[i];
        fitPlotCount[i]++;
      }
      for (let i = 0; i < nPos; i++) {
        const wp = posOffsets[i];
        const qPos = wp + finalB0;
        const qNeg = -wp + finalB0;
        if (qNeg >= minOffsetPpm - 1e-9 && qPos <= maxOffsetPpm + 1e-9) {
          const zp = evalSmoothingSpline(uniqueOffsets, splineWs, qPos);
          const zn = evalSmoothingSpline(uniqueOffsets, splineWs, qNeg);
          asymPlotSum[i] += 100 * (zn - zp);
          asymPlotCount[i]++;
        }
      }
    }
  }

  if (onProgress) onProgress(1);

  if (validCount === 0) {
    throw new Error(
      "No valid voxels remained after B0 correction and shifted-domain coverage checks. " +
        "Check frequency offsets, B0 map units (ppm), or target offset."
    );
  }

  // Build ROI summary rows (Whole Mask + sorted ROI labels if mask provided)
  const formatBucket = (bucket, regionName) => {
    const b0Stats = summarizeValues(bucket.b0);
    const asymStats = summarizeValues(bucket.mtrAsym);
    const row = {
      region: regionName,
      maskVoxels: bucket.maskVoxels,
      validVoxels: b0Stats.count,
      b0MedianPpm: b0Stats.median,
      b0MeanPpm: b0Stats.mean,
      b0IqrPpm: b0Stats.iqr,
      mtrAsymMedianPct: asymStats.median,
      mtrAsymMeanPct: asymStats.mean,
      mtrAsymSdPct: asymStats.sd,
      mtrAsymIqrPct: asymStats.iqr,
    };
    if (analysisMode === "asymmetry") {
      const rexStats = summarizeValues(bucket.mtrRex);
      const zStats = summarizeValues(bucket.zTarget);
      row.rexValidVoxels = rexStats.count;
      row.mtrRexMedianPct = rexStats.median;
      row.mtrRexMeanPct = rexStats.mean;
      row.mtrRexIqrPct = rexStats.iqr;
      row.zTargetMedian = zStats.median;
    } else {
      const amideStats = summarizeValues(bucket.amideAmp);
      const noeStats = summarizeValues(bucket.noeAmp);
      const rexAmideStats = summarizeValues(bucket.mtrRexAmide);
      const fwhmStats = summarizeValues(bucket.waterFwhm);
      const rmseStats = summarizeValues(bucket.fitRmse);
      row.amideMedianPct = amideStats.median;
      row.amideMeanPct = amideStats.mean;
      row.noeMedianPct = noeStats.median;
      row.noeMeanPct = noeStats.mean;
      if (is4Pool) {
        const mtStats = summarizeValues(bucket.mtAmp);
        row.mtMedianPct = mtStats.median;
        row.mtMeanPct = mtStats.mean;
      }
      row.rexValidVoxels = rexAmideStats.count;
      row.mtrRexAmideMedianPct = rexAmideStats.median;
      row.waterFwhmMedianPpm = fwhmStats.median;
      row.fitRmseMedian = rmseStats.median;
    }
    return row;
  };

  const roiSummary = [formatBucket(wholeBucket, "Whole Mask")];
  if (mask) {
    const sortedLabels = Array.from(roiBuckets.keys())
      .filter((k) => k > 0)
      .sort((a, b) => a - b);
    for (const lbl of sortedLabels) {
      roiSummary.push(formatBucket(roiBuckets.get(lbl), `ROI ${lbl}`));
    }
  }

  // Build spectrum plot series
  const zSpectrum = {
    offsetsPpm: Array.from(plotGrid, (w) => Number(w.toFixed(4))),
    meanZ: Array.from(zPlotSum, (s, i) => (zPlotCount[i] > 0 ? s / zPlotCount[i] : NaN)),
    validCounts: Array.from(zPlotCount),
    meanFitZ: isLorentzian
      ? Array.from(fitPlotSum, (s, i) => (fitPlotCount[i] > 0 ? s / fitPlotCount[i] : NaN))
      : null,
  };
  const mtrAsymSpectrum = {
    offsetsPpm: posOffsets.map((w) => Number(w.toFixed(4))),
    meanMtrAsymPct: Array.from(asymPlotSum, (s, i) => (asymPlotCount[i] > 0 ? s / asymPlotCount[i] : NaN)),
    validCounts: Array.from(asymPlotCount),
  };

  const maps = {
    m0: m0Out,
    b0Ppm: b0Out,
    mtrAsymPct: mtrAsymOut,
  };
  if (analysisMode === "asymmetry") {
    maps.mtrRexPct = mtrRexOut;
    maps.zTarget = zTargetOut;
  } else {
    maps.amideAmpPct = amideAmpOut;
    maps.noeAmpPct = noeAmpOut;
    if (is4Pool) maps.mtAmpPct = mtAmpOut;
    maps.mtrRexAmidePct = mtrRexAmideOut;
    maps.waterFwhmPpm = waterFwhmOut;
    maps.fitRmse = fitRmseOut;
  }

  const warnings = [];
  if (outOfRangeCount > 0) {
    warnings.push(
      `${outOfRangeCount} masked voxel(s) excluded from target ±${targetOffsetPpm} ppm because B0 shift pushed sampling outside [${minOffsetPpm}, ${maxOffsetPpm}] ppm.`
    );
  }
  if (rexExcludedCount > 0) {
    warnings.push(
      `${rexExcludedCount} voxel(s) excluded from MTRrex because Z < ${MIN_REX_Z} near saturation.`
    );
  }
  if (invalidB0Count > 0) {
    warnings.push(`${invalidB0Count} voxel(s) excluded due to non-finite or unbracketed B0 estimate.`);
  }
  if (edgePinnedB0Count > 0) {
    warnings.push(
      `${edgePinnedB0Count} voxel(s) had B0 estimates pinned at the ±${b0SearchRangePpm} ppm search boundary; increase Max |ΔB0| search range if field inhomogeneity exceeds this limit.`
    );
  }
  if (isLorentzian && invalidFitCount > 0) {
    warnings.push(`${invalidFitCount} voxel(s) excluded due to non-finite Lorentzian fit residual.`);
  }
  if (isLorentzian && boundHitCount > 0) {
    warnings.push(`${boundHitCount} of ${validCount} fitted voxel(s) reached a Lorentzian parameter bound.`);
  }
  if (isLorentzian && nonConvergedCount > 0) {
    warnings.push(`${nonConvergedCount} voxel(s) did not satisfy strict LM convergence tolerance.`);
  }

  return {
    analysisMode,
    b0Method,
    lorentzianModel: isLorentzian ? lorentzianModel : null,
    targetOffsetPpm: analysisMode === "asymmetry" ? targetOffsetPpm : 3.5,
    dims: [nx, ny, nz],
    maps,
    roiSummary,
    zSpectrum,
    mtrAsymSpectrum,
    diagnostics: {
      totalVoxels: nVoxels,
      maskedVoxels: totalSelected,
      validVoxels: validCount,
      rexValidVoxels: rexValidCount,
      outOfRangeVoxels: outOfRangeCount,
      rexExcludedVoxels: rexExcludedCount,
      nonFiniteSampleVoxels: nonFiniteSampleCount,
      invalidB0Voxels: invalidB0Count,
      edgePinnedB0Voxels: edgePinnedB0Count,
      invalidFitVoxels: invalidFitCount,
      boundHitVoxels: boundHitCount,
      nonConvergedVoxels: nonConvergedCount,
      m0FrameIndices: Array.from(m0Indices),
      m0OffsetsPpm: offsetPlan.m0Offsets,
      uniqueSaturationOffsets: nUnique,
      mergedDuplicateFrames: offsetPlan.mergedDuplicateFrames,
      minOffsetPpm,
      maxOffsetPpm,
      maxM0: maxFinitePosM0,
      autoThreshold: mask ? null : autoThreshold,
    },
    warnings,
  };
}
