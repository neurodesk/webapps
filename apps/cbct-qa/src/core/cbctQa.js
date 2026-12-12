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

function sampleCylinderRoi(vol, centerMm, radiusMm, zHalfSpanMm = 1.5) {
  const [nx, ny, nz] = vol.dims;
  const xy = nx * ny;
  const values = [];
  const corners = [
    worldToVoxel(vol.invAffine, centerMm[0] - radiusMm, centerMm[1] - radiusMm, centerMm[2] - zHalfSpanMm),
    worldToVoxel(vol.invAffine, centerMm[0] + radiusMm, centerMm[1] + radiusMm, centerMm[2] + zHalfSpanMm),
  ];
  const i0 = Math.max(0, Math.floor(Math.min(corners[0][0], corners[1][0])) - 1);
  const i1 = Math.min(nx - 1, Math.ceil(Math.max(corners[0][0], corners[1][0])) + 1);
  const j0 = Math.max(0, Math.floor(Math.min(corners[0][1], corners[1][1])) - 1);
  const j1 = Math.min(ny - 1, Math.ceil(Math.max(corners[0][1], corners[1][1])) + 1);
  const k0 = Math.max(0, Math.floor(Math.min(corners[0][2], corners[1][2])) - 1);
  const k1 = Math.min(nz - 1, Math.ceil(Math.max(corners[0][2], corners[1][2])) + 1);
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
 * Samei et al. (1998) presampled slanted-edge MTF computation from 3D CBCT edge ROI.
 */
export function computePresampledMtf(vol, mtfRoi, binWidthMm = 0.1) {
  if (!mtfRoi) return null;
  const [nx, ny, nz] = vol.dims;
  const xy = nx * ny;
  const angleRad = ((mtfRoi.edgeAngleDeg ?? 5) * Math.PI) / 180;
  const cosE = Math.cos(angleRad);
  const sinE = Math.sin(angleRad);

  const samples = [];
  for (let k = 0; k < nz; k++) {
    const zCheck = voxelToWorld(vol.affine, Math.floor(nx / 2), Math.floor(ny / 2), k)[2];
    if (zCheck < mtfRoi.zMin - 2 || zCheck > mtfRoi.zMax + 2) continue;
    for (let j = 0; j < ny; j++) {
      const row = k * xy + j * nx;
      for (let i = 0; i < nx; i++) {
        const w = voxelToWorld(vol.affine, i, j, k);
        if (
          w[2] < mtfRoi.zMin || w[2] > mtfRoi.zMax
          || w[0] < mtfRoi.xMin || w[0] > mtfRoi.xMax
          || w[1] < mtfRoi.yMin || w[1] > mtfRoi.yMax
        ) continue;
        const d = w[0] * cosE + w[1] * sinE;
        samples.push({ d, val: vol.data[row + i] });
      }
    }
  }
  if (samples.length < 50) return null;

  // Oversample ESF onto uniform sub-voxel grid [-8, +8] mm
  const halfSpanMm = 8.0;
  const nBins = Math.floor((2 * halfSpanMm) / binWidthMm) + 1;
  const binSums = new Float64Array(nBins);
  const binCounts = new Int32Array(nBins);

  for (const s of samples) {
    const idx = Math.round((s.d + halfSpanMm) / binWidthMm);
    if (idx >= 0 && idx < nBins) {
      binSums[idx] += s.val;
      binCounts[idx] += 1;
    }
  }

  const esf = new Float64Array(nBins);
  const filled = new Uint8Array(nBins);
  for (let i = 0; i < nBins; i++) {
    if (binCounts[i] > 0) {
      esf[i] = binSums[i] / binCounts[i];
      filled[i] = 1;
    }
  }
  // Linearly interpolate any empty oversampled bins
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
  let peakIdx = Math.floor(nBins / 2);
  let peakVal = -Infinity;
  for (let i = 1; i < nBins - 1; i++) {
    lsf[i] = (esf[i + 1] - esf[i - 1]) / (2 * binWidthMm);
    if (Math.abs(lsf[i]) > peakVal) {
      peakVal = Math.abs(lsf[i]);
      peakIdx = i;
    }
  }

  // Apply Hann window (±4.5 mm around LSF peak) to suppress edge-tail noise
  const winHalfBins = Math.max(8, Math.round(4.5 / binWidthMm));
  const windowed = new Float64Array(nBins);
  for (let i = 0; i < nBins; i++) {
    const off = i - peakIdx;
    if (Math.abs(off) <= winHalfBins) {
      const w = 0.5 * (1 + Math.cos((Math.PI * off) / winHalfBins));
      windowed[i] = lsf[i] * w;
    }
  }

  // Evaluate DFT magnitudes for f in [0, 1.5] lp/mm and correct for finite central-difference sinc(2 * f * dx)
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
    // Finite difference correction: divide by sin(2*pi*f*dx)/(2*pi*f*dx) when safe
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
    mtf50LpMm: findCrossing(0.5),
    mtf10LpMm: findCrossing(0.1),
    curve,
  };
}

/**
 * Pauwels et al. (2011) SEDENTEXCT CNR and HU linearity across reference material inserts.
 */
export function computeContrastLinearity(vol, inserts, backgroundRoi) {
  if (!Array.isArray(inserts) || inserts.length === 0 || !backgroundRoi) return null;
  const bg = sampleCylinderRoi(vol, backgroundRoi.center, backgroundRoi.radius, backgroundRoi.zHalfSpanMm ?? 3);
  if (bg.count === 0) return null;

  const measuredInserts = [];
  const xs = [0]; // water background nominal 0 HU
  const ys = [bg.mean];

  for (const ins of inserts) {
    const innerR = Math.max(1.5, ins.radius - 1.5);
    const st = sampleCylinderRoi(vol, ins.center, innerR, 3.0);
    const pooledSd = st.count > 0 ? Math.sqrt(0.5 * (st.sd * st.sd + bg.sd * bg.sd)) : null;
    const cnr = pooledSd && pooledSd > 1e-6 ? Math.abs(st.mean - bg.mean) / pooledSd : null;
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

  // Ordinary least-squares regression: measuredHu = slope * nominalHu + intercept
  const n = xs.length;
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
  const slope = sxx > 1e-9 ? sxy / sxx : null;
  const intercept = slope !== null ? my - slope * mx : null;
  const rSquared = sxx > 1e-9 && syy > 1e-9 ? (sxy * sxy) / (sxx * syy) : null;

  return {
    background: { meanHu: round(bg.mean, 1), sdHu: round(bg.sd, 1), voxelCount: bg.count },
    inserts: measuredInserts,
    linearity: {
      slope: round(slope, 4),
      interceptHu: round(intercept, 1),
      rSquared: round(rSquared, 5),
    },
  };
}

/**
 * Water uniformity, noise SD, and radial cupping artifact (rim minus center HU).
 */
export function computeUniformityCupping(vol, uniformityRoi) {
  if (!uniformityRoi) return null;
  const z = uniformityRoi.z;
  const center = sampleCylinderRoi(vol, [0, 0, z], uniformityRoi.centerRadiusMm ?? 6, 1.5);
  if (center.count === 0) return null;

  const off = uniformityRoi.rimOffsetMm ?? 22;
  const rr = uniformityRoi.rimRadiusMm ?? 5;
  const rimPositions = [
    { label: '+X (Right)', center: [off, 0, z] },
    { label: '-X (Left)', center: [-off, 0, z] },
    { label: '+Y (Anterior)', center: [0, off, z] },
    { label: '-Y (Posterior)', center: [0, -off, z] },
  ];
  const rims = rimPositions.map((rp) => {
    const st = sampleCylinderRoi(vol, rp.center, rr, 1.5);
    return { label: rp.label, meanHu: round(st.mean, 1), sdHu: round(st.sd, 1), count: st.count };
  });
  const validRims = rims.filter((r) => r.count > 0);
  if (!validRims.length) {
    return {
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
 */
export function computeGeometricAccuracy(vol, beads, beadThresholdHu = 1200) {
  if (!beads || !beads.origin || !beads.plusX || !beads.plusY || !beads.minusZ) return null;
  const [nx, ny, nz] = vol.dims;
  const xy = nx * ny;
  const searchRadiusMm = 4.5;

  const findCentroid = (approxMm) => {
    const cVox = worldToVoxel(vol.invAffine, approxMm[0], approxMm[1], approxMm[2]);
    const i0 = Math.max(0, Math.floor(cVox[0]) - 6);
    const i1 = Math.min(nx - 1, Math.ceil(cVox[0]) + 6);
    const j0 = Math.max(0, Math.floor(cVox[1]) - 6);
    const j1 = Math.min(ny - 1, Math.ceil(cVox[1]) + 6);
    const k0 = Math.max(0, Math.floor(cVox[2]) - 6);
    const k1 = Math.min(nz - 1, Math.ceil(cVox[2]) + 6);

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
 * Run complete CBCT physics QA suite against a volume and ROI protocol (or single-slice uniformity ROI).
 */
export function analyzeCbctQa(vol, protocol = null, options = {}) {
  const opts = validateQaOptions(options);
  const onProgress = typeof options.onProgress === 'function' ? options.onProgress : null;
  const warnings = [];

  if (!protocol) {
    warnings.push('No phantom ROI protocol supplied: MTF, CNR, and 3D bead geometry are withheld. Load the verified QA phantom, supply protocolJson, or click a uniform slice for noise QA.');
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

  if (onProgress) onProgress(25, 'Computing Samei (1998) presampled slanted-edge MTF...');
  const mtf = protocol.mtfRoi ? computePresampledMtf(vol, protocol.mtfRoi, opts.binWidthMm) : null;

  if (onProgress) onProgress(50, 'Evaluating SEDENTEXCT insert CNR & HU linearity...');
  const contrast = computeContrastLinearity(vol, protocol.inserts, protocol.backgroundRoi);

  if (onProgress) onProgress(75, 'Measuring water uniformity, cupping & noise SD...');
  const uniformity = computeUniformityCupping(vol, protocol.uniformityRoi);

  if (onProgress) onProgress(90, 'Measuring 3D geometric fiducial bead accuracy...');
  const geometry = computeGeometricAccuracy(vol, protocol.beads, opts.beadThresholdHu);

  if (onProgress) onProgress(100, 'CBCT physics QA complete.');
  return {
    app: APP,
    options: opts,
    protocolName: protocol.name || 'Custom QA Protocol',
    mtf,
    contrast,
    uniformity,
    geometry,
    warnings,
  };
}

export function buildCbctQaReportJson(result, provenance = {}) {
  return JSON.stringify(
    {
      app: result.app,
      generatedAt: new Date().toISOString(),
      disclaimer: 'Research and educational CBCT physics QA analysis — verify against local regulatory acceptance tolerances.',
      provenance,
      protocolName: result.protocolName,
      options: result.options,
      mtf: result.mtf ? { ...result.mtf, curvePointCount: result.mtf.curve.length } : null,
      contrast: result.contrast,
      uniformity: result.uniformity,
      geometry: result.geometry,
      warnings: result.warnings,
    },
    null,
    2,
  );
}

export function buildCbctQaCsv(result) {
  const rows = [
    ['category', 'metric', 'value', 'unit'],
    ['spatial_resolution', 'mtf50', result.mtf?.mtf50LpMm ?? '', 'lp/mm'],
    ['spatial_resolution', 'mtf10', result.mtf?.mtf10LpMm ?? '', 'lp/mm'],
    ['hu_linearity', 'r_squared', result.contrast?.linearity?.rSquared ?? '', 'R^2'],
    ['hu_linearity', 'slope', result.contrast?.linearity?.slope ?? '', 'HU/HU'],
    ['uniformity', 'center_mean_hu', result.uniformity?.centerMeanHu ?? '', 'HU'],
    ['uniformity', 'noise_sd_hu', result.uniformity?.noiseSdHu ?? '', 'HU'],
    ['uniformity', 'cupping_hu', result.uniformity?.cuppingHu ?? '', 'HU'],
    ['geometry', 'measured_x_mm', result.geometry?.measuredXMm ?? '', 'mm'],
    ['geometry', 'measured_y_mm', result.geometry?.measuredYMm ?? '', 'mm'],
    ['geometry', 'measured_z_mm', result.geometry?.measuredZMm ?? '', 'mm'],
    ['geometry', 'max_abs_error_mm', result.geometry?.maxAbsErrorMm ?? '', 'mm'],
  ];
  if (result.contrast?.inserts) {
    for (const ins of result.contrast.inserts) {
      rows.push(['cnr', `${ins.name.toLowerCase()}_mean_hu`, ins.meanHu ?? '', 'HU']);
      rows.push(['cnr', `${ins.name.toLowerCase()}_cnr`, ins.cnr ?? '', 'ratio']);
    }
  }
  return `${rows.map((r) => r.join(',')).join('\n')}\n`;
}
