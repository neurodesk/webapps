/**
 * Exact 3D connected-component and morphological postprocessing matching
 * `tractseg.libs.img_utils`:
 *   - `bundle_specific_postprocessing` (CA, FX_left, FX_right)
 *   - `postprocess_segmentations` / `remove_small_blobs`
 */

const BUNDLE_SPECIFIC_THRESHOLDS = Object.freeze({
  CA: { thr: 0.3, bigClusterThr: 200 },
  FX_left: { thr: 0.4, bigClusterThr: 100 },
  FX_right: { thr: 0.4, bigClusterThr: 100 },
});

/**
 * 6-connected 3D connected component labeling (matches `scipy.ndimage.label` default structure).
 * Returns `{ labels: Int32Array, counts: Int32Array, numLabels: number }`.
 */
export function label3D6Connected(mask, nx, ny, nz) {
  const nxy = nx * ny;
  const nxyz = nxy * nz;
  const labels = new Int32Array(nxyz);
  const stack = new Int32Array(nxyz);
  const countsList = [0];
  let currentLabel = 0;

  for (let i = 0; i < nxyz; i++) {
    if (!mask[i] || labels[i] !== 0) continue;
    currentLabel++;
    let top = 0;
    let count = 0;
    labels[i] = currentLabel;
    stack[top++] = i;

    while (top > 0) {
      const idx = stack[--top];
      count++;
      const z = Math.floor(idx / nxy);
      const rem = idx - z * nxy;
      const y = Math.floor(rem / nx);
      const x = rem - y * nx;

      if (x > 0) {
        const n = idx - 1;
        if (mask[n] && labels[n] === 0) {
          labels[n] = currentLabel;
          stack[top++] = n;
        }
      }
      if (x + 1 < nx) {
        const n = idx + 1;
        if (mask[n] && labels[n] === 0) {
          labels[n] = currentLabel;
          stack[top++] = n;
        }
      }
      if (y > 0) {
        const n = idx - nx;
        if (mask[n] && labels[n] === 0) {
          labels[n] = currentLabel;
          stack[top++] = n;
        }
      }
      if (y + 1 < ny) {
        const n = idx + nx;
        if (mask[n] && labels[n] === 0) {
          labels[n] = currentLabel;
          stack[top++] = n;
        }
      }
      if (z > 0) {
        const n = idx - nxy;
        if (mask[n] && labels[n] === 0) {
          labels[n] = currentLabel;
          stack[top++] = n;
        }
      }
      if (z + 1 < nz) {
        const n = idx + nxy;
        if (mask[n] && labels[n] === 0) {
          labels[n] = currentLabel;
          stack[top++] = n;
        }
      }
    }
    countsList.push(count);
  }

  countsList[0] = nxyz - countsList.reduce((a, b) => a + b, 0);
  return { labels, counts: Int32Array.from(countsList), numLabels: currentLabel };
}

/**
 * Separable 3D box binary dilation / erosion matching `scipy.ndimage.binary_closing`
 * with `structure=np.ones((size, size, size))` and default `origin=0, border_value=0`.
 *
 * In SciPy (`scipy/ndimage/src/ni_morphology.c`), `center = floor(size / 2)`:
 *   - Binary dilation writes foreground to `x` if any `x + k` for `k in [-(size-1-center) .. +center]`
 *     is foreground (for size=6: `[-2 .. +3]`).
 *   - Binary erosion checks `x + k` for `k in [-center .. +(size-1-center)]`
 *     (for size=6: `[-3 .. +2]`).
 */
function dilate1D(src, dst, nx, ny, nz, axis, left, right) {
  const nxy = nx * ny;
  dst.fill(0);
  if (axis === 0) {
    for (let z = 0; z < nz; z++) {
      const zOff = z * nxy;
      for (let y = 0; y < ny; y++) {
        const row = zOff + y * nx;
        for (let x = 0; x < nx; x++) {
          const lo = Math.max(0, x - left);
          const hi = Math.min(nx - 1, x + right);
          for (let k = lo; k <= hi; k++) {
            if (src[row + k]) {
              dst[row + x] = 1;
              break;
            }
          }
        }
      }
    }
  } else if (axis === 1) {
    for (let z = 0; z < nz; z++) {
      const zOff = z * nxy;
      for (let y = 0; y < ny; y++) {
        const lo = Math.max(0, y - left);
        const hi = Math.min(ny - 1, y + right);
        const dstRow = zOff + y * nx;
        for (let x = 0; x < nx; x++) {
          for (let k = lo; k <= hi; k++) {
            if (src[zOff + k * nx + x]) {
              dst[dstRow + x] = 1;
              break;
            }
          }
        }
      }
    }
  } else {
    for (let z = 0; z < nz; z++) {
      const lo = Math.max(0, z - left);
      const hi = Math.min(nz - 1, z + right);
      const dstZ = z * nxy;
      for (let i = 0; i < nxy; i++) {
        for (let k = lo; k <= hi; k++) {
          if (src[k * nxy + i]) {
            dst[dstZ + i] = 1;
            break;
          }
        }
      }
    }
  }
}

function erode1D(src, dst, nx, ny, nz, axis, left, right) {
  const nxy = nx * ny;
  dst.fill(0);
  if (axis === 0) {
    for (let z = 0; z < nz; z++) {
      const zOff = z * nxy;
      for (let y = 0; y < ny; y++) {
        const row = zOff + y * nx;
        for (let x = 0; x < nx; x++) {
          if (x - left < 0 || x + right >= nx) continue; // border_value = 0
          let all = 1;
          for (let k = x - left; k <= x + right; k++) {
            if (!src[row + k]) {
              all = 0;
              break;
            }
          }
          dst[row + x] = all;
        }
      }
    }
  } else if (axis === 1) {
    for (let z = 0; z < nz; z++) {
      const zOff = z * nxy;
      for (let y = 0; y < ny; y++) {
        if (y - left < 0 || y + right >= ny) continue;
        const dstRow = zOff + y * nx;
        for (let x = 0; x < nx; x++) {
          let all = 1;
          for (let k = y - left; k <= y + right; k++) {
            if (!src[zOff + k * nx + x]) {
              all = 0;
              break;
            }
          }
          dst[dstRow + x] = all;
        }
      }
    }
  } else {
    for (let z = 0; z < nz; z++) {
      if (z - left < 0 || z + right >= nz) continue;
      const dstZ = z * nxy;
      for (let i = 0; i < nxy; i++) {
        let all = 1;
        for (let k = z - left; k <= z + right; k++) {
          if (!src[k * nxy + i]) {
            all = 0;
            break;
          }
        }
        dst[dstZ + i] = all;
      }
    }
  }
}

export function binaryClosingBox3D(mask, nx, ny, nz, size = 6) {
  const nxyz = nx * ny * nz;
  // SciPy origin = 0 -> center = floor(size / 2).
  // Dilation reads [x - (size - 1 - center) .. x + center] -> for size=6: [-2, +3].
  // Erosion reads  [x - center .. x + (size - 1 - center)] -> for size=6: [-3, +2].
  const center = Math.floor(size / 2);
  const dilLeft = size - 1 - center;
  const dilRight = center;
  const eroLeft = center;
  const eroRight = size - 1 - center;

  const tmpA = new Uint8Array(nxyz);
  const tmpB = new Uint8Array(nxyz);

  dilate1D(mask, tmpA, nx, ny, nz, 0, dilLeft, dilRight);
  dilate1D(tmpA, tmpB, nx, ny, nz, 1, dilLeft, dilRight);
  dilate1D(tmpB, tmpA, nx, ny, nz, 2, dilLeft, dilRight);

  erode1D(tmpA, tmpB, nx, ny, nz, 0, eroLeft, eroRight);
  erode1D(tmpB, tmpA, nx, ny, nz, 1, eroLeft, eroRight);
  erode1D(tmpA, tmpB, nx, ny, nz, 2, eroLeft, eroRight);
  return tmpB;
}

/**
 * Single-channel bundle-specific postprocessing at 144^3 resolution.
 * Matches `tractseg.libs.img_utils.bundle_specific_postprocessing` at the default
 * `threshold = 0.5`: for CA, FX_left, and FX_right, if thresholding at `threshold`
 * produces >= 2 connected components larger than `bigClusterThr`, the threshold is
 * lowered to `Math.min(threshold, spec.thr)` (never raised above a custom lower threshold)
 * before applying 6x6x6 binary closing.
 */
export function bundleSpecificPostprocessChannel(
  channelProbs,
  nx,
  ny,
  nz,
  name,
  { threshold = 0.5, probScale = 1, outMask = null } = {},
) {
  const nxyz = nx * ny * nz;
  const dst = outMask && outMask.length === nxyz ? outMask : new Uint8Array(nxyz);
  const defaultThrRaw = threshold * probScale;
  const spec = BUNDLE_SPECIFIC_THRESHOLDS[name];

  if (!spec) {
    for (let i = 0; i < nxyz; i++) {
      dst[i] = channelProbs[i] > defaultThrRaw ? 1 : 0;
    }
    return dst;
  }

  for (let i = 0; i < nxyz; i++) {
    dst[i] = channelProbs[i] > defaultThrRaw ? 1 : 0;
  }
  const { counts, numLabels } = label3D6Connected(dst, nx, ny, nz);
  let bigClusters = 0;
  for (let lbl = 1; lbl <= numLabels; lbl++) {
    if (counts[lbl] > spec.bigClusterThr) bigClusters++;
  }
  const effectiveThr = bigClusters >= 2 ? Math.min(threshold, spec.thr) : threshold;
  const thrRaw = effectiveThr * probScale;
  if (thrRaw !== defaultThrRaw) {
    for (let i = 0; i < nxyz; i++) {
      dst[i] = channelProbs[i] > thrRaw ? 1 : 0;
    }
  }
  const closed = binaryClosingBox3D(dst, nx, ny, nz, 6);
  if (outMask && outMask.length === nxyz) {
    outMask.set(closed);
    return outMask;
  }
  return closed;
}

/**
 * Matches `tractseg.libs.img_utils.bundle_specific_postprocessing` on a 4D probability volume.
 * `probs` can be Float32Array (scale=1) or Uint16Array/Uint8Array (with probScale).
 */
export function bundleSpecificPostprocessing(probs, dims, bundles, { threshold = 0.5, probScale = 1 } = {}) {
  const [nx, ny, nz, nc] = dims;
  const nxyz = nx * ny * nz;
  const out = new Uint8Array(nxyz * nc);

  for (let c = 0; c < nc; c++) {
    const cOff = c * nxyz;
    const channelProbs = probs.subarray(cOff, cOff + nxyz);
    const channelOut = out.subarray(cOff, cOff + nxyz);
    bundleSpecificPostprocessChannel(channelProbs, nx, ny, nz, bundles[c], {
      threshold,
      probScale,
      outMask: channelOut,
    });
  }
  return out;
}

/**
 * Remove small connected components (<= blobThr) per bundle, always keeping at least
 * the largest foreground component if any foreground exists.
 * Matches `tractseg.libs.img_utils.remove_small_blobs` + `postprocess_segmentations`.
 */
export function removeSmallBlobs3D(mask, nx, ny, nz, blobThr = 25) {
  const { labels, counts, numLabels } = label3D6Connected(mask, nx, ny, nz);
  if (numLabels <= 1) return mask;

  let largestLabel = 1;
  let largestCount = counts[1];
  for (let lbl = 2; lbl <= numLabels; lbl++) {
    if (counts[lbl] > largestCount) {
      largestCount = counts[lbl];
      largestLabel = lbl;
    }
  }

  const keep = new Uint8Array(numLabels + 1);
  for (let lbl = 1; lbl <= numLabels; lbl++) {
    keep[lbl] = counts[lbl] > blobThr || lbl === largestLabel ? 1 : 0;
  }

  const out = new Uint8Array(mask.length);
  for (let i = 0; i < labels.length; i++) {
    const lbl = labels[i];
    if (lbl > 0 && keep[lbl]) out[i] = 1;
  }
  return out;
}

export function postprocessSegmentations(binary4d, dims, { blobThr = 25 } = {}) {
  const [nx, ny, nz, nc] = dims;
  const nxyz = nx * ny * nz;
  const out = new Uint8Array(binary4d.length);
  for (let c = 0; c < nc; c++) {
    const cOff = c * nxyz;
    const single = binary4d.subarray(cOff, cOff + nxyz);
    const cleaned = removeSmallBlobs3D(single, nx, ny, nz, blobThr);
    out.set(cleaned, cOff);
  }
  return out;
}
