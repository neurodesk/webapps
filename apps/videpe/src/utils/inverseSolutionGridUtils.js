// Pure source-grid geometry and inverse-solution method detection helpers.
// Kept free of @niivue/niivue and DOM globals so FieldTrip .mat parsing can run inside a Web Worker.

import {
  median,
  euclideanDistance,
  vectorSubtract,
  vectorAdd,
  dotProduct,
  crossProduct,
  vectorLength,
  matrixTrans,
  matrixInverse,
  matrixMul,
} from '@/utils/arrayAndMatrixMathUtils';

export function estimateGridSpacing(positions, sampleSize = 200) {
  const nSources = positions.length;
  const step = Math.max(1, Math.floor(positions.length / sampleSize));
  const nearestDistances = [];
  for (let i = 0; i < nSources; i += step) {
    let nearest = Infinity;
    for (let j = 0; j < nSources; j++) {
      if (j === i) continue;
      const d = euclideanDistance(positions[i], positions[j]);
      nearest = Math.min(nearest, d);
    }
    nearestDistances.push(nearest);
  }

  return median(nearestDistances);
}

export function isParallel(a, b) {
  return vectorLength(crossProduct(a, b)) < 1e-6 * vectorLength(a) * vectorLength(b);
}

export function isCoplanar(a, b, c) {
  const tripleProduct = dotProduct(a, crossProduct(b, c));
  return Math.abs(tripleProduct) < 1e-6 * vectorLength(a) * vectorLength(b) * vectorLength(c);
}

export function pickIndependentBasis(offsets) {
  const nVectors = offsets.length;
  for (let a = 0; a < nVectors; a++) {
    for (let b = a + 1; b < nVectors; b++) {
      if (isParallel(offsets[a], offsets[b])) continue;
      for (let c = b + 1; c < nVectors; c++) {
        if (isCoplanar(offsets[a], offsets[b], offsets[c])) continue;
        return [offsets[a], offsets[b], offsets[c]];
      }
    }
  }
  return null;
}

export function findSourceGridBasis(sourcePositions) {
  if (sourcePositions.length < 4) return null;
  const gridSpacing = estimateGridSpacing(sourcePositions);
  const tolerance = gridSpacing * 0.1;

  for (const anchor of sourcePositions) {
    const offsets = [];
    for (const point of sourcePositions) {
      if (point === anchor) continue;
      const offset = vectorSubtract(point, anchor);
      if (Math.abs(vectorLength(offset) - gridSpacing) <= tolerance) {
        offsets.push(offset);
      }
    }
    const basis = pickIndependentBasis(offsets);
    if (basis) return { anchor, basis, gridSpacing };
  }
  return null;
}

export function mapPositionsToGridIndices(sourcePositions, anchor, basis) {
  const basisTransposed = matrixTrans(basis);
  const basisInverted = matrixInverse(basisTransposed);

  const sourceVolumeIndices = [];
  let iMin = Infinity;
  let jMin = Infinity;
  let kMin = Infinity;
  let iMax = -Infinity;
  let jMax = -Infinity;
  let kMax = -Infinity;
  for (let iSource = 0; iSource < sourcePositions.length; iSource++) {
    const source = sourcePositions[iSource];
    const offset = vectorSubtract(source, anchor);
    let [i, j, k] = matrixMul(
      basisInverted,
      offset.map((coord) => [coord])
    ).map((coord) => coord[0]);

    i = Math.round(i);
    j = Math.round(j);
    k = Math.round(k);

    sourceVolumeIndices.push([i, j, k]);

    if (i < iMin) iMin = i;
    if (j < jMin) jMin = j;
    if (k < kMin) kMin = k;

    if (i > iMax) iMax = i;
    if (j > jMax) jMax = j;
    if (k > kMax) kMax = k;
  }

  for (let iSource = 0; iSource < sourceVolumeIndices.length; iSource++) {
    sourceVolumeIndices[iSource] = vectorSubtract(sourceVolumeIndices[iSource], [iMin, jMin, kMin]);
  }

  const gridDimensions = [iMax - iMin + 1, jMax - jMin + 1, kMax - kMin + 1];
  const minCorner = [iMin, jMin, kMin];

  return { sourceVolumeIndices, gridDimensions, minCorner };
}

export function buildAffineMatrix(anchor, basis, minCorner) {
  const [b1, b2, b3] = basis;
  const conds = matrixTrans(basis);
  const originOffset = matrixMul(
    conds,
    minCorner.map((m) => [m])
  ).map((row) => row[0]);
  const origin = vectorAdd(anchor, originOffset);

  return [
    [b1[0], b2[0], b3[0], origin[0]],
    [b1[1], b2[1], b3[1], origin[1]],
    [b1[2], b2[2], b3[2], origin[2]],
    [0, 0, 0, 1],
  ];
}

const LCMV_WEIGHT_NORMALIZATIONS = new Map([
  ['unitnoisegain', 'unit-noise-gain'],
  ['unitnoise', 'unit-noise-gain'],
  ['arraygain', 'array-gain'],
  ['array', 'array-gain'],
  ['unitgain', 'unit-gain'],
  ['unit', 'unit-gain'],
  ['nai', 'NAI'],
]);

const LCMV_TOKEN_PATTERN = new RegExp(
  `^(${[...LCMV_WEIGHT_NORMALIZATIONS.keys()].join('|')})?lcmv$`
);

const INVERSE_SOLUTION_METHODS = [
  [/^mne$/, 'MNE'],
  [/^wmne$/, 'wMNE'],
  [/^dspm$/, 'dSPM'],
  [/^loreta$/, 'LORETA'],
  [/^eloreta$/, 'eLORETA'],
  [/^sloreta$/, 'sLORETA'],
  [/^laura$/, 'LAURA'],
];

export function detectInverseSolutionMethod(fileName) {
  const tokens = fileName.toLowerCase().split(/[^a-z0-9]+/);

  for (const token of tokens) {
    const lcmvMatch = token.match(LCMV_TOKEN_PATTERN);
    if (lcmvMatch) {
      const normalizationKey =
        lcmvMatch[1] ?? tokens.find((t) => LCMV_WEIGHT_NORMALIZATIONS.has(t));
      const normalization = LCMV_WEIGHT_NORMALIZATIONS.get(normalizationKey);
      return normalization ? `LCMV (${normalization})` : 'LCMV';
    }

    const method = INVERSE_SOLUTION_METHODS.find(([pattern]) => pattern.test(token));
    if (method) return method[1];
  }
  return null;
}
