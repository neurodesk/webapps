// Core 3D volume indexing, orientation, layout transposition, padding, cropping,
// volume averaging, and deterministic order-statistics display windowing.
// Pure ES module (zero DOM, zero external dependencies).

export function voxelCount(dims) {
  assertDims(dims);
  return dims[0] * dims[1] * dims[2];
}

export function index3D(x, y, z, dims) {
  return x + y * dims[0] + z * dims[0] * dims[1];
}

export function assertDims(dims) {
  if (!Array.isArray(dims) || dims.length !== 3 || dims.some((value) => !Number.isInteger(value) || value <= 0)) {
    throw new Error('dims must be [nx, ny, nz] positive integers');
  }
}

const AXIS_ORDERS = [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]];

export function getOrientationTransform(affine) {
  const directions = [0, 1, 2].map((axis) => {
    const column = [affine[0][axis], affine[1][axis], affine[2][axis]];
    const length = Math.hypot(column[0], column[1], column[2]);
    return length > 0 ? column.map((value) => value / length) : column;
  });
  let perm = AXIS_ORDERS[0];
  let best = -1;
  for (const order of AXIS_ORDERS) {
    const agreement = Math.abs(directions[order[0]][0]) + Math.abs(directions[order[1]][1]) + Math.abs(directions[order[2]][2]);
    if (agreement > best + 1e-9) {
      best = agreement;
      perm = order;
    }
  }
  return { perm: [...perm], flip: perm.map((axis, world) => directions[axis][world] < 0) };
}

export function orientToRAS(data, dims, perm, flip, OutputCtor = data.constructor) {
  assertDims(dims);
  const srcDims = [...dims];
  const dstDims = [srcDims[perm[0]], srcDims[perm[1]], srcDims[perm[2]]];
  const [dx, dy, dz] = dstDims;
  const result = new OutputCtor(dx * dy * dz);
  for (let z = 0; z < dz; z += 1) {
    for (let y = 0; y < dy; y += 1) {
      for (let x = 0; x < dx; x += 1) {
        const coords = [x, y, z];
        const src = [0, 0, 0];
        for (let axis = 0; axis < 3; axis += 1) {
          src[perm[axis]] = flip[axis] ? dstDims[axis] - 1 - coords[axis] : coords[axis];
        }
        result[index3D(x, y, z, dstDims)] = data[index3D(src[0], src[1], src[2], dims)];
      }
    }
  }
  return { data: result, dims: dstDims };
}

export function inverseOrient(data, dims, perm, flip, originalDims, OutputCtor = data.constructor) {
  assertDims(dims);
  assertDims(originalDims);
  const result = new OutputCtor(voxelCount(originalDims));
  const [dx, dy, dz] = dims;
  for (let z = 0; z < dz; z += 1) {
    for (let y = 0; y < dy; y += 1) {
      for (let x = 0; x < dx; x += 1) {
        const coords = [x, y, z];
        const dst = [0, 0, 0];
        for (let axis = 0; axis < 3; axis += 1) {
          dst[perm[axis]] = flip[axis] ? dims[axis] - 1 - coords[axis] : coords[axis];
        }
        result[index3D(dst[0], dst[1], dst[2], originalDims)] = data[index3D(x, y, z, dims)];
      }
    }
  }
  return result;
}

export function computeForegroundBBox(data, dims, margin = 0) {
  assertDims(dims);
  const [nx, ny, nz] = dims;
  let minX = nx;
  let maxX = -1;
  let minY = ny;
  let maxY = -1;
  let minZ = nz;
  let maxZ = -1;
  for (let z = 0; z < nz; z += 1) {
    for (let y = 0; y < ny; y += 1) {
      for (let x = 0; x < nx; x += 1) {
        if (data[index3D(x, y, z, dims)] === 0) continue;
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
        if (z < minZ) minZ = z;
        if (z > maxZ) maxZ = z;
      }
    }
  }
  if (maxX < minX) return null;
  return {
    origin: [Math.max(0, minX - margin), Math.max(0, minY - margin), Math.max(0, minZ - margin)],
    end: [Math.min(nx, maxX + margin + 1), Math.min(ny, maxY + margin + 1), Math.min(nz, maxZ + margin + 1)],
  };
}

export function cropVolume(data, dims, bbox, OutputCtor = data.constructor) {
  const [nx, ny] = dims;
  const [ox, oy, oz] = bbox.origin;
  const [ex, ey, ez] = bbox.end;
  const croppedDims = [ex - ox, ey - oy, ez - oz];
  const [cx, cy, cz] = croppedDims;
  const result = new OutputCtor(cx * cy * cz);
  for (let z = 0; z < cz; z += 1) {
    for (let y = 0; y < cy; y += 1) {
      const sourceOffset = (z + oz) * nx * ny + (y + oy) * nx + ox;
      const targetOffset = z * cx * cy + y * cx;
      result.set(data.subarray(sourceOffset, sourceOffset + cx), targetOffset);
    }
  }
  return { data: result, dims: croppedDims, origin: bbox.origin.slice() };
}

export function uncropVolume(croppedData, croppedDims, fullDims, origin, OutputCtor = croppedData.constructor) {
  const [nx, ny] = fullDims;
  const [cx, cy, cz] = croppedDims;
  const [ox, oy, oz] = origin;
  const result = new OutputCtor(voxelCount(fullDims));
  for (let z = 0; z < cz; z += 1) {
    for (let y = 0; y < cy; y += 1) {
      const sourceOffset = z * cx * cy + y * cx;
      const targetOffset = (z + oz) * nx * ny + (y + oy) * nx + ox;
      result.set(croppedData.subarray(sourceOffset, sourceOffset + cx), targetOffset);
    }
  }
  return result;
}

/** Bounding box of nonzero voxels in a C-order [D, H, W] array (matching nnU-Net crop_to_nonzero). */
export function nonzeroBoundingBox(data, shape) {
  const [nz, ny, nx] = shape;
  const lo = [nz, ny, nx];
  const hi = [-1, -1, -1];
  let idx = 0;
  for (let z = 0; z < nz; z += 1) {
    for (let y = 0; y < ny; y += 1) {
      for (let x = 0; x < nx; x += 1, idx += 1) {
        if (data[idx] === 0) continue;
        if (z < lo[0]) lo[0] = z;
        if (z + 1 > hi[0]) hi[0] = z + 1;
        if (y < lo[1]) lo[1] = y;
        if (y + 1 > hi[1]) hi[1] = y + 1;
        if (x < lo[2]) lo[2] = x;
        if (x + 1 > hi[2]) hi[2] = x + 1;
      }
    }
  }
  if (hi[0] < 0) return null;
  return { lo, hi, shape: [hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]] };
}

/** Crop a C-order [D, H, W] array to `{ lo, hi, shape }`. */
export function cropBox(data, shape, box, OutType = data.constructor) {
  const out = new OutType(box.shape[0] * box.shape[1] * box.shape[2]);
  let o = 0;
  for (let z = box.lo[0]; z < box.hi[0]; z += 1) {
    for (let y = box.lo[1]; y < box.hi[1]; y += 1) {
      const start = (z * shape[1] + y) * shape[2];
      out.set(data.subarray(start + box.lo[2], start + box.hi[2]), o);
      o += box.shape[2];
    }
  }
  return out;
}

/** Uncrop a C-order [D, H, W] subvolume back into `fullShape`. */
export function uncropBox(cropped, fullShape, box, OutType = cropped.constructor) {
  const out = new OutType(fullShape[0] * fullShape[1] * fullShape[2]);
  let o = 0;
  for (let z = box.lo[0]; z < box.hi[0]; z += 1) {
    for (let y = box.lo[1]; y < box.hi[1]; y += 1) {
      const start = (z * fullShape[1] + y) * fullShape[2] + box.lo[2];
      out.set(cropped.subarray(o, o + box.shape[2]), start);
      o += box.shape[2];
    }
  }
  return out;
}

export function niftiToCOrder(data, dims, OutputCtor = data.constructor) {
  assertDims(dims);
  const [nx, ny, nz] = dims;
  const result = new OutputCtor(voxelCount(dims));
  for (let x = 0; x < nx; x += 1) {
    for (let y = 0; y < ny; y += 1) {
      for (let z = 0; z < nz; z += 1) {
        result[x * ny * nz + y * nz + z] = data[x + y * nx + z * nx * ny];
      }
    }
  }
  return result;
}

export function cOrderToNifti(data, dims, OutputCtor = data.constructor) {
  assertDims(dims);
  const [nx, ny, nz] = dims;
  const result = new OutputCtor(voxelCount(dims));
  for (let x = 0; x < nx; x += 1) {
    for (let y = 0; y < ny; y += 1) {
      for (let z = 0; z < nz; z += 1) {
        result[x + y * nx + z * nx * ny] = data[x * ny * nz + y * nz + z];
      }
    }
  }
  return result;
}

export function transposeXYZToZYX(data, dims, OutputCtor = data.constructor) {
  assertDims(dims);
  const [nx, ny, nz] = dims;
  const result = new OutputCtor(voxelCount(dims));
  for (let z = 0; z < nz; z += 1) {
    for (let y = 0; y < ny; y += 1) {
      for (let x = 0; x < nx; x += 1) {
        result[z + y * nz + x * nz * ny] = data[x + y * nx + z * nx * ny];
      }
    }
  }
  return { data: result, dims: [nz, ny, nx] };
}

export function transposeZYXToXYZ(data, dims, OutputCtor = data.constructor) {
  assertDims(dims);
  const [nz, ny, nx] = dims;
  const result = new OutputCtor(voxelCount(dims));
  for (let z = 0; z < nz; z += 1) {
    for (let y = 0; y < ny; y += 1) {
      for (let x = 0; x < nx; x += 1) {
        result[x + y * nx + z * nx * ny] = data[z + y * nz + x * nz * ny];
      }
    }
  }
  return { data: result, dims: [nx, ny, nz] };
}

export function flipVolumeAxes(data, dims, axes, OutputCtor = data.constructor) {
  assertDims(dims);
  const [nx, ny, nz] = dims;
  const result = new OutputCtor(voxelCount(dims));
  const flipX = axes.includes(0);
  const flipY = axes.includes(1);
  const flipZ = axes.includes(2);
  for (let z = 0; z < nz; z += 1) {
    const sourceZ = flipZ ? nz - 1 - z : z;
    for (let y = 0; y < ny; y += 1) {
      const sourceY = flipY ? ny - 1 - y : y;
      for (let x = 0; x < nx; x += 1) {
        const sourceX = flipX ? nx - 1 - x : x;
        result[x + y * nx + z * nx * ny] = data[sourceX + sourceY * nx + sourceZ * nx * ny];
      }
    }
  }
  return { data: result, dims: [...dims] };
}

export function padVolumeCentered(data, sourceDims, targetDims, OutputCtor = data.constructor) {
  assertDims(sourceDims);
  assertDims(targetDims);
  if (sourceDims.some((size, axis) => size > targetDims[axis])) {
    throw new Error('targetDims must contain sourceDims');
  }

  const [sx, sy, sz] = sourceDims;
  const [tx, ty] = targetDims;
  const offsets = sourceDims.map((size, axis) => Math.floor((targetDims[axis] - size) / 2));
  const [ox, oy, oz] = offsets;
  const result = new OutputCtor(voxelCount(targetDims));
  for (let z = 0; z < sz; z += 1) {
    for (let y = 0; y < sy; y += 1) {
      const sourceOffset = z * sy * sx + y * sx;
      const targetOffset = (z + oz) * ty * tx + (y + oy) * tx + ox;
      result.set(data.subarray(sourceOffset, sourceOffset + sx), targetOffset);
    }
  }
  return result;
}

export function cropCenteredVolume(data, sourceDims, targetDims, OutputCtor = data.constructor) {
  assertDims(sourceDims);
  assertDims(targetDims);
  if (targetDims.some((size, axis) => size > sourceDims[axis])) {
    throw new Error('targetDims must fit inside sourceDims');
  }

  const [sx, sy] = sourceDims;
  const [tx, ty, tz] = targetDims;
  const offsets = targetDims.map((size, axis) => Math.floor((sourceDims[axis] - size) / 2));
  const [ox, oy, oz] = offsets;
  const result = new OutputCtor(voxelCount(targetDims));
  for (let z = 0; z < tz; z += 1) {
    for (let y = 0; y < ty; y += 1) {
      const sourceOffset = (z + oz) * sy * sx + (y + oy) * sx + ox;
      const targetOffset = z * ty * tx + y * tx;
      result.set(data.subarray(sourceOffset, sourceOffset + tx), targetOffset);
    }
  }
  return result;
}

/**
 * The voxel-wise mean of the given volumes of a volume-major series, summed in Float32 in the
 * order given, then divided.
 */
export function meanVolumes(data, voxels, volumes) {
  const mean = new Float32Array(voxels);
  for (const v of volumes) {
    const offset = v * voxels;
    for (let i = 0; i < voxels; i += 1) mean[i] += data[offset + i];
  }
  for (let i = 0; i < voxels; i += 1) mean[i] /= volumes.length;
  return mean;
}

const MAX_SORT_SAMPLES = 65536;
const INV_2_32 = 1 / 4294967296;
const CHUNK_BLOCK = 16384;
const DEFAULT_BUDGET_MS = 8;

function nowMs() {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

function defaultYieldTask() {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function createOrderStatsScanner(img) {
  const capacity = Math.min(img.length, MAX_SORT_SAMPLES);
  const samples = new Float64Array(capacity);
  let min = Infinity;
  let max = -Infinity;
  let finiteCount = 0;
  let count = 0;
  let index = 0;
  let prng = 0x9e3779b9;
  let w = 0;
  let skip = -1;

  const nextUniform = () => {
    prng ^= prng << 13;
    prng ^= prng >>> 17;
    prng ^= prng << 5;
    return (prng >>> 0) * INV_2_32;
  };
  const nextSkip = (weight) => Math.floor(Math.log(nextUniform()) / Math.log(1 - Math.min(weight, 1 - 1e-12)));

  return {
    get index() { return index; },
    scanTo(end) {
      const limit = Math.min(end, img.length);
      for (let i = index; i < limit; i += 1) {
        const value = img[i];
        if (!Number.isFinite(value)) continue;
        finiteCount += 1;
        if (value < min) min = value;
        if (value > max) max = value;
        if (count < capacity) {
          samples[count] = value;
          count += 1;
          if (count === capacity) {
            w = Math.exp(Math.log(nextUniform()) / capacity);
            skip = nextSkip(w);
          }
        } else if (skip > 0) {
          skip -= 1;
        } else {
          samples[Math.floor(nextUniform() * capacity)] = value;
          w *= Math.exp(Math.log(nextUniform()) / capacity);
          skip = nextSkip(w);
        }
      }
      index = limit;
    },
    finalize(lowPct, highPct) {
      if (!finiteCount || !Number.isFinite(min) || !Number.isFinite(max)) {
        return { low: 0, high: 1, min: 0, max: 1, finiteCount: 0, constant: false };
      }
      if (max <= min) {
        return { low: min, high: min, min, max: min, finiteCount, constant: true };
      }

      const view = count === samples.length ? samples : samples.subarray(0, count);
      view.sort();

      const symmetric = Math.abs((lowPct + highPct) - 1) < 1e-12;
      const percentileIndices = (n) => {
        if (n < 3) return [0, n - 1];
        const lo = Math.min(n - 1, Math.max(0, Math.ceil((n - 1) * lowPct)));
        const hi = symmetric
          ? Math.min(n - 1, Math.max(0, (n - 1) - lo))
          : Math.min(n - 1, Math.max(0, Math.floor((n - 1) * highPct)));
        return [Math.min(lo, hi), Math.max(lo, hi)];
      };

      const [lowIndex, highIndex] = percentileIndices(count);
      let low = view[lowIndex];
      let high = view[highIndex];

      if (!Number.isFinite(low) || !Number.isFinite(high) || high <= low) {
        const bg = low;
        let firstBg = 0;
        while (firstBg < count && view[firstBg] < bg) firstBg += 1;
        let afterBg = firstBg;
        while (afterBg < count && view[afterBg] === bg) afterBg += 1;
        const nonBgCount = firstBg + (count - afterBg);
        if (nonBgCount > 0) {
          const nonBgAt = (idx) => (idx < firstBg ? view[idx] : view[afterBg + (idx - firstBg)]);
          const [lo, hi] = percentileIndices(nonBgCount);
          low = Math.min(bg, nonBgAt(lo));
          high = Math.max(bg, nonBgAt(hi));
        }
      }

      if (!Number.isFinite(low) || !Number.isFinite(high) || high <= low) {
        return { low: min, high: max, min, max, finiteCount, constant: false };
      }
      return { low, high, min, max, finiteCount, constant: false };
    },
  };
}

export function sampleOrderStats(img, { lowPct = 0.02, highPct = 0.998 } = {}) {
  if (!img?.length) {
    return { low: 0, high: 1, min: 0, max: 1, finiteCount: 0, constant: false };
  }
  const scanner = createOrderStatsScanner(img);
  scanner.scanTo(img.length);
  return scanner.finalize(lowPct, highPct);
}

export async function sampleOrderStatsAsync(
  img,
  { lowPct = 0.02, highPct = 0.998, budgetMs = DEFAULT_BUDGET_MS, signal, yieldTask = defaultYieldTask } = {},
) {
  if (signal?.aborted) return null;
  if (!img?.length) {
    return { low: 0, high: 1, min: 0, max: 1, finiteCount: 0, constant: false };
  }
  if (img.length <= MAX_SORT_SAMPLES) {
    return sampleOrderStats(img, { lowPct, highPct });
  }
  const safeBudget = Number.isFinite(budgetMs) && budgetMs > 0 ? budgetMs : DEFAULT_BUDGET_MS;
  const scanner = createOrderStatsScanner(img);
  while (scanner.index < img.length) {
    if (signal?.aborted) return null;
    const chunkStart = nowMs();
    do {
      scanner.scanTo(scanner.index + CHUNK_BLOCK);
    } while (scanner.index < img.length && (nowMs() - chunkStart) < safeBudget);
    await yieldTask();
    if (signal?.aborted) return null;
  }
  return scanner.finalize(lowPct, highPct);
}

export function computeAutoWindow(img, options) {
  const stats = sampleOrderStats(img, options);
  if (!stats.finiteCount) return { low: 0, high: 1, min: 0, max: 1 };
  if (stats.constant) return { low: stats.min, high: stats.min + 1, min: stats.min, max: stats.min + 1 };
  return { low: stats.low, high: stats.high, min: stats.min, max: stats.max };
}
