import {
  canonicalizePositiveZ,
  mat4Invert,
  mat4Multiply,
  mat4TransformPoint,
  resampleVolumeToGrid,
  voxelSpacingFromAffine,
} from "./geometry.js";

/**
 * Stitch multiple overlapping 3D or 4D MRI stacks onto a unified slice lattice in
 * the superior-most stack's voxel basis using NIfTI world affines.
 *
 * - Fixes the MATLAB merge_datasets.m off-by-one overlap scaling bug
 * - Canonicalizes descending-Z (-dz) stacks along +Z while preserving validity masks
 * - Handles aligned stacks with zero interpolation and automatically resamples
 *   shifted, fractional-Z, oblique, or contained slabs onto the exact union grid
 * - Fills out-of-FOV regions with NaN during resampling so zeros never bleed into seams
 * - Rejects mismatched 4D frame counts
 * - Reports per-seam overlap, gap, gain factor, and Pearson correlation telemetry
 */

function pearsonCorrelation(xs, ys) {
  const n = xs.length;
  if (n < 2) return null;
  let sumX = 0;
  let sumY = 0;
  for (let i = 0; i < n; i++) {
    sumX += xs[i];
    sumY += ys[i];
  }
  const mx = sumX / n;
  const my = sumY / n;
  let num = 0;
  let dx2 = 0;
  let dy2 = 0;
  for (let i = 0; i < n; i++) {
    const dx = xs[i] - mx;
    const dy = ys[i] - my;
    num += dx * dy;
    dx2 += dx * dx;
    dy2 += dy * dy;
  }
  const denom = Math.sqrt(dx2 * dy2);
  return denom > 0 ? num / denom : null;
}

function stackRefSliceRange(vol, invRef) {
  const [nx, ny, nz] = vol.dims;
  const toRef = mat4Multiply(invRef, vol.affine);
  let kMin = Infinity;
  let kMax = -Infinity;
  const xs = [0, Math.max(0, nx - 1)];
  const ys = [0, Math.max(0, ny - 1)];
  const zs = [0, Math.max(0, nz - 1)];
  for (const i of xs) {
    for (const j of ys) {
      for (const k of zs) {
        const [, , rk] = mat4TransformPoint(toRef, i, j, k);
        if (rk < kMin) kMin = rk;
        if (rk > kMax) kMax = rk;
      }
    }
  }
  return { kMin, kMax, toRef };
}

function isExactLatticeMatch(vol, refDims, toRef, tol = 1e-2) {
  if (vol.dims[0] !== refDims[0] || vol.dims[1] !== refDims[1]) return false;
  // toRef must be identity in (i, j) and integer translation along k:
  // [1, 0, 0, 0; 0, 1, 0, 0; 0, 0, 1, kShift; 0, 0, 0, 1]
  const kShift = Math.round(toRef[11]);
  const expected = [
    1, 0, 0, 0,
    0, 1, 0, 0,
    0, 0, 1, kShift,
  ];
  for (let idx = 0; idx < 12; idx++) {
    if (Math.abs(toRef[idx] - expected[idx]) > tol) return false;
  }
  return true;
}

function shiftAffineByK(affine, deltaK) {
  const out = new Float64Array(affine);
  out[3] += affine[2] * deltaK;
  out[7] += affine[6] * deltaK;
  out[11] += affine[10] * deltaK;
  return out;
}

/**
 * Stitch an array of stack entries:
 *   entries: [{ volume: { dims, affine, data }, validMask?: Float32Array | Uint8Array, label?: string }]
 */
export function stitchStacks(entries, {
  blendMode = "linear",
  scaleIntensity = true,
  seamOverrides = [],
  b0Indices = null,
} = {}) {
  if (!entries || entries.length === 0) {
    throw new Error("stitchStacks requires at least one stack.");
  }

  // Canonicalize every stack to +Z slice direction and carry validity masks along
  const canonical = entries.map((entry, idx) => {
    const vol = entry.volume ?? entry;
    const c = canonicalizePositiveZ(vol);
    let validMask = entry.validMask ? Uint8Array.from(entry.validMask) : null;
    if (validMask && c.flippedZ) {
      const [nx, ny, nz] = c.dims;
      const sliceSize = nx * ny;
      const flipped = new Uint8Array(validMask.length);
      for (let k = 0; k < nz; k++) {
        flipped.set(validMask.subarray((nz - 1 - k) * sliceSize, (nz - k) * sliceSize), k * sliceSize);
      }
      validMask = flipped;
    }
    const nt = c.dims.length >= 4 ? c.dims[3] : 1;
    const topZ = Math.max(
      c.affine[11],
      c.affine[11] + (c.dims[2] - 1) * c.affine[10],
    );
    const bottomZ = Math.min(
      c.affine[11],
      c.affine[11] + (c.dims[2] - 1) * c.affine[10],
    );
    return {
      label: entry.label ?? `Stack ${idx + 1}`,
      volume: c,
      validMask,
      nt,
      topZ,
      bottomZ,
    };
  });

  const expectedNt = canonical[0].nt;
  for (let i = 1; i < canonical.length; i++) {
    if (canonical[i].nt !== expectedNt) {
      throw new Error(
        `Cannot stitch stacks with mismatched frame counts (${canonical[i].label} has ${canonical[i].nt} frames, expected ${expectedNt}).`,
      );
    }
  }

  // Sort superior (highest topZ) to inferior (lowest topZ), breaking ties by wider extent
  canonical.sort((a, b) => (b.topZ - a.topZ) || (a.bottomZ - b.bottomZ));

  if (canonical.length === 1) {
    const only = canonical[0];
    const [nx, ny, nz] = only.volume.dims;
    const coverage = new Uint8Array(nx * ny * nz);
    coverage.fill(1);
    return {
      volume: {
        dims: [...only.volume.dims],
        affine: new Float64Array(only.volume.affine),
        data: Float32Array.from(only.volume.data),
      },
      validMask: only.validMask ? Uint8Array.from(only.validMask) : null,
      coverage: {
        dims: [nx, ny, nz],
        affine: new Float64Array(only.volume.affine),
        data: Float32Array.from(coverage),
      },
      seams: [],
    };
  }

  const ref = canonical[0].volume;
  const [nx, ny] = ref.dims;
  const nt = expectedNt;
  const dz = voxelSpacingFromAffine(ref.affine)[2];
  const sliceSize = nx * ny;
  const invRef = mat4Invert(ref.affine);

  // Project every stack into the reference slice basis and validate slice spacing
  const projected = canonical.map((item) => {
    const sdz = voxelSpacingFromAffine(item.volume.affine)[2];
    if (Math.abs(sdz - dz) > 0.25) {
      throw new Error(`Stack slice thickness mismatch (${sdz.toFixed(2)} mm vs ${dz.toFixed(2)} mm).`);
    }
    const { kMin, kMax, toRef } = stackRefSliceRange(item.volume, invRef);
    return { ...item, kMin, kMax, toRef };
  });

  // Sort again in the exact reference slice coordinate (highest kMax first)
  projected.sort((a, b) => (b.kMax - a.kMax) || (a.kMin - b.kMin));

  // Global union integer slice range [globalKMin, globalKMax] in ref voxel coordinates
  let globalKMin = Infinity;
  let globalKMax = -Infinity;
  for (const item of projected) {
    const lo = Math.floor(item.kMin + 1e-3);
    const hi = Math.ceil(item.kMax - 1e-3);
    if (lo < globalKMin) globalKMin = lo;
    if (hi > globalKMax) globalKMax = hi;
  }
  const mergedNz = Math.max(1, globalKMax - globalKMin + 1);
  const unionAffine = shiftAffineByK(ref.affine, globalKMin);
  const mergedVolSize = sliceSize * mergedNz;

  // Materialize each stack on its exact integer sub-range [kStart .. kEnd] of [0 .. mergedNz - 1]
  const placed = projected.map((item) => {
    const exact = isExactLatticeMatch(item.volume, [nx, ny], item.toRef);
    let kStart;
    let subNz;
    let subData;
    let subValid;

    if (exact) {
      const kShift = Math.round(item.toRef[11]);
      kStart = kShift - globalKMin;
      subNz = item.volume.dims[2];
      subData = item.volume.data;
      subValid = item.validMask;
    } else {
      const loRef = Math.max(globalKMin, Math.floor(item.kMin + 1e-3));
      const hiRef = Math.min(globalKMax, Math.ceil(item.kMax - 1e-3));
      kStart = loRef - globalKMin;
      subNz = Math.max(1, hiRef - loRef + 1);
      const subAffine = shiftAffineByK(unionAffine, kStart);
      const subGrid = { dims: [nx, ny, subNz], affine: subAffine };
      const resampled = resampleVolumeToGrid(item.volume, subGrid, {
        interpolation: "linear",
        outsideValue: Number.NaN,
      });
      subData = resampled.data;
      if (item.validMask) {
        const resMask = resampleVolumeToGrid(
          { dims: item.volume.dims.slice(0, 3), affine: item.volume.affine, data: Float32Array.from(item.validMask) },
          subGrid,
          { interpolation: "nearest", outsideValue: 0 },
        );
        subValid = new Uint8Array(resMask.data.length);
        for (let i = 0; i < subValid.length; i++) subValid[i] = resMask.data[i] > 0.5 ? 1 : 0;
      } else {
        subValid = null;
      }
    }

    return {
      label: item.label,
      kStart,
      kEnd: kStart + subNz - 1,
      nz: subNz,
      data: subData,
      validMask: subValid,
      resampled: !exact,
    };
  });

  const framesForScale = nt > 1
    ? (b0Indices && b0Indices.length > 0 ? b0Indices : [0])
    : [0];

  const anyValidMask = placed.some((p) => p.validMask !== null);
  const accData = new Float32Array(mergedVolSize * nt);
  accData.fill(Number.NaN);
  const accCov = new Uint8Array(mergedVolSize);
  const accValid = anyValidMask ? new Uint8Array(mergedVolSize) : null;

  // Seed accumulator with the top-most stack
  const first = placed[0];
  const firstVolSize = sliceSize * first.nz;
  for (let k = 0; k < first.nz; k++) {
    const dstK = first.kStart + k;
    if (dstK < 0 || dstK >= mergedNz) continue;
    const srcOff = k * sliceSize;
    const dstOff = dstK * sliceSize;
    for (let p = 0; p < sliceSize; p++) {
      const ok = (!first.validMask || first.validMask[srcOff + p] > 0) && Number.isFinite(first.data[srcOff + p]);
      if (ok) {
        accCov[dstOff + p] = 1;
        if (accValid) accValid[dstOff + p] = 1;
        for (let t = 0; t < nt; t++) {
          accData[t * mergedVolSize + dstOff + p] = first.data[t * firstVolSize + srcOff + p];
        }
      }
    }
  }

  let accMinK = first.kStart;
  let accMaxK = first.kEnd;
  const seams = [];

  for (let idx = 1; idx < placed.length; idx++) {
    const cur = placed[idx];
    const curVolSize = sliceSize * cur.nz;
    const override = seamOverrides[idx - 1] ?? {};
    const seamBlend = override.blendMode ?? blendMode;
    const seamScale = override.scaleIntensity ?? scaleIntensity;

    const ovLo = Math.max(accMinK, cur.kStart);
    const ovHi = Math.min(accMaxK, cur.kEnd);
    const overlapSlices = ovHi >= ovLo ? ovHi - ovLo + 1 : 0;
    const gapSlices = ovHi < ovLo ? Math.max(0, accMinK - cur.kEnd - 1) : 0;

    // Equal-slice overlap intensity scaling and correlation QC (finite, in-FOV, valid voxels only)
    let topSum = 0;
    let lowSum = 0;
    let validPairs = 0;
    const sampleTop = [];
    const sampleLow = [];
    const corrStride = Math.max(1, Math.floor((Math.max(1, overlapSlices) * sliceSize) / 25000));

    if (overlapSlices > 0) {
      for (let dstK = ovLo; dstK <= ovHi; dstK++) {
        const curK = dstK - cur.kStart;
        const dstBase = dstK * sliceSize;
        const curBase = curK * sliceSize;
        for (let p = 0; p < sliceSize; p++) {
          if (accCov[dstBase + p] === 0) continue;
          if (accValid && accValid[dstBase + p] === 0) continue;
          if (cur.validMask && cur.validMask[curBase + p] === 0) continue;

          let tMean = 0;
          let lMean = 0;
          let ok = true;
          for (const f of framesForScale) {
            const tv = accData[f * mergedVolSize + dstBase + p];
            const lv = cur.data[f * curVolSize + curBase + p];
            if (!Number.isFinite(tv) || !Number.isFinite(lv)) {
              ok = false;
              break;
            }
            tMean += tv;
            lMean += lv;
          }
          if (!ok) continue;
          tMean /= framesForScale.length;
          lMean /= framesForScale.length;

          if (tMean > 0 && lMean > 0) {
            topSum += tMean;
            lowSum += lMean;
            validPairs++;
            if (validPairs % corrStride === 0) {
              sampleTop.push(tMean);
              sampleLow.push(lMean);
            }
          }
        }
      }
    }

    const correlation = pearsonCorrelation(sampleTop, sampleLow);
    let gainFactor = 1;
    if (seamScale && validPairs > 0 && lowSum > 0 && topSum > 0) {
      const ratio = topSum / lowSum;
      if (Number.isFinite(ratio) && ratio > 0.1 && ratio < 10) {
        gainFactor = ratio;
      }
    }

    // Blend current stack into the union grid
    for (let curK = 0; curK < cur.nz; curK++) {
      const dstK = cur.kStart + curK;
      if (dstK < 0 || dstK >= mergedNz) continue;
      const dstBase = dstK * sliceSize;
      const curBase = curK * sliceSize;

      const inOverlap = overlapSlices > 0 && dstK >= ovLo && dstK <= ovHi;
      let wt = 0;
      let wl = 1;
      if (inOverlap) {
        const s = dstK - ovLo;
        if (seamBlend === "upper") {
          wt = 1;
          wl = 0;
        } else if (seamBlend === "lower") {
          wt = 0;
          wl = 1;
        } else if (overlapSlices === 1) {
          wt = 0.5;
          wl = 0.5;
        } else {
          wt = s / (overlapSlices - 1);
          wl = 1 - wt;
        }
      }

      for (let p = 0; p < sliceSize; p++) {
        const lMaskOk = !cur.validMask || cur.validMask[curBase + p] > 0;
        const lFin = lMaskOk && Number.isFinite(cur.data[curBase + p]);
        const tCov = accCov[dstBase + p] > 0 && (!accValid || accValid[dstBase + p] > 0);

        if (lFin && tCov) {
          for (let t = 0; t < nt; t++) {
            const tv = accData[t * mergedVolSize + dstBase + p];
            const lv = cur.data[t * curVolSize + curBase + p];
            if (Number.isFinite(tv) && Number.isFinite(lv)) {
              accData[t * mergedVolSize + dstBase + p] = lv * gainFactor * wl + tv * wt;
            } else if (Number.isFinite(lv)) {
              accData[t * mergedVolSize + dstBase + p] = lv * gainFactor;
            }
          }
          accCov[dstBase + p] = Math.min(255, accCov[dstBase + p] + 1);
          if (accValid) accValid[dstBase + p] = 1;
        } else if (lFin) {
          for (let t = 0; t < nt; t++) {
            const lv = cur.data[t * curVolSize + curBase + p];
            accData[t * mergedVolSize + dstBase + p] = Number.isFinite(lv) ? lv * gainFactor : Number.NaN;
          }
          accCov[dstBase + p] = 1;
          if (accValid) accValid[dstBase + p] = 1;
        }
      }
    }

    accMinK = Math.min(accMinK, cur.kStart);
    accMaxK = Math.max(accMaxK, cur.kEnd);

    seams.push({
      upperLabel: placed[idx - 1].label,
      lowerLabel: cur.label,
      overlapSlices,
      gapSlices,
      overlapMm: overlapSlices * dz,
      gapMm: gapSlices * dz,
      gainFactor,
      correlation,
      blendMode: seamBlend,
      resampled: cur.resampled,
    });
  }

  // Replace any uncovered NaNs with 0 in final numeric output (coverage & validMask record coverage)
  for (let i = 0; i < accData.length; i++) {
    if (!Number.isFinite(accData[i])) accData[i] = 0;
  }

  return {
    volume: {
      dims: nt > 1 ? [nx, ny, mergedNz, nt] : [nx, ny, mergedNz],
      affine: unionAffine,
      data: accData,
    },
    validMask: accValid,
    coverage: {
      dims: [nx, ny, mergedNz],
      affine: new Float64Array(unionAffine),
      data: Float32Array.from(accCov),
    },
    seams,
  };
}
