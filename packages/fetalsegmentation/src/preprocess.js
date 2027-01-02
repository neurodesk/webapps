/**
 * Exact JavaScript port of SVRTK / MIRTK preprocessing and postprocessing
 * for BOUNTI 3D fetal brain segmentation:
 *  - NaN / negative / extreme intensity sanitization (`mirtk nan`)
 *  - Foreground thresholding & tight bounding-box cropping (`mirtk threshold-image` + `crop-image`)
 *  - Resampling into SVRTK standard LAS 0.6 mm space (`brain-ref-space.nii.gz`)
 *  - `prepare-for-monai` isotropic cubic grid resampling + [0, 1] min-max scaling
 *    and C-order [X, Y, Z] tensor packing for MONAI 3D AttentionUNet / UNet
 *  - 26-connected largest component extraction (`mirtk extract-connected-components`)
 *  - 26-connected binary dilation & erosion (`mirtk dilate-image` / `erode-image`)
 *  - Left-right flip test-time augmentation & label swap (`Flip(1)` + `replace_dhcp`)
 *  - Nearest-neighbor label resampling back to original input space (`mirtk transform-image -labels`)
 */
import { keepLargestComponent } from '@neurodesk/webapp-components/volume';
import { LR_FLIP_LABEL_MAP } from './labels.js';
import { invert4x4, multiply4x4, spacingFromAffine } from './nifti.js';

export const STANDARD_SPACE_DIMS = Object.freeze([300, 369, 300]);
export const STANDARD_SPACE_SPACING = 0.6;

/**
 * Set NaN, non-finite, negative, or |v| > maxAbs voxels to 0.
 * Matches `mirtk nan <img.nii.gz> <maxAbs>`.
 */
export function sanitizeVolume(data, maxAbs = 1e6) {
  const out = new Float32Array(data.length);
  for (let i = 0; i < data.length; i++) {
    const v = data[i];
    if (Number.isFinite(v) && v >= 0 && Math.abs(v) <= maxAbs) {
      out[i] = v;
    }
  }
  return out;
}

/**
 * Binary foreground mask matching `mirtk threshold-image <in> <out> <thresh>`.
 */
export function thresholdMask(data, threshold = 0.005) {
  const mask = new Uint8Array(data.length);
  for (let i = 0; i < data.length; i++) {
    if (data[i] > threshold) mask[i] = 1;
  }
  return mask;
}

/**
 * Compute tight inclusive [x1, x2, y1, y2, z1, z2] bounding box of mask > 0.
 * Matches SVRTK `CropImage` in `Utility.cc`. Returns null if mask is empty.
 */
export function computeBoundingBox(mask, dims) {
  const [nx, ny, nz] = dims;
  const sliceSize = nx * ny;
  let x1 = nx, x2 = -1;
  let y1 = ny, y2 = -1;
  let z1 = nz, z2 = -1;
  for (let z = 0; z < nz; z++) {
    const zOff = z * sliceSize;
    for (let y = 0; y < ny; y++) {
      const yOff = zOff + y * nx;
      for (let x = 0; x < nx; x++) {
        if (mask[yOff + x] > 0) {
          if (x < x1) x1 = x;
          if (x > x2) x2 = x;
          if (y < y1) y1 = y;
          if (y > y2) y2 = y;
          if (z < z1) z1 = z;
          if (z > z2) z2 = z;
        }
      }
    }
  }
  if (x2 < x1 || y2 < y1 || z2 < z1) return null;
  return { x1, x2, y1, y2, z1, z2 };
}

/**
 * Crop a 3D volume to an inclusive bounding box and update its RAS affine origin.
 */
export function cropVolumeToBox(data, dims, affine, box) {
  if (!box) {
    return { data: new Float32Array(data), dims: [...dims], affine: affine.map((r) => [...r]) };
  }
  const [nx, ny] = dims;
  const sliceSize = nx * ny;
  const cx = box.x2 - box.x1 + 1;
  const cy = box.y2 - box.y1 + 1;
  const cz = box.z2 - box.z1 + 1;
  const out = new Float32Array(cx * cy * cz);
  const outSlice = cx * cy;

  for (let z = 0; z < cz; z++) {
    const srcZ = (z + box.z1) * sliceSize;
    const dstZ = z * outSlice;
    for (let y = 0; y < cy; y++) {
      const srcOff = srcZ + (y + box.y1) * nx + box.x1;
      const dstOff = dstZ + y * cx;
      out.set(data.subarray(srcOff, srcOff + cx), dstOff);
    }
  }

  const newAffine = affine.map((r) => [...r]);
  for (let r = 0; r < 3; r++) {
    newAffine[r][3] =
      affine[r][0] * box.x1 +
      affine[r][1] * box.y1 +
      affine[r][2] * box.z1 +
      affine[r][3];
  }
  return { data: out, dims: [cx, cy, cz], affine: newAffine };
}

/**
 * Compute physical RAS center [x, y, z] of a 3D lattice.
 */
export function volumePhysicalCenter(dims, affine) {
  const cx = (dims[0] - 1) / 2;
  const cy = (dims[1] - 1) / 2;
  const cz = (dims[2] - 1) / 2;
  return [
    affine[0][0] * cx + affine[0][1] * cy + affine[0][2] * cz + affine[0][3],
    affine[1][0] * cx + affine[1][1] * cy + affine[1][2] * cz + affine[1][3],
    affine[2][0] * cx + affine[2][1] * cy + affine[2][2] * cz + affine[2][3],
  ];
}

/**
 * Build the SVRTK standard LAS 0.6 mm reference lattice centered on `centerXyz`,
 * matching `mirtk edit-image brain-ref-space.nii.gz ref.nii.gz -copy-origin <in>`.
 * Only allocates the tight bounding box of the source image inside the 300x369x300
 * standard space to save memory while preserving identical voxel coordinates!
 */
export function buildStandardSpaceLattice(srcDims, srcAffine) {
  const center = volumePhysicalCenter(srcDims, srcAffine);
  const [rx, ry, rz] = STANDARD_SPACE_DIMS;
  const sp = STANDARD_SPACE_SPACING;
  // LAS orientation: X = -sp (Left), Y = +sp (Anterior), Z = +sp (Superior)
  const fullAffine = [
    [-sp, 0, 0, center[0] + sp * ((rx - 1) / 2)],
    [0, sp, 0, center[1] - sp * ((ry - 1) / 2)],
    [0, 0, sp, center[2] - sp * ((rz - 1) / 2)],
    [0, 0, 0, 1],
  ];

  // Project the 8 corners of srcDims into fullAffine to get tight valid subgrid within [0..rx-1, 0..ry-1, 0..rz-1]
  const invFull = invert4x4(fullAffine);
  const M = multiply4x4(invFull, srcAffine);
  let xMin = rx - 1, xMax = 0;
  let yMin = ry - 1, yMax = 0;
  let zMin = rz - 1, zMax = 0;
  for (const ix of [0, srcDims[0] - 1]) {
    for (const iy of [0, srcDims[1] - 1]) {
      for (const iz of [0, srcDims[2] - 1]) {
        const tx = M[0][0] * ix + M[0][1] * iy + M[0][2] * iz + M[0][3];
        const ty = M[1][0] * ix + M[1][1] * iy + M[1][2] * iz + M[1][3];
        const tz = M[2][0] * ix + M[2][1] * iy + M[2][2] * iz + M[2][3];
        if (tx < xMin) xMin = tx;
        if (tx > xMax) xMax = tx;
        if (ty < yMin) yMin = ty;
        if (ty > yMax) yMax = ty;
        if (tz < zMin) zMin = tz;
        if (tz > zMax) zMax = tz;
      }
    }
  }
  const pad = 2;
  const x1 = Math.max(0, Math.floor(xMin) - pad);
  const x2 = Math.min(rx - 1, Math.ceil(xMax) + pad);
  const y1 = Math.max(0, Math.floor(yMin) - pad);
  const y2 = Math.min(ry - 1, Math.ceil(yMax) + pad);
  const z1 = Math.max(0, Math.floor(zMin) - pad);
  const z2 = Math.min(rz - 1, Math.ceil(zMax) + pad);

  if (x2 < x1 || y2 < y1 || z2 < z1) {
    return { dims: [rx, ry, rz], affine: fullAffine };
  }
  const subDims = [x2 - x1 + 1, y2 - y1 + 1, z2 - z1 + 1];
  const subAffine = [
    [-sp, 0, 0, fullAffine[0][3] - sp * x1],
    [0, sp, 0, fullAffine[1][3] + sp * y1],
    [0, 0, sp, fullAffine[2][3] + sp * z1],
    [0, 0, 0, 1],
  ];
  return { dims: subDims, affine: subAffine };
}

/**
 * Resample a 3D Float32Array from (srcDims, srcAffine) onto (dstDims, dstAffine)
 * using trilinear interpolation with zero outside bounds.
 * Data layout is NIfTI Fortran order: `x + y*nx + z*nx*ny`.
 */
export function resampleTrilinear(srcData, srcDims, srcAffine, dstDims, dstAffine) {
  const [snx, sny, snz] = srcDims;
  const [dnx, dny, dnz] = dstDims;
  const sSlice = snx * sny;
  const dSlice = dnx * dny;
  const out = new Float32Array(dnx * dny * dnz);

  const M = multiply4x4(invert4x4(srcAffine), dstAffine);
  const m00 = M[0][0], m01 = M[0][1], m02 = M[0][2], m03 = M[0][3];
  const m10 = M[1][0], m11 = M[1][1], m12 = M[1][2], m13 = M[1][3];
  const m20 = M[2][0], m21 = M[2][1], m22 = M[2][2], m23 = M[2][3];
  const maxX = snx - 1;
  const maxY = sny - 1;
  const maxZ = snz - 1;

  for (let dz = 0; dz < dnz; dz++) {
    const zBase0 = m02 * dz + m03;
    const zBase1 = m12 * dz + m13;
    const zBase2 = m22 * dz + m23;
    const dstZOff = dz * dSlice;
    for (let dy = 0; dy < dny; dy++) {
      let sx = m01 * dy + zBase0;
      let sy = m11 * dy + zBase1;
      let sz = m21 * dy + zBase2;
      const dstYOff = dstZOff + dy * dnx;
      for (let dx = 0; dx < dnx; dx++, sx += m00, sy += m10, sz += m20) {
        if (sx < 0 || sx > maxX || sy < 0 || sy > maxY || sz < 0 || sz > maxZ) continue;
        const x0 = Math.floor(sx);
        const y0 = Math.floor(sy);
        const z0 = Math.floor(sz);
        const x1 = x0 < maxX ? x0 + 1 : maxX;
        const y1 = y0 < maxY ? y0 + 1 : maxY;
        const z1 = z0 < maxZ ? z0 + 1 : maxZ;
        const fx = sx - x0;
        const fy = sy - y0;
        const fz = sz - z0;
        const ix0 = 1 - fx;
        const iy0 = 1 - fy;
        const iz0 = 1 - fz;

        const base00 = z0 * sSlice + y0 * snx;
        const base01 = z0 * sSlice + y1 * snx;
        const base10 = z1 * sSlice + y0 * snx;
        const base11 = z1 * sSlice + y1 * snx;

        const c00 = srcData[base00 + x0] * ix0 + srcData[base00 + x1] * fx;
        const c01 = srcData[base01 + x0] * ix0 + srcData[base01 + x1] * fx;
        const c10 = srcData[base10 + x0] * ix0 + srcData[base10 + x1] * fx;
        const c11 = srcData[base11 + x0] * ix0 + srcData[base11 + x1] * fx;

        const c0 = c00 * iy0 + c01 * fy;
        const c1 = c10 * iy0 + c11 * fy;
        out[dstYOff + dx] = c0 * iz0 + c1 * fz;
      }
    }
  }
  return out;
}

/**
 * Resample a discrete 3D label volume (Uint8Array) from (srcDims, srcAffine) onto
 * (dstDims, dstAffine) matching `mirtk transform-image <src> <dst> -target <ref> -labels`:
 * trilinearly interpolates each label indicator and selects the unique label with
 * interpolated weight > 0.5, falling back to nearest-neighbor (0 outside bounds)
 * when no label exceeds 0.5.
 */
export function resampleLabels(srcLabels, srcDims, srcAffine, dstDims, dstAffine) {
  const [snx, sny, snz] = srcDims;
  const [dnx, dny, dnz] = dstDims;
  const sSlice = snx * sny;
  const dSlice = dnx * dny;
  const out = new Uint8Array(dnx * dny * dnz);

  const M = multiply4x4(invert4x4(srcAffine), dstAffine);
  const m00 = M[0][0], m01 = M[0][1], m02 = M[0][2], m03 = M[0][3];
  const m10 = M[1][0], m11 = M[1][1], m12 = M[1][2], m13 = M[1][3];
  const m20 = M[2][0], m21 = M[2][1], m22 = M[2][2], m23 = M[2][3];

  const uLabels = new Int32Array(8);
  const uWeights = new Float64Array(8);

  for (let dz = 0; dz < dnz; dz++) {
    const zBase0 = m02 * dz + m03;
    const zBase1 = m12 * dz + m13;
    const zBase2 = m22 * dz + m23;
    const dstZOff = dz * dSlice;
    for (let dy = 0; dy < dny; dy++) {
      let sx = m01 * dy + zBase0;
      let sy = m11 * dy + zBase1;
      let sz = m21 * dy + zBase2;
      const dstYOff = dstZOff + dy * dnx;
      for (let dx = 0; dx < dnx; dx++, sx += m00, sy += m10, sz += m20) {
        if (sx <= -1 || sx >= snx || sy <= -1 || sy >= sny || sz <= -1 || sz >= snz) continue;

        const x0 = Math.floor(sx);
        const y0 = Math.floor(sy);
        const z0 = Math.floor(sz);
        const x1 = x0 + 1;
        const y1 = y0 + 1;
        const z1 = z0 + 1;

        const fx = sx - x0;
        const fy = sy - y0;
        const fz = sz - z0;
        const ix = 1 - fx;
        const iy = 1 - fy;
        const iz = 1 - fz;

        // Fast path when all 8 corners lie inside the source lattice
        if (x0 >= 0 && x1 < snx && y0 >= 0 && y1 < sny && z0 >= 0 && z1 < snz) {
          const z0Off = z0 * sSlice;
          const z1Off = z1 * sSlice;
          const b00 = z0Off + y0 * snx;
          const b01 = z0Off + y1 * snx;
          const b10 = z1Off + y0 * snx;
          const b11 = z1Off + y1 * snx;

          const l000 = srcLabels[b00 + x0];
          const l100 = srcLabels[b00 + x1];
          const l010 = srcLabels[b01 + x0];
          const l110 = srcLabels[b01 + x1];
          const l001 = srcLabels[b10 + x0];
          const l101 = srcLabels[b10 + x1];
          const l011 = srcLabels[b11 + x0];
          const l111 = srcLabels[b11 + x1];

          if (
            l000 === l100 && l000 === l010 && l000 === l110
            && l000 === l001 && l000 === l101 && l000 === l011 && l000 === l111
          ) {
            out[dstYOff + dx] = l000;
            continue;
          }

          let nUnique = 0;
          const addCorner = (lbl, w) => {
            for (let k = 0; k < nUnique; k++) {
              if (uLabels[k] === lbl) {
                uWeights[k] += w;
                return;
              }
            }
            uLabels[nUnique] = lbl;
            uWeights[nUnique] = w;
            nUnique += 1;
          };

          const w00 = iy * iz;
          const w10 = fy * iz;
          const w01 = iy * fz;
          const w11 = fy * fz;
          addCorner(l000, ix * w00);
          addCorner(l100, fx * w00);
          addCorner(l010, ix * w10);
          addCorner(l110, fx * w10);
          addCorner(l001, ix * w01);
          addCorner(l101, fx * w01);
          addCorner(l011, ix * w11);
          addCorner(l111, fx * w11);

          let winner = -1;
          for (let k = 0; k < nUnique; k++) {
            if (uWeights[k] > 0.5) {
              winner = uLabels[k];
              break;
            }
          }
          if (winner >= 0) {
            out[dstYOff + dx] = winner;
            continue;
          }
        } else {
          // Boundary path: out-of-bounds corners contribute 0 to every label indicator
          let nUnique = 0;
          const addCorner = (cx, cy, cz, w) => {
            if (cx < 0 || cx >= snx || cy < 0 || cy >= sny || cz < 0 || cz >= snz) return;
            const lbl = srcLabels[cz * sSlice + cy * snx + cx];
            for (let k = 0; k < nUnique; k++) {
              if (uLabels[k] === lbl) {
                uWeights[k] += w;
                return;
              }
            }
            uLabels[nUnique] = lbl;
            uWeights[nUnique] = w;
            nUnique += 1;
          };
          const w00 = iy * iz;
          const w10 = fy * iz;
          const w01 = iy * fz;
          const w11 = fy * fz;
          addCorner(x0, y0, z0, ix * w00);
          addCorner(x1, y0, z0, fx * w00);
          addCorner(x0, y1, z0, ix * w10);
          addCorner(x1, y1, z0, fx * w10);
          addCorner(x0, y0, z1, ix * w01);
          addCorner(x1, y0, z1, fx * w01);
          addCorner(x0, y1, z1, ix * w11);
          addCorner(x1, y1, z1, fx * w11);

          let winner = -1;
          for (let k = 0; k < nUnique; k++) {
            if (uWeights[k] > 0.5) {
              winner = uLabels[k];
              break;
            }
          }
          if (winner >= 0) {
            out[dstYOff + dx] = winner;
            continue;
          }
        }

        // Tie / <= 0.5 fallback: nearest neighbor matching MIRTK iround()
        const rx = sx >= 0 ? Math.floor(sx + 0.5) : Math.ceil(sx - 0.5);
        const ry = sy >= 0 ? Math.floor(sy + 0.5) : Math.ceil(sy - 0.5);
        const rz = sz >= 0 ? Math.floor(sz + 0.5) : Math.ceil(sz - 0.5);
        if (rx >= 0 && rx < snx && ry >= 0 && ry < sny && rz >= 0 && rz < snz) {
          out[dstYOff + dx] = srcLabels[rz * sSlice + ry * snx + rx];
        }
      }
    }
  }
  return out;
}

/**
 * Resample a discrete 3D label volume (Uint8Array) from (srcDims, srcAffine) onto
 * (dstDims, dstAffine) using nearest-neighbor interpolation (0 outside bounds).
 */
export function resampleNearest(srcLabels, srcDims, srcAffine, dstDims, dstAffine) {
  const [snx, sny, snz] = srcDims;
  const [dnx, dny, dnz] = dstDims;
  const sSlice = snx * sny;
  const dSlice = dnx * dny;
  const out = new Uint8Array(dnx * dny * dnz);

  const M = multiply4x4(invert4x4(srcAffine), dstAffine);
  const m00 = M[0][0], m01 = M[0][1], m02 = M[0][2], m03 = M[0][3];
  const m10 = M[1][0], m11 = M[1][1], m12 = M[1][2], m13 = M[1][3];
  const m20 = M[2][0], m21 = M[2][1], m22 = M[2][2], m23 = M[2][3];

  for (let dz = 0; dz < dnz; dz++) {
    const zBase0 = m02 * dz + m03;
    const zBase1 = m12 * dz + m13;
    const zBase2 = m22 * dz + m23;
    const dstZOff = dz * dSlice;
    for (let dy = 0; dy < dny; dy++) {
      let sx = m01 * dy + zBase0;
      let sy = m11 * dy + zBase1;
      let sz = m21 * dy + zBase2;
      const dstYOff = dstZOff + dy * dnx;
      for (let dx = 0; dx < dnx; dx++, sx += m00, sy += m10, sz += m20) {
        const rx = Math.round(sx);
        const ry = Math.round(sy);
        const rz = Math.round(sz);
        if (rx < 0 || rx >= snx || ry < 0 || ry >= sny || rz < 0 || rz >= snz) continue;
        out[dstYOff + dx] = srcLabels[rz * sSlice + ry * snx + rx];
      }
    }
  }
  return out;
}

/**
 * Exact SVRTK preprocessing into standard LAS 0.6 mm space:
 * 1. Threshold at 0.005, tight-crop input to foreground.
 * 2. Resample onto standard LAS 0.6 mm grid centered on cropped input.
 * 3. Tight-crop standard-space image using resampled foreground mask.
 * 4. Sanitize NaN / negative / >1e6 values to 0.
 */
export function preprocessToStandardSpace(rawData, dims, affine) {
  const clean = sanitizeVolume(rawData, 1e6);
  const th = thresholdMask(clean, 0.005);
  const box1 = computeBoundingBox(th, dims);
  const cropped1 = cropVolumeToBox(clean, dims, affine, box1);

  const stdLattice = buildStandardSpaceLattice(cropped1.dims, cropped1.affine);
  const resampled = resampleTrilinear(cropped1.data, cropped1.dims, cropped1.affine, stdLattice.dims, stdLattice.affine);

  // Crop standard-space image by foreground mask (matching `mirtk crop-image <std> th.nii.gz <std>`)
  const thStd = resampleLabels(th, dims, affine, stdLattice.dims, stdLattice.affine);
  const box2 = computeBoundingBox(thStd, stdLattice.dims);
  const cropped2 = cropVolumeToBox(resampled, stdLattice.dims, stdLattice.affine, box2);
  cropped2.data = sanitizeVolume(cropped2.data, 1e6);
  return cropped2;
}

/**
 * Port of `mirtk prepare-for-monai`:
 * Computes isotropic cubic grid (`gridDim × gridDim × gridDim`) with spacing
 * `new_res = 1.01 * (min_spacing * max_dim) / gridDim` centered on the input
 * volume's physical center, trilinearly resamples, scales intensities continuously
 * to [0, 1] (matching MIRTK `prepare-for-monai` floating-point output + MONAI
 * `ScaleIntensityd(0, 1)`), and packs into C-order `[X, Y, Z]` Float32Array
 * matching nibabel/MONAI `[1, 1, X, Y, Z]`.
 */
export function prepareForMonai(data, dims, affine, gridDim) {
  const [nx, ny, nz] = dims;
  const sp = spacingFromAffine(affine);
  const dimMax = Math.max(nx, ny, nz);
  const minSp = Math.min(sp[0], sp[1], sp[2]);
  const newRes = (1.01 * minSp * dimMax) / gridDim;

  const center = volumePhysicalCenter(dims, affine);
  // Unit axis directions of input affine
  const ux = [affine[0][0] / sp[0], affine[1][0] / sp[0], affine[2][0] / sp[0]];
  const uy = [affine[0][1] / sp[1], affine[1][1] / sp[1], affine[2][1] / sp[1]];
  const uz = [affine[0][2] / sp[2], affine[1][2] / sp[2], affine[2][2] / sp[2]];

  const half = (gridDim - 1) / 2;
  const outAffine = [
    [ux[0] * newRes, uy[0] * newRes, uz[0] * newRes, 0],
    [ux[1] * newRes, uy[1] * newRes, uz[1] * newRes, 0],
    [ux[2] * newRes, uy[2] * newRes, uz[2] * newRes, 0],
    [0, 0, 0, 1],
  ];
  for (let r = 0; r < 3; r++) {
    outAffine[r][3] = center[r] - (outAffine[r][0] + outAffine[r][1] + outAffine[r][2]) * half;
  }

  const gridDims = [gridDim, gridDim, gridDim];
  const resampledNifti = resampleTrilinear(data, dims, affine, gridDims, outAffine);

  // Continuous min-max scale to [0, 1] matching MIRTK prepare-for-monai float output + MONAI ScaleIntensityd
  let vmin = Infinity;
  let vmax = -Infinity;
  for (let i = 0; i < resampledNifti.length; i++) {
    const v = resampledNifti[i];
    if (v < vmin) vmin = v;
    if (v > vmax) vmax = v;
  }
  const range = vmax - vmin;
  const invRange = range > 0 ? 1 / range : 0;

  // Pack from NIfTI Fortran order (x + y*G + z*G*G) to MONAI C-order (x*G*G + y*G + z)
  const G = gridDim;
  const GG = G * G;
  const tensorData = new Float32Array(G * GG);
  for (let z = 0; z < G; z++) {
    const zNifti = z * GG;
    for (let y = 0; y < G; y++) {
      const yNifti = zNifti + y * G;
      const yC = y * G + z;
      for (let x = 0; x < G; x++) {
        tensorData[x * GG + yC] = invRange > 0 ? (resampledNifti[yNifti + x] - vmin) * invRange : 0;
      }
    }
  }

  return {
    tensorData,
    dims: gridDims,
    affine: outAffine,
    spacing: newRes,
  };
}

/**
 * Convert a C-order [X, Y, Z] Uint8Array label volume back to NIfTI Fortran order (x + y*nx + z*nx*ny).
 */
export function cOrderToNiftiOrder(cLabels, dims) {
  const [nx, ny, nz] = dims;
  const out = new Uint8Array(nx * ny * nz);
  const yz = ny * nz;
  const xy = nx * ny;
  for (let z = 0; z < nz; z++) {
    const zOff = z * xy;
    for (let y = 0; y < ny; y++) {
      const yNifti = zOff + y * nx;
      const yC = y * nz + z;
      for (let x = 0; x < nx; x++) {
        out[yNifti + x] = cLabels[x * yz + yC];
      }
    }
  }
  return out;
}

/**
 * 26-connected 3D binary dilation matching MIRTK `mirtk dilate-image`
 * (BinaryVoxelFunction.h: boundary voxels are copied unchanged; interior voxels
 * take the max over the 27-voxel 3×3×3 neighborhood including boundary neighbors).
 */
export function dilate26(mask, dims, iterations = 1) {
  const [nx, ny, nz] = dims;
  const xy = nx * ny;
  let current = new Uint8Array(mask);
  if (nx < 3 || ny < 3 || nz < 3) return current;
  for (let iter = 0; iter < iterations; iter++) {
    const passX = new Uint8Array(current.length);
    for (let z = 0; z < nz; z++) {
      const zOff = z * xy;
      for (let y = 0; y < ny; y++) {
        const yOff = zOff + y * nx;
        for (let x = 1; x < nx - 1; x++) {
          const i = yOff + x;
          if (current[i] || current[i - 1] || current[i + 1]) {
            passX[i] = 1;
          }
        }
      }
    }
    const passY = new Uint8Array(current.length);
    for (let z = 0; z < nz; z++) {
      const zOff = z * xy;
      for (let y = 1; y < ny - 1; y++) {
        const yOff = zOff + y * nx;
        for (let x = 1; x < nx - 1; x++) {
          const i = yOff + x;
          if (passX[i] || passX[i - nx] || passX[i + nx]) {
            passY[i] = 1;
          }
        }
      }
    }
    // Start from `current` so all boundary voxels remain unchanged (MIRTK IsBoundary rule)
    const passZ = new Uint8Array(current);
    for (let z = 1; z < nz - 1; z++) {
      const zOff = z * xy;
      for (let y = 1; y < ny - 1; y++) {
        const yOff = zOff + y * nx;
        for (let x = 1; x < nx - 1; x++) {
          const i = yOff + x;
          passZ[i] = (passY[i] || passY[i - xy] || passY[i + xy]) ? 1 : 0;
        }
      }
    }
    current = passZ;
  }
  return current;
}

/**
 * 26-connected 3D binary erosion matching MIRTK `mirtk erode-image`
 * (BinaryVoxelFunction.h: boundary voxels are copied unchanged; interior voxels
 * take the min over the 27-voxel 3×3×3 neighborhood including boundary neighbors).
 */
export function erode26(mask, dims, iterations = 1) {
  const [nx, ny, nz] = dims;
  const xy = nx * ny;
  let current = new Uint8Array(mask);
  if (nx < 3 || ny < 3 || nz < 3) return current;
  for (let iter = 0; iter < iterations; iter++) {
    const passX = new Uint8Array(current.length);
    for (let z = 0; z < nz; z++) {
      const zOff = z * xy;
      for (let y = 0; y < ny; y++) {
        const yOff = zOff + y * nx;
        for (let x = 1; x < nx - 1; x++) {
          const i = yOff + x;
          if (current[i] && current[i - 1] && current[i + 1]) {
            passX[i] = 1;
          }
        }
      }
    }
    const passY = new Uint8Array(current.length);
    for (let z = 0; z < nz; z++) {
      const zOff = z * xy;
      for (let y = 1; y < ny - 1; y++) {
        const yOff = zOff + y * nx;
        for (let x = 1; x < nx - 1; x++) {
          const i = yOff + x;
          if (passX[i] && passX[i - nx] && passX[i + nx]) {
            passY[i] = 1;
          }
        }
      }
    }
    // Start from `current` so all boundary voxels remain unchanged (MIRTK IsBoundary rule)
    const passZ = new Uint8Array(current);
    for (let z = 1; z < nz - 1; z++) {
      const zOff = z * xy;
      for (let y = 1; y < ny - 1; y++) {
        const yOff = zOff + y * nx;
        for (let x = 1; x < nx - 1; x++) {
          const i = yOff + x;
          passZ[i] = (passY[i] && passY[i - xy] && passY[i + xy]) ? 1 : 0;
        }
      }
    }
    current = passZ;
  }
  return current;
}

/**
 * Keep the largest 26-connected foreground component in a binary NIfTI-order mask.
 * Matches `mirtk extract-connected-components`.
 */
export function keepLargestComponent26(mask, dims) {
  return keepLargestComponent(mask, dims, Uint8Array);
}

/**
 * Mask and crop the standard-space volume using the BET mask:
 * 1. Keep largest 26-connected component of BET mask.
 * 2. Resample BET mask to standard-space preprocessed image grid (MIRTK `-labels` rule).
 * 3. Dilate 4 iterations (26-conn), erode 2 iterations (26-conn).
 * 4. Zero voxels outside the dilated/eroded mask and tight-crop to it.
 */
export function maskAndCropWithBet(stdVol, betMaskNifti, betDims, betAffine) {
  const largest = keepLargestComponent26(betMaskNifti, betDims);
  const betOnStd = resampleLabels(largest, betDims, betAffine, stdVol.dims, stdVol.affine);
  const dilated = dilate26(betOnStd, stdVol.dims, 4);
  const dl = erode26(dilated, stdVol.dims, 2);

  const maskedData = new Float32Array(stdVol.data.length);
  for (let i = 0; i < maskedData.length; i++) {
    maskedData[i] = dl[i] ? stdVol.data[i] : 0;
  }
  const box = computeBoundingBox(dl, stdVol.dims);
  const cropped = cropVolumeToBox(maskedData, stdVol.dims, stdVol.affine, box);
  return {
    maskedCropped: cropped,
    betMaskOnStd: betOnStd,
    dilatedMaskOnStd: dl,
  };
}

/**
 * Flip a C-order [X, Y, Z] Float32Array along axis 0 (X = Left-Right in LAS),
 * matching MONAI `Flip(1)` on a `(1, 1, X, Y, Z)` tensor.
 */
export function flipXAxisCOrder(tensorData, nx, ny, nz) {
  const yz = ny * nz;
  const out = new Float32Array(nx * yz);
  for (let x = 0; x < nx; x++) {
    const srcOff = (nx - 1 - x) * yz;
    const dstOff = x * yz;
    out.set(tensorData.subarray(srcOff, srcOff + yz), dstOff);
  }
  return out;
}

/**
 * Unflip a C-order [C, X, Y, Z] logits tensor along X and swap paired L/R channels
 * according to `LR_FLIP_LABEL_MAP`, adding the result (weighted by `weight`) into `accum`.
 */
export function accumulateFlippedLrLogits(accum, flippedLogits, numClasses, nx, ny, nz, weight = 1) {
  const yz = ny * nz;
  const volSize = nx * yz;
  for (let outC = 0; outC < numClasses; outC++) {
    const srcC = LR_FLIP_LABEL_MAP[outC] ?? outC;
    const srcClassBase = srcC * volSize;
    const dstClassBase = outC * volSize;
    for (let x = 0; x < nx; x++) {
      const srcXOff = srcClassBase + (nx - 1 - x) * yz;
      const dstXOff = dstClassBase + x * yz;
      for (let k = 0; k < yz; k++) {
        accum[dstXOff + k] += flippedLogits[srcXOff + k] * weight;
      }
    }
  }
}
