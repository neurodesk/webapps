// PyRadiomics 3.1.0 / IBSI-compliant 3D Radiomics Feature Extractor.
// Computes all 105 Original image features used by MIC-DKFZ/radtract (pyrad_nofilter.yaml):
//   - Shape (14)
//   - First-Order (18)
//   - GLCM (22, symmetric 3D 13-angle average)
//   - GLRLM (16, 3D 13-angle average)
//   - GLSZM (16, 3D 26-connected)
//   - GLDM (14, 3D 26-neighborhood, alpha=0)
//   - NGTDM (5, 3D 26-neighborhood)

import { computeMeshMetrics } from "./marching-cubes.js";

const EPS = Number.EPSILON; // 2.220446049250313e-16, matching numpy.spacing(1)

// 13 positive 3D directions for 26-connectivity (distance = 1)
const DIRS_13 = [
  [1, 0, 0],
  [0, 1, 0],
  [0, 0, 1],
  [1, 1, 0],
  [1, -1, 0],
  [1, 0, 1],
  [1, 0, -1],
  [0, 1, 1],
  [0, 1, -1],
  [1, 1, 1],
  [1, 1, -1],
  [1, -1, 1],
  [1, -1, -1],
];

// All 26 3D neighbor offsets
const DIRS_26 = [];
for (let dz = -1; dz <= 1; dz += 1) {
  for (let dy = -1; dy <= 1; dy += 1) {
    for (let dx = -1; dx <= 1; dx += 1) {
      if (dx === 0 && dy === 0 && dz === 0) continue;
      DIRS_26.push([dx, dy, dz]);
    }
  }
}

/**
 * Exact numpy.percentile (linear interpolation) on a sorted Float64Array.
 */
function sortedPercentile(sorted, p) {
  const n = sorted.length;
  if (n === 0) return Number.NaN;
  if (n === 1) return sorted[0];
  const idx = (p / 100) * (n - 1);
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  if (lo === hi) return sorted[lo];
  const frac = idx - lo;
  return sorted[lo] + frac * (sorted[hi] - sorted[lo]);
}

/**
 * Exact Jacobi eigensolver for a 3x3 real symmetric matrix.
 * Returns eigenvalues sorted ascending [lambda_least, lambda_minor, lambda_major].
 */
function eigenValues3x3Symmetric(a00, a01, a02, a11, a12, a22) {
  const m = [
    [a00, a01, a02],
    [a01, a11, a12],
    [a02, a12, a22],
  ];
  for (let iter = 0; iter < 50; iter += 1) {
    // Find largest off-diagonal element
    let p = 0, q = 1;
    let maxVal = Math.abs(m[0][1]);
    if (Math.abs(m[0][2]) > maxVal) { maxVal = Math.abs(m[0][2]); p = 0; q = 2; }
    if (Math.abs(m[1][2]) > maxVal) { maxVal = Math.abs(m[1][2]); p = 1; q = 2; }
    if (maxVal < 1e-15) break;

    const app = m[p][p];
    const aqq = m[q][q];
    const apq = m[p][q];
    const tau = (aqq - app) / (2 * apq);
    const t = tau >= 0 ? 1 / (tau + Math.sqrt(1 + tau * tau)) : -1 / (-tau + Math.sqrt(1 + tau * tau));
    const c = 1 / Math.sqrt(1 + t * t);
    const s = t * c;

    m[p][p] = app - t * apq;
    m[q][q] = aqq + t * apq;
    m[p][q] = 0;
    m[q][p] = 0;

    const r = 3 - p - q;
    const arp = m[r][p];
    const arq = m[r][q];
    m[r][p] = m[p][r] = c * arp - s * arq;
    m[r][q] = m[q][r] = s * arp + c * arq;
  }
  const vals = [m[0][0], m[1][1], m[2][2]].map((v) => (v < 0 && v > -1e-10 ? 0 : v));
  vals.sort((a, b) => a - b);
  return vals;
}

const MAX_DISCRETIZATION_BINS = 4096;
const MAX_GLCM_CELLS = 16_777_216; // 4096 * 4096 Float64 (~128 MB hard safety ceiling)

/**
 * PyRadiomics fixed-bin-width discretization (imageoperations.getBinEdges / binImage).
 * Matches exact Python modulo and numpy.arange + numpy.digitize semantics:
 *   lowBound = min - (min % binWidth)  [Python floored remainder]
 *   binEdges = arange(lowBound, max + 2*binWidth, binWidth)
 *   discretized = digitize(x, binEdges)  (1-based)
 */
function discretizeRoi(values, binWidth) {
  if (!Number.isFinite(binWidth) || binWidth <= 0) {
    throw new Error(`Bin width must be a finite positive number (got ${binWidth}).`);
  }
  const n = values.length;
  let minV = Infinity;
  let maxV = -Infinity;
  for (let i = 0; i < n; i += 1) {
    const v = values[i];
    if (v < minV) minV = v;
    if (v > maxV) maxV = v;
  }
  const bins = new Int32Array(n);

  // Exact Python modulo: min - ((min % binWidth + binWidth) % binWidth)
  let rem = minV % binWidth;
  if (rem < 0) rem += binWidth;
  const lowBound = minV - rem;
  const highBound = maxV + 2 * binWidth;
  const span = highBound - lowBound;
  const estEdges = Math.ceil(span / binWidth);
  if (!Number.isFinite(estEdges) || estEdges < 1 || estEdges > MAX_DISCRETIZATION_BINS) {
    const suggested = Number(((maxV - minV) / 50 || 1).toPrecision(2));
    throw new Error(
      `Bin width ${binWidth} creates ~${estEdges} bins over intensity range [${minV.toPrecision(4)}, ${maxV.toPrecision(4)}], exceeding the ${MAX_DISCRETIZATION_BINS}-bin browser memory limit. Increase bin width (e.g., ${suggested}) or set bin width to 0 for automatic scaling.`,
    );
  }

  // Exact NumPy np.arange(lowBound, highBound, binWidth) formula:
  // delta = (start + step) - start; edges[k] = start + k * delta for k in [0, ceil((stop - start) / step))
  const delta = (lowBound + binWidth) - lowBound;
  const edges = new Float64Array(estEdges === 1 ? 2 : estEdges);
  if (estEdges === 1) {
    edges[0] = lowBound - 0.5;
    edges[1] = lowBound + 0.5;
  } else {
    for (let k = 0; k < estEdges; k += 1) {
      edges[k] = lowBound + k * delta;
    }
  }
  const nEdges = edges.length;

  const present = new Set();
  let maxLevel = 1;
  for (let i = 0; i < n; i += 1) {
    const v = values[i];
    // Binary search matching numpy.digitize(v, edges, right=False): edges[idx-1] <= v < edges[idx]
    let lo = 0;
    let hi = nEdges;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (v < edges[mid]) hi = mid;
      else lo = mid + 1;
    }
    const b = Math.max(1, lo);
    bins[i] = b;
    present.add(b);
    if (b > maxLevel) maxLevel = b;
  }
  const grayLevels = Array.from(present).sort((a, b) => a - b);
  if (grayLevels.length * grayLevels.length > MAX_GLCM_CELLS) {
    throw new Error(
      `Discretized ROI has ${grayLevels.length} unique gray levels, exceeding the browser GLCM memory budget. Increase bin width or use 0 for automatic scaling.`,
    );
  }
  return { bins, grayLevels, Ng: maxLevel };
}

/**
 * Compute all 18 First-Order features matching PyRadiomics RadiomicsFirstOrder.
 */
function computeFirstOrder(values, bins, grayLevels, voxelVolume, voxelArrayShift = 0) {
  const n = values.length;
  const sorted = new Float64Array(values);
  sorted.sort();

  const min = sorted[0];
  const max = sorted[n - 1];
  const p10 = sortedPercentile(sorted, 10);
  const p25 = sortedPercentile(sorted, 25);
  const median = sortedPercentile(sorted, 50);
  const p75 = sortedPercentile(sorted, 75);
  const p90 = sortedPercentile(sorted, 90);

  let sum = 0;
  let energy = 0;
  for (let i = 0; i < n; i += 1) {
    const v = values[i];
    sum += v;
    const sv = v + voxelArrayShift;
    energy += sv * sv;
  }
  const mean = sum / n;

  let m2 = 0;
  let m3 = 0;
  let m4 = 0;
  let absDev = 0;
  let robSum = 0;
  let robCount = 0;
  for (let i = 0; i < n; i += 1) {
    const v = values[i];
    const d = v - mean;
    const d2 = d * d;
    m2 += d2;
    m3 += d2 * d;
    m4 += d2 * d2;
    absDev += Math.abs(d);
    if (v >= p10 && v <= p90) {
      robSum += v;
      robCount += 1;
    }
  }
  m2 /= n;
  m3 /= n;
  m4 /= n;
  const mad = absDev / n;

  let rmad = 0;
  if (robCount > 0) {
    const robMean = robSum / robCount;
    let robAbs = 0;
    for (let i = 0; i < n; i += 1) {
      const v = values[i];
      if (v >= p10 && v <= p90) robAbs += Math.abs(v - robMean);
    }
    rmad = robAbs / robCount;
  }

  const skewness = m2 === 0 ? 0 : m3 / Math.pow(m2, 1.5);
  const kurtosis = m2 === 0 ? 0 : m4 / (m2 * m2);

  // Histogram entropy & uniformity
  const levelToIdx = new Map();
  for (let k = 0; k < grayLevels.length; k += 1) levelToIdx.set(grayLevels[k], k);
  const counts = new Float64Array(grayLevels.length);
  for (let i = 0; i < n; i += 1) counts[levelToIdx.get(bins[i])] += 1;
  let entropy = 0;
  let uniformity = 0;
  for (let k = 0; k < counts.length; k += 1) {
    const p = counts[k] / n;
    uniformity += p * p;
    entropy -= p * Math.log2(p + EPS);
  }

  return {
    "10Percentile": p10,
    "90Percentile": p90,
    Energy: energy,
    Entropy: entropy,
    InterquartileRange: p75 - p25,
    Kurtosis: kurtosis,
    Maximum: max,
    Mean: mean,
    MeanAbsoluteDeviation: mad,
    Median: median,
    Minimum: min,
    Range: max - min,
    RobustMeanAbsoluteDeviation: rmad,
    RootMeanSquared: Math.sqrt(energy / n),
    Skewness: skewness,
    TotalEnergy: energy * voxelVolume,
    Uniformity: uniformity,
    Variance: m2,
  };
}

/**
 * Compute all 14 Shape 3D features matching PyRadiomics RadiomicsShape.
 */
function computeShape(paddedMask, paddedDims, roiCoords, spacing) {
  const [sx, sy, sz] = spacing;
  const n = roiCoords.length / 3;
  const voxelVolume = n * sx * sy * sz;

  const mesh = computeMeshMetrics(paddedMask, paddedDims, spacing);
  const meshVolume = mesh.MeshVolume;
  const surfaceArea = mesh.SurfaceArea;
  const surfaceVolumeRatio = meshVolume > 0 ? surfaceArea / meshVolume : 0;
  const sphericity = surfaceArea > 0
    ? Math.cbrt(36 * Math.PI * meshVolume * meshVolume) / surfaceArea
    : 0;

  // PCA eigenvalues of centered physical coordinates
  let mx = 0, my = 0, mz = 0;
  for (let i = 0; i < n; i += 1) {
    mx += roiCoords[i * 3] * sx;
    my += roiCoords[i * 3 + 1] * sy;
    mz += roiCoords[i * 3 + 2] * sz;
  }
  mx /= n; my /= n; mz /= n;

  let c00 = 0, c01 = 0, c02 = 0, c11 = 0, c12 = 0, c22 = 0;
  for (let i = 0; i < n; i += 1) {
    const dx = roiCoords[i * 3] * sx - mx;
    const dy = roiCoords[i * 3 + 1] * sy - my;
    const dz = roiCoords[i * 3 + 2] * sz - mz;
    c00 += dx * dx; c01 += dx * dy; c02 += dx * dz;
    c11 += dy * dy; c12 += dy * dz; c22 += dz * dz;
  }
  const invN = 1 / n;
  const eig = eigenValues3x3Symmetric(c00 * invN, c01 * invN, c02 * invN, c11 * invN, c12 * invN, c22 * invN);
  const lLeast = eig[0];
  const lMinor = eig[1];
  const lMajor = eig[2];

  return {
    Elongation: lMajor > 0 ? Math.sqrt(lMinor / lMajor) : 0,
    Flatness: lMajor > 0 ? Math.sqrt(lLeast / lMajor) : 0,
    LeastAxisLength: 4 * Math.sqrt(lLeast),
    MajorAxisLength: 4 * Math.sqrt(lMajor),
    Maximum2DDiameterColumn: mesh.Maximum2DDiameterColumn,
    Maximum2DDiameterRow: mesh.Maximum2DDiameterRow,
    Maximum2DDiameterSlice: mesh.Maximum2DDiameterSlice,
    Maximum3DDiameter: mesh.Maximum3DDiameter,
    MeshVolume: meshVolume,
    MinorAxisLength: 4 * Math.sqrt(lMinor),
    Sphericity: sphericity,
    SurfaceArea: surfaceArea,
    SurfaceVolumeRatio: surfaceVolumeRatio,
    VoxelVolume: voxelVolume,
  };
}

/**
 * Compute all 22 RadTract GLCM features (3D symmetric, 13-angle average).
 */
function computeGlcm(discBox, maskBox, boxDims, roiBoxCoords, grayLevels, Ng) {
  const [bx, by, bz] = boxDims;
  const bxy = bx * by;
  const K = grayLevels.length;
  const levelToCompact = new Int32Array(Ng + 1);
  levelToCompact.fill(-1);
  for (let k = 0; k < K; k += 1) levelToCompact[grayLevels[k]] = k;

  const featureSums = {
    Autocorrelation: 0,
    JointAverage: 0,
    ClusterProminence: 0,
    ClusterShade: 0,
    ClusterTendency: 0,
    Contrast: 0,
    Correlation: 0,
    DifferenceAverage: 0,
    DifferenceEntropy: 0,
    DifferenceVariance: 0,
    JointEnergy: 0,
    JointEntropy: 0,
    Imc1: 0,
    Imc2: 0,
    Idm: 0,
    Idmn: 0,
    Id: 0,
    Idn: 0,
    InverseVariance: 0,
    MaximumProbability: 0,
    SumEntropy: 0,
    SumSquares: 0,
  };

  const mat = new Float64Array(K * K);
  const px = new Float64Array(K);
  const pxSuby = new Float64Array(Ng);
  const pxAddy = new Float64Array(2 * Ng + 1);
  const nRoi = roiBoxCoords.length / 3;
  let validAngles = 0;

  for (let d = 0; d < DIRS_13.length; d += 1) {
    const [dx, dy, dz] = DIRS_13[d];
    mat.fill(0);
    let totalPairs = 0;

    for (let r = 0; r < nRoi; r += 1) {
      const x = roiBoxCoords[r * 3];
      const y = roiBoxCoords[r * 3 + 1];
      const z = roiBoxCoords[r * 3 + 2];
      const nx = x + dx, ny = y + dy, nz = z + dz;
      if (nx < 0 || nx >= bx || ny < 0 || ny >= by || nz < 0 || nz >= bz) continue;
      const nIdx = nx + ny * bx + nz * bxy;
      if (!maskBox[nIdx]) continue;
      const cIdx = x + y * bx + z * bxy;
      const gi = levelToCompact[discBox[cIdx]];
      const gj = levelToCompact[discBox[nIdx]];
      mat[gi * K + gj] += 1;
      mat[gj * K + gi] += 1;
      totalPairs += 2;
    }

    if (totalPairs === 0) continue;
    validAngles += 1;
    const invTotal = 1 / totalPairs;
    for (let idx = 0; idx < K * K; idx += 1) mat[idx] *= invTotal;

    px.fill(0);
    pxSuby.fill(0);
    pxAddy.fill(0);

    let ux = 0;
    let ac = 0;
    let contrast = 0;
    let jointEnergy = 0;
    let hxy = 0;
    let maxProb = 0;

    for (let a = 0; a < K; a += 1) {
      const lvA = grayLevels[a];
      const rowOff = a * K;
      let rowSum = 0;
      for (let b = 0; b < K; b += 1) {
        const p = mat[rowOff + b];
        if (p === 0) continue;
        const lvB = grayLevels[b];
        rowSum += p;
        ac += p * lvA * lvB;
        const diff = Math.abs(lvA - lvB);
        contrast += p * diff * diff;
        jointEnergy += p * p;
        hxy -= p * Math.log2(p + EPS);
        if (p > maxProb) maxProb = p;
        pxSuby[diff] += p;
        pxAddy[lvA + lvB] += p;
      }
      px[a] = rowSum;
      ux += rowSum * lvA;
    }

    // Since GLCM is symmetric, py === px and uy === ux
    let sigx2 = 0;
    let hx = 0;
    for (let a = 0; a < K; a += 1) {
      const pa = px[a];
      const da = grayLevels[a] - ux;
      sigx2 += pa * da * da;
      hx -= pa * Math.log2(pa + EPS);
    }
    const sigx = Math.sqrt(sigx2);

    let cp = 0, cs = 0, ct = 0, corm = 0, ss = 0;
    let hxy1 = 0, hxy2 = 0;
    for (let a = 0; a < K; a += 1) {
      const lvA = grayLevels[a];
      const pa = px[a];
      const rowOff = a * K;
      const dA = lvA - ux;
      for (let b = 0; b < K; b += 1) {
        const lvB = grayLevels[b];
        const p = mat[rowOff + b];
        const papb = pa * px[b];
        const logPapb = Math.log2(papb + EPS);
        hxy2 -= papb * logPapb;
        if (p !== 0) {
          hxy1 -= p * logPapb;
          const s = lvA + lvB - 2 * ux;
          const s2 = s * s;
          ct += p * s2;
          cs += p * s2 * s;
          cp += p * s2 * s2;
          corm += p * dA * (lvB - ux);
          ss += p * dA * dA;
        }
      }
    }

    const corr = sigx2 === 0 ? 1 : corm / (sigx * sigx + EPS);
    const imc1 = hx === 0 ? 0 : (hxy - hxy1) / hx;
    const imc2Diff = hxy2 - hxy;
    const imc2 = imc2Diff <= 0 ? 0 : Math.sqrt(1 - Math.exp(-2 * imc2Diff));

    let diffAvg = 0, diffEnt = 0, idm = 0, idmn = 0, id = 0, idn = 0, invVar = 0;
    const ng2 = Ng * Ng;
    for (let k = 0; k < Ng; k += 1) {
      const p = pxSuby[k];
      diffAvg += k * p;
      diffEnt -= p * Math.log2(p + EPS);
      idm += p / (1 + k * k);
      idmn += p / (1 + (k * k) / ng2);
      id += p / (1 + k);
      idn += p / (1 + k / Ng);
      if (k >= 1) invVar += p / (k * k);
    }
    let diffVar = 0;
    for (let k = 0; k < Ng; k += 1) {
      const dK = k - diffAvg;
      diffVar += pxSuby[k] * dK * dK;
    }

    let sumEnt = 0;
    for (let k = 2; k <= 2 * Ng; k += 1) {
      const p = pxAddy[k];
      sumEnt -= p * Math.log2(p + EPS);
    }

    featureSums.Autocorrelation += ac;
    featureSums.JointAverage += ux;
    featureSums.ClusterProminence += cp;
    featureSums.ClusterShade += cs;
    featureSums.ClusterTendency += ct;
    featureSums.Contrast += contrast;
    featureSums.Correlation += corr;
    featureSums.DifferenceAverage += diffAvg;
    featureSums.DifferenceEntropy += diffEnt;
    featureSums.DifferenceVariance += diffVar;
    featureSums.JointEnergy += jointEnergy;
    featureSums.JointEntropy += hxy;
    featureSums.Imc1 += imc1;
    featureSums.Imc2 += imc2;
    featureSums.Idm += idm;
    featureSums.Idmn += idmn;
    featureSums.Id += id;
    featureSums.Idn += idn;
    featureSums.InverseVariance += invVar;
    featureSums.MaximumProbability += maxProb;
    featureSums.SumEntropy += sumEnt;
    featureSums.SumSquares += ss;
  }

  const out = {};
  const denom = validAngles || 1;
  for (const [k, v] of Object.entries(featureSums)) {
    out[k] = validAngles > 0 ? v / denom : Number.NaN;
  }
  return out;
}

/**
 * Compute all 16 GLRLM features (3D, 13-angle average).
 */
function computeGlrlm(discBox, maskBox, boxDims, roiBoxCoords, grayLevels, Ng) {
  const [bx, by, bz] = boxDims;
  const bxy = bx * by;
  const K = grayLevels.length;
  const maxRun = Math.max(bx, by, bz);
  const levelToCompact = new Int32Array(Ng + 1);
  levelToCompact.fill(-1);
  for (let k = 0; k < K; k += 1) levelToCompact[grayLevels[k]] = k;

  const featureSums = {
    GrayLevelNonUniformity: 0,
    GrayLevelNonUniformityNormalized: 0,
    GrayLevelVariance: 0,
    HighGrayLevelRunEmphasis: 0,
    LongRunEmphasis: 0,
    LongRunHighGrayLevelEmphasis: 0,
    LongRunLowGrayLevelEmphasis: 0,
    LowGrayLevelRunEmphasis: 0,
    RunEntropy: 0,
    RunLengthNonUniformity: 0,
    RunLengthNonUniformityNormalized: 0,
    RunPercentage: 0,
    RunVariance: 0,
    ShortRunEmphasis: 0,
    ShortRunHighGrayLevelEmphasis: 0,
    ShortRunLowGrayLevelEmphasis: 0,
  };

  const mat = new Float64Array(K * maxRun);
  const pg = new Float64Array(K);
  const pr = new Float64Array(maxRun);
  const nRoi = roiBoxCoords.length / 3;
  let validAngles = 0;

  for (let d = 0; d < DIRS_13.length; d += 1) {
    const [dx, dy, dz] = DIRS_13[d];

    // PyRadiomics valid-direction criterion: skip directions where no line along (dx, dy, dz)
    // contains at least two ROI voxels (e.g., out-of-plane directions on a 1-voxel-thick slice).
    const seenLines = new Set();
    let multiVoxelLine = false;
    for (let r = 0; r < nRoi; r += 1) {
      let lx = roiBoxCoords[r * 3];
      let ly = roiBoxCoords[r * 3 + 1];
      let lz = roiBoxCoords[r * 3 + 2];
      while (
        lx - dx >= 0 && lx - dx < bx &&
        ly - dy >= 0 && ly - dy < by &&
        lz - dz >= 0 && lz - dz < bz
      ) {
        lx -= dx;
        ly -= dy;
        lz -= dz;
      }
      const lineKey = lx + ly * bx + lz * bxy;
      if (seenLines.has(lineKey)) {
        multiVoxelLine = true;
        break;
      }
      seenLines.add(lineKey);
    }
    if (!multiVoxelLine) continue;

    mat.fill(0);
    let Nr = 0;
    let Np = 0;

    for (let r = 0; r < nRoi; r += 1) {
      const x = roiBoxCoords[r * 3];
      const y = roiBoxCoords[r * 3 + 1];
      const z = roiBoxCoords[r * 3 + 2];
      const cIdx = x + y * bx + z * bxy;
      const g = discBox[cIdx];

      // Only start a run if previous voxel along -dir is NOT inside ROI with the same gray level
      const px0 = x - dx, py0 = y - dy, pz0 = z - dz;
      if (px0 >= 0 && px0 < bx && py0 >= 0 && py0 < by && pz0 >= 0 && pz0 < bz) {
        const prevIdx = px0 + py0 * bx + pz0 * bxy;
        if (maskBox[prevIdx] && discBox[prevIdx] === g) continue;
      }

      let len = 1;
      let cx = x + dx, cy = y + dy, cz = z + dz;
      while (cx >= 0 && cx < bx && cy >= 0 && cy < by && cz >= 0 && cz < bz) {
        const nIdx = cx + cy * bx + cz * bxy;
        if (!maskBox[nIdx] || discBox[nIdx] !== g) break;
        len += 1;
        cx += dx; cy += dy; cz += dz;
      }
      const gi = levelToCompact[g];
      mat[gi * maxRun + (len - 1)] += 1;
      Nr += 1;
      Np += len;
    }

    if (Nr === 0) continue;
    validAngles += 1;
    pg.fill(0);
    pr.fill(0);

    let re = 0, srlgle = 0, srhgle = 0, lrlgle = 0, lrhgle = 0;
    const invNr = 1 / Nr;
    for (let a = 0; a < K; a += 1) {
      const lv = grayLevels[a];
      const lv2 = lv * lv;
      const rowOff = a * maxRun;
      let rowSum = 0;
      for (let j = 0; j < maxRun; j += 1) {
        const cnt = mat[rowOff + j];
        if (cnt === 0) continue;
        rowSum += cnt;
        pr[j] += cnt;
        const rl = j + 1;
        const rl2 = rl * rl;
        const p = cnt * invNr;
        re -= p * Math.log2(p + EPS);
        srlgle += cnt / (lv2 * rl2);
        srhgle += (cnt * lv2) / rl2;
        lrlgle += (cnt * rl2) / lv2;
        lrhgle += cnt * lv2 * rl2;
      }
      pg[a] = rowSum;
    }

    let gln = 0, uI = 0, lglre = 0, hglre = 0;
    for (let a = 0; a < K; a += 1) {
      const lv = grayLevels[a];
      const cnt = pg[a];
      gln += cnt * cnt;
      uI += (cnt * invNr) * lv;
      lglre += cnt / (lv * lv);
      hglre += cnt * lv * lv;
    }
    let glv = 0;
    for (let a = 0; a < K; a += 1) {
      const dI = grayLevels[a] - uI;
      glv += (pg[a] * invNr) * dI * dI;
    }

    let rln = 0, uJ = 0, sre = 0, lre = 0;
    for (let j = 0; j < maxRun; j += 1) {
      const cnt = pr[j];
      if (cnt === 0) continue;
      const rl = j + 1;
      rln += cnt * cnt;
      uJ += (cnt * invNr) * rl;
      sre += cnt / (rl * rl);
      lre += cnt * rl * rl;
    }
    let rv = 0;
    for (let j = 0; j < maxRun; j += 1) {
      const cnt = pr[j];
      if (cnt === 0) continue;
      const dJ = (j + 1) - uJ;
      rv += (cnt * invNr) * dJ * dJ;
    }

    featureSums.GrayLevelNonUniformity += gln * invNr;
    featureSums.GrayLevelNonUniformityNormalized += gln * invNr * invNr;
    featureSums.GrayLevelVariance += glv;
    featureSums.HighGrayLevelRunEmphasis += hglre * invNr;
    featureSums.LongRunEmphasis += lre * invNr;
    featureSums.LongRunHighGrayLevelEmphasis += lrhgle * invNr;
    featureSums.LongRunLowGrayLevelEmphasis += lrlgle * invNr;
    featureSums.LowGrayLevelRunEmphasis += lglre * invNr;
    featureSums.RunEntropy += re;
    featureSums.RunLengthNonUniformity += rln * invNr;
    featureSums.RunLengthNonUniformityNormalized += rln * invNr * invNr;
    featureSums.RunPercentage += Nr / Np;
    featureSums.RunVariance += rv;
    featureSums.ShortRunEmphasis += sre * invNr;
    featureSums.ShortRunHighGrayLevelEmphasis += srhgle * invNr;
    featureSums.ShortRunLowGrayLevelEmphasis += srlgle * invNr;
  }

  const out = {};
  const denom = validAngles || 1;
  for (const [k, v] of Object.entries(featureSums)) {
    out[k] = validAngles > 0 ? v / denom : Number.NaN;
  }
  return out;
}

/**
 * Compute all 16 GLSZM features (3D 26-connected zones).
 */
function computeGlszm(discBox, maskBox, boxDims, roiBoxCoords, grayLevels, Ng) {
  const [bx, by, bz] = boxDims;
  const bxy = bx * by;
  const visited = new Uint8Array(bx * by * bz);
  const queue = new Int32Array(roiBoxCoords.length / 3);
  const K = grayLevels.length;
  const levelToCompact = new Int32Array(Ng + 1);
  levelToCompact.fill(-1);
  for (let k = 0; k < K; k += 1) levelToCompact[grayLevels[k]] = k;

  // Sparse zone-count maps per gray level: Array of Map<size, count>
  const zonesByLevel = Array.from({ length: K }, () => new Map());
  const psMap = new Map();
  const pg = new Float64Array(K);
  let Nz = 0;
  let Np = 0;

  const nRoi = roiBoxCoords.length / 3;
  for (let r = 0; r < nRoi; r += 1) {
    const sx = roiBoxCoords[r * 3];
    const sy = roiBoxCoords[r * 3 + 1];
    const sz = roiBoxCoords[r * 3 + 2];
    const startIdx = sx + sy * bx + sz * bxy;
    if (visited[startIdx]) continue;

    const g = discBox[startIdx];
    visited[startIdx] = 1;
    let head = 0;
    let tail = 0;
    queue[tail++] = startIdx;

    while (head < tail) {
      const cur = queue[head++];
      const cz = Math.floor(cur / bxy);
      const rem = cur - cz * bxy;
      const cy = Math.floor(rem / bx);
      const cx = rem - cy * bx;
      for (let o = 0; o < 26; o += 1) {
        const nx = cx + DIRS_26[o][0];
        const ny = cy + DIRS_26[o][1];
        const nz = cz + DIRS_26[o][2];
        if (nx < 0 || nx >= bx || ny < 0 || ny >= by || nz < 0 || nz >= bz) continue;
        const nIdx = nx + ny * bx + nz * bxy;
        if (visited[nIdx] || !maskBox[nIdx] || discBox[nIdx] !== g) continue;
        visited[nIdx] = 1;
        queue[tail++] = nIdx;
      }
    }

    const size = tail;
    const gi = levelToCompact[g];
    zonesByLevel[gi].set(size, (zonesByLevel[gi].get(size) || 0) + 1);
    psMap.set(size, (psMap.get(size) || 0) + 1);
    pg[gi] += 1;
    Nz += 1;
    Np += size;
  }

  const invNz = 1 / (Nz || 1);
  let gln = 0, uI = 0, lglze = 0, hglze = 0;
  for (let a = 0; a < K; a += 1) {
    const lv = grayLevels[a];
    const cnt = pg[a];
    gln += cnt * cnt;
    uI += (cnt * invNz) * lv;
    lglze += cnt / (lv * lv);
    hglze += cnt * lv * lv;
  }
  let glv = 0;
  for (let a = 0; a < K; a += 1) {
    const dI = grayLevels[a] - uI;
    glv += (pg[a] * invNz) * dI * dI;
  }

  let szn = 0, uJ = 0, sae = 0, lae = 0;
  for (const [size, cnt] of psMap.entries()) {
    szn += cnt * cnt;
    uJ += (cnt * invNz) * size;
    sae += cnt / (size * size);
    lae += cnt * size * size;
  }
  let zv = 0;
  for (const [size, cnt] of psMap.entries()) {
    const dJ = size - uJ;
    zv += (cnt * invNz) * dJ * dJ;
  }

  let ze = 0, salgle = 0, sahgle = 0, lalgle = 0, lahgle = 0;
  for (let a = 0; a < K; a += 1) {
    const lv = grayLevels[a];
    const lv2 = lv * lv;
    for (const [size, cnt] of zonesByLevel[a].entries()) {
      const s2 = size * size;
      const p = cnt * invNz;
      ze -= p * Math.log2(p + EPS);
      salgle += cnt / (lv2 * s2);
      sahgle += (cnt * lv2) / s2;
      lalgle += (cnt * s2) / lv2;
      lahgle += cnt * lv2 * s2;
    }
  }

  return {
    GrayLevelNonUniformity: gln * invNz,
    GrayLevelNonUniformityNormalized: gln * invNz * invNz,
    GrayLevelVariance: glv,
    HighGrayLevelZoneEmphasis: hglze * invNz,
    LargeAreaEmphasis: lae * invNz,
    LargeAreaHighGrayLevelEmphasis: lahgle * invNz,
    LargeAreaLowGrayLevelEmphasis: lalgle * invNz,
    LowGrayLevelZoneEmphasis: lglze * invNz,
    SizeZoneNonUniformity: szn * invNz,
    SizeZoneNonUniformityNormalized: szn * invNz * invNz,
    SmallAreaEmphasis: sae * invNz,
    SmallAreaHighGrayLevelEmphasis: sahgle * invNz,
    SmallAreaLowGrayLevelEmphasis: salgle * invNz,
    ZoneEntropy: ze,
    ZonePercentage: Nz / (Np || 1),
    ZoneVariance: zv,
  };
}

/**
 * Compute all 14 GLDM features (3D 26-neighborhood, distance=1, alpha=0).
 * Dependence size j = 1 + number of dependent neighbors (in 1..27).
 */
function computeGldm(discBox, maskBox, boxDims, roiBoxCoords, grayLevels, Ng, alpha = 0) {
  const [bx, by, bz] = boxDims;
  const bxy = bx * by;
  const K = grayLevels.length;
  const maxDep = 27;
  const levelToCompact = new Int32Array(Ng + 1);
  levelToCompact.fill(-1);
  for (let k = 0; k < K; k += 1) levelToCompact[grayLevels[k]] = k;

  const mat = new Float64Array(K * maxDep);
  const pg = new Float64Array(K);
  const pd = new Float64Array(maxDep);
  const nRoi = roiBoxCoords.length / 3;

  for (let r = 0; r < nRoi; r += 1) {
    const x = roiBoxCoords[r * 3];
    const y = roiBoxCoords[r * 3 + 1];
    const z = roiBoxCoords[r * 3 + 2];
    const cIdx = x + y * bx + z * bxy;
    const g = discBox[cIdx];
    let dep = 0;
    for (let o = 0; o < 26; o += 1) {
      const nx = x + DIRS_26[o][0];
      const ny = y + DIRS_26[o][1];
      const nz = z + DIRS_26[o][2];
      if (nx < 0 || nx >= bx || ny < 0 || ny >= by || nz < 0 || nz >= bz) continue;
      const nIdx = nx + ny * bx + nz * bxy;
      if (maskBox[nIdx] && Math.abs(discBox[nIdx] - g) <= alpha) dep += 1;
    }
    const gi = levelToCompact[g];
    mat[gi * maxDep + dep] += 1;
    pg[gi] += 1;
    pd[dep] += 1;
  }

  const Nz = nRoi || 1;
  const invNz = 1 / Nz;
  let gln = 0, uI = 0, lgle = 0, hgle = 0;
  for (let a = 0; a < K; a += 1) {
    const lv = grayLevels[a];
    const cnt = pg[a];
    gln += cnt * cnt;
    uI += (cnt * invNz) * lv;
    lgle += cnt / (lv * lv);
    hgle += cnt * lv * lv;
  }
  let glv = 0;
  for (let a = 0; a < K; a += 1) {
    const dI = grayLevels[a] - uI;
    glv += (pg[a] * invNz) * dI * dI;
  }

  let dn = 0, uJ = 0, sde = 0, lde = 0;
  for (let j = 0; j < maxDep; j += 1) {
    const cnt = pd[j];
    if (cnt === 0) continue;
    const depSize = j + 1;
    dn += cnt * cnt;
    uJ += (cnt * invNz) * depSize;
    sde += cnt / (depSize * depSize);
    lde += cnt * depSize * depSize;
  }
  let dv = 0;
  for (let j = 0; j < maxDep; j += 1) {
    const cnt = pd[j];
    if (cnt === 0) continue;
    const dJ = (j + 1) - uJ;
    dv += (cnt * invNz) * dJ * dJ;
  }

  let de = 0, sdlgle = 0, sdhgle = 0, ldlgle = 0, ldhgle = 0;
  for (let a = 0; a < K; a += 1) {
    const lv = grayLevels[a];
    const lv2 = lv * lv;
    const rowOff = a * maxDep;
    for (let j = 0; j < maxDep; j += 1) {
      const cnt = mat[rowOff + j];
      if (cnt === 0) continue;
      const depSize = j + 1;
      const d2 = depSize * depSize;
      const p = cnt * invNz;
      de -= p * Math.log2(p + EPS);
      sdlgle += cnt / (lv2 * d2);
      sdhgle += (cnt * lv2) / d2;
      ldlgle += (cnt * d2) / lv2;
      ldhgle += cnt * lv2 * d2;
    }
  }

  return {
    DependenceEntropy: de,
    DependenceNonUniformity: dn * invNz,
    DependenceNonUniformityNormalized: dn * invNz * invNz,
    DependenceVariance: dv,
    GrayLevelNonUniformity: gln * invNz,
    GrayLevelVariance: glv,
    HighGrayLevelEmphasis: hgle * invNz,
    LargeDependenceEmphasis: lde * invNz,
    LargeDependenceHighGrayLevelEmphasis: ldhgle * invNz,
    LargeDependenceLowGrayLevelEmphasis: ldlgle * invNz,
    LowGrayLevelEmphasis: lgle * invNz,
    SmallDependenceEmphasis: sde * invNz,
    SmallDependenceHighGrayLevelEmphasis: sdhgle * invNz,
    SmallDependenceLowGrayLevelEmphasis: sdlgle * invNz,
  };
}

/**
 * Compute all 5 NGTDM features (3D 26-neighborhood, distance=1).
 */
function computeNgtdm(discBox, maskBox, boxDims, roiBoxCoords, grayLevels, Ng) {
  const [bx, by, bz] = boxDims;
  const bxy = bx * by;
  const K = grayLevels.length;
  const levelToCompact = new Int32Array(Ng + 1);
  levelToCompact.fill(-1);
  for (let k = 0; k < K; k += 1) levelToCompact[grayLevels[k]] = k;

  const ni = new Float64Array(K);
  const si = new Float64Array(K);
  let Nvp = 0;
  const nRoi = roiBoxCoords.length / 3;

  for (let r = 0; r < nRoi; r += 1) {
    const x = roiBoxCoords[r * 3];
    const y = roiBoxCoords[r * 3 + 1];
    const z = roiBoxCoords[r * 3 + 2];
    const cIdx = x + y * bx + z * bxy;
    const g = discBox[cIdx];
    let nSum = 0;
    let nCnt = 0;
    for (let o = 0; o < 26; o += 1) {
      const nx = x + DIRS_26[o][0];
      const ny = y + DIRS_26[o][1];
      const nz = z + DIRS_26[o][2];
      if (nx < 0 || nx >= bx || ny < 0 || ny >= by || nz < 0 || nz >= bz) continue;
      const nIdx = nx + ny * bx + nz * bxy;
      if (maskBox[nIdx]) {
        nSum += discBox[nIdx];
        nCnt += 1;
      }
    }
    const gi = levelToCompact[g];
    ni[gi] += 1;
    if (nCnt > 0) {
      si[gi] += Math.abs(g - nSum / nCnt);
    }
    Nvp += 1;
  }

  if (Nvp === 0) {
    return { Busyness: 0, Coarseness: 1e6, Complexity: 0, Contrast: 0, Strength: 0 };
  }

  // Filter to non-empty gray levels (ni > 0)
  const pi = [];
  const sArr = [];
  const iArr = [];
  for (let a = 0; a < K; a += 1) {
    if (ni[a] > 0) {
      pi.push(ni[a] / Nvp);
      sArr.push(si[a]);
      iArr.push(grayLevels[a]);
    }
  }
  const Ngp = pi.length;

  let sumPiSi = 0;
  let sumSi = 0;
  for (let a = 0; a < Ngp; a += 1) {
    sumPiSi += pi[a] * sArr[a];
    sumSi += sArr[a];
  }

  const coarseness = sumPiSi !== 0 ? 1 / sumPiSi : 1e6;

  let contrastNum = 0;
  let busyDen = 0;
  let complexitySum = 0;
  let strengthNum = 0;
  for (let a = 0; a < Ngp; a += 1) {
    for (let b = 0; b < Ngp; b += 1) {
      const diff = iArr[a] - iArr[b];
      const absDiff = Math.abs(diff);
      const diff2 = diff * diff;
      contrastNum += pi[a] * pi[b] * diff2;
      busyDen += Math.abs(iArr[a] * pi[a] - iArr[b] * pi[b]);
      complexitySum += absDiff * ((pi[a] * sArr[a] + pi[b] * sArr[b]) / (pi[a] + pi[b]));
      strengthNum += (pi[a] + pi[b]) * diff2;
    }
  }

  const div = Ngp * (Ngp - 1);
  const contrast = div !== 0 ? (contrastNum / div) * (sumSi / Nvp) : 0;
  const busyness = busyDen !== 0 ? sumPiSi / busyDen : 0;
  const complexity = complexitySum / Nvp;
  const strength = sumSi !== 0 ? strengthNum / sumSi : 0;

  return {
    Busyness: busyness,
    Coarseness: coarseness,
    Complexity: complexity,
    Contrast: contrast,
    Strength: strength,
  };
}

/**
 * Extract all 105 IBSI/PyRadiomics Original features for a single ROI mask label.
 */
export function extractRoiFeatures(imageData, maskData, dims, spacing, label, { binWidth = 0.02 } = {}) {
  const [nx, ny, nz] = dims;
  const xy = nx * ny;

  // Locate bounding box and collect ROI voxel coordinates & intensity values.
  // Shape uses all ROI mask voxels; intensity & texture features exclude non-finite voxel values cleanly.
  let minX = nx, minY = ny, minZ = nz;
  let maxX = -1, maxY = -1, maxZ = -1;
  const allCoordsList = [];
  const finiteCoordsList = [];
  const valList = [];
  let excludedNonFiniteVoxels = 0;

  for (let z = 0; z < nz; z += 1) {
    const zOff = z * xy;
    for (let y = 0; y < ny; y += 1) {
      const yOff = zOff + y * nx;
      for (let x = 0; x < nx; x += 1) {
        const idx = yOff + x;
        const m = maskData[idx];
        const match = label === "GLOBAL" ? m > 0 : m === label;
        if (match) {
          if (x < minX) minX = x;
          if (x > maxX) maxX = x;
          if (y < minY) minY = y;
          if (y > maxY) maxY = y;
          if (z < minZ) minZ = z;
          if (z > maxZ) maxZ = z;
          allCoordsList.push(x, y, z);
          const v = imageData[idx];
          if (Number.isFinite(v)) {
            finiteCoordsList.push(x, y, z);
            valList.push(v);
          } else {
            excludedNonFiniteVoxels += 1;
          }
        }
      }
    }
  }

  const nShape = allCoordsList.length / 3;
  if (nShape === 0) return null;
  const n = valList.length;
  if (n === 0) {
    throw new Error(`ROI label ${label} contains only non-finite (NaN/Infinity) intensity values.`);
  }

  const values = new Float64Array(valList);
  const shapeCoords = new Int32Array(allCoordsList);
  const finiteCoords = new Int32Array(finiteCoordsList);

  // Build 1-voxel zero-padded bounding box for Marching Cubes & texture matrices
  const bx = maxX - minX + 3;
  const by = maxY - minY + 3;
  const bz = maxZ - minZ + 3;
  const bxy = bx * by;
  const boxDims = [bx, by, bz];
  const shapeMaskBox = new Uint8Array(bx * by * bz);
  for (let i = 0; i < nShape; i += 1) {
    const lx = shapeCoords[i * 3] - minX + 1;
    const ly = shapeCoords[i * 3 + 1] - minY + 1;
    const lz = shapeCoords[i * 3 + 2] - minZ + 1;
    shapeMaskBox[lx + ly * bx + lz * bxy] = 1;
  }

  const texMaskBox = excludedNonFiniteVoxels > 0 ? new Uint8Array(bx * by * bz) : shapeMaskBox;
  const discBox = new Int32Array(bx * by * bz);
  const roiBoxCoords = new Int32Array(n * 3);

  const { bins, grayLevels, Ng } = discretizeRoi(values, binWidth);

  for (let i = 0; i < n; i += 1) {
    const lx = finiteCoords[i * 3] - minX + 1;
    const ly = finiteCoords[i * 3 + 1] - minY + 1;
    const lz = finiteCoords[i * 3 + 2] - minZ + 1;
    roiBoxCoords[i * 3] = lx;
    roiBoxCoords[i * 3 + 1] = ly;
    roiBoxCoords[i * 3 + 2] = lz;
    const bIdx = lx + ly * bx + lz * bxy;
    if (excludedNonFiniteVoxels > 0) texMaskBox[bIdx] = 1;
    discBox[bIdx] = bins[i];
  }

  const voxelVolume = spacing[0] * spacing[1] * spacing[2];
  const shape = computeShape(shapeMaskBox, boxDims, shapeCoords, spacing);
  const firstorder = computeFirstOrder(values, bins, grayLevels, voxelVolume);
  const glcm = computeGlcm(discBox, texMaskBox, boxDims, roiBoxCoords, grayLevels, Ng);
  const glrlm = computeGlrlm(discBox, texMaskBox, boxDims, roiBoxCoords, grayLevels, Ng);
  const glszm = computeGlszm(discBox, texMaskBox, boxDims, roiBoxCoords, grayLevels, Ng);
  const gldm = computeGldm(discBox, texMaskBox, boxDims, roiBoxCoords, grayLevels, Ng);
  const ngtdm = computeNgtdm(discBox, texMaskBox, boxDims, roiBoxCoords, grayLevels, Ng);

  return {
    voxels: nShape,
    finiteVoxels: n,
    excludedNonFiniteVoxels,
    bins: grayLevels.length,
    shape,
    firstorder,
    glcm,
    glrlm,
    glszm,
    gldm,
    ngtdm,
  };
}

/**
 * Extract RadTract features for GLOBAL + every parcel label 1..N in a parcellation volume.
 * Returns both structured per-parcel records and RadTract-compatible long-format rows.
 */
export function extractTractFeatures({
  imageData,
  parcellation,
  dims,
  spacing,
  mapName = "map.nii.gz",
  parcellationName = "parcellation.nii.gz",
  binWidth = 0.02,
  extractorVersion = "unknown",
  radtractVersion = "0.2.4",
  onProgress = null,
}) {
  // Collect sorted unique nonzero parcel labels
  const labelSet = new Set();
  for (let i = 0; i < parcellation.length; i += 1) {
    if (parcellation[i] > 0) labelSet.add(parcellation[i]);
  }
  const labels = Array.from(labelSet).sort((a, b) => a - b);
  const tasks = ["GLOBAL", ...labels];
  const parcels = [];
  const rows = [];

  const pushClass = (parcelName, featureType, prefix, obj) => {
    for (const [key, val] of Object.entries(obj)) {
      rows.push({
        map: mapName,
        parcellation: parcellationName,
        parcel: parcelName,
        filter: "original",
        feature_type: featureType,
        feature: prefix ? `${prefix}_${key}` : key,
        value: val,
        extractor: "radtract-web",
        extractor_version: extractorVersion,
        radtract_version: radtractVersion,
      });
    }
  };

  for (let t = 0; t < tasks.length; t += 1) {
    const lbl = tasks[t];
    const parcelName = lbl === "GLOBAL" ? "GLOBAL" : `P${lbl}`;
    onProgress?.(t / tasks.length, `Extracting IBSI features for ${parcelName}…`);
    const feats = extractRoiFeatures(imageData, parcellation, dims, spacing, lbl, { binWidth });
    if (!feats) continue;
    parcels.push({ parcel: parcelName, label: lbl === "GLOBAL" ? 0 : lbl, ...feats });
    pushClass(parcelName, "shape", "", feats.shape);
    pushClass(parcelName, "firstorder", "", feats.firstorder);
    pushClass(parcelName, "texture", "glcm", feats.glcm);
    pushClass(parcelName, "texture", "glrlm", feats.glrlm);
    pushClass(parcelName, "texture", "glszm", feats.glszm);
    pushClass(parcelName, "texture", "gldm", feats.gldm);
    pushClass(parcelName, "texture", "ngtdm", feats.ngtdm);
  }
  onProgress?.(1.0, "Feature extraction complete");

  return { labels, parcels, rows };
}

/**
 * Format RadTract long-format CSV matching radtract_features output schema.
 */
export function formatLongCsv(rows) {
  const header = "map,parcellation,parcel,filter,feature_type,feature,value,extractor,extractor_version,radtract_version";
  const esc = (v) => {
    const s = String(v ?? "");
    return /[,"\r\n]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
  };
  const lines = [header];
  for (let i = 0; i < rows.length; i += 1) {
    const r = rows[i];
    lines.push([
      esc(r.map),
      esc(r.parcellation),
      esc(r.parcel),
      esc(r.filter),
      esc(r.feature_type),
      esc(r.feature),
      Number.isFinite(r.value) ? String(r.value) : "",
      esc(r.extractor),
      esc(r.extractor_version),
      esc(r.radtract_version),
    ].join(","));
  }
  return `${lines.join("\n")}\n`;
}

/**
 * Format wide parcel-by-feature CSV (one row per map+parcel, one column per feature).
 */
export function formatWideCsv(rows) {
  const featureOrder = [];
  const featureSet = new Set();
  const rowKeyOrder = [];
  const rowMap = new Map();

  for (const r of rows) {
    const col = `${r.feature_type}_${r.feature}`;
    if (!featureSet.has(col)) {
      featureSet.add(col);
      featureOrder.push(col);
    }
    const rk = `${r.map}\t${r.parcel}`;
    let entry = rowMap.get(rk);
    if (!entry) {
      entry = { map: r.map, parcel: r.parcel, values: new Map() };
      rowMap.set(rk, entry);
      rowKeyOrder.push(rk);
    }
    entry.values.set(col, r.value);
  }

  const esc = (v) => {
    const s = String(v ?? "");
    return /[,"\r\n]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
  };
  const lines = [["map", "parcel", ...featureOrder].map(esc).join(",")];
  for (const rk of rowKeyOrder) {
    const entry = rowMap.get(rk);
    const cells = [esc(entry.map), esc(entry.parcel)];
    for (const col of featureOrder) {
      const val = entry.values.get(col);
      cells.push(Number.isFinite(val) ? String(val) : "");
    }
    lines.push(cells.join(","));
  }
  return `${lines.join("\n")}\n`;
}
