// Binary morphology and 4-connected component utilities matching scikit-image 0.18.3
// defaults used in HistoQC (`connectivity=1`, `disk(radius)`, `remove_small_objects`,
// `remove_small_holes`, `binary_opening`).

/**
 * Euclidean disk structuring element matching `skimage.morphology.disk(radius)`.
 * Returns array of `[dx, dy]` offsets where `dx*dx + dy*dy <= radius*radius`.
 * @param {number} radius non-negative integer
 * @returns {Array<[number, number]>}
 */
export function diskOffsets(radius) {
  const r = Math.max(0, Math.floor(radius));
  const r2 = r * r;
  const offsets = [];
  for (let dy = -r; dy <= r; dy++) {
    for (let dx = -r; dx <= r; dx++) {
      if (dx * dx + dy * dy <= r2) {
        offsets.push([dx, dy]);
      }
    }
  }
  return offsets;
}

/**
 * 4-connected component labeling matching `scipy.ndimage.label` / `skimage.morphology.label`
 * with `connectivity=1`. Uses iterative BFS with typed-array queue (no recursion overflow).
 * @param {Uint8Array} mask binary 0/1 mask
 * @param {number} width
 * @param {number} height
 * @returns {{ labels: Int32Array, sizes: Int32Array, numComponents: number }}
 */
export function labelComponents4(mask, width, height) {
  const count = width * height;
  const labels = new Int32Array(count);
  const queue = new Int32Array(count);
  const sizeList = [0]; // index 0 = background
  let currentLabel = 0;

  for (let start = 0; start < count; start++) {
    if (!mask[start] || labels[start] !== 0) continue;
    currentLabel++;
    labels[start] = currentLabel;
    let head = 0;
    let tail = 0;
    queue[tail++] = start;

    while (head < tail) {
      const idx = queue[head++];
      const x = idx % width;
      const y = (idx - x) / width;

      if (x > 0) {
        const n = idx - 1;
        if (mask[n] && labels[n] === 0) {
          labels[n] = currentLabel;
          queue[tail++] = n;
        }
      }
      if (x + 1 < width) {
        const n = idx + 1;
        if (mask[n] && labels[n] === 0) {
          labels[n] = currentLabel;
          queue[tail++] = n;
        }
      }
      if (y > 0) {
        const n = idx - width;
        if (mask[n] && labels[n] === 0) {
          labels[n] = currentLabel;
          queue[tail++] = n;
        }
      }
      if (y + 1 < height) {
        const n = idx + width;
        if (mask[n] && labels[n] === 0) {
          labels[n] = currentLabel;
          queue[tail++] = n;
        }
      }
    }
    sizeList.push(tail);
  }

  return {
    labels,
    sizes: Int32Array.from(sizeList),
    numComponents: currentLabel,
  };
}

/**
 * Connected-component area statistics matching `BaseImage.getMaskRegionsStats`
 * (note: `skimage.morphology.label` defaults to full 8-connectivity in `regionprops`,
 * while `remove_small_objects` uses 4-connectivity; we use 8-connectivity here when
 * requested to match `getMaskRegionsStats` exactly).
 */
export function labelComponents8(mask, width, height) {
  const count = width * height;
  const labels = new Int32Array(count);
  const queue = new Int32Array(count);
  const sizeList = [0];
  let currentLabel = 0;

  for (let start = 0; start < count; start++) {
    if (!mask[start] || labels[start] !== 0) continue;
    currentLabel++;
    labels[start] = currentLabel;
    let head = 0;
    let tail = 0;
    queue[tail++] = start;

    while (head < tail) {
      const idx = queue[head++];
      const x = idx % width;
      const y = (idx - x) / width;
      const yMin = y > 0 ? y - 1 : 0;
      const yMax = y + 1 < height ? y + 1 : height - 1;
      const xMin = x > 0 ? x - 1 : 0;
      const xMax = x + 1 < width ? x + 1 : width - 1;

      for (let ny = yMin; ny <= yMax; ny++) {
        const row = ny * width;
        for (let nx = xMin; nx <= xMax; nx++) {
          const n = row + nx;
          if (mask[n] && labels[n] === 0) {
            labels[n] = currentLabel;
            queue[tail++] = n;
          }
        }
      }
    }
    sizeList.push(tail);
  }

  return {
    labels,
    sizes: Int32Array.from(sizeList),
    numComponents: currentLabel,
  };
}

/**
 * Region area summary matching `BaseImage.getMaskRegionsStats`.
 * @param {Uint8Array} mask
 * @param {number} width
 * @param {number} height
 */
export function getMaskRegionsStats(mask, width, height) {
  const { sizes, numComponents } = labelComponents8(mask, width, height);
  if (numComponents === 0) {
    return { num: 0, areaMin: 0, areaMax: 0, areaMean: 0 };
  }
  let min = Infinity;
  let max = 0;
  let sum = 0;
  for (let i = 1; i <= numComponents; i++) {
    const a = sizes[i];
    if (a < min) min = a;
    if (a > max) max = a;
    sum += a;
  }
  return {
    num: numComponents,
    areaMin: min,
    areaMax: max,
    areaMean: sum / numComponents,
  };
}

/**
 * Remove 4-connected foreground components strictly smaller than `minSize`,
 * matching `skimage.morphology.remove_small_objects(mask, min_size=minSize, connectivity=1)`.
 */
export function removeSmallObjects(mask, width, height, minSize) {
  const out = new Uint8Array(mask.length);
  if (minSize <= 1) {
    out.set(mask);
    return out;
  }
  const { labels, sizes } = labelComponents4(mask, width, height);
  for (let i = 0; i < mask.length; i++) {
    const id = labels[i];
    if (id !== 0 && sizes[id] >= minSize) {
      out[i] = 1;
    }
  }
  return out;
}

/**
 * Remove 4-connected foreground components strictly larger than `maxSize`,
 * matching `MorphologyModule.remove_large_objects(mask, max_size)`.
 */
export function removeLargeObjects(mask, width, height, maxSize) {
  const out = new Uint8Array(mask.length);
  const { labels, sizes } = labelComponents4(mask, width, height);
  for (let i = 0; i < mask.length; i++) {
    const id = labels[i];
    if (id !== 0 && sizes[id] <= maxSize) {
      out[i] = 1;
    }
  }
  return out;
}

/**
 * Fill 4-connected background holes strictly smaller than `areaThreshold`,
 * matching `skimage.morphology.remove_small_holes(mask, area_threshold=areaThreshold, connectivity=1)`.
 */
export function fillSmallHoles(mask, width, height, areaThreshold) {
  const count = mask.length;
  const inv = new Uint8Array(count);
  for (let i = 0; i < count; i++) {
    inv[i] = mask[i] ? 0 : 1;
  }
  const cleanedInv = removeSmallObjects(inv, width, height, areaThreshold);
  const out = new Uint8Array(count);
  for (let i = 0; i < count; i++) {
    out[i] = cleanedInv[i] ? 0 : 1;
  }
  return out;
}

/**
 * Binary erosion with a disk structuring element, matching `skimage.morphology.binary_erosion`
 * (border pixels outside the image are treated as 1 / nearest-like true so full foreground
 * masks do not erode from the image frame).
 */
export function binaryErosionDisk(mask, width, height, radius) {
  if (radius <= 0) return Uint8Array.from(mask);
  const offsets = diskOffsets(radius);
  const out = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) {
    const row = y * width;
    for (let x = 0; x < width; x++) {
      if (!mask[row + x]) continue;
      let keep = 1;
      for (let k = 0; k < offsets.length; k++) {
        const nx = x + offsets[k][0];
        const ny = y + offsets[k][1];
        if (nx >= 0 && nx < width && ny >= 0 && ny < height) {
          if (!mask[ny * width + nx]) {
            keep = 0;
            break;
          }
        }
      }
      out[row + x] = keep;
    }
  }
  return out;
}

/**
 * Binary dilation with a disk structuring element, matching `skimage.morphology.binary_dilation`
 * (border pixels outside the image are treated as 0).
 */
export function binaryDilationDisk(mask, width, height, radius) {
  if (radius <= 0) return Uint8Array.from(mask);
  const offsets = diskOffsets(radius);
  const out = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) {
    const row = y * width;
    for (let x = 0; x < width; x++) {
      if (mask[row + x]) {
        out[row + x] = 1;
        continue;
      }
      let hit = 0;
      for (let k = 0; k < offsets.length; k++) {
        const nx = x + offsets[k][0];
        const ny = y + offsets[k][1];
        if (nx >= 0 && nx < width && ny >= 0 && ny < height && mask[ny * width + nx]) {
          hit = 1;
          break;
        }
      }
      out[row + x] = hit;
    }
  }
  return out;
}

/**
 * Binary opening with a disk structuring element: erosion followed by dilation,
 * matching `skimage.morphology.binary_opening(mask, disk(radius))`.
 */
export function binaryOpeningDisk(mask, width, height, radius) {
  if (radius <= 0) return Uint8Array.from(mask);
  const eroded = binaryErosionDisk(mask, width, height, radius);
  return binaryDilationDisk(eroded, width, height, radius);
}

/**
 * Fast separable O(N) binary dilation with a square `ksize x ksize` structuring element
 * matching `skimage.morphology.dilation(mask, np.ones((ksize, ksize)))`
 * (even sizes centered with origin `(ksize - 1) >> 1` matching skimage).
 */
export function binaryDilationSquare(mask, width, height, ksize) {
  const k = Math.max(1, Math.floor(ksize));
  if (k <= 1) return Uint8Array.from(mask);
  const before = Math.floor((k - 1) / 2);
  const after = k - 1 - before;

  // Horizontal pass using prefix sums
  const horiz = new Uint8Array(width * height);
  const pref = new Int32Array(width + 1);
  for (let y = 0; y < height; y++) {
    const row = y * width;
    pref[0] = 0;
    for (let x = 0; x < width; x++) {
      pref[x + 1] = pref[x] + (mask[row + x] ? 1 : 0);
    }
    for (let x = 0; x < width; x++) {
      const x0 = Math.max(0, x - before);
      const x1 = Math.min(width - 1, x + after);
      if (pref[x1 + 1] - pref[x0] > 0) horiz[row + x] = 1;
    }
  }

  // Vertical pass using prefix sums
  const out = new Uint8Array(width * height);
  const vpref = new Int32Array(height + 1);
  for (let x = 0; x < width; x++) {
    vpref[0] = 0;
    for (let y = 0; y < height; y++) {
      vpref[y + 1] = vpref[y] + horiz[y * width + x];
    }
    for (let y = 0; y < height; y++) {
      const y0 = Math.max(0, y - before);
      const y1 = Math.min(height - 1, y + after);
      if (vpref[y1 + 1] - vpref[y0] > 0) out[y * width + x] = 1;
    }
  }
  return out;
}

/** Count nonzero pixels in a binary mask. */
export function countMask(mask) {
  let n = 0;
  for (let i = 0; i < mask.length; i++) {
    if (mask[i]) n++;
  }
  return n;
}
