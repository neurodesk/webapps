import { volume, checkLabels, voxelSize } from "./volume.js";
import { moments } from "./statistics.js";

export async function paired({ image, labels }) {
  const grid = await volume(image[0]);
  const mask = await volume(labels[0], grid);
  return { grid, mask, regions: regionsOf(grid, mask) };
}

// Compact per-label indices keep the analysis linear in the number of voxels.
export function regionsOf(grid, mask) {
  const ids = checkLabels(mask.data);
  if (!ids.length) throw new Error("No foreground labels.");
  const counts = new Uint32Array(65536);
  for (const id of mask.data) counts[id]++;
  const byId = new Map(ids.map((id) => [id, new Uint32Array(counts[id])]));
  for (let i = 0; i < mask.data.length; i++) {
    const id = mask.data[i];
    if (id) byId.get(id)[--counts[id]] = i;
  }
  const size = voxelSize(grid);
  return ids.map((id) => {
    const indices = byId.get(id);
    const stats = indices.some((i) => !Number.isNaN(grid.data[i]))
      ? moments(samples(grid, indices))
      : { n: 0, mean: null, sd: null, sampleSd: null, min: null, max: null };
    return { id, indices, ...stats, nanCount: indices.length - stats.n, mm3: size * indices.length };
  });
}

function* samples({ data }, indices) {
  for (const i of indices) {
    if (!Number.isNaN(data[i])) yield data[i];
  }
}

// Magnitudes of cross-products of the two in-plane voxel axes, including shear.
export function faceAreas({ affine: a }) {
  return [0, 1, 2].map((d) => {
    const j = (d + 1) % 3;
    const k = (d + 2) % 3;
    return Math.hypot(
      ...[0, 1, 2].map((i) => {
        const r = (i + 1) % 3;
        return a[i][j] * a[r][k] - a[i][k] * a[r][j];
      })
    );
  });
}

export function shape(mask, region) {
  const [w, h] = mask.dims;
  const stride = [1, w, w * h];
  const face = faceAreas(mask);
  let area = 0;
  let current = -1;
  let count = 0;
  let peak = 0;
  for (const i of region.indices) {
    const z = Math.floor(i / stride[2]);
    if (z !== current) {
      count = 0;
      current = z;
    }
    peak = Math.max(++count, peak);
    for (let d = 0; d < 3; d++) {
      const p = Math.floor(i / stride[d]) % mask.dims[d];
      if (!p || mask.data[i - stride[d]] !== region.id) area += face[d];
      if (p === mask.dims[d] - 1 || mask.data[i + stride[d]] !== region.id) area += face[d];
    }
  }
  return { area, peak: peak * face[2] };
}
