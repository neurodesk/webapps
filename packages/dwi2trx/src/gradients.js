// FSL diffusion gradients: a bval row of V b-values and a bvec file of three rows of V values.
// The b0 rule is the one of the exes/dwi/gradients crate (`B0_THRESHOLD`, `Gradients::is_b0`).

import { parseBval, parseNumbers } from '@neurodesk/webapp-components/file-io/gradients';

/** A volume with b below this value (s/mm²) is a b0, as FSL dtifit and the gradients crate count them. */
export const B0_THRESHOLD = 50;

// The bval parser lives in the shared file-io package; re-exported so callers of this module do not change.
export { parseBval, parseNumbers };

const EXPLICIT_NAN = /^[+-]?nan$/i;

function splitTokens(text) {
  return text
    .trim()
    .split(/[\s,;]+/)
    .filter((s) => s.length > 0);
}

/**
 * Parses and validates an FSL bval/bvec pair: non-empty, finite, non-negative b-values, and
 * gradient directions in either 3 × N (FSL) or transposed N × 3 layout (whitespace or comma
 * separated). Explicit NaN directions on b0 volumes (b < B0_THRESHOLD) are normalised to
 * [0, 0, 0]; malformed tokens and non-finite directions on weighted volumes are refused.
 * @returns {{ bvals: number[], bvecs: [number[], number[], number[]] }}
 */
export function parseBvalBvec(bvalText, bvecText) {
  const bvals = parseBval(bvalText);
  const rawRows = bvecText
    .trim()
    .split(/\r?\n/)
    .map((row) => row.trim())
    .filter((row) => row.length > 0)
    .map(splitTokens);
  const count = bvals.length;
  let rawX;
  let rawY;
  let rawZ;
  if (rawRows.length === 3 && rawRows.every((row) => row.length === count)) {
    [rawX, rawY, rawZ] = rawRows;
  } else if (rawRows.length === count && rawRows.every((row) => row.length === 3)) {
    rawX = rawRows.map((row) => row[0]);
    rawY = rawRows.map((row) => row[1]);
    rawZ = rawRows.map((row) => row[2]);
  } else if (rawRows.length === 3) {
    const bad = rawRows.find((row) => row.length !== count);
    throw new Error(`bvec row has ${bad.length} values but bval lists ${count} directions.`);
  } else {
    throw new Error(`bvec must have 3 rows (x/y/z) or ${count} rows of 3, found ${rawRows.length}.`);
  }
  const xs = new Array(count);
  const ys = new Array(count);
  const zs = new Array(count);
  for (let i = 0; i < count; i += 1) {
    const tokens = [rawX[i], rawY[i], rawZ[i]];
    const nums = tokens.map(Number);
    if (nums.every(Number.isFinite)) {
      [xs[i], ys[i], zs[i]] = nums;
      continue;
    }
    const invalidToken = tokens.find((tok, idx) => !Number.isFinite(nums[idx]) && !EXPLICIT_NAN.test(tok));
    if (invalidToken !== undefined) {
      throw new Error(`bvec contains invalid non-numeric or non-finite value "${invalidToken}".`);
    }
    if (isB0(bvals[i])) {
      xs[i] = 0;
      ys[i] = 0;
      zs[i] = 0;
      continue;
    }
    throw new Error('bvec contains non-numeric or non-finite values.');
  }
  return { bvals, bvecs: [xs, ys, zs] };
}

/** Validates a bval/bvec pair and returns its gradient-direction count. */
export function countDirections(bvalText, bvecText) {
  return parseBvalBvec(bvalText, bvecText).bvals.length;
}

/** The first b0 volume, as dtifit counts them (b < 50), or the first volume when none is. */
export function b0Index(bvalText) {
  return Math.max(0, parseNumbers(bvalText).findIndex(isB0));
}

/** Whether a volume with this b-value is a b0 (b < B0_THRESHOLD). */
export function isB0(b) {
  return b < B0_THRESHOLD;
}

/**
 * The b0 volumes of a series, or every volume of a series without b-values (`bvals` null).
 * Throws when a b-value is not finite and non-negative, or when no volume is a b0.
 * @returns {number[]}
 */
export function b0Volumes(bvals, frames) {
  if (!bvals) return Array.from({ length: frames }, (_, i) => i);
  if (!bvals.every((value) => Number.isFinite(value) && value >= 0)) {
    throw new Error('The bval file must contain finite non-negative b-values.');
  }
  const b0 = bvals.flatMap((b, i) => (isB0(b) ? [i] : []));
  if (!b0.length) throw new Error(`The bval file lists no b0 volume (b < ${B0_THRESHOLD} s/mm²).`);
  return b0;
}
