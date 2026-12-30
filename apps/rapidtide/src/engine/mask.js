// Automatic EPI brain masking (nilearn compute_epi_mask-style Otsu + largest
// connected component + morphological closing/opening) and separable 3D Gaussian
// spatial smoothing matching scipy.ndimage.gaussian_filter / rapidtide spatialfilt.
// Pure ESM, zero DOM dependencies.

/**
 * Identify voxels whose entire timecourse is finite, and sanitize any non-finite
 * samples in a copy before spatial smoothing so NaN/Inf cannot contaminate neighbors.
 */
export function sanitizeFiniteBold(boldData, nVox, nt) {
  const finiteMask = new Uint8Array(nVox);
  finiteMask.fill(1);
  let hasNonFinite = false;
  for (let t = 0; t < nt; t += 1) {
    const base = t * nVox;
    for (let v = 0; v < nVox; v += 1) {
      if (!Number.isFinite(boldData[base + v])) {
        finiteMask[v] = 0;
        hasNonFinite = true;
      }
    }
  }
  if (!hasNonFinite) {
    return { data: boldData, finiteMask, hasNonFinite: false };
  }
  const clean = new Float32Array(boldData.length);
  for (let t = 0; t < nt; t += 1) {
    const base = t * nVox;
    for (let v = 0; v < nVox; v += 1) {
      const val = boldData[base + v];
      clean[base + v] = finiteMask[v] && Number.isFinite(val) ? val : 0;
    }
  }
  return { data: clean, finiteMask, hasNonFinite: true };
}

/**
 * Compute temporal mean image across a 4D volume stored in NIfTI layout
 * (frame-major: index = t * nVox + v).
 */
export function computeMeanVolume(boldData, nVox, nt) {
  const mean = new Float32Array(nVox);
  const invNt = 1 / nt;
  for (let t = 0; t < nt; t += 1) {
    const base = t * nVox;
    for (let v = 0; v < nVox; v += 1) {
      const val = boldData[base + v];
      if (Number.isFinite(val)) mean[v] += val;
    }
  }
  for (let v = 0; v < nVox; v += 1) mean[v] *= invNt;
  return mean;
}

/**
 * Compute per-voxel temporal min/max range to detect constant/zero or non-finite voxels.
 */
export function computeNonConstantMask(boldData, nVox, nt) {
  const minV = new Float32Array(nVox);
  const maxV = new Float32Array(nVox);
  const valid = new Uint8Array(nVox);
  valid.fill(1);
  for (let v = 0; v < nVox; v += 1) {
    const val = boldData[v];
    if (!Number.isFinite(val)) {
      valid[v] = 0;
    } else {
      minV[v] = val;
      maxV[v] = val;
    }
  }
  for (let t = 1; t < nt; t += 1) {
    const base = t * nVox;
    for (let v = 0; v < nVox; v += 1) {
      if (!valid[v]) continue;
      const val = boldData[base + v];
      if (!Number.isFinite(val)) {
        valid[v] = 0;
      } else {
        if (val < minV[v]) minV[v] = val;
        if (val > maxV[v]) maxV[v] = val;
      }
    }
  }
  const nonConst = new Uint8Array(nVox);
  for (let v = 0; v < nVox; v += 1) {
    if (valid[v] && maxV[v] > minV[v]) nonConst[v] = 1;
  }
  return nonConst;
}

/** 3D 6-connected binary dilation/erosion. */
function morphOp3D(mask, nx, ny, nz, dilate) {
  const out = new Uint8Array(mask.length);
  const xy = nx * ny;
  for (let z = 0; z < nz; z += 1) {
    for (let y = 0; y < ny; y += 1) {
      const row = z * xy + y * nx;
      for (let x = 0; x < nx; x += 1) {
        const idx = row + x;
        const c = mask[idx];
        if (dilate) {
          if (
            c ||
            (x > 0 && mask[idx - 1]) ||
            (x + 1 < nx && mask[idx + 1]) ||
            (y > 0 && mask[idx - nx]) ||
            (y + 1 < ny && mask[idx + nx]) ||
            (z > 0 && mask[idx - xy]) ||
            (z + 1 < nz && mask[idx + xy])
          ) {
            out[idx] = 1;
          }
        } else if (
          c &&
          (x === 0 || mask[idx - 1]) &&
          (x + 1 === nx || mask[idx + 1]) &&
          (y === 0 || mask[idx - nx]) &&
          (y + 1 === ny || mask[idx + nx]) &&
          (z === 0 || mask[idx - xy]) &&
          (z + 1 === nz || mask[idx + xy])
        ) {
          out[idx] = 1;
        }
      }
    }
  }
  return out;
}

/** Keep only the largest 6-connected foreground component. */
function keepLargestComponent(mask, nx, ny, nz) {
  const n = nx * ny * nz;
  const xy = nx * ny;
  const labels = new Int32Array(n);
  const queue = new Int32Array(n);
  let bestLabel = 0;
  let bestSize = 0;
  let currentLabel = 0;

  for (let start = 0; start < n; start += 1) {
    if (!mask[start] || labels[start]) continue;
    currentLabel += 1;
    let head = 0;
    let tail = 0;
    queue[tail] = start;
    tail += 1;
    labels[start] = currentLabel;
    while (head < tail) {
      const idx = queue[head];
      head += 1;
      const z = Math.floor(idx / xy);
      const rem = idx - z * xy;
      const y = Math.floor(rem / nx);
      const x = rem - y * nx;
      if (x > 0 && mask[idx - 1] && !labels[idx - 1]) {
        labels[idx - 1] = currentLabel;
        queue[tail] = idx - 1;
        tail += 1;
      }
      if (x + 1 < nx && mask[idx + 1] && !labels[idx + 1]) {
        labels[idx + 1] = currentLabel;
        queue[tail] = idx + 1;
        tail += 1;
      }
      if (y > 0 && mask[idx - nx] && !labels[idx - nx]) {
        labels[idx - nx] = currentLabel;
        queue[tail] = idx - nx;
        tail += 1;
      }
      if (y + 1 < ny && mask[idx + nx] && !labels[idx + nx]) {
        labels[idx + nx] = currentLabel;
        queue[tail] = idx + nx;
        tail += 1;
      }
      if (z > 0 && mask[idx - xy] && !labels[idx - xy]) {
        labels[idx - xy] = currentLabel;
        queue[tail] = idx - xy;
        tail += 1;
      }
      if (z + 1 < nz && mask[idx + xy] && !labels[idx + xy]) {
        labels[idx + xy] = currentLabel;
        queue[tail] = idx + xy;
        tail += 1;
      }
    }
    if (tail > bestSize) {
      bestSize = tail;
      bestLabel = currentLabel;
    }
  }

  const out = new Uint8Array(n);
  if (bestLabel > 0) {
    for (let i = 0; i < n; i += 1) {
      if (labels[i] === bestLabel) out[i] = 1;
    }
  }
  return out;
}

/**
 * Automatic EPI brain mask closely matching nilearn.masking.compute_epi_mask
 * (used by Rapidtide's tide_mask.makeepimask):
 * 1. Compute mean EPI intensity and histogram-based Otsu/valley threshold
 * 2. Morphological opening (2 iterations), largest connected component, closing
 * 3. Intersect with non-constant voxels so zero-variance voxels are excluded.
 */
export function computeEpiMask(boldData, [nx, ny, nz, nt], { userMask = null } = {}) {
  const nVox = nx * ny * nz;
  const meanVol = computeMeanVolume(boldData, nVox, nt);
  const nonConst = computeNonConstantMask(boldData, nVox, nt);

  if (userMask) {
    const mask = new Uint8Array(nVox);
    for (let i = 0; i < nVox; i += 1) {
      if (userMask[i] > 0 && nonConst[i]) mask[i] = 1;
    }
    return { mask, meanVol };
  }

  // Check if data is zero-mean (demeaned fMRI): fall back to temporal std Otsu
  let absMeanSum = 0;
  let maxMean = -Infinity;
  let minMean = Infinity;
  for (let i = 0; i < nVox; i += 1) {
    const v = meanVol[i];
    absMeanSum += Math.abs(v);
    if (v > maxMean) maxMean = v;
    if (v < minMean) minMean = v;
  }

  let baseImg = meanVol;
  let isZeroMean = false;
  if (maxMean <= 0 || absMeanSum / nVox < 1e-3 * (maxMean - minMean)) {
    isZeroMean = true;
    const stdVol = new Float32Array(nVox);
    for (let v = 0; v < nVox; v += 1) {
      const m = meanVol[v];
      let ss = 0;
      for (let t = 0; t < nt; t += 1) {
        const d = boldData[t * nVox + v] - m;
        ss += d * d;
      }
      stdVol[v] = Math.sqrt(ss / nt);
    }
    baseImg = stdVol;
  }

  // Collect positive values for robust upper clip (98th percentile) and Otsu threshold
  const positives = [];
  for (let i = 0; i < nVox; i += 1) {
    if (nonConst[i] && baseImg[i] > 0) positives.push(baseImg[i]);
  }
  if (positives.length === 0) {
    return { mask: new Uint8Array(nVox), meanVol };
  }
  positives.sort((a, b) => a - b);
  const p98 = positives[Math.min(positives.length - 1, Math.floor(0.98 * positives.length))];
  const p02 = positives[Math.floor(0.02 * positives.length)];

  // Nilearn compute_epi_mask computes Otsu / histogram cutoff between lower_cutoff=0.2 and upper_cutoff=0.85
  // of sorted histogram bins; using Otsu on [0, p98] gives very close agreement to nilearn.
  const nBins = 256;
  const hist = new Float64Array(nBins);
  const span = p98 > 0 ? p98 : 1;
  for (let i = 0; i < nVox; i += 1) {
    const v = baseImg[i];
    if (v <= 0) {
      hist[0] += 1;
    } else {
      const b = Math.min(nBins - 1, Math.floor((v / span) * (nBins - 1)));
      hist[b] += 1;
    }
  }

  // Otsu threshold over positive/full range (skipping bin 0 background spike if >40% zeros,
  // matching nilearn's ignore-background behavior)
  const startBin = hist[0] > 0.3 * nVox ? 1 : 0;
  let totalWeight = 0;
  let totalSum = 0;
  for (let b = startBin; b < nBins; b += 1) {
    totalWeight += hist[b];
    totalSum += b * hist[b];
  }
  let wB = 0;
  let sumB = 0;
  let bestVar = -1;
  let bestBin = Math.floor(0.25 * nBins);
  for (let b = startBin; b < nBins - 1; b += 1) {
    wB += hist[b];
    if (wB === 0) continue;
    const wF = totalWeight - wB;
    if (wF === 0) break;
    sumB += b * hist[b];
    const mB = sumB / wB;
    const mF = (totalSum - sumB) / wF;
    const diff = mB - mF;
    const between = wB * wF * diff * diff;
    if (between > bestVar) {
      bestVar = between;
      bestBin = b;
    }
  }
  let threshold = (bestBin / (nBins - 1)) * span;
  if (isZeroMean) threshold = Math.max(threshold, p02);

  let mask = new Uint8Array(nVox);
  for (let i = 0; i < nVox; i += 1) {
    if (nonConst[i] && baseImg[i] > threshold) mask[i] = 1;
  }

  // Morphological opening (if volume is big enough) -> largest CC -> closing
  if (nx >= 8 && ny >= 8 && nz >= 6) {
    const opened = morphOp3D(morphOp3D(mask, nx, ny, nz, false), nx, ny, nz, true);
    let openedCount = 0;
    for (let i = 0; i < nVox; i += 1) openedCount += opened[i];
    if (openedCount > 100) {
      mask = keepLargestComponent(opened, nx, ny, nz);
      mask = morphOp3D(morphOp3D(mask, nx, ny, nz, true), nx, ny, nz, false);
    } else {
      mask = keepLargestComponent(mask, nx, ny, nz);
    }
  }

  // Final guard: only include non-constant voxels
  for (let i = 0; i < nVox; i += 1) {
    if (!nonConst[i]) mask[i] = 0;
  }

  return { mask, meanVol };
}

/** Build 1D normalized Gaussian kernel truncated at 4 sigma (matches scipy.ndimage.gaussian_filter). */
function makeGaussianKernel1D(sigmaVox) {
  if (sigmaVox <= 1e-6) return null;
  const radius = Math.max(1, Math.round(4.0 * sigmaVox));
  const kernel = new Float64Array(2 * radius + 1);
  let sum = 0;
  const inv2s2 = 1 / (2 * sigmaVox * sigmaVox);
  for (let k = -radius; k <= radius; k += 1) {
    const v = Math.exp(-k * k * inv2s2);
    kernel[k + radius] = v;
    sum += v;
  }
  for (let i = 0; i < kernel.length; i += 1) kernel[i] /= sum;
  return { kernel, radius };
}

function mirrorIndex(i, n) {
  if (n <= 1) return 0;
  let idx = i;
  while (idx < 0 || idx >= n) {
    if (idx < 0) idx = -idx - 1;
    if (idx >= n) idx = 2 * n - 1 - idx;
  }
  return idx;
}

/**
 * Separable 3D Gaussian spatial smoothing applied to each 3D frame of a 4D volume.
 * Matches scipy.ndimage.gaussian_filter(frame, sigma=[sx, sy, sz], mode='reflect').
 */
export function gaussianSmooth4D(boldData, [nx, ny, nz, nt], pixDims, sigmaMm) {
  let effectiveSigmaMm = sigmaMm;
  if (effectiveSigmaMm < 0) {
    effectiveSigmaMm = (pixDims[0] + pixDims[1] + pixDims[2]) / 6.0;
  }
  if (effectiveSigmaMm <= 0) {
    return { data: Float32Array.from(boldData), sigmaMm: 0 };
  }

  const kx = makeGaussianKernel1D(effectiveSigmaMm / (pixDims[0] || 1));
  const ky = makeGaussianKernel1D(effectiveSigmaMm / (pixDims[1] || 1));
  const kz = makeGaussianKernel1D(effectiveSigmaMm / (pixDims[2] || 1));

  const nVox = nx * ny * nz;
  const xy = nx * ny;
  const out = new Float32Array(boldData.length);
  const tmp1 = new Float32Array(nVox);
  const tmp2 = new Float32Array(nVox);

  for (let t = 0; t < nt; t += 1) {
    const base = t * nVox;
    const src = boldData.subarray(base, base + nVox);

    // Pass X: src -> tmp1
    if (kx) {
      const { kernel, radius } = kx;
      for (let z = 0; z < nz; z += 1) {
        for (let y = 0; y < ny; y += 1) {
          const row = z * xy + y * nx;
          for (let x = 0; x < nx; x += 1) {
            let acc = 0;
            for (let k = -radius; k <= radius; k += 1) {
              acc += src[row + mirrorIndex(x + k, nx)] * kernel[k + radius];
            }
            tmp1[row + x] = acc;
          }
        }
      }
    } else {
      tmp1.set(src);
    }

    // Pass Y: tmp1 -> tmp2
    if (ky) {
      const { kernel, radius } = ky;
      for (let z = 0; z < nz; z += 1) {
        const zOff = z * xy;
        for (let y = 0; y < ny; y += 1) {
          for (let x = 0; x < nx; x += 1) {
            let acc = 0;
            for (let k = -radius; k <= radius; k += 1) {
              acc += tmp1[zOff + mirrorIndex(y + k, ny) * nx + x] * kernel[k + radius];
            }
            tmp2[zOff + y * nx + x] = acc;
          }
        }
      }
    } else {
      tmp2.set(tmp1);
    }

    // Pass Z: tmp2 -> out[base..]
    if (kz) {
      const { kernel, radius } = kz;
      for (let z = 0; z < nz; z += 1) {
        const zOff = z * xy;
        for (let p = 0; p < xy; p += 1) {
          let acc = 0;
          for (let k = -radius; k <= radius; k += 1) {
            acc += tmp2[mirrorIndex(z + k, nz) * xy + p] * kernel[k + radius];
          }
          out[base + zOff + p] = acc;
        }
      }
    } else {
      out.set(tmp2, base);
    }
  }

  return { data: out, sigmaMm: effectiveSigmaMm };
}
