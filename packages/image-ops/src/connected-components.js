// 3D connected components (26-connected and 6-connected), size filtering, and label counting.
import { assertDims, index3D, voxelCount } from './geometry.js';

export function connectedComponents3D(binaryMask, dims) {
  assertDims(dims);
  const [nx, ny, nz] = dims;
  const labels = new Int32Array(voxelCount(dims));
  let nextLabel = 1;
  const parent = [0];
  const rank = [0];

  function find(x) {
    while (parent[x] !== x) {
      parent[x] = parent[parent[x]];
      x = parent[x];
    }
    return x;
  }

  function union(a, b) {
    a = find(a);
    b = find(b);
    if (a === b) return;
    if (rank[a] < rank[b]) [a, b] = [b, a];
    parent[b] = a;
    if (rank[a] === rank[b]) rank[a] += 1;
  }

  const neighbors = [];
  for (let dz = -1; dz <= 0; dz += 1) {
    for (let dy = -1; dy <= 1; dy += 1) {
      for (let dx = -1; dx <= 1; dx += 1) {
        if (dz === 0 && dy === 0 && dx >= 0) continue;
        neighbors.push([dx, dy, dz]);
      }
    }
  }

  for (let z = 0; z < nz; z += 1) {
    for (let y = 0; y < ny; y += 1) {
      for (let x = 0; x < nx; x += 1) {
        const idx = index3D(x, y, z, dims);
        if (!binaryMask[idx]) continue;
        const neighborLabels = [];
        for (const [dx, dy, dz] of neighbors) {
          const xx = x + dx;
          const yy = y + dy;
          const zz = z + dz;
          if (xx < 0 || yy < 0 || zz < 0 || xx >= nx || yy >= ny || zz >= nz) continue;
          const label = labels[index3D(xx, yy, zz, dims)];
          if (label > 0) neighborLabels.push(label);
        }
        if (!neighborLabels.length) {
          labels[idx] = nextLabel;
          parent.push(nextLabel);
          rank.push(0);
          nextLabel += 1;
        } else {
          let label = find(neighborLabels[0]);
          for (let i = 1; i < neighborLabels.length; i += 1) {
            const candidate = find(neighborLabels[i]);
            if (candidate < label) label = candidate;
          }
          labels[idx] = label;
          for (const neighborLabel of neighborLabels) union(label, neighborLabel);
        }
      }
    }
  }

  const canonical = new Map();
  let finalLabel = 0;
  for (let i = 0; i < labels.length; i += 1) {
    if (labels[i] === 0) continue;
    const root = find(labels[i]);
    if (!canonical.has(root)) {
      finalLabel += 1;
      canonical.set(root, finalLabel);
    }
    labels[i] = canonical.get(root);
  }

  return { labels, numComponents: finalLabel };
}

/** 6-connected component labeling in C-order `[nz, ny, nx]` (or equivalently Fortran `[nx, ny, nz]`). */
export function keepLargestComponent6(mask, shape, targetValue = 1) {
  const [nz, ny, nx] = shape;
  const n = nz * ny * nx;
  const visited = new Uint8Array(n);
  const queue = new Int32Array(n);
  let bestIndices = null;

  for (let seed = 0; seed < n; seed += 1) {
    if (mask[seed] !== targetValue || visited[seed]) continue;
    let head = 0;
    let tail = 0;
    queue[tail] = seed;
    tail += 1;
    visited[seed] = 1;
    while (head < tail) {
      const i = queue[head];
      head += 1;
      const x = i % nx;
      const y = Math.floor(i / nx) % ny;
      const z = Math.floor(i / (nx * ny));
      if (x > 0 && mask[i - 1] === targetValue && !visited[i - 1]) { visited[i - 1] = 1; queue[tail] = i - 1; tail += 1; }
      if (x + 1 < nx && mask[i + 1] === targetValue && !visited[i + 1]) { visited[i + 1] = 1; queue[tail] = i + 1; tail += 1; }
      if (y > 0 && mask[i - nx] === targetValue && !visited[i - nx]) { visited[i - nx] = 1; queue[tail] = i - nx; tail += 1; }
      if (y + 1 < ny && mask[i + nx] === targetValue && !visited[i + nx]) { visited[i + nx] = 1; queue[tail] = i + nx; tail += 1; }
      if (z > 0 && mask[i - nx * ny] === targetValue && !visited[i - nx * ny]) { visited[i - nx * ny] = 1; queue[tail] = i - nx * ny; tail += 1; }
      if (z + 1 < nz && mask[i + nx * ny] === targetValue && !visited[i + nx * ny]) { visited[i + nx * ny] = 1; queue[tail] = i + nx * ny; tail += 1; }
    }
    if (!bestIndices || tail > bestIndices.length) bestIndices = queue.slice(0, tail);
  }

  const out = new Uint8Array(n);
  if (bestIndices) {
    for (let k = 0; k < bestIndices.length; k += 1) out[bestIndices[k]] = targetValue;
  }
  return out;
}

export function keepLargestComponent(binaryMask, dims, OutputCtor = Uint8Array) {
  const { labels, numComponents } = connectedComponents3D(binaryMask, dims);
  const sizes = new Int32Array(numComponents + 1);
  for (const label of labels) if (label > 0) sizes[label] += 1;
  let largest = 0;
  for (let i = 1; i <= numComponents; i += 1) if (sizes[i] > sizes[largest]) largest = i;
  const result = new OutputCtor(labels.length);
  if (!largest) return result;
  for (let i = 0; i < labels.length; i += 1) if (labels[i] === largest) result[i] = 1;
  return result;
}

export function removeSmallComponents(binaryMask, dims, minSize, OutputCtor = Uint8Array) {
  const { labels, numComponents } = connectedComponents3D(binaryMask, dims);
  if (!numComponents) return binaryMask;
  const sizes = new Int32Array(numComponents + 1);
  for (const label of labels) if (label > 0) sizes[label] += 1;
  const result = new OutputCtor(labels.length);
  for (let i = 0; i < labels.length; i += 1) {
    if (labels[i] > 0 && sizes[labels[i]] >= minSize) result[i] = 1;
  }
  return result;
}

export function keepLargestComponentAndFill(binaryMask, dims, OutputCtor = Uint8Array) {
  const { labels, numComponents } = connectedComponents3D(binaryMask, dims);
  if (numComponents <= 1) return binaryMask;

  const sizes = new Int32Array(numComponents + 1);
  for (const label of labels) if (label > 0) sizes[label] += 1;
  let largest = 1;
  for (let label = 2; label <= numComponents; label += 1) {
    if (sizes[label] > sizes[largest]) largest = label;
  }

  const result = new OutputCtor(labels.length);
  for (let i = 0; i < labels.length; i += 1) if (labels[i] === largest) result[i] = 1;

  const inverted = new Uint8Array(result.length);
  for (let i = 0; i < result.length; i += 1) inverted[i] = result[i] ? 0 : 1;
  const background = connectedComponents3D(inverted, dims);
  const borderLabels = new Set();
  const [nx, ny, nz] = dims;
  for (let z = 0; z < nz; z += 1) {
    for (let y = 0; y < ny; y += 1) {
      for (let x = 0; x < nx; x += 1) {
        if (x !== 0 && x !== nx - 1 && y !== 0 && y !== ny - 1 && z !== 0 && z !== nz - 1) continue;
        const label = background.labels[x + y * nx + z * nx * ny];
        if (label > 0) borderLabels.add(label);
      }
    }
  }
  for (let i = 0; i < result.length; i += 1) {
    if (background.labels[i] > 0 && !borderLabels.has(background.labels[i])) result[i] = 1;
  }
  return result;
}

export function perLabelLargestComponent(labelVolume, dims, maxLabel, OutputCtor = Uint8Array) {
  const result = new OutputCtor(labelVolume.length);
  for (let label = 1; label <= maxLabel; label += 1) {
    const mask = new Uint8Array(labelVolume.length);
    let hasVoxels = false;
    for (let i = 0; i < labelVolume.length; i += 1) {
      if (labelVolume[i] === label) {
        mask[i] = 1;
        hasVoxels = true;
      }
    }
    if (!hasVoxels) continue;
    const largest = keepLargestComponent(mask, dims);
    for (let i = 0; i < largest.length; i += 1) if (largest[i]) result[i] = label;
  }
  return result;
}

export function countLabels(labelVolume, maxLabel) {
  const counts = new Int32Array(maxLabel + 1);
  for (const value of labelVolume) if (value > 0 && value <= maxLabel) counts[value] += 1;
  return counts;
}

export function getDetectedLabels(counts) {
  const labels = [];
  for (let i = 1; i < counts.length; i += 1) if (counts[i] > 0) labels.push(i);
  return labels;
}
