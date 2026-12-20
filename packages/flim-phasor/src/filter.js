/**
 * Exact NaN-aware nearest-edge 2D spatial median filter for phasor coordinates (g, s).
 *
 * Semantics:
 *   - Applied independently to g and s BEFORE intensity thresholding.
 *   - Intrinsically NaN pixels remain NaN (never filled from neighbors).
 *   - Boundary indices clamp to [0, H-1] x [0, W-1] (nearest-edge padding, matching phasorpy).
 *   - Even counts of finite neighbors return the exact average of the two middle sorted values.
 *   - Matches phasorpy.phasor.phasor_filter_median to 0.0 on all NaN-free windows while
 *     avoiding phasorpy 0.6's Cython quickselect discrepancy on windows bordering NaN pixels.
 */

function insertionSort(buf, count) {
  for (let i = 1; i < count; i++) {
    const key = buf[i];
    let j = i - 1;
    while (j >= 0 && buf[j] > key) {
      buf[j + 1] = buf[j];
      j--;
    }
    buf[j + 1] = key;
  }
}

function medianPass2D(src, height, width, radius, scratch) {
  const dst = new Float64Array(src.length);
  const maxY = height - 1;
  const maxX = width - 1;

  for (let y = 0; y < height; y++) {
    const rowOff = y * width;
    for (let x = 0; x < width; x++) {
      const center = src[rowOff + x];
      if (!Number.isFinite(center)) {
        dst[rowOff + x] = Number.NaN;
        continue;
      }
      let count = 0;
      for (let dy = -radius; dy <= radius; dy++) {
        const yy = y + dy < 0 ? 0 : y + dy > maxY ? maxY : y + dy;
        const yOff = yy * width;
        for (let dx = -radius; dx <= radius; dx++) {
          const xx = x + dx < 0 ? 0 : x + dx > maxX ? maxX : x + dx;
          const v = src[yOff + xx];
          if (Number.isFinite(v)) {
            scratch[count++] = v;
          }
        }
      }
      if (count === 0) {
        dst[rowOff + x] = Number.NaN;
      } else {
        insertionSort(scratch, count);
        const mid = count >> 1;
        dst[rowOff + x] = (count & 1) === 1
          ? scratch[mid]
          : 0.5 * (scratch[mid - 1] + scratch[mid]);
      }
    }
  }
  return dst;
}

export function medianFilterPhasor(g, s, height, width, { size = 3, repeat = 1 } = {}) {
  if (!Number.isInteger(size) || size < 1 || size > 7 || size % 2 === 0) {
    throw new Error(`Median filter size must be an odd integer in {1, 3, 5, 7} (got ${size}).`);
  }
  if (!Number.isInteger(repeat) || repeat < 0 || repeat > 10) {
    throw new Error(`Median filter repeat must be an integer in [0..10] (got ${repeat}).`);
  }
  if (size === 1 || repeat === 0) {
    return { g: new Float64Array(g), s: new Float64Array(s) };
  }
  const radius = (size - 1) >> 1;
  const scratch = new Float64Array(size * size);
  let curG = g;
  let curS = s;
  for (let r = 0; r < repeat; r++) {
    curG = medianPass2D(curG, height, width, radius, scratch);
    curS = medianPass2D(curS, height, width, radius, scratch);
  }
  return { g: curG, s: curS };
}
