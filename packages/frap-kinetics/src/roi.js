// 2D+T FRAP movie ROI extraction, bleach-frame detection, optional rigid drift correction,
// and lossless overlapping bitmask export (bit 0 = Bleach [1], bit 1 = Reference [2], bit 2 = Background [4]).

/**
 * 256-bin Otsu threshold over finite pixel values using min-max bin centers.
 * @param {Float64Array | Float32Array | Uint8Array | Uint16Array} image
 * @returns {number}
 */
export function computeOtsu256(image) {
  let lo = Infinity;
  let hi = -Infinity;
  for (let i = 0; i < image.length; i++) {
    const v = image[i];
    if (v < lo) lo = v;
    if (v > hi) hi = v;
  }
  if (!Number.isFinite(lo) || !Number.isFinite(hi) || hi <= lo) return Number.isFinite(lo) ? lo : 0;

  const bins = 256;
  const hist = new Float64Array(bins);
  const step = (hi - lo) / bins;
  for (let i = 0; i < image.length; i++) {
    let b = Math.floor((image[i] - lo) / step);
    if (b < 0) b = 0;
    else if (b >= bins) b = bins - 1;
    hist[b] += 1;
  }

  let totalWeight = 0;
  let totalMeanSum = 0;
  const centers = new Float64Array(bins);
  for (let b = 0; b < bins; b++) {
    centers[b] = lo + (b + 0.5) * step;
    totalWeight += hist[b];
    totalMeanSum += hist[b] * centers[b];
  }

  let w1 = 0;
  let sum1 = 0;
  let bestVar = -1;
  let bestIdx = 0;
  for (let b = 0; b < bins - 1; b++) {
    w1 += hist[b];
    sum1 += hist[b] * centers[b];
    const w2 = totalWeight - w1;
    if (w1 <= 0 || w2 <= 0) continue;
    const m1 = sum1 / w1;
    const m2 = (totalMeanSum - sum1) / w2;
    const diff = m1 - m2;
    const between = w1 * w2 * diff * diff;
    if (between > bestVar) {
      bestVar = between;
      bestIdx = b;
    }
  }
  return centers[bestIdx];
}

/**
 * Zero-padded 3x3 square binary erosion applied `iterations` times.
 * @param {Uint8Array} mask
 * @param {number} width
 * @param {number} height
 * @param {number} iterations
 * @returns {Uint8Array}
 */
export function erode3x3(mask, width, height, iterations = 4) {
  let cur = Uint8Array.from(mask);
  let next = new Uint8Array(width * height);
  for (let it = 0; it < iterations; it++) {
    next.fill(0);
    for (let y = 1; y < height - 1; y++) {
      const row = y * width;
      for (let x = 1; x < width - 1; x++) {
        const idx = row + x;
        if (
          cur[idx - width - 1] &&
          cur[idx - width] &&
          cur[idx - width + 1] &&
          cur[idx - 1] &&
          cur[idx] &&
          cur[idx + 1] &&
          cur[idx + width - 1] &&
          cur[idx + width] &&
          cur[idx + width + 1]
        ) {
          next[idx] = 1;
        }
      }
    }
    const tmp = cur;
    cur = next;
    next = tmp;
  }
  return cur;
}

/**
 * Separable Gaussian blur with reflect/clamp boundary for auto bleach-spot localization.
 */
function gaussianBlur2D(img, width, height, sigma = 2.0) {
  const rad = Math.max(1, Math.ceil(3 * sigma));
  const kernel = new Float64Array(2 * rad + 1);
  let ksum = 0;
  for (let i = -rad; i <= rad; i++) {
    const v = Math.exp(-0.5 * (i * i) / (sigma * sigma));
    kernel[i + rad] = v;
    ksum += v;
  }
  for (let i = 0; i < kernel.length; i++) kernel[i] /= ksum;

  const tmp = new Float64Array(width * height);
  for (let y = 0; y < height; y++) {
    const row = y * width;
    for (let x = 0; x < width; x++) {
      let acc = 0;
      for (let k = -rad; k <= rad; k++) {
        const sx = Math.min(width - 1, Math.max(0, x + k));
        acc += img[row + sx] * kernel[k + rad];
      }
      tmp[row + x] = acc;
    }
  }
  const out = new Float64Array(width * height);
  for (let y = 0; y < height; y++) {
    const row = y * width;
    for (let x = 0; x < width; x++) {
      let acc = 0;
      for (let k = -rad; k <= rad; k++) {
        const sy = Math.min(height - 1, Math.max(0, y + k));
        acc += tmp[sy * width + x] * kernel[k + rad];
      }
      out[row + x] = acc;
    }
  }
  return out;
}

// --- Radix-2 1D/2D FFT for deterministic rigid integer drift correction ---

function nextPow2(n) {
  let p = 1;
  while (p < n) p <<= 1;
  return p;
}

function fft1d(re, im, inverse = false) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      let t = re[i];
      re[i] = re[j];
      re[j] = t;
      t = im[i];
      im[i] = im[j];
      im[j] = t;
    }
  }
  const sign = inverse ? 1 : -1;
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (sign * 2 * Math.PI) / len;
    const wlenRe = Math.cos(ang);
    const wlenIm = Math.sin(ang);
    const half = len >> 1;
    for (let i = 0; i < n; i += len) {
      let wRe = 1;
      let wIm = 0;
      for (let j = 0; j < half; j++) {
        const uRe = re[i + j];
        const uIm = im[i + j];
        const vRe = re[i + j + half] * wRe - im[i + j + half] * wIm;
        const vIm = re[i + j + half] * wIm + im[i + j + half] * wRe;
        re[i + j] = uRe + vRe;
        im[i + j] = uIm + vIm;
        re[i + j + half] = uRe - vRe;
        im[i + j + half] = uIm - vIm;
        const nextWRe = wRe * wlenRe - wIm * wlenIm;
        wIm = wRe * wlenIm + wIm * wlenRe;
        wRe = nextWRe;
      }
    }
  }
  if (inverse) {
    for (let i = 0; i < n; i++) {
      re[i] /= n;
      im[i] /= n;
    }
  }
}

function fft2d(re, im, nx, ny, inverse = false) {
  const rowRe = new Float64Array(nx);
  const rowIm = new Float64Array(nx);
  for (let y = 0; y < ny; y++) {
    const off = y * nx;
    for (let x = 0; x < nx; x++) {
      rowRe[x] = re[off + x];
      rowIm[x] = im[off + x];
    }
    fft1d(rowRe, rowIm, inverse);
    for (let x = 0; x < nx; x++) {
      re[off + x] = rowRe[x];
      im[off + x] = rowIm[x];
    }
  }
  const colRe = new Float64Array(ny);
  const colIm = new Float64Array(ny);
  for (let x = 0; x < nx; x++) {
    for (let y = 0; y < ny; y++) {
      colRe[y] = re[y * nx + x];
      colIm[y] = im[y * nx + x];
    }
    fft1d(colRe, colIm, inverse);
    for (let y = 0; y < ny; y++) {
      re[y * nx + x] = colRe[y];
      im[y * nx + x] = colIm[y];
    }
  }
}

/**
 * Estimate integer 2D rigid translation shifts (dx, dy) aligning each frame to a reference
 * frame via zero-mean FFT cross-correlation, clamped to [-maxShift, maxShift].
 */
export function estimateRigidDrift(frames, width, height, refFrame, maxShift = 20) {
  const nx = nextPow2(width);
  const ny = nextPow2(height);
  const plane = width * height;
  const nFrames = Math.floor(frames.length / plane);

  let refMean = 0;
  for (let i = 0; i < plane; i++) refMean += refFrame[i];
  refMean /= plane;

  const refRe = new Float64Array(nx * ny);
  const refIm = new Float64Array(nx * ny);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      refRe[y * nx + x] = refFrame[y * width + x] - refMean;
    }
  }
  fft2d(refRe, refIm, nx, ny, false);

  const curRe = new Float64Array(nx * ny);
  const curIm = new Float64Array(nx * ny);
  const ccRe = new Float64Array(nx * ny);
  const ccIm = new Float64Array(nx * ny);
  const shifts = [];

  for (let t = 0; t < nFrames; t++) {
    const off = t * plane;
    let m = 0;
    for (let i = 0; i < plane; i++) m += frames[off + i];
    m /= plane;
    curRe.fill(0);
    curIm.fill(0);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        curRe[y * nx + x] = frames[off + y * width + x] - m;
      }
    }
    fft2d(curRe, curIm, nx, ny, false);
    // Cross-correlation: IFFT(F_ref * conj(F_cur))
    for (let i = 0; i < nx * ny; i++) {
      ccRe[i] = refRe[i] * curRe[i] + refIm[i] * curIm[i];
      ccIm[i] = refIm[i] * curRe[i] - refRe[i] * curIm[i];
    }
    fft2d(ccRe, ccIm, nx, ny, true);

    let bestVal = -Infinity;
    let bestDx = 0;
    let bestDy = 0;
    const limY = Math.min(maxShift, Math.floor(ny / 2));
    const limX = Math.min(maxShift, Math.floor(nx / 2));
    for (let dy = -limY; dy <= limY; dy++) {
      const py = dy < 0 ? ny + dy : dy;
      const rowOff = py * nx;
      for (let dx = -limX; dx <= limX; dx++) {
        const px = dx < 0 ? nx + dx : dx;
        const v = ccRe[rowOff + px];
        if (v > bestVal) {
          bestVal = v;
          bestDx = dx;
          bestDy = dy;
        }
      }
    }
    shifts.push({ dx: bestDx, dy: bestDy });
  }
  return shifts;
}

/**
 * Apply integer translation shifts (nearest-edge clamping) to a stack into a Float64Array.
 */
export function applyRigidShifts(frames, width, height, shifts) {
  const plane = width * height;
  const nFrames = shifts.length;
  const out = new Float64Array(nFrames * plane);
  for (let t = 0; t < nFrames; t++) {
    const { dx, dy } = shifts[t];
    const srcOff = t * plane;
    const dstOff = t * plane;
    for (let y = 0; y < height; y++) {
      const sy = Math.min(height - 1, Math.max(0, y - dy));
      const sRow = srcOff + sy * width;
      const dRow = dstOff + y * width;
      for (let x = 0; x < width; x++) {
        const sx = Math.min(width - 1, Math.max(0, x - dx));
        out[dRow + x] = frames[sRow + sx];
      }
    }
  }
  return out;
}

/**
 * Windowed step-drop bleach-frame detector with step-SNR quality assessment.
 * Uses a combined immediate single-step drop and local pre/post-window drop so noisy
 * pre-bleach baselines (e.g. single-molecule/BRCA2 traces) are less likely to false-trigger,
 * while flat immobile traces (Histone-Halo) never drift into late post-bleach noise.
 *
 * @param {Float64Array | number[]} trace
 * @param {object} [options]
 * @param {number | "auto" | null} [options.bleachFrame]
 * @param {number} [options.minPostFrames=6]
 */
export function detectBleachFrame(trace, options = {}) {
  const n = trace.length;
  const minPost = options.minPostFrames ?? 6;
  if (n < minPost + 1) {
    throw new Error(`FRAP trace has ${n} frames; at least ${minPost + 1} frames (1 pre-bleach + ${minPost} post-bleach) are required.`);
  }

  const maxIdx = n - minPost;
  if (options.bleachFrame != null && options.bleachFrame !== "" && options.bleachFrame !== "auto") {
    const idx = Number(options.bleachFrame);
    if (!Number.isInteger(idx) || idx < 1 || idx > maxIdx) {
      throw new Error(`Bleach frame index must be an integer between 1 and ${maxIdx} (got ${options.bleachFrame}).`);
    }
    return evaluateBleachStep(trace, idx, false);
  }

  // Search the first half of the trace (clamped to [1, maxIdx]) for the strongest downward step.
  const searchEnd = Math.min(maxIdx, Math.max(2, Math.floor(n * 0.5)));

  // Compute immediate single-step drop and short-window (up to 3-point) step drop
  let bestIdx = 1;
  let bestScore = -Infinity;
  for (let k = 1; k <= searchEnd; k++) {
    const wPre = Math.min(3, k);
    let preSum = 0;
    for (let i = k - wPre; i < k; i++) preSum += trace[i];
    const preLocal = preSum / wPre;

    const stepImmediate = trace[k - 1] - trace[k];
    const stepWindow = preLocal - trace[k];
    // Combine immediate drop (dominant for clean instantaneous bleach) with pre-window drop
    // (suppresses single-point positive pre-bleach spikes).
    const score = 0.5 * stepImmediate + 0.5 * stepWindow;
    if (score > bestScore) {
      bestScore = score;
      bestIdx = k;
    }
  }

  return evaluateBleachStep(trace, bestIdx, true);
}

function evaluateBleachStep(trace, idx, autoDetected) {
  let preMean = 0;
  for (let i = 0; i < idx; i++) preMean += trace[i];
  preMean /= idx;

  let preSd = 0;
  if (idx >= 2) {
    let ss = 0;
    for (let i = 0; i < idx; i++) {
      const d = trace[i] - preMean;
      ss += d * d;
    }
    preSd = Math.sqrt(ss / (idx - 1));
  }

  const drop = preMean - trace[idx];
  const stepSnr = preSd > 1e-12 ? drop / preSd : drop > 0 ? Infinity : 0;
  const warnings = [];
  if (drop <= 0) {
    warnings.push(`Selected bleach frame ${idx} does not show an intensity drop relative to pre-bleach mean.`);
  } else if (Number.isFinite(stepSnr) && stepSnr < 3.0) {
    warnings.push(`Low bleach step SNR (${stepSnr.toFixed(1)}σ at frame ${idx}); verify bleach frame index manually.`);
  }

  // Flag potential saturated laser-bleach pulse frames immediately before idx
  for (let i = 0; i < idx; i++) {
    if (preMean > 0 && trace[i] > 1.35 * preMean) {
      warnings.push(`Frame ${i} has elevated intensity (>1.35× pre-bleach mean), which may indicate a saturated bleach-pulse frame.`);
      break;
    }
  }

  return {
    bleachFrame: idx,
    autoDetected,
    prebleachMean: preMean,
    prebleachSd: preSd,
    stepDrop: drop,
    stepSnr: Number.isFinite(stepSnr) ? stepSnr : null,
    warnings,
  };
}

function buildCircleMask(width, height, cx, cy, radiusPx) {
  const mask = new Uint8Array(width * height);
  const r2 = radiusPx * radiusPx;
  let count = 0;
  for (let y = 0; y < height; y++) {
    const dy = y - cy;
    const row = y * width;
    for (let x = 0; x < width; x++) {
      const dx = x - cx;
      if (dx * dx + dy * dy <= r2) {
        mask[row + x] = 1;
        count++;
      }
    }
  }
  const clipped = cx - radiusPx < 0 || cy - radiusPx < 0 || cx + radiusPx > width - 1 || cy + radiusPx > height - 1;
  return { mask, count, clipped };
}

function maskGeometryStats(mask, width, height) {
  let count = 0;
  let sumX = 0;
  let sumY = 0;
  let minX = width;
  let maxX = -1;
  let minY = height;
  let maxY = -1;
  let touchesEdge = false;

  for (let y = 0; y < height; y++) {
    const row = y * width;
    for (let x = 0; x < width; x++) {
      if (!mask[row + x]) continue;
      count++;
      sumX += x;
      sumY += y;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
      if (x === 0 || y === 0 || x === width - 1 || y === height - 1) touchesEdge = true;
    }
  }
  if (count === 0) {
    return { count: 0, cx: 0, cy: 0, equivRadiusPx: 0, circularity: 0, aspectRatio: Infinity, touchesEdge: false };
  }
  const cx = sumX / count;
  const cy = sumY / count;
  const equivRadiusPx = Math.sqrt(count / Math.PI);
  // True disk overlap & max-radius ratio reject axis-aligned squares (an 11x11 square has
  // diskOverlap ~ 0.909 and maxRadiusRatio ~ 1.139, whereas a discrete circle has >= 0.96 and <= 1.07).
  let insideDisk = 0;
  let maxDist = 0;
  for (let y = minY; y <= maxY; y++) {
    const dy = y - cy;
    const row = y * width;
    for (let x = minX; x <= maxX; x++) {
      if (!mask[row + x]) continue;
      const d = Math.hypot(x - cx, dy);
      if (d <= equivRadiusPx + 0.5) insideDisk++;
      if (d > maxDist) maxDist = d;
    }
  }
  const diskOverlap = insideDisk / count;
  const maxRadiusRatio = equivRadiusPx > 0 ? maxDist / equivRadiusPx : Infinity;
  const spanX = maxX - minX + 1;
  const spanY = maxY - minY + 1;
  const aspectRatio = Math.max(spanX, spanY) / Math.max(1, Math.min(spanX, spanY));
  return { count, cx, cy, equivRadiusPx, diskOverlap, maxRadiusRatio, aspectRatio, touchesEdge };
}

function autoDetectBleachSpot(preMean, bleachImg, width, height) {
  const plane = width * height;
  const diff = new Float64Array(plane);
  for (let i = 0; i < plane; i++) {
    diff[i] = preMean[i] - bleachImg[i];
  }
  const smooth = gaussianBlur2D(diff, width, height, 2.0);
  let peakVal = -Infinity;
  let peakIdx = 0;
  for (let i = 0; i < plane; i++) {
    if (smooth[i] > peakVal) {
      peakVal = smooth[i];
      peakIdx = i;
    }
  }
  if (!(peakVal > 0)) {
    throw new Error("Automatic bleach-spot detection could not find a positive intensity drop at the bleach frame.");
  }

  const thr = 0.5 * peakVal;
  const visited = new Uint8Array(plane);
  const comp = [];
  const queue = [peakIdx];
  visited[peakIdx] = 1;
  while (queue.length > 0) {
    const idx = queue.pop();
    comp.push(idx);
    const y = Math.floor(idx / width);
    const x = idx - y * width;
    if (x > 0 && !visited[idx - 1] && smooth[idx - 1] >= thr) {
      visited[idx - 1] = 1;
      queue.push(idx - 1);
    }
    if (x + 1 < width && !visited[idx + 1] && smooth[idx + 1] >= thr) {
      visited[idx + 1] = 1;
      queue.push(idx + 1);
    }
    if (y > 0 && !visited[idx - width] && smooth[idx - width] >= thr) {
      visited[idx - width] = 1;
      queue.push(idx - width);
    }
    if (y + 1 < height && !visited[idx + width] && smooth[idx + width] >= thr) {
      visited[idx + width] = 1;
      queue.push(idx + width);
    }
  }

  let wSum = 0;
  let xSum = 0;
  let ySum = 0;
  for (const idx of comp) {
    const w = Math.max(smooth[idx], 0);
    const y = Math.floor(idx / width);
    const x = idx - y * width;
    wSum += w;
    xSum += x * w;
    ySum += y * w;
  }
  const cx = xSum / Math.max(wSum, 1e-12);
  const cy = ySum / Math.max(wSum, 1e-12);
  const rawRadius = Math.sqrt(comp.length / Math.PI);
  const radiusPx = Math.min(Math.min(width, height) * 0.25, Math.max(2.0, rawRadius));
  return { cx, cy, radiusPx, peakDrop: peakVal };
}

function meanOverMask(stack, frameIndex, width, height, mask, maskCount) {
  const off = frameIndex * width * height;
  let sum = 0;
  for (let i = 0; i < width * height; i++) {
    if (mask[i]) sum += stack[off + i];
  }
  return sum / maskCount;
}

/**
 * Extract Bleach, Reference, and Background intensity time-series from a 2D+T fluorescence stack.
 *
 * @param {object} stack
 * @param {Float64Array | Float32Array | Uint8Array | Uint16Array} stack.data Row-major T*H*W frames
 * @param {number} stack.width
 * @param {number} stack.height
 * @param {number} stack.frames
 * @param {Float64Array | number[]} stack.timeSec
 * @param {number | null} [stack.pixelSizeUm]
 * @param {object} [options]
 */
export function extractMovieTraces(stack, options = {}) {
  const { width, height, frames: nFrames } = stack;
  const plane = width * height;
  if (nFrames < 7) {
    throw new Error(`FRAP movie has ${nFrames} frames; at least 7 frames are required.`);
  }
  if (width < 8 || height < 8) {
    throw new Error(`FRAP movie frame dimensions (${width}×${height}) are too small.`);
  }

  const warnings = [];
  const roiMode = options.roiMode ?? "auto";
  const referenceMode = options.referenceMode ?? "whole_cell";
  const backgroundMode = options.backgroundMode ?? "auto";
  const driftCorrection = options.driftCorrection ?? "none";

  if (!["auto", "circle", "mask"].includes(roiMode)) {
    throw new Error(`Unknown roiMode "${roiMode}"; expected "auto", "circle", or "mask".`);
  }
  if (!["whole_cell", "whole_fov", "circle", "none"].includes(referenceMode)) {
    throw new Error(`Unknown referenceMode "${referenceMode}"; expected "whole_cell", "whole_fov", "circle", or "none".`);
  }
  if (!["auto", "circle", "constant", "none"].includes(backgroundMode)) {
    throw new Error(`Unknown backgroundMode "${backgroundMode}"; expected "auto", "circle", "constant", or "none".`);
  }
  if (!["none", "rigid"].includes(driftCorrection)) {
    throw new Error(`Unknown driftCorrection "${driftCorrection}"; expected "none" or "rigid".`);
  }

  // Detect bitmask (values >= 4 present: bit0=Bleach, bit1=Ref, bit2=Bg) vs exclusive (1=Bleach, 2=Ref, 3=Bg)
  const maskLabels = options.labelMask ?? null;
  let maskIsBitmask = false;
  if (maskLabels) {
    for (let i = 0; i < maskLabels.length; i++) {
      if (maskLabels[i] >= 4) {
        maskIsBitmask = true;
        break;
      }
    }
  }

  // Initial whole-frame mean to locate bleach frame if not explicit and roiMode is auto
  const frameMeans = new Float64Array(nFrames);
  for (let t = 0; t < nFrames; t++) {
    const off = t * plane;
    let sum = 0;
    for (let i = 0; i < plane; i++) sum += stack.data[off + i];
    frameMeans[t] = sum / plane;
  }

  // First pass bleach-frame estimate (will be refined on extracted bleach ROI if circle/mask)
  let initBleachInfo = detectBleachFrame(frameMeans, { bleachFrame: options.bleachFrame });
  let workData = stack.data;
  let driftShifts = null;
  let maxDriftPx = 0;

  if (driftCorrection === "rigid") {
    // Build pre-bleach reference image from frames 0 .. initBleachInfo.bleachFrame - 1
    const refImg = new Float64Array(plane);
    for (let t = 0; t < initBleachInfo.bleachFrame; t++) {
      const off = t * plane;
      for (let i = 0; i < plane; i++) refImg[i] += stack.data[off + i];
    }
    for (let i = 0; i < plane; i++) refImg[i] /= initBleachInfo.bleachFrame;
    driftShifts = estimateRigidDrift(stack.data, width, height, refImg, options.maxShiftPx ?? 20);
    for (const s of driftShifts) {
      const mag = Math.hypot(s.dx, s.dy);
      if (mag > maxDriftPx) maxDriftPx = mag;
    }
    workData = applyRigidShifts(stack.data, width, height, driftShifts);
  }

  // Build bleach ROI mask
  let bleachMask;
  let bleachCount;
  let bleachCenter;
  let bleachRadiusPx;
  let bleachClipped = false;
  let geometryValidForSoumpasis = false;
  let geometryReason = null;

  if (roiMode === "mask") {
    const labels = maskLabels;
    if (!labels || labels.length !== plane) {
      throw new Error(`ROI label mask dimensions must match the movie frame (${width}×${height}).`);
    }
    bleachMask = new Uint8Array(plane);
    for (let i = 0; i < plane; i++) {
      const v = labels[i];
      if (maskIsBitmask ? (v & 1) === 1 : v === 1) {
        bleachMask[i] = 1;
      }
    }
    const stats = maskGeometryStats(bleachMask, width, height);
    if (stats.count < 4) {
      throw new Error("ROI mask label 1 (Bleach) must contain at least 4 pixels.");
    }
    bleachCount = stats.count;
    bleachCenter = { x: stats.cx, y: stats.cy };
    bleachRadiusPx = stats.equivRadiusPx;
    bleachClipped = stats.touchesEdge;
    if (stats.touchesEdge) {
      geometryValidForSoumpasis = false;
      geometryReason = "Bleach ROI mask touches the image border; Soumpasis infinite-plane diffusion D is suppressed.";
      warnings.push(geometryReason);
    } else if (stats.diskOverlap < 0.93 || stats.maxRadiusRatio > 1.1 || stats.aspectRatio > 1.25) {
      geometryValidForSoumpasis = false;
      geometryReason = `Bleach ROI mask is non-circular (disk overlap ${stats.diskOverlap.toFixed(2)}, max radius ratio ${stats.maxRadiusRatio.toFixed(2)}, aspect ratio ${stats.aspectRatio.toFixed(2)}); Soumpasis circular-disk D is suppressed.`;
      warnings.push(geometryReason);
    } else {
      geometryValidForSoumpasis = true;
    }
  } else if (roiMode === "circle") {
    const cx = Number(options.bleachX);
    const cy = Number(options.bleachY);
    const r = Number(options.bleachRadiusPx);
    if (!Number.isFinite(cx) || !Number.isFinite(cy) || !(r >= 1.5)) {
      throw new Error("Circle ROI mode requires finite bleachX, bleachY, and bleachRadiusPx ≥ 1.5 px.");
    }
    const built = buildCircleMask(width, height, cx, cy, r);
    if (built.count < 4) {
      throw new Error("Bleach circle ROI falls outside the image or covers fewer than 4 pixels.");
    }
    bleachMask = built.mask;
    bleachCount = built.count;
    bleachCenter = { x: cx, y: cy };
    bleachRadiusPx = r;
    bleachClipped = built.clipped;
    if (built.clipped) {
      geometryValidForSoumpasis = false;
      geometryReason = "Bleach circle ROI is clipped by the image border; Soumpasis D is suppressed.";
      warnings.push(geometryReason);
    } else {
      geometryValidForSoumpasis = true;
    }
  } else {
    // roiMode === "auto"
    const preMean = new Float64Array(plane);
    for (let t = 0; t < initBleachInfo.bleachFrame; t++) {
      const off = t * plane;
      for (let i = 0; i < plane; i++) preMean[i] += workData[off + i];
    }
    for (let i = 0; i < plane; i++) preMean[i] /= initBleachInfo.bleachFrame;

    const bleachImg = new Float64Array(plane);
    const bOff = initBleachInfo.bleachFrame * plane;
    for (let i = 0; i < plane; i++) bleachImg[i] = workData[bOff + i];

    const auto = autoDetectBleachSpot(preMean, bleachImg, width, height);
    const built = buildCircleMask(width, height, auto.cx, auto.cy, auto.radiusPx);
    bleachMask = built.mask;
    bleachCount = built.count;
    bleachCenter = { x: auto.cx, y: auto.cy };
    bleachRadiusPx = auto.radiusPx;
    bleachClipped = built.clipped;
    // Per reviewer guidance: auto-estimated post-bleach radius can be broadened by diffusion during
    // the bleach pulse; suppress physical D unless the user confirms explicit circle geometry.
    geometryValidForSoumpasis = false;
    geometryReason =
      "Bleach radius was auto-estimated from post-bleach intensity drop (which may overestimate nominal laser radius); switch to Circle mode with known bleach radius to report Soumpasis D.";
    warnings.push(geometryReason);
  }

  // Extract bleach intensity series & finalize bleach frame
  const bleachTrace = new Float64Array(nFrames);
  for (let t = 0; t < nFrames; t++) {
    bleachTrace[t] = meanOverMask(workData, t, width, height, bleachMask, bleachCount);
  }
  const bleachInfo = detectBleachFrame(bleachTrace, { bleachFrame: options.bleachFrame });
  warnings.push(...bleachInfo.warnings);

  // Pre-bleach mean image using finalized bleach frame
  const preMeanFinal = new Float64Array(plane);
  for (let t = 0; t < bleachInfo.bleachFrame; t++) {
    const off = t * plane;
    for (let i = 0; i < plane; i++) preMeanFinal[i] += workData[off + i];
  }
  for (let i = 0; i < plane; i++) preMeanFinal[i] /= bleachInfo.bleachFrame;

  const otsuThr = computeOtsu256(preMeanFinal);
  const cellMask = new Uint8Array(plane);
  let cellCount = 0;
  for (let i = 0; i < plane; i++) {
    if (preMeanFinal[i] > otsuThr) {
      cellMask[i] = 1;
      cellCount++;
    }
  }

  // Build Reference ROI mask
  let refMask = null;
  let refCount = 0;
  let effectiveReferenceMode = referenceMode;
  let referenceIsConservedWholeCell = false;

  if (roiMode === "mask" && maskLabels && referenceMode !== "none") {
    const labels = maskLabels;
    const m = new Uint8Array(plane);
    let cnt = 0;
    for (let i = 0; i < plane; i++) {
      const v = labels[i];
      if (maskIsBitmask ? (v & 2) === 2 : v === 2) {
        m[i] = 1;
        cnt++;
      }
    }
    if (cnt >= 4) {
      refMask = m;
      refCount = cnt;
      effectiveReferenceMode = "mask";
    }
  }

  if (!refMask && referenceMode === "whole_cell") {
    if (cellCount >= 16 && cellCount <= 0.92 * plane) {
      refMask = cellMask;
      refCount = cellCount;
      referenceIsConservedWholeCell = true;
    } else {
      effectiveReferenceMode = "whole_fov";
      warnings.push("Whole-cell Otsu segmentation covered >92% (or <16 px) of the field; fell back to whole-FOV reference.");
    }
  }
  if (!refMask && effectiveReferenceMode === "whole_fov") {
    refMask = new Uint8Array(plane);
    refMask.fill(1);
    refCount = plane;
    referenceIsConservedWholeCell = true;
  } else if (!refMask && referenceMode === "circle") {
    const rx = Number(options.refX);
    const ry = Number(options.refY);
    const rr = Number(options.refRadiusPx);
    if (!Number.isFinite(rx) || !Number.isFinite(ry) || !(rr >= 1.5)) {
      throw new Error("Circular reference ROI requires finite refX, refY, and refRadiusPx ≥ 1.5 px.");
    }
    const built = buildCircleMask(width, height, rx, ry, rr);
    if (built.count < 4) throw new Error("Reference circle ROI covers fewer than 4 pixels.");
    refMask = built.mask;
    refCount = built.count;
  }

  let referenceTrace = null;
  if (refMask && refCount > 0 && referenceMode !== "none") {
    referenceTrace = new Float64Array(nFrames);
    for (let t = 0; t < nFrames; t++) {
      referenceTrace[t] = meanOverMask(workData, t, width, height, refMask, refCount);
    }
  }

  // Build Background ROI mask or constant
  let bgMask = null;
  let bgCount = 0;
  let backgroundTrace = null;
  let effectiveBackgroundMode = backgroundMode;

  if (roiMode === "mask" && maskLabels && backgroundMode !== "none" && backgroundMode !== "constant") {
    const labels = maskLabels;
    const m = new Uint8Array(plane);
    let cnt = 0;
    for (let i = 0; i < plane; i++) {
      const v = labels[i];
      if (maskIsBitmask ? (v & 4) === 4 : v === 3) {
        m[i] = 1;
        cnt++;
      }
    }
    if (cnt >= 4) {
      bgMask = m;
      bgCount = cnt;
      effectiveBackgroundMode = "mask";
    }
  }

  if (!bgMask && backgroundMode === "auto") {
    const inv = new Uint8Array(plane);
    for (let i = 0; i < plane; i++) inv[i] = cellMask[i] ? 0 : 1;
    const eroded = erode3x3(inv, width, height, 4);
    let cnt = 0;
    for (let i = 0; i < plane; i++) if (eroded[i]) cnt++;
    if (cnt >= 16) {
      bgMask = eroded;
      bgCount = cnt;
    } else {
      // Fallback: bottom 5% pre-bleach pixels
      const sorted = Float64Array.from(preMeanFinal).sort();
      const q5 = sorted[Math.max(0, Math.floor(0.05 * plane))];
      const m = new Uint8Array(plane);
      let c2 = 0;
      for (let i = 0; i < plane; i++) {
        if (preMeanFinal[i] <= q5) {
          m[i] = 1;
          c2++;
        }
      }
      bgMask = m;
      bgCount = c2;
      warnings.push("No dark border region remained after erosion; used bottom 5% pre-bleach pixels as background.");
    }
  } else if (!bgMask && backgroundMode === "circle") {
    const bx = Number(options.bgX);
    const by = Number(options.bgY);
    const br = Number(options.bgRadiusPx);
    if (!Number.isFinite(bx) || !Number.isFinite(by) || !(br >= 1.5)) {
      throw new Error("Circular background ROI requires finite bgX, bgY, and bgRadiusPx ≥ 1.5 px.");
    }
    const built = buildCircleMask(width, height, bx, by, br);
    if (built.count < 4) throw new Error("Background circle ROI covers fewer than 4 pixels.");
    bgMask = built.mask;
    bgCount = built.count;
  } else if (backgroundMode === "constant") {
    const val = Number(options.backgroundConstant ?? 0);
    if (!Number.isFinite(val) || val < 0) {
      throw new Error("Constant background offset must be a finite number ≥ 0.");
    }
    backgroundTrace = new Float64Array(nFrames);
    backgroundTrace.fill(val);
  }

  if (bgMask && bgCount > 0) {
    backgroundTrace = new Float64Array(nFrames);
    for (let t = 0; t < nFrames; t++) {
      backgroundTrace[t] = meanOverMask(workData, t, width, height, bgMask, bgCount);
    }
  }

  // Build lossless overlapping uint8 bitmask: bit 0 (1)=Bleach, bit 1 (2)=Reference, bit 2 (4)=Background
  const bitmask = new Uint8Array(plane);
  for (let i = 0; i < plane; i++) {
    let code = 0;
    if (bleachMask[i]) code |= 1;
    if (refMask?.[i]) code |= 2;
    if (bgMask?.[i]) code |= 4;
    bitmask[i] = code;
  }

  const pixelSizeUm = Number.isFinite(stack.pixelSizeUm) && stack.pixelSizeUm > 0 ? stack.pixelSizeUm : null;
  const bleachRadiusUm = pixelSizeUm != null ? bleachRadiusPx * pixelSizeUm : null;
  if (pixelSizeUm == null) {
    geometryValidForSoumpasis = false;
    geometryReason = "Physical pixel size (µm/px) is missing; Soumpasis diffusion coefficient D is suppressed.";
    warnings.push(geometryReason);
  } else if (stack.pixelAnisotropic) {
    geometryValidForSoumpasis = false;
    geometryReason = "Anisotropic pixel spacing makes a pixel-space circle elliptical in physical units; Soumpasis circular-disk D is suppressed.";
    warnings.push(geometryReason);
  }

  return {
    timeSec: Float64Array.from(stack.timeSec),
    bleach: bleachTrace,
    reference: referenceTrace,
    background: backgroundTrace,
    bleachFrame: bleachInfo.bleachFrame,
    bleachStep: bleachInfo,
    bitmask,
    width,
    height,
    roiSummary: {
      roiMode,
      referenceMode: effectiveReferenceMode,
      referenceIsConservedWholeCell,
      backgroundMode: effectiveBackgroundMode,
      otsuThreshold: otsuThr,
      bleachCenterPx: bleachCenter,
      bleachRadiusPx,
      bleachRadiusUm,
      bleachPixels: bleachCount,
      referencePixels: refCount,
      backgroundPixels: bgCount,
      bleachClipped,
      geometryValidForSoumpasis,
      geometryReason,
      driftCorrection,
      maxDriftPx,
      driftShifts,
    },
    warnings,
  };
}
