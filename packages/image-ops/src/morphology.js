// 3D binary morphological erosion, dilation, hole filling, robust closing, and kernel-shaped ops.
import { assertDims, index3D, voxelCount } from './geometry.js';

export function erodeMask3D(mask, dims, OutputCtor = mask.constructor, { borderOutside = false } = {}) {
  assertDims(dims);
  const [nx, ny, nz] = dims;
  const out = new OutputCtor(mask.length);
  const startX = borderOutside ? 1 : 0;
  const endX = borderOutside ? nx - 1 : nx;
  const startY = borderOutside ? 1 : 0;
  const endY = borderOutside ? ny - 1 : ny;
  const startZ = borderOutside ? 1 : 0;
  const endZ = borderOutside ? nz - 1 : nz;
  const slice = nx * ny;
  for (let z = startZ; z < endZ; z += 1) {
    for (let y = startY; y < endY; y += 1) {
      for (let x = startX; x < endX; x += 1) {
        const idx = index3D(x, y, z, dims);
        if (!mask[idx]) continue;
        let keep = true;
        if (x > 0 && !mask[idx - 1]) keep = false;
        if (x < nx - 1 && !mask[idx + 1]) keep = false;
        if (y > 0 && !mask[idx - nx]) keep = false;
        if (y < ny - 1 && !mask[idx + nx]) keep = false;
        if (z > 0 && !mask[idx - slice]) keep = false;
        if (z < nz - 1 && !mask[idx + slice]) keep = false;
        out[idx] = keep ? 1 : 0;
      }
    }
  }
  return out;
}

export function dilateMask3D(mask, dims, iterations = 1, OutputCtor = mask.constructor) {
  assertDims(dims);
  let current = new OutputCtor(mask.length);
  for (let i = 0; i < mask.length; i += 1) current[i] = mask[i] ? 1 : 0;
  const [nx, ny, nz] = dims;
  const slice = nx * ny;
  for (let step = 0; step < iterations; step += 1) {
    const out = new OutputCtor(current.length);
    for (let z = 0; z < nz; z += 1) {
      for (let y = 0; y < ny; y += 1) {
        for (let x = 0; x < nx; x += 1) {
          const idx = index3D(x, y, z, dims);
          if (current[idx]) {
            out[idx] = 1;
            if (x > 0) out[idx - 1] = 1;
            if (x < nx - 1) out[idx + 1] = 1;
            if (y > 0) out[idx - nx] = 1;
            if (y < ny - 1) out[idx + nx] = 1;
            if (z > 0) out[idx - slice] = 1;
            if (z < nz - 1) out[idx + slice] = 1;
          }
        }
      }
    }
    current = out;
  }
  return current;
}

export function fillHoles3D(mask, dims, OutputCtor = mask.constructor) {
  assertDims(dims);
  const [nx, ny, nz] = dims;
  const n = voxelCount(dims);
  const outside = new Uint8Array(n);
  const queue = new Int32Array(n);
  let tail = 0;
  const pushIfOutside = (idx) => {
    if (!mask[idx] && !outside[idx]) {
      outside[idx] = 1;
      queue[tail] = idx;
      tail += 1;
    }
  };

  for (let z = 0; z < nz; z += 1) {
    for (let y = 0; y < ny; y += 1) {
      pushIfOutside(index3D(0, y, z, dims));
      pushIfOutside(index3D(nx - 1, y, z, dims));
    }
    for (let x = 0; x < nx; x += 1) {
      pushIfOutside(index3D(x, 0, z, dims));
      pushIfOutside(index3D(x, ny - 1, z, dims));
    }
  }
  for (let y = 0; y < ny; y += 1) {
    for (let x = 0; x < nx; x += 1) {
      pushIfOutside(index3D(x, y, 0, dims));
      pushIfOutside(index3D(x, y, nz - 1, dims));
    }
  }

  const slice = nx * ny;
  for (let head = 0; head < tail; head += 1) {
    const idx = queue[head];
    const x = idx % nx;
    const y = Math.floor((idx % slice) / nx);
    const z = Math.floor(idx / slice);
    if (x > 0) pushIfOutside(idx - 1);
    if (x < nx - 1) pushIfOutside(idx + 1);
    if (y > 0) pushIfOutside(idx - nx);
    if (y < ny - 1) pushIfOutside(idx + nx);
    if (z > 0) pushIfOutside(idx - slice);
    if (z < nz - 1) pushIfOutside(idx + slice);
  }

  const result = new OutputCtor(mask.length);
  for (let i = 0; i < mask.length; i += 1) result[i] = mask[i] || !outside[i] ? 1 : 0;
  return result;
}

export function robustMask(mask, dims, options = {}) {
  const dilations = options.dilations ?? 2;
  const erosions = options.erosions ?? 2;
  let out = mask;
  if (dilations) out = dilateMask3D(out, dims, dilations);
  if (options.fillHoles ?? true) out = fillHoles3D(out, dims);
  for (let i = 0; i < erosions; i += 1) out = erodeMask3D(out, dims);
  return out;
}

function buildKernelOffsets(shape, size) {
  const radius = (size - 1) >> 1;
  const offsets = [];
  if (shape === 'sphere') {
    for (let dz = -radius; dz <= radius; dz += 1) {
      for (let dy = -radius; dy <= radius; dy += 1) {
        for (let dx = -radius; dx <= radius; dx += 1) {
          if (Math.abs(dx) + Math.abs(dy) + Math.abs(dz) <= radius) {
            offsets.push([dx, dy, dz]);
          }
        }
      }
    }
    return offsets;
  }
  if (shape === 'cube') {
    for (let dz = -radius; dz <= radius; dz += 1) {
      for (let dy = -radius; dy <= radius; dy += 1) {
        for (let dx = -radius; dx <= radius; dx += 1) {
          offsets.push([dx, dy, dz]);
        }
      }
    }
    return offsets;
  }
  if (shape === 'cross') {
    offsets.push([0, 0, 0]);
    for (let d = -radius; d <= radius; d += 1) {
      if (d === 0) continue;
      offsets.push([d, 0, 0], [0, d, 0], [0, 0, d]);
    }
    return offsets;
  }
  throw new Error(`Unsupported mask dilation kernel '${shape}'. Expected 'sphere', 'cube', 'cross', or 'None'.`);
}

export function modifyBinaryMask(mask, dims, shape = 'sphere', size = 3, operation = 'dilate') {
  if (shape === 'None' || size <= 1) {
    const out = new Uint8Array(mask.length);
    for (let i = 0; i < mask.length; i += 1) out[i] = mask[i] !== 0 ? 1 : 0;
    return out;
  }
  if (!Number.isInteger(size) || size % 2 === 0 || size < 3) {
    throw new Error(`Mask dilation kernel size must be an odd integer >= 3 (or 1 to disable); received ${size}.`);
  }
  const [nx, ny, nz] = dims;
  const plane = nx * ny;
  const out = new Uint8Array(nx * ny * nz);
  const offsets = buildKernelOffsets(shape, size);

  if (operation === 'dilate') {
    for (let k = 0; k < nz; k += 1) {
      for (let j = 0; j < ny; j += 1) {
        const rowBase = j * nx + k * plane;
        for (let i = 0; i < nx; i += 1) {
          if (mask[rowBase + i] === 0) continue;
          for (let o = 0; o < offsets.length; o += 1) {
            const ni = i + offsets[o][0];
            const nj = j + offsets[o][1];
            const nk = k + offsets[o][2];
            if (ni >= 0 && ni < nx && nj >= 0 && nj < ny && nk >= 0 && nk < nz) {
              out[ni + nj * nx + nk * plane] = 1;
            }
          }
        }
      }
    }
    return out;
  }

  if (operation === 'erode') {
    for (let k = 0; k < nz; k += 1) {
      for (let j = 0; j < ny; j += 1) {
        const rowBase = j * nx + k * plane;
        for (let i = 0; i < nx; i += 1) {
          let keep = 1;
          for (let o = 0; o < offsets.length; o += 1) {
            const ni = i + offsets[o][0];
            const nj = j + offsets[o][1];
            const nk = k + offsets[o][2];
            if (ni < 0 || ni >= nx || nj < 0 || nj >= ny || nk < 0 || nk >= nz || mask[ni + nj * nx + nk * plane] === 0) {
              keep = 0;
              break;
            }
          }
          out[rowBase + i] = keep;
        }
      }
    }
    return out;
  }

  throw new Error(`Unsupported mask operation '${operation}'. Expected 'dilate' or 'erode'.`);
}
