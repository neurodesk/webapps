// Exact port of UCL/PETPVC v1.2.12 GTM, RBV, Iterative Yang (IY), and Richardson-Lucy (RL)
// (lib/petpvc{GTM,RoussetPVC,RBVPVC,FuzzyCorrection,IterativeYangPVC,RLPVC}ImageFilter.txx, Apache-2.0).
import { createGaussianConvolver } from './gaussian.js';
import { MAX_CONDITION_NUMBER, factorSvd, solveFromFactor, solveSvd } from './linalg.js';

export const METHODS = Object.freeze(['IY', 'RBV', 'GTM', 'RL']);
export const DEFAULT_ITERATIONS = 10;
export const MIN_ITERATIONS = 1;
export const MAX_IY_ITERATIONS = 50;
export const MAX_RL_ITERATIONS = 100;

// Exact ITK v5.4.8 DivideImageFilter almost-zero threshold: 0.1 * FLT_EPSILON (itkArithmeticOpsFunctors.h:144-155).
export const ITK_DIVIDE_EPS = 0.1 * (2 ** -23); // 1.1920928955078125e-8
const RL_BASE_THRESHOLD = Math.fround(1e-4);

function regionCountOf(mask) {
  return mask.kind === 'discrete' ? mask.labelIds.length : mask.regionCount;
}

/** Lazily obtain dense 1-byte-per-voxel region indices for discrete masks (avoids Map.get in tight loops). */
function discreteIndicesOf(mask) {
  if (mask.regionIndices) return mask.regionIndices;
  const labels = mask.labels;
  const idxByLabel = mask.indexByLabel;
  const n = labels.length;
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    const r = idxByLabel.get(labels[i]);
    indices[i] = r === undefined ? 255 : r;
  }
  mask.regionIndices = indices;
  return indices;
}

/** Extract region `r` into a reusable `Float32Array(n)`. */
function fillRegionBuffer(mask, r, out) {
  const n = out.length;
  if (mask.kind === 'discrete') {
    const indices = discreteIndicesOf(mask);
    for (let i = 0; i < n; i++) {
      out[i] = indices[i] === r ? 1.0 : 0.0;
    }
  } else {
    const start = r * n;
    out.set(mask.data.subarray(start, start + n));
  }
}

/** Compute ordinary ROI membership sums `sum_x M_r(x)` and ordinary ROI means `sum_x (img * M_r) / sum_x M_r`. */
export function computeRegionStats(image, mask) {
  const R = regionCountOf(mask);
  const n = image.length;
  const sums = new Float64Array(R);
  const weightedSums = new Float64Array(R);

  if (mask.kind === 'discrete') {
    const indices = discreteIndicesOf(mask);
    for (let i = 0; i < n; i++) {
      const r = indices[i];
      if (r < R) {
        sums[r] += 1.0;
        weightedSums[r] += image[i];
      }
    }
  } else {
    const data = mask.data;
    for (let r = 0; r < R; r++) {
      const base = r * n;
      let s = 0.0;
      let ws = 0.0;
      for (let i = 0; i < n; i++) {
        const m = data[base + i];
        s += m;
        ws += image[i] * m;
      }
      sums[r] = s;
      weightedSums[r] = ws;
    }
  }

  const means = new Float64Array(R);
  for (let r = 0; r < R; r++) {
    means[r] = sums[r] > 0 ? weightedSums[r] / sums[r] : 0.0;
  }
  return { sums, weightedSums, means };
}

/** Build `pseudoPet(x) = sum_r coeffs[r] * M_r(x)` in float32 (matching upstream Add/Multiply pipeline), guarding Float32 overflow. */
function synthesizePseudoPet(mask, coeffs, out) {
  const R = regionCountOf(mask);
  const n = out.length;
  const c32 = new Float32Array(R);
  for (let r = 0; r < R; r++) {
    const narrowed = Math.fround(coeffs[r]);
    if (!Number.isFinite(narrowed)) {
      throw new Error(
        `Regional coefficient ${r + 1} (${coeffs[r]}) overflows IEEE-754 float32 range during pseudo-PET synthesis. Rescale PET intensities to physical units (e.g., Bq/mL or SUV) and retry.`,
      );
    }
    c32[r] = narrowed;
  }

  if (mask.kind === 'discrete') {
    const indices = discreteIndicesOf(mask);
    for (let i = 0; i < n; i++) {
      const r = indices[i];
      out[i] = r < R ? c32[r] : 0.0;
    }
  } else {
    const data = mask.data;
    out.fill(0);
    for (let r = 0; r < R; r++) {
      const c = c32[r];
      if (c === 0) continue;
      const base = r * n;
      for (let i = 0; i < n; i++) {
        const next = Math.fround(out[i] + Math.fround(c * data[base + i]));
        if (!Number.isFinite(next)) {
          throw new Error(
            'Pseudo-PET synthesis overflowed IEEE-754 float32 range. Rescale PET intensities to physical units and retry.',
          );
        }
        out[i] = next;
      }
    }
  }
}

/**
 * Yang voxel-wise ratio update: `out[i] = pet[i] * (pseudoPet[i] / blurredPseudoPet[i])`.
 * Safety departure from upstream ITK DivideImageFilter: where `|blurredPseudoPet| <= 0.1 * FLT_EPSILON`,
 * writes `0` instead of `FLT_MAX * pet` (preventing `+Inf` and cascading `NaN`), and refuses non-finite overflow.
 */
function applyYangRatio(pet, pseudoPet, blurredPseudoPet, out) {
  const n = pet.length;
  let zeroDenominatorVoxels = 0;
  for (let i = 0; i < n; i++) {
    const denom = blurredPseudoPet[i];
    if (!Number.isFinite(denom)) {
      throw new Error('Blurred pseudo-PET overflowed IEEE-754 float32 range. Rescale PET intensities and retry.');
    }
    if (Math.abs(denom) <= ITK_DIVIDE_EPS) {
      out[i] = 0.0;
      zeroDenominatorVoxels++;
    } else {
      const val = Math.fround(pet[i] * Math.fround(pseudoPet[i] / denom));
      if (!Number.isFinite(val)) {
        throw new Error('Voxel-wise PVC ratio overflowed IEEE-754 float32 range. Rescale PET intensities and retry.');
      }
      out[i] = val;
    }
  }
  return zeroDenominatorVoxels;
}

/**
 * Compute Geometric Transfer Matrix (GTM) and solved regional activities matching
 * `petpvcGTMImageFilter.txx` and `petpvcRoussetPVCImageFilter.txx`.
 *
 * For row `i`: `H_i = blur(M_i)`, `D_i = sum_x H_i(x)`.
 * `G[i, j] = sum_x (H_i(x) * M_j(x)) / D_i`, `b[i] = sum_x (P(x) * M_i(x)) / D_i`.
 */
export function runGtm({
  pet,
  mask,
  dims,
  spacingMm,
  fwhmMm,
  maxConditionNumber = MAX_CONDITION_NUMBER,
  onProgress = () => {},
}) {
  const R = regionCountOf(mask);
  const n = pet.length;
  const convolver = createGaussianConvolver(dims, spacingMm, fwhmMm);
  const { sums: regionSums, weightedSums, means: rawMeans } = computeRegionStats(pet, mask);

  const gtmMatrix = new Float64Array(R * R);
  const blurredRegionSums = new Float64Array(R);
  const gtmObservations = new Float64Array(R);

  const regionBuf = new Float32Array(n);
  const blurredBuf = new Float32Array(n);
  const discreteIndices = mask.kind === 'discrete' ? discreteIndicesOf(mask) : null;

  for (let i = 0; i < R; i++) {
    onProgress(0.05 + 0.8 * (i / R), `Computing GTM row ${i + 1} of ${R}…`);
    fillRegionBuffer(mask, i, regionBuf);
    convolver.blur(regionBuf, blurredBuf);

    let sumTarget = 0.0;
    for (let v = 0; v < n; v++) sumTarget += blurredBuf[v];
    if (sumTarget <= 0) {
      throw new Error(`Region ${i + 1} has zero blurred sum and cannot be inverted in GTM.`);
    }
    blurredRegionSums[i] = sumTarget;
    gtmObservations[i] = weightedSums[i] / sumTarget;

    if (discreteIndices) {
      const rowAcc = new Float64Array(R);
      for (let v = 0; v < n; v++) {
        const j = discreteIndices[v];
        if (j < R) rowAcc[j] += blurredBuf[v];
      }
      const rowOff = i * R;
      for (let j = 0; j < R; j++) {
        gtmMatrix[rowOff + j] = rowAcc[j] / sumTarget;
      }
    } else {
      const data = mask.data;
      const rowOff = i * R;
      for (let j = 0; j < R; j++) {
        const base = j * n;
        let dot = 0.0;
        for (let v = 0; v < n; v++) {
          dot += blurredBuf[v] * data[base + v];
        }
        gtmMatrix[rowOff + j] = dot / sumTarget;
      }
    }
  }

  onProgress(0.9, 'Solving GTM linear system…');
  const { solution: correctedMeans, conditionNumber, rank } = solveSvd(
    gtmMatrix,
    gtmObservations,
    R,
    { maxConditionNumber, label: 'GTM matrix' },
  );

  onProgress(1.0, 'GTM complete');
  return {
    method: 'GTM',
    regionSums,
    blurredRegionSums,
    rawMeans,
    gtmObservations,
    correctedMeans,
    gtmMatrix,
    regionCount: R,
    conditionNumber,
    rank,
    warnings: [],
  };
}

/**
 * Region-Based Voxel-wise (RBV) PVC matching `petpvcRBVPVCImageFilter.txx`:
 * computes GTM coefficients, builds pseudo-PET, blurs, and applies Yang ratio to original PET.
 */
export function runRbv({
  pet,
  mask,
  dims,
  spacingMm,
  fwhmMm,
  maxConditionNumber = MAX_CONDITION_NUMBER,
  onProgress = () => {},
}) {
  const gtm = runGtm({
    pet,
    mask,
    dims,
    spacingMm,
    fwhmMm,
    maxConditionNumber,
    onProgress: (p, msg) => onProgress(p * 0.8, msg),
  });

  onProgress(0.85, 'Applying RBV voxel-wise correction…');
  const n = pet.length;
  const convolver = createGaussianConvolver(dims, spacingMm, fwhmMm);
  const pseudoPet = new Float32Array(n);
  const blurredPseudoPet = new Float32Array(n);
  const correctedPet = new Float32Array(n);

  synthesizePseudoPet(mask, gtm.correctedMeans, pseudoPet);
  convolver.blur(pseudoPet, blurredPseudoPet);
  const zeroDenominatorVoxels = applyYangRatio(pet, pseudoPet, blurredPseudoPet, correctedPet);

  const { means: correctedMeans } = computeRegionStats(correctedPet, mask);
  const warnings = [];
  if (zeroDenominatorVoxels > 0) {
    warnings.push(
      `Set ${zeroDenominatorVoxels.toLocaleString()} voxel${zeroDenominatorVoxels === 1 ? '' : 's'} with near-zero blurred pseudo-PET (|denom| <= 1.19e-8) to 0 instead of upstream ITK's FLT_MAX overflow.`,
    );
  }
  onProgress(1.0, 'RBV complete');

  return {
    method: 'RBV',
    correctedPet,
    regionSums: gtm.regionSums,
    blurredRegionSums: gtm.blurredRegionSums,
    rawMeans: gtm.rawMeans,
    gtmObservations: gtm.gtmObservations,
    gtmCorrectedMeans: gtm.correctedMeans,
    correctedMeans,
    gtmMatrix: gtm.gtmMatrix,
    regionCount: gtm.regionCount,
    conditionNumber: gtm.conditionNumber,
    rank: gtm.rank,
    zeroDenominatorVoxels,
    warnings,
  };
}

/**
 * Compute fuzzy overlap correction matrix `F[i, j] = sum_x (M_i * M_j) / sum_x M_i`
 * matching `petpvcFuzzyCorrectionFilter.txx`. Identity for mutually exclusive discrete masks.
 */
function computeFuzzyMatrix(mask, regionSums) {
  const R = regionCountOf(mask);
  const F = new Float64Array(R * R);
  if (mask.kind === 'discrete') {
    for (let i = 0; i < R; i++) F[i * R + i] = 1.0;
    return F;
  }
  const n = mask.data.length / R;
  const data = mask.data;
  for (let i = 0; i < R; i++) {
    const baseI = i * n;
    const sumI = regionSums[i];
    if (sumI <= 0) {
      throw new Error(`Region ${i + 1} has zero sum, i.e. no voxels in mask. Remove this region.`);
    }
    const rowOff = i * R;
    for (let j = i; j < R; j++) {
      const baseJ = j * n;
      let dot = 0.0;
      for (let v = 0; v < n; v++) dot += data[baseI + v] * data[baseJ + v];
      F[rowOff + j] = dot / sumI;
      if (j !== i) F[j * R + i] = dot / regionSums[j];
    }
  }
  return F;
}

/**
 * Iterative Yang (IY) PVC matching `petpvcIterativeYangPVCImageFilter.txx` (and `pvc_diy` for discrete masks).
 * Factors the fuzzy overlap matrix ONCE via Jacobi SVD and reuses it across all iterations.
 */
export function runIy({
  pet,
  mask,
  dims,
  spacingMm,
  fwhmMm,
  iterations = DEFAULT_ITERATIONS,
  maxConditionNumber = MAX_CONDITION_NUMBER,
  onProgress = () => {},
}) {
  if (!Number.isSafeInteger(iterations) || iterations < MIN_ITERATIONS || iterations > MAX_IY_ITERATIONS) {
    throw new Error(`IY iterations must be an integer from ${MIN_ITERATIONS} to ${MAX_IY_ITERATIONS}.`);
  }
  const R = regionCountOf(mask);
  const n = pet.length;
  const convolver = createGaussianConvolver(dims, spacingMm, fwhmMm);
  const initialStats = computeRegionStats(pet, mask);
  const regionSums = initialStats.sums;
  const rawMeans = initialStats.means;

  const fuzzyMatrix = computeFuzzyMatrix(mask, regionSums);
  let conditionNumber = 1.0;
  let fuzzyFactor = null;
  if (mask.kind !== 'discrete') {
    // Factor once (O(R^3)) so every iteration solves in O(R^2) without redundant SVDs.
    fuzzyFactor = factorSvd(fuzzyMatrix, R, { maxConditionNumber, label: 'Fuzzy overlap matrix' });
    conditionNumber = fuzzyFactor.conditionNumber;
  }

  let estimate = new Float32Array(pet);
  const nextEstimate = new Float32Array(n);
  const pseudoPet = new Float32Array(n);
  const blurredPseudoPet = new Float32Array(n);
  const currentMeans = new Float64Array(R);
  const updatedCoefs = new Float64Array(R);
  let lastZeroDenom = 0;
  let maxZeroDenom = 0;

  for (let k = 1; k <= iterations; k++) {
    onProgress(0.05 + 0.9 * ((k - 1) / iterations), `Iterative Yang iteration ${k} of ${iterations}…`);
    const stats = k === 1 ? initialStats : computeRegionStats(estimate, mask);
    for (let i = 0; i < R; i++) {
      // Exact upstream clamping: max(sum / regSize, 0.0) before fuzzy solve; solved coefficients remain unclamped.
      const m = stats.weightedSums[i] / regionSums[i];
      currentMeans[i] = m > 0.0 ? m : 0.0;
    }

    if (fuzzyFactor) {
      const solved = solveFromFactor(fuzzyFactor, currentMeans);
      updatedCoefs.set(solved.solution);
    } else {
      updatedCoefs.set(currentMeans);
    }

    synthesizePseudoPet(mask, updatedCoefs, pseudoPet);
    convolver.blur(pseudoPet, blurredPseudoPet);
    lastZeroDenom = applyYangRatio(pet, pseudoPet, blurredPseudoPet, nextEstimate);
    if (lastZeroDenom > maxZeroDenom) maxZeroDenom = lastZeroDenom;
    estimate.set(nextEstimate);
  }

  const { means: correctedMeans } = computeRegionStats(estimate, mask);
  const warnings = [];
  if (lastZeroDenom > 0) {
    warnings.push(
      `Set ${lastZeroDenom.toLocaleString()} voxel${lastZeroDenom === 1 ? '' : 's'} with near-zero blurred pseudo-PET (|denom| <= 1.19e-8) to 0 instead of upstream ITK's FLT_MAX/NaN overflow.`,
    );
  } else if (maxZeroDenom > 0) {
    warnings.push(
      `Clamped up to ${maxZeroDenom.toLocaleString()} near-zero blurred pseudo-PET voxel${maxZeroDenom === 1 ? '' : 's'} (|denom| <= 1.19e-8) to 0 in earlier iterations (0 in final iteration).`,
    );
  }
  onProgress(1.0, 'Iterative Yang complete');

  return {
    method: 'IY',
    correctedPet: estimate,
    regionSums,
    rawMeans,
    correctedMeans,
    finalCoefficients: updatedCoefs,
    fuzzyMatrix,
    regionCount: R,
    conditionNumber,
    zeroDenominatorVoxels: lastZeroDenom,
    warnings,
  };
}

/**
 * Richardson-Lucy (RL) mask-free deconvolution matching `petpvcRLPVCImageFilter.txx`.
 * Runs exact `iterations` steps (upstream `m_fStopCriterion` is never triggered).
 */
export function runRl({
  pet,
  mask = null,
  dims,
  spacingMm,
  fwhmMm,
  iterations = DEFAULT_ITERATIONS,
  onProgress = () => {},
}) {
  if (!Number.isSafeInteger(iterations) || iterations < MIN_ITERATIONS || iterations > MAX_RL_ITERATIONS) {
    throw new Error(`RL iterations must be an integer from ${MIN_ITERATIONS} to ${MAX_RL_ITERATIONS}.`);
  }
  const n = pet.length;
  const convolver = createGaussianConvolver(dims, spacingMm, fwhmMm);

  // Threshold negative input PET values to 0 (matching ThresholdBelow(0) -> 0)
  const petPos = new Float32Array(n);
  let clippedNegatives = 0;
  for (let i = 0; i < n; i++) {
    if (pet[i] > 0) petPos[i] = pet[i];
    else {
      petPos[i] = 0.0;
      if (pet[i] < 0) clippedNegatives++;
    }
  }

  const estimate = new Float32Array(petPos);
  const blurred = new Float32Array(n);
  const ratio = new Float32Array(n);
  const reblurred = new Float32Array(n);
  const logLikelihoods = [];

  for (let k = 1; k <= iterations; k++) {
    onProgress(0.05 + 0.9 * ((k - 1) / iterations), `Richardson-Lucy iteration ${k} of ${iterations}…`);
    convolver.blur(estimate, blurred);

    let maxBlurred = -Infinity;
    for (let i = 0; i < n; i++) {
      if (blurred[i] > maxBlurred) maxBlurred = blurred[i];
    }
    // Exact float32 threshold matching petpvcRLPVCImageFilter.txx:46-61 (`float` constant and product).
    const scaledMax = Math.fround(Math.fround(maxBlurred) * RL_BASE_THRESHOLD);
    const zeroThresh = Math.max(Math.min(RL_BASE_THRESHOLD, scaledMax), 0.0);

    for (let i = 0; i < n; i++) {
      const b = blurred[i];
      ratio[i] = b > zeroThresh ? Math.fround(petPos[i] / b) : 0.0;
    }

    convolver.blur(ratio, reblurred);

    let logLik = 0.0;
    for (let i = 0; i < n; i++) {
      const updated = Math.fround(estimate[i] * reblurred[i]);
      if (!Number.isFinite(updated)) {
        throw new Error('Richardson-Lucy update overflowed IEEE-754 float32 range. Rescale PET intensities and retry.');
      }
      estimate[i] = updated;
      if (updated > 0.0) {
        logLik += petPos[i] * Math.log(updated) - updated;
      }
    }
    logLikelihoods.push(logLik);
  }

  let regionSums = null;
  let rawMeans = null;
  let correctedMeans = null;
  if (mask) {
    const rawStats = computeRegionStats(pet, mask);
    const corrStats = computeRegionStats(estimate, mask);
    regionSums = rawStats.sums;
    rawMeans = rawStats.means;
    correctedMeans = corrStats.means;
  }

  const warnings = [];
  if (clippedNegatives > 0) {
    warnings.push(
      `Clipped ${clippedNegatives.toLocaleString()} negative PET voxels to 0 before Richardson-Lucy deconvolution (matching upstream).`,
    );
  }
  onProgress(1.0, 'Richardson-Lucy complete');

  return {
    method: 'RL',
    correctedPet: estimate,
    regionSums,
    rawMeans,
    correctedMeans,
    regionCount: mask ? regionCountOf(mask) : 0,
    logLikelihoods,
    warnings,
  };
}
