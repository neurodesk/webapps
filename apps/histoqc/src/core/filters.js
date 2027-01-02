// Spatial filters matching scikit-image 0.18.3 / SciPy 1.8.0 definitions:
// Otsu thresholding, 3x3 Laplace, separable Gaussian blur, Sobel edge magnitude,
// and exact zero-padded box average matching scipy.signal.convolve2d(..., mode="same").

/**
 * Reflect boundary indexing matching `scipy.ndimage` `mode='reflect'`
 * (d c b a | a b c d | d c b a).
 */
function reflectIndex(i, size) {
  if (size <= 1) return 0;
  let idx = i;
  while (idx < 0 || idx >= size) {
    if (idx < 0) idx = -idx - 1;
    if (idx >= size) idx = 2 * size - idx - 1;
  }
  return idx;
}

/**
 * Nearest boundary indexing matching `scipy.ndimage` `mode='nearest'`
 * (a a a | a b c d | d d d), used by `skimage.filters.gaussian`.
 */
function nearestIndex(i, size) {
  if (i < 0) return 0;
  if (i >= size) return size - 1;
  return i;
}

/**
 * Global Otsu threshold matching `skimage.filters.threshold_otsu(image, nbins=256)`.
 * @param {Float64Array} gray values in [0, 1]
 * @param {number} [nbins=256]
 */
export function otsuThreshold(gray, nbins = 256) {
  const n = gray.length;
  if (n === 0) return 0;
  let minVal = Infinity;
  let maxVal = -Infinity;
  for (let i = 0; i < n; i++) {
    const v = gray[i];
    if (v < minVal) minVal = v;
    if (v > maxVal) maxVal = v;
  }
  if (maxVal <= minVal) return minVal;

  const hist = new Float64Array(nbins);
  const scale = (nbins - 1e-12) / (maxVal - minVal);
  for (let i = 0; i < n; i++) {
    const b = Math.min(nbins - 1, Math.max(0, Math.floor((gray[i] - minVal) * scale)));
    hist[b]++;
  }

  const binWidth = (maxVal - minVal) / nbins;
  const centers = new Float64Array(nbins);
  for (let i = 0; i < nbins; i++) {
    centers[i] = minVal + (i + 0.5) * binWidth;
  }

  let totalWeight = 0;
  let totalMean = 0;
  for (let i = 0; i < nbins; i++) {
    totalWeight += hist[i];
    totalMean += hist[i] * centers[i];
  }

  let w1 = 0;
  let m1Sum = 0;
  let bestVar = -1;
  let bestIdx = 0;

  for (let i = 0; i < nbins - 1; i++) {
    w1 += hist[i];
    m1Sum += hist[i] * centers[i];
    const w2 = totalWeight - w1;
    if (w1 <= 0 || w2 <= 0) continue;
    const mean1 = m1Sum / w1;
    const mean2 = (totalMean - m1Sum) / w2;
    const diff = mean1 - mean2;
    const between = w1 * w2 * diff * diff;
    if (between > bestVar) {
      bestVar = between;
      bestIdx = i;
    }
  }
  return centers[bestIdx];
}

/**
 * 3x3 discrete Laplacian matching `skimage.filters.laplace(gray, ksize=3)`
 * with kernel `[[0, -1, 0], [-1, 4, -1], [0, -1, 0]]` and `mode='reflect'`.
 * @param {Float64Array} gray
 * @param {number} width
 * @param {number} height
 * @returns {Float64Array}
 */
export function laplace3x3(gray, width, height) {
  const out = new Float64Array(width * height);
  for (let y = 0; y < height; y++) {
    const ym = reflectIndex(y - 1, height) * width;
    const y0 = y * width;
    const yp = reflectIndex(y + 1, height) * width;
    for (let x = 0; x < width; x++) {
      const xm = reflectIndex(x - 1, width);
      const xp = reflectIndex(x + 1, width);
      out[y0 + x] =
        4 * gray[y0 + x] - gray[ym + x] - gray[yp + x] - gray[y0 + xm] - gray[y0 + xp];
    }
  }
  return out;
}

/**
 * Separable Gaussian filter matching `skimage.filters.gaussian(img, sigma, mode='nearest', truncate=4.0)`.
 * @param {Float64Array} src
 * @param {number} width
 * @param {number} height
 * @param {number} sigma
 * @param {number} [truncate=4.0]
 * @returns {Float64Array}
 */
export function gaussianFilter(src, width, height, sigma, truncate = 4.0) {
  if (!(sigma > 0)) return Float64Array.from(src);
  const radius = Math.max(1, Math.round(truncate * sigma));
  const ksize = 2 * radius + 1;
  const kernel = new Float64Array(ksize);
  const invTwoSigma2 = 1 / (2 * sigma * sigma);
  let sum = 0;
  for (let k = -radius; k <= radius; k++) {
    const w = Math.exp(-(k * k) * invTwoSigma2);
    kernel[k + radius] = w;
    sum += w;
  }
  for (let k = 0; k < ksize; k++) kernel[k] /= sum;

  const temp = new Float64Array(width * height);
  for (let y = 0; y < height; y++) {
    const row = y * width;
    for (let x = 0; x < width; x++) {
      let acc = 0;
      for (let k = -radius; k <= radius; k++) {
        const nx = nearestIndex(x + k, width);
        acc += src[row + nx] * kernel[k + radius];
      }
      temp[row + x] = acc;
    }
  }

  const out = new Float64Array(width * height);
  for (let y = 0; y < height; y++) {
    const row = y * width;
    for (let x = 0; x < width; x++) {
      let acc = 0;
      for (let k = -radius; k <= radius; k++) {
        const ny = nearestIndex(y + k, height);
        acc += temp[ny * width + x] * kernel[k + radius];
      }
      out[row + x] = acc;
    }
  }
  return out;
}

/**
 * Sobel edge magnitude squared `sobel(gray) ** 2` matching `skimage.filters.sobel(gray) ** 2`:
 * `smooth = [0.25, 0.5, 0.25]`, `edge = [1, 0, -1]`, `mode='reflect'`,
 * `sobel^2 = (gx^2 + gy^2) / 2`.
 * @param {Float64Array} gray
 * @param {number} width
 * @param {number} height
 * @returns {Float64Array}
 */
export function sobelSquared(gray, width, height) {
  const out = new Float64Array(width * height);
  for (let y = 0; y < height; y++) {
    const ym = reflectIndex(y - 1, height) * width;
    const y0 = y * width;
    const yp = reflectIndex(y + 1, height) * width;
    for (let x = 0; x < width; x++) {
      const xm = reflectIndex(x - 1, width);
      const xp = reflectIndex(x + 1, width);

      const a00 = gray[ym + xm];
      const a01 = gray[ym + x];
      const a02 = gray[ym + xp];
      const a10 = gray[y0 + xm];
      const a12 = gray[y0 + xp];
      const a20 = gray[yp + xm];
      const a21 = gray[yp + x];
      const a22 = gray[yp + xp];

      // Horizontal derivative (axis=1): smooth along y, [1, 0, -1] along x
      const gx = 0.25 * (a00 - a02) + 0.5 * (a10 - a12) + 0.25 * (a20 - a22);
      // Vertical derivative (axis=0): smooth along x, [1, 0, -1] along y
      const gy = 0.25 * (a00 - a20) + 0.5 * (a01 - a21) + 0.25 * (a02 - a22);
      out[y0 + x] = 0.5 * (gx * gx + gy * gy);
    }
  }
  return out;
}

/**
 * Exact O(N) zero-padded `ksize x ksize` box mean matching
 * `scipy.signal.convolve2d(gray, np.ones((k, k)) / (k * k), mode="same")`.
 * For even `k`, window covers `[x - floor((k-1)/2), x + ceil((k-1)/2)]`.
 * @param {Float64Array} gray
 * @param {number} width
 * @param {number} height
 * @param {number} ksize
 * @returns {Float64Array}
 */
export function boxMeanZeroPad(gray, width, height, ksize) {
  const k = Math.max(1, Math.floor(ksize));
  const before = Math.floor(k / 2);
  const after = k - 1 - before;
  const invArea = 1 / (k * k);

  // Integral image with (width + 1) x (height + 1)
  const stride = width + 1;
  const integ = new Float64Array((height + 1) * stride);
  for (let y = 0; y < height; y++) {
    let rowSum = 0;
    const srcRow = y * width;
    const dstRow = (y + 1) * stride;
    const prevRow = y * stride;
    for (let x = 0; x < width; x++) {
      rowSum += gray[srcRow + x];
      integ[dstRow + x + 1] = integ[prevRow + x + 1] + rowSum;
    }
  }

  const out = new Float64Array(width * height);
  for (let y = 0; y < height; y++) {
    const y0 = Math.max(0, y - before);
    const y1 = Math.min(height, y + after + 1);
    const row = y * width;
    const r0 = y0 * stride;
    const r1 = y1 * stride;
    for (let x = 0; x < width; x++) {
      const x0 = Math.max(0, x - before);
      const x1 = Math.min(width, x + after + 1);
      const sum = integ[r1 + x1] - integ[r0 + x1] - integ[r1 + x0] + integ[r0 + x0];
      out[row + x] = sum * invArea;
    }
  }
  return out;
}
