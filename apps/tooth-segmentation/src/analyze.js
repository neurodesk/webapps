import { volume, physical, voxelSize, imageResult } from "@neurodesk/analysis-workspace/volume";
import { table } from "@neurodesk/analysis-workspace/tables";

const AXIS_PERMUTATIONS = [
  [0, 1, 2],
  [0, 2, 1],
  [1, 0, 2],
  [1, 2, 0],
  [2, 0, 1],
  [2, 1, 0],
];

// Reorient a voxel grid to canonical RAS+ storage so distance ties and greedy seed suppression
// are identical across RAS, LAS, LPS, ASR, and DICOM inputs.
function canonicalizeGridToRas(grid) {
  const { dims, affine, data } = grid;
  const cols = [0, 1, 2].map((c) => {
    const len = Math.hypot(affine[0][c], affine[1][c], affine[2][c]) || 1;
    return [affine[0][c] / len, affine[1][c] / len, affine[2][c] / len];
  });
  let perm = AXIS_PERMUTATIONS[0];
  let bestScore = -1;
  for (const cand of AXIS_PERMUTATIONS) {
    const score = Math.abs(cols[cand[0]][0]) + Math.abs(cols[cand[1]][1]) + Math.abs(cols[cand[2]][2]);
    if (score > bestScore) {
      bestScore = score;
      perm = cand;
    }
  }
  const flip = [
    affine[0][perm[0]] < 0,
    affine[1][perm[1]] < 0,
    affine[2][perm[2]] < 0,
  ];
  if (perm[0] === 0 && perm[1] === 1 && perm[2] === 2 && !flip[0] && !flip[1] && !flip[2]) {
    return { canonical: grid, mapLabelsBack: (labels) => labels };
  }

  const [nx, ny, nz] = dims;
  const origStrides = [1, nx, nx * ny];
  const cDims = [dims[perm[0]], dims[perm[1]], dims[perm[2]]];
  const [cx, cy, cz] = cDims;
  const cPlane = cx * cy;

  const cAffine = [
    [0, 0, 0, affine[0][3]],
    [0, 0, 0, affine[1][3]],
    [0, 0, 0, affine[2][3]],
    [0, 0, 0, 1],
  ];
  for (let c = 0; c < 3; c++) {
    const src = perm[c];
    const sign = flip[c] ? -1 : 1;
    for (let r = 0; r < 3; r++) {
      cAffine[r][c] = sign * affine[r][src];
      if (flip[c]) {
        cAffine[r][3] += (dims[src] - 1) * affine[r][src];
      }
    }
  }

  const Ctor = data.constructor || Float32Array;
  const cData = new Ctor(data.length);
  const s0 = origStrides[perm[0]];
  const s1 = origStrides[perm[1]];
  const s2 = origStrides[perm[2]];
  const m0 = dims[perm[0]] - 1;
  const m1 = dims[perm[1]] - 1;
  const m2 = dims[perm[2]] - 1;

  for (let k = 0; k < cz; k++) {
    const ok = (flip[2] ? m2 - k : k) * s2;
    const kBase = k * cPlane;
    for (let j = 0; j < cy; j++) {
      const oj = ok + (flip[1] ? m1 - j : j) * s1;
      const rowBase = kBase + j * cx;
      for (let i = 0; i < cx; i++) {
        const oi = oj + (flip[0] ? m0 - i : i) * s0;
        cData[rowBase + i] = data[oi];
      }
    }
  }

  const mapLabelsBack = (cLabels) => {
    const out = new Uint16Array(cLabels.length);
    for (let k = 0; k < cz; k++) {
      const ok = (flip[2] ? m2 - k : k) * s2;
      const kBase = k * cPlane;
      for (let j = 0; j < cy; j++) {
        const oj = ok + (flip[1] ? m1 - j : j) * s1;
        const rowBase = kBase + j * cx;
        for (let i = 0; i < cx; i++) {
          const oi = oj + (flip[0] ? m0 - i : i) * s0;
          out[oi] = cLabels[rowBase + i];
        }
      }
    }
    return out;
  };

  return {
    canonical: { ...grid, dims: cDims, affine: cAffine, data: cData },
    mapLabelsBack,
  };
}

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

export async function analyze({ image }, { threshold, minimum, separation, arch, midline, midlineMode }) {
  const grid = await volume(image[0]);
  const size = voxelSize(grid);
  const { canonical, mapLabelsBack } = canonicalizeGridToRas(grid);
  const { seeds, labels } = separate(canonical, distanceField(canonical, threshold), separation);
  const selected = seeds.filter((s) => s.n * size >= minimum);
  if (!selected.length) throw new Error("No tooth candidates. Review threshold and minimum size.");

  let minX = Infinity;
  let maxX = -Infinity;
  for (const s of selected) {
    if (s.x < minX) minX = s.x;
    if (s.x > maxX) maxX = s.x;
  }
  const archCenterX = 0.5 * (minX + maxX);
  const useAutoMidline =
    midlineMode === "auto"
      ? true
      : midlineMode === "manual"
        ? false
        : !Number.isFinite(midline);
  const effectiveMidline = useAutoMidline ? archCenterX : midline;

  const rows = [];
  const remap = new Uint16Array(seeds.length + 1);
  let rightCount = 0;
  let leftCount = 0;
  for (const right of [true, false]) {
    const quadrant = arch === "upper" ? (right ? 1 : 2) : right ? 4 : 3;
    const group = selected
      .filter((s) => s.x >= effectiveMidline === right)
      .sort((a, b) => b.y - a.y || Math.abs(a.x - effectiveMidline) - Math.abs(b.x - effectiveMidline));
    if (right) rightCount = group.length;
    else leftCount = group.length;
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
  const canonicalTeeth = labels.map((v) => remap[v]);
  const teeth = mapLabelsBack(canonicalTeeth);
  const teethImage = imageResult("Candidate labels", grid, teeth, true);
  teethImage.preview.background = grayscaleUnderlay(grid.data);

  const manualOffsetWarning =
    !useAutoMidline
    && arch !== "unassigned"
    && (Math.abs(effectiveMidline - archCenterX) > 3 || rightCount === 0 || leftCount === 0);

  let note;
  if (arch === "unassigned") {
    note = "Partial arch. Review the candidate masks. FDI numbers are omitted.";
  } else if (manualOffsetWarning) {
    note = `Warning: manual midline X = ${effectiveMidline.toFixed(1)} mm is offset from the detected arch centre (X = ${archCenterX.toFixed(1)} mm); use Auto midline or adjust Midline in More settings. Provisional numbering assumes a complete, level arch.`;
  } else if (useAutoMidline) {
    note = `Provisional numbering uses detected arch midline X = ${effectiveMidline.toFixed(1)} mm (adjust in More settings) and assumes a complete, level arch. Check every mask and number.`;
  } else {
    note = `Provisional numbering uses manual midline X = ${effectiveMidline.toFixed(1)} mm and assumes a complete, level arch. Check every mask and number.`;
  }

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
    note,
    details: {
      midlineSource: useAutoMidline ? "auto" : "manual",
      effectiveMidlineMm: Number(effectiveMidline.toFixed(2)),
      detectedArchCenterXMm: Number(archCenterX.toFixed(2)),
    },
  };
}
