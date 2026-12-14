import { volume, physical, checkLabels, voxelSize, imageResult } from "@neurodesk/analysis-workspace/volume";
import { table } from "@neurodesk/analysis-workspace/tables";

// Balanced k-d trees give exact Euclidean distances even for oblique voxel grids.
function tree(points, axis = 0) {
  if (!points.length) return null;
  points.sort((a, b) => a[axis] - b[axis]);
  const middle = points.length >> 1;
  const next = (axis + 1) % 3;
  return {
    point: points[middle],
    axis,
    left: tree(points.slice(0, middle), next),
    right: tree(points.slice(middle + 1), next),
  };
}

function nearest(node, point, best = Infinity) {
  if (!node) return best;
  const p = node.point;
  const d = point[node.axis] - p[node.axis];
  best = Math.min(best, (p[0] - point[0]) ** 2 + (p[1] - point[1]) ** 2 + (p[2] - point[2]) ** 2);
  best = nearest(d < 0 ? node.left : node.right, point, best);
  if (d * d < best) best = nearest(d < 0 ? node.right : node.left, point, best);
  return best;
}

export function distances(a, b) {
  if (!a.length || !b.length) return [null, null];
  let total = 0;
  let max = 0;
  for (const [source, target] of [
    [a, b],
    [b, a],
  ]) {
    const root = tree(target);
    for (const point of source) {
      const distance = Math.sqrt(nearest(root, point));
      total += distance;
      max = Math.max(max, distance);
    }
  }
  return [total / (a.length + b.length), max];
}

function surfaces({ dims: [w, h, d], data, affine }, ids) {
  const groups = new Map(ids.map((id) => [id, { count: 0, surface: [], overlap: 0 }]));
  const plane = w * h;
  let size = 0;
  for (let i = 0; i < data.length; i++) {
    const id = data[i];
    if (!id) continue;
    const group = groups.get(id);
    group.count++;
    const x = i % w;
    const y = Math.floor(i / w) % h;
    const z = Math.floor(i / plane);
    if (
      !x ||
      !y ||
      !z ||
      x === w - 1 ||
      y === h - 1 ||
      z === d - 1 ||
      data[i - 1] !== id ||
      data[i + 1] !== id ||
      data[i - w] !== id ||
      data[i + w] !== id ||
      data[i - plane] !== id ||
      data[i + plane] !== id
    ) {
      if (++size > 1500000)
        throw new Error("More than 1.5 million boundary points. Crop the masks or select binary mode.");
      group.surface.push(physical(affine, x, y, z));
    }
  }
  return groups;
}

export async function analyze({ reference, candidate }, { mode }) {
  const a = await volume(reference[0]);
  const b = await volume(candidate[0], a);
  const ids = new Set();
  for (const grid of [a, b]) {
    if (mode === "binary") grid.data = grid.data.map((v) => Number(v !== 0));
    for (const id of checkLabels(grid.data)) ids.add(id);
  }
  if (!ids.size) throw new Error("Both masks are empty.");
  const labels = [...ids].sort((x, y) => x - y);
  const first = surfaces(a, labels);
  const second = surfaces(b, labels);
  const differences = new Uint8Array(a.data.length);
  for (let i = 0; i < a.data.length; i++) {
    const x = a.data[i];
    const y = b.data[i];
    if (x === y) {
      if (x) first.get(x).overlap++;
    } else differences[i] = !y ? 1 : !x ? 2 : 3;
  }
  const size = voxelSize(a);
  const rows = labels.map((id) => {
    const left = first.get(id);
    const right = second.get(id);
    const total = left.count + right.count;
    const hit = left.overlap;
    return [
      id,
      (2 * hit) / total,
      hit / (total - hit),
      left.count * size,
      right.count * size,
      (right.count - left.count) * size,
      ...distances(left.surface, right.surface),
    ];
  });
  return {
    tables: {
      metrics: table(
        "Label agreement",
        [
          "label",
          "dice",
          "jaccard",
          "first_mm3",
          "second_mm3",
          "change_mm3",
          "mean_symmetric_surface_mm",
          "hausdorff_mm",
        ],
        rows
      ),
    },
    images: { differences: imageResult("Disagreement labels", a, differences, true) },
    plot: { title: "Dice by label", labels, values: rows.map((row) => row[1]) },
    note: "Differences · 1 first only · 2 second only · 3 label mismatch · 0 agreement.",
  };
}
