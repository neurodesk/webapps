/**
 * 4x4 row-major affine math, polar decomposition, world-space resampling,
 * antialiased FSE in-plane downsampling, and automatic foreground body masking.
 */

export function mat4Identity() {
  return new Float64Array([
    1, 0, 0, 0,
    0, 1, 0, 0,
    0, 0, 1, 0,
    0, 0, 0, 1,
  ]);
}

export function mat4Multiply(a, b) {
  const out = new Float64Array(16);
  for (let r = 0; r < 4; r++) {
    for (let c = 0; c < 4; c++) {
      out[r * 4 + c] =
        a[r * 4 + 0] * b[0 + c] +
        a[r * 4 + 1] * b[4 + c] +
        a[r * 4 + 2] * b[8 + c] +
        a[r * 4 + 3] * b[12 + c];
    }
  }
  return out;
}

export function mat4Det3(m) {
  return (
    m[0] * (m[5] * m[10] - m[6] * m[9]) -
    m[1] * (m[4] * m[10] - m[6] * m[8]) +
    m[2] * (m[4] * m[9] - m[5] * m[8])
  );
}

export function mat4Invert(m) {
  const a00 = m[0], a01 = m[1], a02 = m[2], tx = m[3];
  const a10 = m[4], a11 = m[5], a12 = m[6], ty = m[7];
  const a20 = m[8], a21 = m[9], a22 = m[10], tz = m[11];

  const c00 = a11 * a22 - a12 * a21;
  const c01 = -(a10 * a22 - a12 * a20);
  const c02 = a10 * a21 - a11 * a20;
  const det = a00 * c00 + a01 * c01 + a02 * c02;
  if (!Number.isFinite(det) || Math.abs(det) < 1e-14) {
    throw new Error("Affine matrix is singular and cannot be inverted.");
  }

  const invDet = 1 / det;
  const i00 = c00 * invDet;
  const i01 = -(a01 * a22 - a02 * a21) * invDet;
  const i02 = (a01 * a12 - a02 * a11) * invDet;
  const i10 = c01 * invDet;
  const i11 = (a00 * a22 - a02 * a20) * invDet;
  const i12 = -(a00 * a12 - a02 * a10) * invDet;
  const i20 = c02 * invDet;
  const i21 = -(a00 * a21 - a01 * a20) * invDet;
  const i22 = (a00 * a11 - a01 * a10) * invDet;

  return new Float64Array([
    i00, i01, i02, -(i00 * tx + i01 * ty + i02 * tz),
    i10, i11, i12, -(i10 * tx + i11 * ty + i12 * tz),
    i20, i21, i22, -(i20 * tx + i21 * ty + i22 * tz),
    0, 0, 0, 1,
  ]);
}

export function mat4TransformPoint(m, x, y, z) {
  return [
    m[0] * x + m[1] * y + m[2] * z + m[3],
    m[4] * x + m[5] * y + m[6] * z + m[7],
    m[8] * x + m[9] * y + m[10] * z + m[11],
  ];
}

export function voxelSpacingFromAffine(affine) {
  return [
    Math.hypot(affine[0], affine[4], affine[8]),
    Math.hypot(affine[1], affine[5], affine[9]),
    Math.hypot(affine[2], affine[6], affine[10]),
  ];
}

/**
 * Polar decomposition via Higham Newton iteration to extract the nearest
 * orthogonal rotation matrix R from a 3x3 linear matrix A (row-major length 9).
 * Rejects reflections (det <= 0) unless allowReflection is true.
 */
export function polarRotation3x3(a, { allowReflection = false } = {}) {
  const det =
    a[0] * (a[4] * a[8] - a[5] * a[7]) -
    a[1] * (a[3] * a[8] - a[5] * a[6]) +
    a[2] * (a[3] * a[7] - a[4] * a[6]);
  if (!Number.isFinite(det) || Math.abs(det) < 1e-12) {
    throw new Error("Linear transform is singular; cannot extract rotation.");
  }
  if (det < 0 && !allowReflection) {
    throw new Error("Transform contains a reflection (negative determinant).");
  }

  let r = Float64Array.from(a);
  for (let iter = 0; iter < 30; iter++) {
    const c00 = r[4] * r[8] - r[5] * r[7];
    const c01 = -(r[3] * r[8] - r[5] * r[6]);
    const c02 = r[3] * r[7] - r[4] * r[6];
    const d = r[0] * c00 + r[1] * c01 + r[2] * c02;
    if (!Number.isFinite(d) || Math.abs(d) < 1e-14) break;
    const invD = 1 / d;
    // R^{-T} = adj(R)^T / d = cofactor(R) / d
    const invT = new Float64Array([
      c00 * invD,
      c01 * invD,
      c02 * invD,
      -(r[1] * r[8] - r[2] * r[7]) * invD,
      (r[0] * r[8] - r[2] * r[6]) * invD,
      -(r[0] * r[7] - r[1] * r[6]) * invD,
      (r[1] * r[5] - r[2] * r[4]) * invD,
      -(r[0] * r[5] - r[2] * r[3]) * invD,
      (r[0] * r[4] - r[1] * r[3]) * invD,
    ]);

    let maxDiff = 0;
    const next = new Float64Array(9);
    for (let i = 0; i < 9; i++) {
      next[i] = 0.5 * (r[i] + invT[i]);
      const diff = Math.abs(next[i] - r[i]);
      if (diff > maxDiff) maxDiff = diff;
    }
    r = next;
    if (maxDiff < 1e-12) break;
  }
  return r;
}

/**
 * World Z-range (min, max, center) in RAS mm across all 8 bounding corners of a volume.
 */
export function worldZRange(vol) {
  const [nx, ny, nz] = vol.dims;
  const m = vol.affine;
  let minZ = Infinity;
  let maxZ = -Infinity;
  for (const i of [0, nx - 1]) {
    for (const j of [0, ny - 1]) {
      for (const k of [0, nz - 1]) {
        const z = m[8] * i + m[9] * j + m[10] * k + m[11];
        if (z < minZ) minZ = z;
        if (z > maxZ) maxZ = z;
      }
    }
  }
  const dz = Math.hypot(m[2], m[6], m[10]);
  return {
    minZ,
    maxZ,
    centerZ: 0.5 * (minZ + maxZ),
    minEdgeZ: minZ - 0.5 * dz,
    maxEdgeZ: maxZ + 0.5 * dz,
    dz,
  };
}

/**
 * Canonicalize a 3D or 4D volume so its slice axis (k) increases along +Z in RAS.
 * Updates both voxel data and affine without interpolation.
 */
export function canonicalizePositiveZ(vol) {
  const m = vol.affine;
  if (m[10] >= 0) {
    return {
      dims: [...vol.dims],
      affine: new Float64Array(m),
      data: vol.data,
      flippedZ: false,
    };
  }
  const [nx, ny, nz] = vol.dims;
  const nt = vol.dims.length >= 4 ? vol.dims[3] : 1;
  const sliceSize = nx * ny;
  const volSize = sliceSize * nz;
  const out = new Float32Array(vol.data.length);

  for (let t = 0; t < nt; t++) {
    const tOff = t * volSize;
    for (let k = 0; k < nz; k++) {
      const srcOff = tOff + (nz - 1 - k) * sliceSize;
      const dstOff = tOff + k * sliceSize;
      out.set(vol.data.subarray(srcOff, srcOff + sliceSize), dstOff);
    }
  }

  const nextAffine = new Float64Array(m);
  nextAffine[3] = m[3] + (nz - 1) * m[2];
  nextAffine[7] = m[7] + (nz - 1) * m[6];
  nextAffine[11] = m[11] + (nz - 1) * m[10];
  nextAffine[2] = -m[2];
  nextAffine[6] = -m[6];
  nextAffine[10] = -m[10];

  return {
    dims: [...vol.dims],
    affine: nextAffine,
    data: out,
    flippedZ: true,
  };
}

/**
 * Resample a 3D or 4D volume onto targetGrid ({ dims: [nx, ny, nz], affine }) in world RAS space.
 * forwardTransform is an optional 4x4 RAS moving->reference transform.
 * Maps target voxel -> world -> inv(forwardTransform) -> inv(srcAffine) -> source voxel.
 */
export function resampleVolumeToGrid(srcVol, targetGrid, {
  interpolation = "linear",
  forwardTransform = null,
  outsideValue = 0,
  ignoreNaN = false,
} = {}) {
  const [snx, sny, snz] = srcVol.dims;
  const nt = srcVol.dims.length >= 4 ? srcVol.dims[3] : 1;
  const [tnx, tny, tnz] = targetGrid.dims;

  const invSrc = mat4Invert(srcVol.affine);
  let targetToSrc;
  if (forwardTransform) {
    const invFwd = mat4Invert(forwardTransform);
    targetToSrc = mat4Multiply(invSrc, mat4Multiply(invFwd, targetGrid.affine));
  } else {
    targetToSrc = mat4Multiply(invSrc, targetGrid.affine);
  }

  const m00 = targetToSrc[0], m01 = targetToSrc[1], m02 = targetToSrc[2], m03 = targetToSrc[3];
  const m10 = targetToSrc[4], m11 = targetToSrc[5], m12 = targetToSrc[6], m13 = targetToSrc[7];
  const m20 = targetToSrc[8], m21 = targetToSrc[9], m22 = targetToSrc[10], m23 = targetToSrc[11];

  const srcSlice = snx * sny;
  const srcVolSize = srcSlice * snz;
  const dstSlice = tnx * tny;
  const dstVolSize = dstSlice * tnz;
  const out = new Float32Array(dstVolSize * nt);
  const src = srcVol.data;

  const nearest = interpolation === "nearest";

  for (let k = 0; k < tnz; k++) {
    const kBaseX = m02 * k + m03;
    const kBaseY = m12 * k + m13;
    const kBaseZ = m22 * k + m23;
    const dstKOff = k * dstSlice;

    for (let j = 0; j < tny; j++) {
      const jkBaseX = m01 * j + kBaseX;
      const jkBaseY = m11 * j + kBaseY;
      const jkBaseZ = m21 * j + kBaseZ;
      const dstRowOff = dstKOff + j * tnx;

      for (let i = 0; i < tnx; i++) {
        const sx = m00 * i + jkBaseX;
        const sy = m10 * i + jkBaseY;
        const sz = m20 * i + jkBaseZ;
        const dstIdx = dstRowOff + i;

        if (nearest) {
          const ri = Math.round(sx);
          const rj = Math.round(sy);
          const rk = Math.round(sz);
          if (ri < 0 || ri >= snx || rj < 0 || rj >= sny || rk < 0 || rk >= snz) {
            for (let t = 0; t < nt; t++) out[t * dstVolSize + dstIdx] = outsideValue;
            continue;
          }
          const sIdx = rk * srcSlice + rj * snx + ri;
          for (let t = 0; t < nt; t++) out[t * dstVolSize + dstIdx] = src[t * srcVolSize + sIdx];
          continue;
        }

        if (sx < -0.5 || sx > snx - 0.5 || sy < -0.5 || sy > sny - 0.5 || sz < -0.5 || sz > snz - 0.5) {
          for (let t = 0; t < nt; t++) out[t * dstVolSize + dstIdx] = outsideValue;
          continue;
        }

        const cx = Math.max(0, Math.min(snx - 1, sx));
        const cy = Math.max(0, Math.min(sny - 1, sy));
        const cz = Math.max(0, Math.min(snz - 1, sz));

        const x0 = Math.floor(cx);
        const y0 = Math.floor(cy);
        const z0 = Math.floor(cz);
        const x1 = Math.min(x0 + 1, snx - 1);
        const y1 = Math.min(y0 + 1, sny - 1);
        const z1 = Math.min(z0 + 1, snz - 1);

        const fx = cx - x0;
        const fy = cy - y0;
        const fz = cz - z0;

        const w000 = (1 - fx) * (1 - fy) * (1 - fz);
        const w100 = fx * (1 - fy) * (1 - fz);
        const w010 = (1 - fx) * fy * (1 - fz);
        const w110 = fx * fy * (1 - fz);
        const w001 = (1 - fx) * (1 - fy) * fz;
        const w101 = fx * (1 - fy) * fz;
        const w011 = (1 - fx) * fy * fz;
        const w111 = fx * fy * fz;

        const z0Off = z0 * srcSlice;
        const z1Off = z1 * srcSlice;
        const y0Off = y0 * snx;
        const y1Off = y1 * snx;

        const i000 = z0Off + y0Off + x0;
        const i100 = z0Off + y0Off + x1;
        const i010 = z0Off + y1Off + x0;
        const i110 = z0Off + y1Off + x1;
        const i001 = z1Off + y0Off + x0;
        const i101 = z1Off + y0Off + x1;
        const i011 = z1Off + y1Off + x0;
        const i111 = z1Off + y1Off + x1;

        for (let t = 0; t < nt; t++) {
          const tOff = t * srcVolSize;
          const v000 = src[tOff + i000];
          const v100 = src[tOff + i100];
          const v010 = src[tOff + i010];
          const v110 = src[tOff + i110];
          const v001 = src[tOff + i001];
          const v101 = src[tOff + i101];
          const v011 = src[tOff + i011];
          const v111 = src[tOff + i111];

          if (!ignoreNaN) {
            out[t * dstVolSize + dstIdx] =
              v000 * w000 + v100 * w100 + v010 * w010 + v110 * w110 +
              v001 * w001 + v101 * w101 + v011 * w011 + v111 * w111;
          } else {
            let sum = 0;
            let wSum = 0;
            const pairs = [
              [v000, w000], [v100, w100], [v010, w010], [v110, w110],
              [v001, w001], [v101, w101], [v011, w011], [v111, w111],
            ];
            for (const [val, w] of pairs) {
              if (Number.isFinite(val) && w > 0) {
                sum += val * w;
                wSum += w;
              }
            }
            out[t * dstVolSize + dstIdx] = wSum > 0 ? sum / wSum : outsideValue;
          }
        }
      }
    }
  }

  return {
    dims: nt > 1 ? [tnx, tny, tnz, nt] : [tnx, tny, tnz],
    affine: new Float64Array(targetGrid.affine),
    data: out,
  };
}

/**
 * Resample a 3D FSE volume in-plane to targetMatrixSize x targetMatrixSize with area/antialiasing
 * averaging when downsampling, preserving the exact physical FOV and half-voxel center offset.
 */
export function resampleFseToAcqMatrix(vol, targetMatrixSize) {
  const [nx, ny, nz] = vol.dims;
  const targetNx = Math.max(1, Math.round(targetMatrixSize));
  const targetNy = Math.max(1, Math.round((targetMatrixSize * ny) / nx));
  if (targetNx === nx && targetNy === ny) {
    return {
      dims: [nx, ny, nz],
      affine: new Float64Array(vol.affine),
      data: Float32Array.from(vol.data),
    };
  }

  const sx = nx / targetNx;
  const sy = ny / targetNy;

  const newAffine = new Float64Array(vol.affine);
  // Half-voxel origin shift preserves exact physical FOV bounds
  const shiftX = 0.5 * (sx - 1);
  const shiftY = 0.5 * (sy - 1);
  newAffine[3] = vol.affine[3] + vol.affine[0] * shiftX + vol.affine[1] * shiftY;
  newAffine[7] = vol.affine[7] + vol.affine[4] * shiftX + vol.affine[5] * shiftY;
  newAffine[11] = vol.affine[11] + vol.affine[8] * shiftX + vol.affine[9] * shiftY;

  newAffine[0] = vol.affine[0] * sx;
  newAffine[4] = vol.affine[4] * sx;
  newAffine[8] = vol.affine[8] * sx;

  newAffine[1] = vol.affine[1] * sy;
  newAffine[5] = vol.affine[5] * sy;
  newAffine[9] = vol.affine[9] * sy;

  const out = new Float32Array(targetNx * targetNy * nz);
  const src = vol.data;
  const srcSlice = nx * ny;
  const dstSlice = targetNx * targetNy;

  if (sx >= 1 && sy >= 1) {
    // Exact box/area antialiasing downsampler
    for (let k = 0; k < nz; k++) {
      const sOff = k * srcSlice;
      const dOff = k * dstSlice;
      for (let j = 0; j < targetNy; j++) {
        const yStart = j * sy;
        const yEnd = (j + 1) * sy;
        const y0 = Math.floor(yStart);
        const y1 = Math.min(ny - 1, Math.ceil(yEnd) - 1);
        for (let i = 0; i < targetNx; i++) {
          const xStart = i * sx;
          const xEnd = (i + 1) * sx;
          const x0 = Math.floor(xStart);
          const x1 = Math.min(nx - 1, Math.ceil(xEnd) - 1);
          let sum = 0;
          let area = 0;
          for (let yy = y0; yy <= y1; yy++) {
            const wy = Math.min(yy + 1, yEnd) - Math.max(yy, yStart);
            if (wy <= 0) continue;
            const row = sOff + yy * nx;
            for (let xx = x0; xx <= x1; xx++) {
              const wx = Math.min(xx + 1, xEnd) - Math.max(xx, xStart);
              if (wx <= 0) continue;
              const w = wx * wy;
              sum += src[row + xx] * w;
              area += w;
            }
          }
          out[dOff + j * targetNx + i] = area > 0 ? sum / area : 0;
        }
      }
    }
  } else {
    return resampleVolumeToGrid(vol, { dims: [targetNx, targetNy, nz], affine: newAffine }, { interpolation: "linear" });
  }

  return {
    dims: [targetNx, targetNy, nz],
    affine: newAffine,
    data: out,
  };
}

/**
 * Automatic limb body foreground mask fallback (Otsu threshold + 2D hole fill + largest 3D component).
 */
export function makeBodyMask(vol, { thresholdScale = 0.7 } = {}) {
  const [nx, ny, nz] = vol.dims;
  const n = nx * ny * nz;
  const src = vol.data;

  let maxVal = 0;
  for (let i = 0; i < n; i++) {
    const v = src[i];
    if (Number.isFinite(v) && v > maxVal) maxVal = v;
  }
  if (maxVal <= 0) {
    return { dims: [nx, ny, nz], affine: new Float64Array(vol.affine), data: new Float32Array(n) };
  }

  // Build 256-bin histogram over positive voxels
  const bins = 256;
  const hist = new Uint32Array(bins);
  let posCount = 0;
  for (let i = 0; i < n; i++) {
    const v = src[i];
    if (Number.isFinite(v) && v > 0) {
      const b = Math.min(bins - 1, Math.floor((v / maxVal) * (bins - 1)));
      hist[b]++;
      posCount++;
    }
  }

  let totalSum = 0;
  for (let b = 0; b < bins; b++) totalSum += b * hist[b];
  let sumB = 0;
  let wB = 0;
  let bestVar = -1;
  let bestBin = 1;
  for (let b = 0; b < bins - 1; b++) {
    wB += hist[b];
    if (wB === 0) continue;
    const wF = posCount - wB;
    if (wF === 0) break;
    sumB += b * hist[b];
    const mB = sumB / wB;
    const mF = (totalSum - sumB) / wF;
    const between = wB * wF * (mB - mF) * (mB - mF);
    if (between > bestVar) {
      bestVar = between;
      bestBin = b;
    }
  }

  const thresh = (bestBin / (bins - 1)) * maxVal * thresholdScale;
  const mask = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    if (Number.isFinite(src[i]) && src[i] > thresh) mask[i] = 1;
  }

  // Fill 2D interior holes per slice using border flood-fill
  const sliceSize = nx * ny;
  const bg = new Uint8Array(sliceSize);
  const queue = new Int32Array(sliceSize);
  for (let k = 0; k < nz; k++) {
    bg.fill(0);
    let head = 0;
    let tail = 0;
    const base = k * sliceSize;
    const tryPush = (idx) => {
      if (bg[idx] === 0 && mask[base + idx] === 0) {
        bg[idx] = 1;
        queue[tail++] = idx;
      }
    };
    for (let i = 0; i < nx; i++) {
      tryPush(i);
      tryPush((ny - 1) * nx + i);
    }
    for (let j = 0; j < ny; j++) {
      tryPush(j * nx);
      tryPush(j * nx + nx - 1);
    }
    while (head < tail) {
      const idx = queue[head++];
      const x = idx % nx;
      const y = (idx - x) / nx;
      if (x > 0) tryPush(idx - 1);
      if (x + 1 < nx) tryPush(idx + 1);
      if (y > 0) tryPush(idx - nx);
      if (y + 1 < ny) tryPush(idx + nx);
    }
    for (let idx = 0; idx < sliceSize; idx++) {
      if (bg[idx] === 0) mask[base + idx] = 1;
    }
  }

  // Keep largest 3D connected component
  const labels = new Int32Array(n);
  const q3 = new Int32Array(n);
  let bestLabel = 0;
  let bestSize = 0;
  let nextLabel = 0;

  for (let idx = 0; idx < n; idx++) {
    if (mask[idx] === 0 || labels[idx] !== 0) continue;
    nextLabel++;
    let head = 0;
    let tail = 0;
    labels[idx] = nextLabel;
    q3[tail++] = idx;
    while (head < tail) {
      const cur = q3[head++];
      const k = Math.floor(cur / sliceSize);
      const rem = cur - k * sliceSize;
      const j = Math.floor(rem / nx);
      const i = rem - j * nx;
      const neighbors = [];
      if (i > 0) neighbors.push(cur - 1);
      if (i + 1 < nx) neighbors.push(cur + 1);
      if (j > 0) neighbors.push(cur - nx);
      if (j + 1 < ny) neighbors.push(cur + nx);
      if (k > 0) neighbors.push(cur - sliceSize);
      if (k + 1 < nz) neighbors.push(cur + sliceSize);
      for (const nb of neighbors) {
        if (mask[nb] === 1 && labels[nb] === 0) {
          labels[nb] = nextLabel;
          q3[tail++] = nb;
        }
      }
    }
    if (tail > bestSize) {
      bestSize = tail;
      bestLabel = nextLabel;
    }
  }

  const out = new Float32Array(n);
  if (bestLabel > 0) {
    for (let i = 0; i < n; i++) {
      if (labels[i] === bestLabel) out[i] = 1;
    }
  }

  return {
    dims: [nx, ny, nz],
    affine: new Float64Array(vol.affine),
    data: out,
  };
}
