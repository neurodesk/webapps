import { volume, physical, voxelSize, imageResult } from "@neurodesk/analysis-workspace/volume";
import { table } from "@neurodesk/analysis-workspace/tables";

// Six-connected, spacing-weighted distance to thresholded background.
// The two raster passes compute the city-block metric on the voxel lattice.
export function distanceField(grid, threshold) {
  const {
    dims: [w, h, d],
    affine,
    data,
  } = grid;
  const plane = w * h;
  const cost = [0, 1, 2].map((i) => Math.hypot(affine[0][i], affine[1][i], affine[2][i]));
  const field = new Float32Array(data.length);
  for (let i = 0; i < data.length; i++) {
    if (data[i] < threshold) continue;
    field[i] = Math.min(
      (i % w ? field[i - 1] : 0) + cost[0],
      (Math.floor(i / w) % h ? field[i - w] : 0) + cost[1],
      (i >= plane ? field[i - plane] : 0) + cost[2]
    );
  }
  for (let i = data.length - 1; i >= 0; i--) {
    if (!field[i]) continue;
    field[i] = Math.min(
      field[i],
      (i % w < w - 1 ? field[i + 1] : 0) + cost[0],
      (Math.floor(i / w) % h < h - 1 ? field[i + w] : 0) + cost[1],
      (i < plane * (d - 1) ? field[i + plane] : 0) + cost[2]
    );
  }
  return field;
}

function adjacent(i, w, h, size) {
  const out = [];
  if (i % w > 0) out.push(i - 1);
  if (i % w < w - 1) out.push(i + 1);
  if (Math.floor(i / w) % h > 0) out.push(i - w);
  if (Math.floor(i / w) % h < h - 1) out.push(i + w);
  if (i >= w * h) out.push(i - w * h);
  if (i + w * h < size) out.push(i + w * h);
  return out;
}

// Flood from separated local maxima in descending distance order.
function separate(grid, field, separation) {
  const [w, h] = grid.dims;
  const neighbours = (i) => adjacent(i, w, h, field.length);
  const peaks = [];
  for (let i = 0; i < field.length; i++) {
    if (field[i] && neighbours(i).every((j) => field[j] <= field[i])) peaks.push(i);
    if (peaks.length > 500000)
      throw new Error("Too many peaks. Crop to one arch and increase the threshold.");
  }
  const seeds = [];
  for (const i of peaks.sort((a, b) => field[b] - field[a])) {
    const [x, y, z] = physical(grid.affine, i % w, Math.floor(i / w) % h, Math.floor(i / (w * h)));
    // Estimate inter-tooth spacing in the arch plane to suppress peaks along a root.
    if (seeds.some((s) => Math.hypot(s.x - x, s.y - y) < separation)) continue;
    if (seeds.length >= 4096) throw new Error("Too many candidates. Check the threshold or crop.");
    seeds.push({ i, x, y, z, n: 0 });
  }
  const labels = new Uint16Array(field.length);
  const heap = [];
  function push(i, label) {
    labels[i] = label;
    let pos = heap.length;
    while (pos > 0) {
      const parent = (pos - 1) >> 1;
      if (field[heap[parent]] >= field[i]) break;
      heap[pos] = heap[parent];
      pos = parent;
    }
    heap[pos] = i;
  }
  seeds.forEach((s, i) => push(s.i, i + 1));
  while (heap.length) {
    const i = heap[0];
    const last = heap.pop();
    if (heap.length) {
      let pos = 0;
      while (2 * pos + 1 < heap.length) {
        let next = 2 * pos + 1;
        if (next + 1 < heap.length && field[heap[next + 1]] > field[heap[next]]) next++;
        if (field[heap[next]] <= field[last]) break;
        heap[pos] = heap[next];
        pos = next;
      }
      heap[pos] = last;
    }
    seeds[labels[i] - 1].n++;
    for (const j of neighbours(i)) if (field[j] && !labels[j]) push(j, labels[i]);
  }
  return { seeds, labels };
}

function grayscaleUnderlay(values) {
  const stride = Math.max(1, Math.floor(values.length / 65536));
  const sample = [];
  let min = Infinity;
  let max = -Infinity;
  for (let i = 0; i < values.length; i += stride) {
    const v = values[i];
    if (!Number.isFinite(v)) continue;
    if (v < min) min = v;
    if (v > max) max = v;
    sample.push(v);
  }
  let lo = min;
  let hi = max;
  if (sample.length > 0 && max > min) {
    sample.sort((a, b) => a - b);
    const pLo = sample[Math.floor(sample.length * 0.01)];
    const pHi = sample[Math.min(sample.length - 1, Math.floor(sample.length * 0.995))];
    if (pHi > pLo) {
      lo = pLo;
      hi = pHi;
    }
  } else {
    lo = 0;
    hi = 1;
  }
  const span = hi - lo || 1;
  const out = new Uint8Array(values.length);
  for (let i = 0; i < values.length; i++) {
    const v = values[i];
    const norm = Number.isFinite(v) ? (v - lo) / span : 0;
    out[i] = Math.max(0, Math.min(255, Math.round(norm * 255)));
  }
  return out;
}

export async function analyze({ image }, { threshold, minimum, separation, arch, midline }) {
  const grid = await volume(image[0]);
  const size = voxelSize(grid);
  const { seeds, labels } = separate(grid, distanceField(grid, threshold), separation);
  const selected = seeds.filter((s) => s.n * size >= minimum);
  if (!selected.length) throw new Error("No tooth candidates. Review threshold and minimum size.");
  const rows = [];
  const remap = new Uint16Array(seeds.length + 1);
  for (const right of [true, false]) {
    const quadrant = arch === "upper" ? (right ? 1 : 2) : right ? 4 : 3;
    const group = selected
      .filter((s) => s.x >= midline === right)
      .sort((a, b) => b.y - a.y || Math.abs(a.x - midline) - Math.abs(b.x - midline));
    group.forEach((s, k) => {
      const fdi = arch !== "unassigned" && group.length <= 8 ? 10 * quadrant + k + 1 : null;
      const value = fdi ?? 100 + rows.length;
      remap[labels[s.i]] = value;
      rows.push([
        value,
        fdi,
        arch === "unassigned" ? "partial arch" : group.length === 8 ? "review" : "incomplete or extra candidates",
        s.n * size,
        s.x,
        s.y,
        s.z,
      ]);
    });
  }
  const teeth = labels.map((v) => remap[v]);
  const teethImage = imageResult("Candidate labels", grid, teeth, true);
  teethImage.preview.background = grayscaleUnderlay(grid.data);
  return {
    tables: {
      metrics: table(
        "Tooth candidates",
        ["mask_value", "proposed_fdi", "flag", "volume_mm3", "peak_r_mm", "peak_a_mm", "peak_s_mm"],
        rows
      ),
    },
    images: { teeth: teethImage },
    plot: { title: "Candidate volume (mm³)", values: rows.map((r) => r[3]), labels: rows.map((r) => r[0]) },
    note: arch === "unassigned"
      ? "Partial arch. Review the candidate masks. FDI numbers are omitted."
      : "Provisional numbering assumes a complete, level arch. Check every mask and number.",
  };
}
