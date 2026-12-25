import { dist3, voxelToWorld, worldToVoxel } from '@neurodesk/dental-core';
import { APP, validateQaOptions } from '../config.js';

function round(v, dp = 3) {
  if (!Number.isFinite(v)) return null;
  const f = 10 ** dp;
  return Math.round(v * f) / f;
}

function statsOfValues(values) {
  const n = values.length;
  if (n === 0) return { count: 0, mean: null, sd: null };
  let sum = 0;
  for (let i = 0; i < n; i++) sum += values[i];
  const mean = sum / n;
  let sumSq = 0;
  for (let i = 0; i < n; i++) {
    const d = values[i] - mean;
    sumSq += d * d;
  }
  const sd = n > 1 ? Math.sqrt(sumSq / (n - 1)) : 0;
  return { count: n, mean, sd };
}

/**
 * Exact 8-corner world-box to voxel-index bounding box (prevents truncation under oblique affines).
 */
function worldBoxToVoxelBounds(vol, xMin, xMax, yMin, yMax, zMin, zMax) {
  const [nx, ny, nz] = vol.dims;
  let i0 = nx - 1;
  let i1 = 0;
  let j0 = ny - 1;
  let j1 = 0;
  let k0 = nz - 1;
  let k1 = 0;
  for (const x of [xMin, xMax]) {
    for (const y of [yMin, yMax]) {
      for (const z of [zMin, zMax]) {
        const c = worldToVoxel(vol.invAffine, x, y, z);
        if (c[0] < i0) i0 = c[0];
        if (c[0] > i1) i1 = c[0];
        if (c[1] < j0) j0 = c[1];
        if (c[1] > j1) j1 = c[1];
        if (c[2] < k0) k0 = c[2];
        if (c[2] > k1) k1 = c[2];
      }
    }
  }
  return {
    i0: Math.max(0, Math.floor(i0) - 1),
    i1: Math.min(nx - 1, Math.ceil(i1) + 1),
    j0: Math.max(0, Math.floor(j0) - 1),
    j1: Math.min(ny - 1, Math.ceil(j1) + 1),
    k0: Math.max(0, Math.floor(k0) - 1),
    k1: Math.min(nz - 1, Math.ceil(k1) + 1),
  };
}

/**
 * Validate user-supplied QA ROI protocol schema strictly so missing/non-finite bounds fail closed.
 */
export function validateQaProtocol(protocol) {
  if (protocol === null || protocol === undefined) return null;
  if (typeof protocol !== 'object' || Array.isArray(protocol)) {
    throw new Error('QA protocol must be a JSON object.');
  }
  const isVec3 = (v) => Array.isArray(v) && v.length === 3 && v.every(Number.isFinite);
  const isPos = (v) => Number.isFinite(v) && v > 0;
  let hasSection = false;

  if (protocol.mtfRoi !== undefined && protocol.mtfRoi !== null) {
    const r = protocol.mtfRoi;
    if (typeof r !== 'object' || Array.isArray(r)) {
      throw new Error('protocol.mtfRoi must be an object.');
    }
    const nums = [r.xMin, r.xMax, r.yMin, r.yMax, r.zMin, r.zMax];
    if (!nums.every(Number.isFinite) || r.xMin >= r.xMax || r.yMin >= r.yMax || r.zMin > r.zMax) {
      throw new Error('protocol.mtfRoi must declare finite bounds xMin < xMax, yMin < yMax, zMin <= zMax.');
    }
    if (r.edgeAngleDeg !== undefined && r.edgeAngleDeg !== null && !Number.isFinite(r.edgeAngleDeg)) {
      throw new Error('protocol.mtfRoi.edgeAngleDeg must be a finite number when supplied.');
    }
    hasSection = true;
  }
  if (protocol.inserts !== undefined && protocol.inserts !== null) {
    if (!Array.isArray(protocol.inserts) || protocol.inserts.length === 0) {
      throw new Error('protocol.inserts must be a non-empty array.');
    }
    for (const ins of protocol.inserts) {
      if (!ins || typeof ins.name !== 'string' || !ins.name.trim() || !isVec3(ins.center) || !isPos(ins.radius)) {
        throw new Error('Each insert in protocol.inserts must have non-empty name, finite [x,y,z] center, and positive radius.');
      }
      if (ins.nominalHu !== undefined && ins.nominalHu !== null && !Number.isFinite(ins.nominalHu)) {
        throw new Error(`Insert "${ins.name}" nominalHu must be a finite number or null.`);
      }
    }
    if (!protocol.backgroundRoi) {
      throw new Error('protocol.backgroundRoi is required when protocol.inserts is supplied.');
    }
    hasSection = true;
  }
  if (protocol.backgroundRoi !== undefined && protocol.backgroundRoi !== null) {
    const b = protocol.backgroundRoi;
    if (typeof b !== 'object' || Array.isArray(b) || !isVec3(b.center) || !isPos(b.radius)) {
      throw new Error('protocol.backgroundRoi must declare finite [x,y,z] center and positive radius.');
    }
    if (b.zHalfSpanMm !== undefined && !isPos(b.zHalfSpanMm)) {
      throw new Error('protocol.backgroundRoi.zHalfSpanMm must be a positive finite number.');
    }
    if (b.nominalHu !== undefined && b.nominalHu !== null && !Number.isFinite(b.nominalHu)) {
      throw new Error('protocol.backgroundRoi.nominalHu must be a finite number or null.');
    }
  }
  if (protocol.uniformityRoi !== undefined && protocol.uniformityRoi !== null) {
    const u = protocol.uniformityRoi;
    if (typeof u !== 'object' || Array.isArray(u) || !Number.isFinite(u.z)) {
      throw new Error('protocol.uniformityRoi must declare a finite z coordinate.');
    }
    if (u.centerXy !== undefined && (!Array.isArray(u.centerXy) || u.centerXy.length !== 2 || !u.centerXy.every(Number.isFinite))) {
      throw new Error('protocol.uniformityRoi.centerXy must be a finite [x, y] coordinate pair.');
    }
    if (u.centerRadiusMm !== undefined && !isPos(u.centerRadiusMm)) {
      throw new Error('protocol.uniformityRoi.centerRadiusMm must be a positive finite number.');
    }
    if (u.rimOffsetMm !== undefined && !isPos(u.rimOffsetMm)) {
      throw new Error('protocol.uniformityRoi.rimOffsetMm must be a positive finite number.');
    }
    if (u.rimRadiusMm !== undefined && !isPos(u.rimRadiusMm)) {
      throw new Error('protocol.uniformityRoi.rimRadiusMm must be a positive finite number.');
    }
    hasSection = true;
  }
  if (protocol.beads !== undefined && protocol.beads !== null) {
    const b = protocol.beads;
    if (typeof b !== 'object' || Array.isArray(b) || !isVec3(b.origin) || !isVec3(b.plusX) || !isVec3(b.plusY) || !isVec3(b.minusZ)) {
      throw new Error('protocol.beads must declare finite [x,y,z] coordinates for origin, plusX, plusY, and minusZ.');
    }
    if (b.nominalSpacingMm !== undefined && !isPos(b.nominalSpacingMm)) {
      throw new Error('protocol.beads.nominalSpacingMm must be a positive finite number.');
    }
    if (b.searchRadiusMm !== undefined && !isPos(b.searchRadiusMm)) {
      throw new Error('protocol.beads.searchRadiusMm must be a positive finite number.');
    }
    hasSection = true;
  }
  if (protocol.intensityUnit !== undefined && !['HU', 'stored units'].includes(protocol.intensityUnit)) {
    throw new Error('QA intensityUnit must be HU or stored units.');
  }
  if (protocol.intensityUnit === 'stored units' && (
    protocol.beads || protocol.mtfRoi || Number.isFinite(protocol.backgroundRoi?.nominalHu)
    || protocol.inserts?.some(insert => Number.isFinite(insert.nominalHu))
  )) {
    throw new Error('Stored units support contrast and uniformity without HU reference values.');
  }
  if (!hasSection) {
    throw new Error('QA protocol must declare at least one QA section (mtfRoi, inserts + backgroundRoi, uniformityRoi, or beads).');
  }
  return protocol;
}

function sampleCylinderRoi(vol, centerMm, radiusMm, zHalfSpanMm = 1.5) {
  const [nx, ny] = vol.dims;
  const xy = nx * ny;
  const values = [];
  const { i0, i1, j0, j1, k0, k1 } = worldBoxToVoxelBounds(
    vol,
    centerMm[0] - radiusMm,
    centerMm[0] + radiusMm,
    centerMm[1] - radiusMm,
    centerMm[1] + radiusMm,
    centerMm[2] - zHalfSpanMm,
    centerMm[2] + zHalfSpanMm,
  );
  const r2 = radiusMm * radiusMm;

  for (let k = k0; k <= k1; k++) {
    for (let j = j0; j <= j1; j++) {
      const row = k * xy + j * nx;
      for (let i = i0; i <= i1; i++) {
        const w = voxelToWorld(vol.affine, i, j, k);
        if (Math.abs(w[2] - centerMm[2]) > zHalfSpanMm) continue;
        const dx = w[0] - centerMm[0];
        const dy = w[1] - centerMm[1];
        if (dx * dx + dy * dy <= r2) {
          values.push(vol.data[row + i]);
        }
      }
    }
  }
  return statsOfValues(values);
}

/**
 * Estimate edge normal (cos theta, sin theta) and edge position offset d0 directly from ROI samples
 * (Samei et al. 1998: data-driven edge location & angle estimation, invariant to ROI translation).
 */
function estimateEdgeLine(samples, cx, cy, lowHu, highHu) {
  const midHu = 0.5 * (lowHu + highHu);
  // 1. Coarse normal direction from intensity-weighted dipole moment inside ROI
  let gx = 0;
  let gy = 0;
  for (const s of samples) {
    const w = s.val - midHu;
    gx += (s.x - cx) * w;
    gy += (s.y - cy) * w;
  }
  const gLen = Math.hypot(gx, gy);
  if (gLen < 1e-6) return null;
  const nx0 = gx / gLen;
  const ny0 = gy / gLen;
  const tx0 = -ny0;
  const ty0 = nx0;

  // Project onto coarse (s = normal, t = tangent) frame centered at ROI center (cx, cy)
  let tMin = Infinity;
  let tMax = -Infinity;
  let sMin = Infinity;
  let sMax = -Infinity;
  const proj = new Array(samples.length);
  for (let i = 0; i < samples.length; i++) {
    const dx = samples[i].x - cx;
    const dy = samples[i].y - cy;
    const sv = dx * nx0 + dy * ny0;
    const tv = dx * tx0 + dy * ty0;
    proj[i] = { s: sv, t: tv, val: samples[i].val };
    if (tv < tMin) tMin = tv;
    if (tv > tMax) tMax = tv;
    if (sv < sMin) sMin = sv;
    if (sv > sMax) sMax = sv;
  }

  // 2. Partition tangent coordinate into strips and estimate exact 50%-contrast crossing s_50(t_k)
  const nStrips = 16;
  const tSpan = Math.max(1e-3, tMax - tMin);
  const stripWidth = tSpan / nStrips;
  const crossings = [];

  for (let b = 0; b < nStrips; b++) {
    const loT = tMin + b * stripWidth;
    const hiT = loT + stripWidth;
    const strip = proj.filter((p) => p.t >= loT && p.t < hiT);
    if (strip.length < 6) continue;
    strip.sort((a, c) => a.s - c.s);

    // Compute edge crossing by exact integral of (val - lowHu)/(highHu - lowHu) across symmetric s range
    // or weighted centroid of transition points within [15%, 85%] contrast
    const bandLo = lowHu + 0.15 * (highHu - lowHu);
    const bandHi = lowHu + 0.85 * (highHu - lowHu);
    let swSum = 0;
    let stSum = 0;
    let wSum = 0;
    for (let i = 1; i < strip.length; i++) {
      const a = strip[i - 1];
      const c = strip[i];
      if ((a.val <= midHu && c.val >= midHu) || (a.val >= midHu && c.val <= midHu)) {
        const dv = c.val - a.val;
        const frac = Math.abs(dv) > 1e-6 ? (midHu - a.val) / dv : 0.5;
        const sCross = a.s + frac * (c.s - a.s);
        const tCross = a.t + frac * (c.t - a.t);
        const weight = Math.abs(dv) + 1;
        swSum += sCross * weight;
        stSum += tCross * weight;
        wSum += weight;
      } else if (c.val >= bandLo && c.val <= bandHi) {
        const distMid = 1 - Math.abs(c.val - midHu) / Math.max(1, 0.5 * (highHu - lowHu));
        const weight = Math.max(0.05, distMid) * 0.25;
        swSum += c.s * weight;
        stSum += c.t * weight;
        wSum += weight;
      }
    }
    if (wSum > 0) {
      crossings.push({ t: stSum / wSum, s: swSum / wSum });
    }
  }

  // Fit linear model s_50(t) = intercept + slope * t
  let nx = nx0;
  let ny = ny0;
  let d0 = 0;
  if (crossings.length >= 4) {
    let mt = 0;
    let ms = 0;
    for (const p of crossings) {
      mt += p.t;
      ms += p.s;
    }
    mt /= crossings.length;
    ms /= crossings.length;
    let stt = 0;
    let sts = 0;
    for (const p of crossings) {
      const dt = p.t - mt;
      stt += dt * dt;
      sts += dt * (p.s - ms);
    }
    const slope = stt > 1e-6 ? sts / stt : 0;
    const intercept = ms - slope * mt;
    // Edge equation: s - slope * t = intercept  =>  normal proportional to n0 - slope * t0
    const rx = nx0 - slope * tx0;
    const ry = ny0 - slope * ty0;
    const rLen = Math.hypot(rx, ry);
    nx = rx / rLen;
    ny = ry / rLen;
    d0 = (cx * nx + cy * ny) + (intercept / rLen);
  } else {
    d0 = cx * nx + cy * ny;
  }

  return {
    nx,
    ny,
    d0,
    estimatedAngleDeg: round((Math.atan2(ny, nx) * 180) / Math.PI, 2),
  };
}

/**
 * Samei et al. (1998) presampled slanted-edge MTF computation from 3D CBCT edge ROI.
 * - Uses exact 8-corner voxel bounds (oblique-safe)
 * - Estimates edge angle and edge center d0 directly from ROI intensities (translation & angle invariant)
 * - Uses an adaptive Hann window sized from measured LSF FWHM so broad PSFs (e.g. sigma = 2 mm) are unclipped
 */
export function computePresampledMtf(vol, mtfRoi, binWidthMm = 0.1, diagnostics = null) {
  if (!mtfRoi) return null;
  const note = (msg) => {
    if (Array.isArray(diagnostics)) diagnostics.push(msg);
  };
  const [nxDim, nyDim] = vol.dims;
  const xy = nxDim * nyDim;
  const { i0, i1, j0, j1, k0, k1 } = worldBoxToVoxelBounds(
    vol,
    mtfRoi.xMin,
    mtfRoi.xMax,
    mtfRoi.yMin,
    mtfRoi.yMax,
    mtfRoi.zMin,
    mtfRoi.zMax,
  );

  const samples = [];
  for (let k = k0; k <= k1; k++) {
    for (let j = j0; j <= j1; j++) {
      const row = k * xy + j * nxDim;
      for (let i = i0; i <= i1; i++) {
        const w = voxelToWorld(vol.affine, i, j, k);
        if (
          w[2] < mtfRoi.zMin || w[2] > mtfRoi.zMax
          || w[0] < mtfRoi.xMin || w[0] > mtfRoi.xMax
          || w[1] < mtfRoi.yMin || w[1] > mtfRoi.yMax
        ) continue;
        samples.push({ x: w[0], y: w[1], val: vol.data[row + i] });
      }
    }
  }
  if (samples.length < 50) {
    note('MTF ROI contained fewer than 50 voxels; MTF withheld.');
    return null;
  }

  // Check contrast via 5th and 95th percentiles
  const sortedVals = samples.map((s) => s.val).sort((a, b) => a - b);
  const lowHu = sortedVals[Math.floor(sortedVals.length * 0.05)];
  const highHu = sortedVals[Math.min(sortedVals.length - 1, Math.floor(sortedVals.length * 0.95))];
  if (highHu - lowHu < 100) {
    note('MTF ROI contrast (< 100 HU) is insufficient for presampled slanted-edge MTF; MTF withheld.');
    return null;
  }

  const cx = 0.5 * (mtfRoi.xMin + mtfRoi.xMax);
  const cy = 0.5 * (mtfRoi.yMin + mtfRoi.yMax);
  const edge = estimateEdgeLine(samples, cx, cy, lowHu, highHu);
  if (!edge) {
    note('Could not estimate slanted-edge orientation inside MTF ROI; MTF withheld.');
    return null;
  }

  // Compute perpendicular distances centered at the estimated edge d0
  let minD = Infinity;
  let maxD = -Infinity;
  const dSamples = new Array(samples.length);
  for (let i = 0; i < samples.length; i++) {
    const d = samples[i].x * edge.nx + samples[i].y * edge.ny - edge.d0;
    dSamples[i] = { d, val: samples[i].val };
    if (d < minD) minD = d;
    if (d > maxD) maxD = d;
  }

  // Require both sides of the edge inside the ROI
  const halfSpanMm = Math.min(18.0, Math.min(Math.abs(minD), Math.abs(maxD)));
  if (halfSpanMm < 2.0) {
    note('MTF edge lies too close to the ROI boundary (< 2.0 mm clearance); center or widen the MTF ROI. MTF withheld.');
    return null;
  }

  const nBins = Math.floor((2 * halfSpanMm) / binWidthMm) + 1;
  const binSums = new Float64Array(nBins);
  const binCounts = new Int32Array(nBins);

  for (const s of dSamples) {
    const idx = Math.round((s.d + halfSpanMm) / binWidthMm);
    if (idx >= 0 && idx < nBins) {
      binSums[idx] += s.val;
      binCounts[idx] += 1;
    }
  }

  const esf = new Float64Array(nBins);
  const filled = new Uint8Array(nBins);
  let occupiedCount = 0;
  for (let i = 0; i < nBins; i++) {
    if (binCounts[i] > 0) {
      esf[i] = binSums[i] / binCounts[i];
      filled[i] = 1;
      occupiedCount += 1;
    }
  }
  if (occupiedCount < Math.max(8, nBins * 0.08)) {
    note('MTF ESF had insufficient populated bins; MTF withheld.');
    return null;
  }

  // Check sub-voxel phase coverage in the active edge transition band (|d| <= min(halfSpanMm, 3.0 mm))
  // Axis-aligned (0°) edges leave periodic empty oversampled bins whose linear interpolation biases MTF downward.
  const centerIdx = Math.round(halfSpanMm / binWidthMm);
  const coreHalfBins = Math.min(Math.floor(nBins / 2) - 1, Math.max(8, Math.round(Math.min(halfSpanMm, 3.0) / binWidthMm)));
  const cLo = Math.max(0, centerIdx - coreHalfBins);
  const cHi = Math.min(nBins - 1, centerIdx + coreHalfBins);
  let coreOccupied = 0;
  let coreGap = 0;
  let maxCoreGap = 0;
  for (let i = cLo; i <= cHi; i++) {
    if (filled[i]) {
      coreOccupied += 1;
      coreGap = 0;
    } else {
      coreGap += 1;
      if (coreGap > maxCoreGap) maxCoreGap = coreGap;
    }
  }
  const coreTotal = cHi - cLo + 1;
  if (coreTotal > 0 && (coreOccupied / coreTotal < 0.75 || maxCoreGap > 2)) {
    note(
      `Insufficient sub-voxel ESF phase coverage in the edge transition band (${Math.round((coreOccupied / coreTotal) * 100)}% bins populated, max gap ${maxCoreGap} bins — edge is nearly axis-aligned; Samei slanted-edge MTF requires ~2°–10° slant or coarser binWidthMm). MTF withheld.`,
    );
    return null;
  }

  // Linearly interpolate any sparse empty oversampled bins
  for (let i = 0; i < nBins; i++) {
    if (filled[i]) continue;
    let l = i - 1;
    while (l >= 0 && !filled[l]) l -= 1;
    let r = i + 1;
    while (r < nBins && !filled[r]) r += 1;
    if (l >= 0 && r < nBins) {
      const frac = (i - l) / (r - l);
      esf[i] = esf[l] + frac * (esf[r] - esf[l]);
    } else if (l >= 0) {
      esf[i] = esf[l];
    } else if (r < nBins) {
      esf[i] = esf[r];
    }
  }

  // Central-difference LSF
  const lsf = new Float64Array(nBins);
  for (let i = 1; i < nBins - 1; i++) {
    lsf[i] = (esf[i + 1] - esf[i - 1]) / (2 * binWidthMm);
  }

  // Find LSF peak & smoothed FWHM for adaptive Hann window sizing
  const smoothLsf = new Float64Array(nBins);
  let peakIdx = Math.floor(nBins / 2);
  let peakVal = -Infinity;
  for (let i = 2; i < nBins - 2; i++) {
    const sm = 0.2 * (lsf[i - 2] + lsf[i - 1] + lsf[i] + lsf[i + 1] + lsf[i + 2]);
    smoothLsf[i] = sm;
    if (Math.abs(sm) > peakVal) {
      peakVal = Math.abs(sm);
      peakIdx = i;
    }
  }
  if (peakVal < 1e-6) {
    note('LSF peak was degenerate inside MTF ROI; MTF withheld.');
    return null;
  }

  const halfPeak = peakVal * 0.5;
  let leftHalf = peakIdx;
  while (leftHalf > 1 && Math.abs(smoothLsf[leftHalf]) >= halfPeak) leftHalf -= 1;
  let rightHalf = peakIdx;
  while (rightHalf < nBins - 2 && Math.abs(smoothLsf[rightHalf]) >= halfPeak) rightHalf += 1;
  const fwhmMm = Math.max(0.5, (rightHalf - leftHalf) * binWidthMm);

  // Require >= 2.5 * FWHM clearance on BOTH sides of the LSF peak so off-center edges never truncate LSF tails
  const availLeftMm = peakIdx * binWidthMm;
  const availRightMm = (nBins - 1 - peakIdx) * binWidthMm;
  const minSideMm = Math.min(availLeftMm, availRightMm);
  const requiredSideMm = Math.max(2.0, 2.5 * fwhmMm);
  if (minSideMm < requiredSideMm) {
    note(
      `MTF edge lies too close to the ROI boundary for an untruncated LSF (${minSideMm.toFixed(1)} mm clearance vs >= ${requiredSideMm.toFixed(1)} mm required for 2.5× FWHM); center or widen the MTF ROI. MTF withheld.`,
    );
    return null;
  }

  // Adaptive Hann window: wide enough (±4.5 * FWHM, min ±4.5 mm) to preserve broad PSFs (sigma up to 2+ mm)
  const maxSafeHalfMm = Math.max(2.0, minSideMm);
  const winHalfMm = Math.min(maxSafeHalfMm, Math.max(4.5, 4.5 * fwhmMm));
  const winHalfBins = Math.max(8, Math.round(winHalfMm / binWidthMm));

  const windowed = new Float64Array(nBins);
  for (let i = 0; i < nBins; i++) {
    const off = i - peakIdx;
    if (Math.abs(off) <= winHalfBins) {
      const w = 0.5 * (1 + Math.cos((Math.PI * off) / winHalfBins));
      windowed[i] = lsf[i] * w;
    }
  }

  // DFT magnitudes for f in [0, 1.5] lp/mm with central-difference sinc correction
  const curve = [];
  const fMax = 1.5;
  const df = 0.01;
  let dcMag = 0;
  for (let step = 0; step <= Math.round(fMax / df); step++) {
    const f = step * df;
    let re = 0;
    let im = 0;
    for (let i = 0; i < nBins; i++) {
      const val = windowed[i];
      if (val === 0) continue;
      const d = (i - peakIdx) * binWidthMm;
      const phase = -2 * Math.PI * f * d;
      re += val * Math.cos(phase);
      im += val * Math.sin(phase);
    }
    let mag = Math.hypot(re, im);
    const arg = 2 * Math.PI * f * binWidthMm;
    if (arg > 1e-6 && arg < 2.2) {
      mag /= Math.sin(arg) / arg;
    }
    if (step === 0) dcMag = Math.max(1e-9, mag);
    const mtfVal = Math.min(1.0, mag / dcMag);
    curve.push({ freqLpMm: round(f, 3), mtf: round(mtfVal, 4) });
  }

  const findCrossing = (target) => {
    for (let i = 1; i < curve.length; i++) {
      if (curve[i - 1].mtf >= target && curve[i].mtf <= target) {
        const span = curve[i - 1].mtf - curve[i].mtf;
        const frac = span > 1e-9 ? (curve[i - 1].mtf - target) / span : 0;
        return round(curve[i - 1].freqLpMm + frac * (curve[i].freqLpMm - curve[i - 1].freqLpMm), 3);
      }
    }
    return null;
  };

  return {
    binWidthMm,
    sampleCount: samples.length,
    estimatedEdgeAngleDeg: edge.estimatedAngleDeg,
    fwhmMm: round(fwhmMm, 2),
    windowHalfMm: round(winHalfMm, 2),
    mtf50LpMm: findCrossing(0.5),
    mtf10LpMm: findCrossing(0.1),
    curve,
  };
}

/**
 * Pauwels et al. (2011) SEDENTEXCT CNR (Eq. 1 average-SD denominator: |mean_ins - mean_bg| / ((sd_ins + sd_bg)/2))
 * and HU linearity across reference material inserts.
 */
export function computeContrastLinearity(vol, inserts, backgroundRoi) {
  if (!Array.isArray(inserts) || inserts.length === 0 || !backgroundRoi) return null;
  const bg = sampleCylinderRoi(vol, backgroundRoi.center, backgroundRoi.radius, backgroundRoi.zHalfSpanMm ?? 3);
  if (bg.count === 0) return null;

  const measuredInserts = [];
  const xs = [];
  const ys = [];
  // Include background in linearity regression only when a finite nominalHu is declared (default 0 for water; null omits)
  const bgNominal = backgroundRoi.nominalHu === undefined ? 0 : backgroundRoi.nominalHu;
  if (bgNominal !== null && Number.isFinite(bgNominal)) {
    xs.push(bgNominal);
    ys.push(bg.mean);
  }

  for (const ins of inserts) {
    const innerR = Math.max(1.5, ins.radius - 1.5);
    const st = sampleCylinderRoi(vol, ins.center, innerR, 3.0);
    // Pauwels et al. (2011) Eq. 1: average SD of insert and background
    const avgSd = st.count > 0 ? 0.5 * (st.sd + bg.sd) : null;
    const cnr = avgSd && avgSd > 1e-6 ? Math.abs(st.mean - bg.mean) / avgSd : null;
    measuredInserts.push({
      name: ins.name,
      nominalHu: ins.nominalHu,
      meanHu: round(st.mean, 1),
      sdHu: round(st.sd, 1),
      voxelCount: st.count,
      cnr: round(cnr, 2),
    });
    if (st.count > 0 && Number.isFinite(ins.nominalHu)) {
      xs.push(ins.nominalHu);
      ys.push(st.mean);
    }
  }

  const n = xs.length;
  let slope = null;
  let intercept = null;
  let rSquared = null;
  if (n >= 2) {
    let sx = 0;
    let sy = 0;
    for (let i = 0; i < n; i++) {
      sx += xs[i];
      sy += ys[i];
    }
    const mx = sx / n;
    const my = sy / n;
    let sxx = 0;
    let syy = 0;
    let sxy = 0;
    for (let i = 0; i < n; i++) {
      const dx = xs[i] - mx;
      const dy = ys[i] - my;
      sxx += dx * dx;
      syy += dy * dy;
      sxy += dx * dy;
    }
    slope = sxx > 1e-9 ? sxy / sxx : null;
    intercept = slope !== null ? my - slope * mx : null;
    rSquared = sxx > 1e-9 && syy > 1e-9 ? (sxy * sxy) / (sxx * syy) : null;
  }

  return {
    cnrDefinition: 'Pauwels et al. (2011) Eq. 1: |mean_insert - mean_bg| / ((sd_insert + sd_bg) / 2)',
    background: { nominalHu: bgNominal, meanHu: round(bg.mean, 1), sdHu: round(bg.sd, 1), voxelCount: bg.count },
    inserts: measuredInserts,
    linearity: slope === null ? null : {
      slope: round(slope, 4),
      interceptHu: round(intercept, 1),
      rSquared: round(rSquared, 5),
    },
  };
}

/**
 * Water uniformity, noise SD, and radial cupping artifact (rim minus center HU) centered at centerXy (default [0, 0]).
 */
export function computeUniformityCupping(vol, uniformityRoi) {
  if (!uniformityRoi) return null;
  const z = uniformityRoi.z;
  const [cx, cy] = Array.isArray(uniformityRoi.centerXy) ? uniformityRoi.centerXy : [0, 0];
  const center = sampleCylinderRoi(vol, [cx, cy, z], uniformityRoi.centerRadiusMm ?? 6, 1.5);
  if (center.count === 0) return null;

  const off = uniformityRoi.rimOffsetMm ?? 22;
  const rr = uniformityRoi.rimRadiusMm ?? 5;
  const rimPositions = [
    { label: '+X (Right)', center: [cx + off, cy, z] },
    { label: '-X (Left)', center: [cx - off, cy, z] },
    { label: '+Y (Anterior)', center: [cx, cy + off, z] },
    { label: '-Y (Posterior)', center: [cx, cy - off, z] },
  ];
  const rims = rimPositions.map((rp) => {
    const st = sampleCylinderRoi(vol, rp.center, rr, 1.5);
    return { label: rp.label, meanHu: round(st.mean, 1), sdHu: round(st.sd, 1), count: st.count };
  });
  const validRims = rims.filter((r) => r.count > 0);
  if (!validRims.length) {
    return {
      centerXy: [round(cx, 2), round(cy, 2)],
      z: round(z, 2),
      centerMeanHu: round(center.mean, 1),
      noiseSdHu: round(center.sd, 1),
      rimMeanHu: null,
      cuppingHu: null,
      maxRimSpreadHu: null,
      rims,
    };
  }
  const rimMeans = validRims.map((r) => r.meanHu);
  const rimMeanHu = rimMeans.reduce((a, b) => a + b, 0) / rimMeans.length;
  const maxRimSpreadHu = Math.max(...rimMeans) - Math.min(...rimMeans);
  const cuppingHu = rimMeanHu - center.mean;

  return {
    centerXy: [round(cx, 2), round(cy, 2)],
    z: round(z, 2),
    centerMeanHu: round(center.mean, 1),
    noiseSdHu: round(center.sd, 1),
    rimMeanHu: round(rimMeanHu, 1),
    cuppingHu: round(cuppingHu, 1),
    maxRimSpreadHu: round(maxRimSpreadHu, 1),
    rims,
  };
}

/**
 * 3D geometric accuracy via intensity-weighted sub-voxel fiducial bead centroids.
 * Uses exact 8-corner affine voxel bounds for the physical search sphere (works identically at 0.2 mm or 1.0 mm spacing).
 */
export function computeGeometricAccuracy(vol, beads, beadThresholdHu = 1200) {
  if (!beads || !beads.origin || !beads.plusX || !beads.plusY || !beads.minusZ) return null;
  const [nx, ny] = vol.dims;
  const xy = nx * ny;
  const searchRadiusMm = Number.isFinite(beads.searchRadiusMm) && beads.searchRadiusMm > 0
    ? beads.searchRadiusMm
    : 5.0;

  const findCentroid = (approxMm) => {
    const { i0, i1, j0, j1, k0, k1 } = worldBoxToVoxelBounds(
      vol,
      approxMm[0] - searchRadiusMm,
      approxMm[0] + searchRadiusMm,
      approxMm[1] - searchRadiusMm,
      approxMm[1] + searchRadiusMm,
      approxMm[2] - searchRadiusMm,
      approxMm[2] + searchRadiusMm,
    );

    let wSum = 0;
    let sx = 0;
    let sy = 0;
    let sz = 0;
    for (let k = k0; k <= k1; k++) {
      for (let j = j0; j <= j1; j++) {
        const row = k * xy + j * nx;
        for (let i = i0; i <= i1; i++) {
          const val = vol.data[row + i];
          if (val < beadThresholdHu) continue;
          const p = voxelToWorld(vol.affine, i, j, k);
          if (dist3(p, approxMm) > searchRadiusMm) continue;
          const weight = val - beadThresholdHu + 1;
          wSum += weight;
          sx += p[0] * weight;
          sy += p[1] * weight;
          sz += p[2] * weight;
        }
      }
    }
    if (wSum <= 0) return null;
    return [sx / wSum, sy / wSum, sz / wSum];
  };

  const c0 = findCentroid(beads.origin);
  const cx = findCentroid(beads.plusX);
  const cy = findCentroid(beads.plusY);
  const cz = findCentroid(beads.minusZ);
  if (!c0 || !cx || !cy || !cz) return null;

  const nominal = beads.nominalSpacingMm ?? 20.0;
  const dx = dist3(c0, cx);
  const dy = dist3(c0, cy);
  const dz = dist3(c0, cz);
  const errX = dx - nominal;
  const errY = dy - nominal;
  const errZ = dz - nominal;
  const maxAbsErrorMm = Math.max(Math.abs(errX), Math.abs(errY), Math.abs(errZ));

  return {
    nominalSpacingMm: nominal,
    measuredXMm: round(dx, 3),
    measuredYMm: round(dy, 3),
    measuredZMm: round(dz, 3),
    errorXMm: round(errX, 3),
    errorYMm: round(errY, 3),
    errorZMm: round(errZ, 3),
    maxAbsErrorMm: round(maxAbsErrorMm, 3),
    maxErrorPct: round((maxAbsErrorMm / nominal) * 100, 2),
    centroids: {
      origin: c0.map((v) => round(v, 3)),
      plusX: cx.map((v) => round(v, 3)),
      plusY: cy.map((v) => round(v, 3)),
      minusZ: cz.map((v) => round(v, 3)),
    },
  };
}

/**
 * Run complete CBCT physics QA suite against a volume and validated ROI protocol.
 */
export function analyzeCbctQa(vol, protocol = null, options = {}) {
  const opts = validateQaOptions(options);
  const validProtocol = validateQaProtocol(protocol);
  const onProgress = typeof options.onProgress === 'function' ? options.onProgress : null;
  const warnings = [...(vol?.warnings || [])];

  if (!validProtocol) {
    warnings.push('No phantom ROI protocol supplied: MTF, CNR, and 3D bead geometry are withheld. Load the verified QA phantom, load an ROI protocol JSON file, or click a uniform slice for noise QA.');
    return {
      app: APP,
      options: opts,
      protocolName: null,
      mtf: null,
      contrast: null,
      uniformity: null,
      geometry: null,
      warnings,
    };
  }

  if (onProgress && validProtocol.mtfRoi) onProgress(25, 'Computing Samei (1998) presampled slanted-edge MTF...');
  const mtfDiagnostics = [];
  const mtf = validProtocol.mtfRoi ? computePresampledMtf(vol, validProtocol.mtfRoi, opts.binWidthMm, mtfDiagnostics) : null;
  if (validProtocol.mtfRoi && !mtf) {
    warnings.push(mtfDiagnostics[0] || 'MTF ROI did not contain a valid high-contrast slanted edge; MTF withheld.');
  }

  if (onProgress && validProtocol.inserts) onProgress(50, 'Evaluating insert contrast...');
  const contrast = computeContrastLinearity(vol, validProtocol.inserts, validProtocol.backgroundRoi);
  if (validProtocol.inserts && !contrast) {
    warnings.push('Contrast/linearity ROIs sampled no background voxels inside volume bounds; CNR withheld.');
  }

  if (onProgress && validProtocol.uniformityRoi) onProgress(75, 'Measuring uniformity, cupping & noise SD...');
  const uniformity = computeUniformityCupping(vol, validProtocol.uniformityRoi);
  if (validProtocol.uniformityRoi && !uniformity) {
    warnings.push('Uniformity center ROI sampled no voxels inside volume bounds; uniformity withheld.');
  }

  if (onProgress && validProtocol.beads) onProgress(90, 'Measuring 3D geometric fiducial bead accuracy...');
  const geometry = computeGeometricAccuracy(vol, validProtocol.beads, opts.beadThresholdHu);
  if (validProtocol.beads && !geometry) {
    warnings.push('One or more fiducial beads were not detected above beadThresholdHu within searchRadiusMm; 3D geometric accuracy withheld.');
  }

  if (onProgress) onProgress(100, 'CBCT physics QA complete.');
  return {
    app: APP,
    options: opts,
    intensityUnit: validProtocol.intensityUnit ?? 'HU',
    protocolName: validProtocol.name || 'Custom QA Protocol',
    mtf,
    contrast,
    uniformity,
    geometry,
    warnings,
  };
}

// Keep the calibrated legacy schema. Uncalibrated exports must never
// describe stored scanner values as Hounsfield units.
function storedSample({ meanHu, sdHu, nominalHu: _nominal, ...data }) {
  return { ...data, mean: meanHu, sd: sdHu };
}

export function buildCbctQaReportJson(result, provenance = {}) {
  const stored = result.intensityUnit === 'stored units';
  const { contrast, uniformity } = result;
  return JSON.stringify(
    {
      app: result.app,
      generatedAt: new Date().toISOString(),
      disclaimer: 'Research and educational CBCT physics QA analysis — verify against local regulatory acceptance tolerances.',
      provenance,
      protocolName: result.protocolName,
      intensityUnit: result.intensityUnit,
      options: stored ? {} : result.options,
      mtf: result.mtf ? { ...result.mtf, curvePointCount: result.mtf.curve.length } : null,
      contrast: stored && contrast ? {
        cnrDefinition: contrast.cnrDefinition,
        background: storedSample(contrast.background),
        inserts: contrast.inserts.map(storedSample),
        linearity: null,
      } : contrast,
      uniformity: stored && uniformity ? {
        centerXy: uniformity.centerXy,
        z: uniformity.z,
        centerMean: uniformity.centerMeanHu,
        noiseSd: uniformity.noiseSdHu,
        rimMean: uniformity.rimMeanHu,
        cupping: uniformity.cuppingHu,
        maxRimSpread: uniformity.maxRimSpreadHu,
        rims: uniformity.rims.map(storedSample),
      } : uniformity,
      geometry: result.geometry,
      warnings: result.warnings,
    },
    null,
    2,
  );
}

export function buildCbctQaCsv(result) {
  const unit = result.intensityUnit ?? 'HU';
  const suffix = unit === 'HU' ? '_hu' : '';
  const rows = [
    ['category', 'metric', 'value', 'unit'],
    ['spatial_resolution', 'mtf50', result.mtf?.mtf50LpMm ?? '', 'lp/mm'],
    ['spatial_resolution', 'mtf10', result.mtf?.mtf10LpMm ?? '', 'lp/mm'],
    ['hu_linearity', 'r_squared', result.contrast?.linearity?.rSquared ?? '', 'R^2'],
    ['hu_linearity', 'slope', result.contrast?.linearity?.slope ?? '', 'HU/HU'],
    ['uniformity', 'center_mean' + suffix, result.uniformity?.centerMeanHu ?? '', unit],
    ['uniformity', 'noise_sd' + suffix, result.uniformity?.noiseSdHu ?? '', unit],
    ['uniformity', 'cupping' + suffix, result.uniformity?.cuppingHu ?? '', unit],
    ['geometry', 'measured_x_mm', result.geometry?.measuredXMm ?? '', 'mm'],
    ['geometry', 'measured_y_mm', result.geometry?.measuredYMm ?? '', 'mm'],
    ['geometry', 'measured_z_mm', result.geometry?.measuredZMm ?? '', 'mm'],
    ['geometry', 'max_abs_error_mm', result.geometry?.maxAbsErrorMm ?? '', 'mm'],
  ];
  if (result.contrast?.inserts) {
    for (const ins of result.contrast.inserts) {
      rows.push(['cnr', `${ins.name.toLowerCase()}_mean${suffix}`, ins.meanHu ?? '', unit]);
      rows.push(['cnr', `${ins.name.toLowerCase()}_cnr`, ins.cnr ?? '', 'ratio']);
    }
  }
  return `${rows.filter(row => unit === 'HU' || row[2] !== '').map((r) => r.join(',')).join('\n')}\n`;
}

function projectAxialCircle(vol, centerMm, radiusMm, sliceHeight) {
  const cVox = worldToVoxel(vol.invAffine, centerMm[0], centerMm[1], centerMm[2]);
  const xVox = worldToVoxel(vol.invAffine, centerMm[0] + radiusMm, centerMm[1], centerMm[2]);
  const yVox = worldToVoxel(vol.invAffine, centerMm[0], centerMm[1] + radiusMm, centerMm[2]);
  const col = cVox[0];
  const row = sliceHeight - 1 - cVox[1];
  const rxSlice = Math.hypot(xVox[0] - cVox[0], xVox[1] - cVox[1]);
  const rySlice = Math.hypot(yVox[0] - cVox[0], yVox[1] - cVox[1]);
  return { col, row, rxSlice, rySlice };
}

/**
 * Compute axial-slice ROI overlay primitives (material inserts, background ROI,
 * uniformity center + 4 peripheral rim ROIs, MTF box, and 3D beads) in slice coordinates.
 */
export function buildQaSliceOverlays(vol, protocol, result, sliceIdx, sliceHeight) {
  if (!vol || !protocol) return null;
  const zWorld = voxelToWorld(vol.affine, 0, 0, sliceIdx)[2];
  const measuredByName = new Map(
    (result?.contrast?.inserts || []).map((ins) => [ins.name, ins]),
  );

  const inserts = (protocol.inserts || []).map((ins) => {
    const outer = projectAxialCircle(vol, ins.center, ins.radius, sliceHeight);
    const innerR = Math.max(1.5, ins.radius - 1.5);
    const inner = projectAxialCircle(vol, ins.center, innerR, sliceHeight);
    const measured = measuredByName.get(ins.name) || null;
    return {
      name: ins.name,
      centerMm: ins.center,
      radiusMm: ins.radius,
      innerRadiusMm: innerR,
      onSlice: Math.abs(zWorld - ins.center[2]) <= 5.0,
      col: outer.col,
      row: outer.row,
      rxSlice: outer.rxSlice,
      rySlice: outer.rySlice,
      innerRxSlice: inner.rxSlice,
      innerRySlice: inner.rySlice,
      cnr: measured?.cnr ?? null,
      meanHu: measured?.meanHu ?? null,
    };
  });

  let background = null;
  if (protocol.backgroundRoi) {
    const bg = protocol.backgroundRoi;
    const proj = projectAxialCircle(vol, bg.center, bg.radius, sliceHeight);
    background = {
      centerMm: bg.center,
      radiusMm: bg.radius,
      onSlice: Math.abs(zWorld - bg.center[2]) <= (bg.zHalfSpanMm ?? 3) + 2.5,
      col: proj.col,
      row: proj.row,
      rxSlice: proj.rxSlice,
      rySlice: proj.rySlice,
      meanHu: result?.contrast?.background?.meanHu ?? null,
      sdHu: result?.contrast?.background?.sdHu ?? null,
    };
  }

  let uniformity = null;
  if (protocol.uniformityRoi) {
    const u = protocol.uniformityRoi;
    const [cx, cy] = Array.isArray(u.centerXy) ? u.centerXy : [0, 0];
    const z = u.z;
    const centerR = u.centerRadiusMm ?? 6;
    const rimOff = u.rimOffsetMm ?? 22;
    const rimR = u.rimRadiusMm ?? 5;
    const centerProj = projectAxialCircle(vol, [cx, cy, z], centerR, sliceHeight);
    const rimDefs = [
      { label: '+X', center: [cx + rimOff, cy, z] },
      { label: '-X', center: [cx - rimOff, cy, z] },
      { label: '+Y', center: [cx, cy + rimOff, z] },
      { label: '-Y', center: [cx, cy - rimOff, z] },
    ];
    const rims = rimDefs.map((rd, idx) => {
      const rp = projectAxialCircle(vol, rd.center, rimR, sliceHeight);
      const measuredRim = result?.uniformity?.rims?.[idx] || null;
      return {
        label: rd.label,
        centerMm: rd.center,
        col: rp.col,
        row: rp.row,
        rxSlice: rp.rxSlice,
        rySlice: rp.rySlice,
        meanHu: measuredRim?.meanHu ?? null,
      };
    });
    uniformity = {
      zMm: z,
      onSlice: Math.abs(zWorld - z) <= 5.0,
      center: {
        centerMm: [cx, cy, z],
        col: centerProj.col,
        row: centerProj.row,
        rxSlice: centerProj.rxSlice,
        rySlice: centerProj.rySlice,
      },
      rims,
      centerMeanHu: result?.uniformity?.centerMeanHu ?? null,
      noiseSdHu: result?.uniformity?.noiseSdHu ?? null,
      cuppingHu: result?.uniformity?.cuppingHu ?? null,
    };
  }

  let mtfRoi = null;
  if (protocol.mtfRoi) {
    const r = protocol.mtfRoi;
    const corners = [
      worldToVoxel(vol.invAffine, r.xMin, r.yMin, r.zMin),
      worldToVoxel(vol.invAffine, r.xMax, r.yMin, r.zMin),
      worldToVoxel(vol.invAffine, r.xMax, r.yMax, r.zMax),
      worldToVoxel(vol.invAffine, r.xMin, r.yMax, r.zMax),
    ];
    const cols = corners.map((c) => c[0]);
    const rows = corners.map((c) => sliceHeight - 1 - c[1]);
    mtfRoi = {
      minCol: Math.min(...cols),
      maxCol: Math.max(...cols),
      minRow: Math.min(...rows),
      maxRow: Math.max(...rows),
      onSlice: zWorld >= r.zMin - 2 && zWorld <= r.zMax + 2,
    };
  }

  const beads = [];
  if (protocol.beads) {
    for (const [key, pt] of [
      ['O', protocol.beads.origin],
      ['+X', protocol.beads.plusX],
      ['+Y', protocol.beads.plusY],
      ['-Z', protocol.beads.minusZ],
    ]) {
      const v = worldToVoxel(vol.invAffine, pt[0], pt[1], pt[2]);
      beads.push({
        label: `Bead ${key}`,
        col: v[0],
        row: sliceHeight - 1 - v[1],
        onSlice: Math.abs(zWorld - pt[2]) <= 5.0,
      });
    }
  }

  return { zWorld, inserts, background, uniformity, mtfRoi, beads };
}

/**
 * Clamp and iteratively separate axis-aligned label rectangles within canvas bounds
 * so ROI annotations never overlap one another or clip off-canvas.
 */
export function resolveLabelRects(boxes, bounds) {
  const placed = boxes.map((b) => ({
    ...b,
    x: Math.max(bounds.minX, Math.min(bounds.maxX - b.w, b.x)),
    y: Math.max(bounds.minY, Math.min(bounds.maxY - b.h, b.y)),
  }));
  const pad = 2;
  for (let iter = 0; iter < 16; iter++) {
    let moved = false;
    for (let i = 0; i < placed.length; i++) {
      for (let j = i + 1; j < placed.length; j++) {
        const a = placed[i];
        const b = placed[j];
        const overlapX = Math.min(a.x + a.w + pad, b.x + b.w + pad) - Math.max(a.x, b.x);
        const overlapY = Math.min(a.y + a.h + pad, b.y + b.h + pad) - Math.max(a.y, b.y);
        if (overlapX > 0 && overlapY > 0) {
          moved = true;
          const shift = overlapY * 0.5 + 1;
          if (a.y <= b.y) {
            a.y = Math.max(bounds.minY, a.y - shift);
            b.y = Math.min(bounds.maxY - b.h, b.y + shift);
          } else {
            b.y = Math.max(bounds.minY, b.y - shift);
            a.y = Math.min(bounds.maxY - a.h, a.y + shift);
          }
        }
      }
    }
    if (!moved) break;
  }
  for (const box of placed) {
    box.x = Math.max(bounds.minX, Math.min(bounds.maxX - box.w, box.x));
    box.y = Math.max(bounds.minY, Math.min(bounds.maxY - box.h, box.y));
  }
  return placed;
}
