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

function grayscaleUnderlay(values, dims = null) {
  const sample = [];
  let min = Infinity;
  let max = -Infinity;
  const record = (v) => {
    if (!Number.isFinite(v)) return;
    if (v < min) min = v;
    if (v > max) max = v;
    sample.push(v);
  };
  if (
    Array.isArray(dims)
    && dims.length >= 3
    && dims[0] > 0
    && dims[1] > 0
    && dims[2] > 0
    && dims[0] * dims[1] * dims[2] === values.length
    && values.length > 65536
  ) {
    const [nx, ny, nz] = dims;
    const plane = nx * ny;
    const rawStep = Math.cbrt(values.length / 65536);
    const stepX = Math.max(1, Math.min(nx, Math.round(rawStep)));
    const stepY = Math.max(1, Math.min(ny, Math.round(rawStep)));
    const stepZ = Math.max(1, Math.min(nz, Math.round(rawStep)));
    for (let k = Math.floor(stepZ / 2); k < nz; k += stepZ) {
      const kOff = k * plane;
      for (let j = Math.floor(stepY / 2); j < ny; j += stepY) {
        const rowOff = kOff + j * nx;
        for (let i = Math.floor(stepX / 2); i < nx; i += stepX) {
          record(values[rowOff + i]);
        }
      }
    }
  } else {
    const stride = Math.max(1, Math.floor(values.length / 65536));
    for (let i = 0; i < values.length; i += stride) {
      record(values[i]);
    }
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

function solveLinear3x3(A, b) {
  const M = [
    [A[0][0], A[0][1], A[0][2], b[0]],
    [A[1][0], A[1][1], A[1][2], b[1]],
    [A[2][0], A[2][1], A[2][2], b[2]],
  ];
  for (let col = 0; col < 3; col++) {
    let pivot = col;
    let maxAbs = Math.abs(M[col][col]);
    for (let r = col + 1; r < 3; r++) {
      const v = Math.abs(M[r][col]);
      if (v > maxAbs) {
        maxAbs = v;
        pivot = r;
      }
    }
    if (maxAbs < 1e-10) return null;
    if (pivot !== col) {
      const tmp = M[col];
      M[col] = M[pivot];
      M[pivot] = tmp;
    }
    const diag = M[col][col];
    for (let r = col + 1; r < 3; r++) {
      const factor = M[r][col] / diag;
      for (let c = col; c < 4; c++) {
        M[r][c] -= factor * M[col][c];
      }
    }
  }
  const x = [0, 0, 0];
  for (let r = 2; r >= 0; r--) {
    let sum = M[r][3];
    for (let c = r + 1; c < 3; c++) {
      sum -= M[r][c] * x[c];
    }
    x[r] = sum / M[r][r];
  }
  return x.every(Number.isFinite) ? x : null;
}

// A turned arch can still fit an upright parabola well. Test each front gap
// as the origin of a symmetry axis. Pair teeth from the front outwards so a
// missing posterior segment on one side does not itself imply a turn.
const FRONT_TOLERANCE_MM = 3;

function hasTurnedArch(selected, front, estX, ySpan) {
  if (selected.length > 16) return false;
  let best = null;
  for (let i = 1; i < front.length; i++) {
    const x = (front[i - 1].x + front[i].x) / 2;
    const y = (front[i - 1].y + front[i].y) / 2;
    const distance = (p) => Math.hypot(p.x - x, p.y - y);
    const ordered = [...selected].sort((a, b) => distance(a) - distance(b));
    const left = ordered.filter((p) => p.x < x);
    const right = ordered.filter((p) => p.x >= x);
    const n = Math.min(left.length, right.length);
    if (n < 2) continue;

    // Opposite teeth should form parallel chords perpendicular to the midline.
    let dx = 0;
    let dy = 0;
    for (let j = 0; j < n; j++) {
      dx += right[j].x - left[j].x;
      dy += right[j].y - left[j].y;
    }
    const length = Math.hypot(dx, dy);
    const cos = dx / length;
    const sin = dy / length;
    let matches = 0;
    let error = 0;
    for (let j = 0; j < n; j++) {
      const a = left[j];
      const b = right[j];
      const gap = Math.hypot(
        (a.x + b.x - 2 * x) * cos + (a.y + b.y - 2 * y) * sin,
        (b.y - a.y) * cos - (b.x - a.x) * sin,
      );
      if (gap <= FRONT_TOLERANCE_MM) matches++;
      error += gap;
    }
    if (!best || matches > best.matches || (matches === best.matches && error / n < best.mean)) {
      best = { matches, mean: error / n, sin, x };
    }
  }
  if (!best || best.matches < 2) return false;
  // Apply the existing front-pair tolerance to both the proposed incisor gap
  // and the perpendicular drift from a fixed X halfway along the arch.
  return Math.abs(best.x - estX) > FRONT_TOLERANCE_MM
    || Math.abs(best.sin) * ySpan / 2 > FRONT_TOLERANCE_MM;
}

/**
 * Estimate the bilateral arch midline RAS X from the anterior curvature / symmetry axis
 * of the detected tooth candidates rather than from min/max X extents.
 * Returns { reliable: boolean, x: number | null, reason: string | null }.
 */
function estimateArchMidlineX(selected) {
  if (selected.length < 4) {
    return { reliable: false, x: null, reason: "fewer than 4 candidates" };
  }
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  let sumX = 0;
  let sumY = 0;
  for (const s of selected) {
    if (s.x < minX) minX = s.x;
    if (s.x > maxX) maxX = s.x;
    if (s.y < minY) minY = s.y;
    if (s.y > maxY) maxY = s.y;
    sumX += s.x;
    sumY += s.y;
  }
  const xSpan = maxX - minX;
  const ySpan = maxY - minY;
  if (xSpan < 10 || ySpan < 4) {
    return { reliable: false, x: null, reason: "insufficient arch span" };
  }

  // Fit y = a * u^2 + b * u + c where u = x - meanX (in RAS, +Y is anterior so a dental arch is concave: a < 0).
  const meanX = sumX / selected.length;
  const meanY = sumY / selected.length;
  let s0 = 0;
  let s1 = 0;
  let s2 = 0;
  let s3 = 0;
  let s4 = 0;
  let t0 = 0;
  let t1 = 0;
  let t2 = 0;
  for (const s of selected) {
    const u = s.x - meanX;
    const u2 = u * u;
    s0 += 1;
    s1 += u;
    s2 += u2;
    s3 += u2 * u;
    s4 += u2 * u2;
    t0 += s.y;
    t1 += u * s.y;
    t2 += u2 * s.y;
  }
  const coeffs = solveLinear3x3(
    [
      [s4, s3, s2],
      [s3, s2, s1],
      [s2, s1, s0],
    ],
    [t2, t1, t0],
  );
  if (!coeffs) {
    return { reliable: false, x: null, reason: "degenerate arch geometry" };
  }
  const [a, b, c] = coeffs;
  if (a >= -0.002) {
    return { reliable: false, x: null, reason: "no anterior arch curvature" };
  }

  let ssTot = 0;
  let ssRes = 0;
  for (const s of selected) {
    const u = s.x - meanX;
    const pred = a * u * u + b * u + c;
    ssRes += (s.y - pred) ** 2;
    ssTot += (s.y - meanY) ** 2;
  }
  const r2 = ssTot > 1e-6 ? 1 - ssRes / ssTot : 0;
  if (r2 < 0.45) {
    return { reliable: false, x: null, reason: "irregular candidate distribution" };
  }

  const xParab = meanX - b / (2 * a);
  if (xParab <= minX + 1.0 || xParab >= maxX - 1.0) {
    return { reliable: false, x: null, reason: "one-sided arch" };
  }

  const rightSide = selected.filter((s) => s.x > xParab + 0.5);
  const leftSide = selected.filter((s) => s.x < xParab - 0.5);
  if (rightSide.length < 2 || leftSide.length < 2) {
    return { reliable: false, x: null, reason: "one-sided or incomplete arch" };
  }

  // Prefer the midpoint of an anterior front pair straddling xParab (or within 3 mm of it)
  // when that split puts at most 8 candidates on each side.
  const frontBandY = maxY - Math.min(6.0, ySpan * 0.3);
  const frontCandidates = selected
    .filter((s) => s.y >= frontBandY)
    .sort((p, q) => p.x - q.x);

  const countSplit = (splitX) => {
    let r = 0;
    for (const s of selected) {
      if (s.x >= splitX) r++;
    }
    return { right: r, left: selected.length - r };
  };
  const parabSplit = countSplit(xParab);
  const parabOver8 = parabSplit.right > 8 || parabSplit.left > 8;

  let bestPair = null;
  for (let i = 0; i < frontCandidates.length - 1; i++) {
    const pL = frontCandidates[i];
    const pR = frontCandidates[i + 1];
    if (pR.x - pL.x > 14 || Math.abs(pR.y - pL.y) > 5) continue;
    const midX = 0.5 * (pL.x + pR.x);
    const straddles = pL.x <= xParab && pR.x >= xParab;
    const nearEst = Math.min(Math.abs(pL.x - xParab), Math.abs(pR.x - xParab)) <= FRONT_TOLERANCE_MM;
    if (!straddles && !nearEst) continue;
    const split = countSplit(midX);
    if (split.right < 2 || split.left < 2 || split.right > 8 || split.left > 8) continue;
    const midOffset = Math.abs(midX - xParab);
    // When xParab already gives <= 8 per side, avoid shifting > 3 mm for an asymmetric missing-incisor gap.
    if (!parabOver8 && midOffset > FRONT_TOLERANCE_MM) continue;
    if (parabOver8 && midOffset > 6.0) continue;
    const pairFrontY = Math.min(pL.y, pR.y);
    if (
      !bestPair
      || midOffset < bestPair.midOffset - 0.5
      || (Math.abs(midOffset - bestPair.midOffset) <= 0.5 && pairFrontY > bestPair.pairFrontY)
    ) {
      bestPair = { idx: i, midX, midOffset, pairFrontY };
    }
  }

  const estX = bestPair ? bestPair.midX : xParab;
  const finalSplit = countSplit(estX);
  if (hasTurnedArch(selected, frontCandidates, estX, ySpan)) {
    const largerSide = Math.max(finalSplit.left, finalSplit.right);
    const reason = largerSide > 8
      ? `${largerSide} candidates on one side; check the midline for a turned or asymmetric arch`
      : "arch appears turned or asymmetric";
    return { reliable: false, x: null, reason };
  }
  if (finalSplit.right < 2 || finalSplit.left < 2) {
    return { reliable: false, x: null, reason: "fewer than 2 candidates on one side" };
  }

  // Withhold numbering when another adjacent front pair lies clearly further forward than the
  // chosen split (for example, a strongly one-sided arch where parabola bias shifts onto a flank),
  // unless one side already exceeds 8 candidates (which triggers the dedicated overcrowded-side notice).
  if (finalSplit.right <= 8 && finalSplit.left <= 8) {
    let chosenPairIdx = bestPair ? bestPair.idx : -1;
    let chosenFrontY = bestPair ? bestPair.pairFrontY : null;
    if (chosenFrontY === null) {
      for (let i = 0; i < frontCandidates.length - 1; i++) {
        const pL = frontCandidates[i];
        const pR = frontCandidates[i + 1];
        if (pL.x <= estX && pR.x >= estX) {
          chosenPairIdx = i;
          chosenFrontY = Math.min(pL.y, pR.y);
          break;
        }
      }
    }
    if (chosenFrontY !== null) {
      for (let i = 0; i < frontCandidates.length - 1; i++) {
        if (i === chosenPairIdx) continue;
        const qL = frontCandidates[i];
        const qR = frontCandidates[i + 1];
        if (qR.x - qL.x > 14 || Math.abs(qR.y - qL.y) > 5) continue;
        const qFrontY = Math.min(qL.y, qR.y);
        if (qFrontY >= chosenFrontY + 1.5) {
          return { reliable: false, x: null, reason: "ambiguous anterior midline" };
        }
      }
    }
  }

  return { reliable: true, x: estX, reason: null };
}

function resolveMidlineSetting(midline, midlineMode) {
  if (midlineMode === "manual") {
    const num = typeof midline === "string" ? Number(midline.trim()) : Number(midline);
    if (!Number.isFinite(num) || num < -1000 || num > 1000) {
      throw new Error("Manual midline RAS X must be a finite number between -1000 and 1000 mm.");
    }
    return { source: "manual", value: num };
  }
  if (midline === undefined || midline === null) {
    return { source: "auto", value: null };
  }
  if (typeof midline === "string") {
    const trimmed = midline.trim();
    if (!trimmed || trimmed.toLowerCase() === "auto") {
      return { source: "auto", value: null };
    }
    const num = Number(trimmed);
    if (!Number.isFinite(num) || num < -1000 || num > 1000) {
      throw new Error("Midline RAS X must be blank (Auto) or a finite number between -1000 and 1000 mm.");
    }
    return { source: "manual", value: num };
  }
  if (typeof midline === "number") {
    if (!Number.isFinite(midline)) {
      return { source: "auto", value: null };
    }
    // Preserve backward compatibility with callers passing default { midline: 0, midlineMode: "auto" }
    // while ensuring any non-zero supplied midline always overrides auto mode.
    if (midlineMode === "auto" && midline === 0) {
      return { source: "auto", value: null };
    }
    if (midline < -1000 || midline > 1000) {
      throw new Error("Midline RAS X must be between -1000 and 1000 mm.");
    }
    return { source: "manual", value: midline };
  }
  return { source: "auto", value: null };
}

export async function analyze({ image }, { threshold, minimum, separation, arch, midline, midlineMode }) {
  const grid = await volume(image[0]);
  const size = voxelSize(grid);
  const { canonical, mapLabelsBack } = canonicalizeGridToRas(grid);
  const { seeds, labels } = separate(canonical, distanceField(canonical, threshold), separation);
  const selected = seeds.filter((s) => s.n * size >= minimum);
  if (!selected.length) throw new Error("No tooth candidates. Review threshold and minimum size.");

  const midlineSetting = resolveMidlineSetting(midline, midlineMode);
  const autoEstimate = estimateArchMidlineX(selected);
  const useAutoMidline = midlineSetting.source === "auto";
  const effectiveMidline = useAutoMidline ? autoEstimate.x : midlineSetting.value;
  const omitForUncertainMidline = arch !== "unassigned" && useAutoMidline && !autoEstimate.reliable;

  const rows = [];
  const remap = new Uint16Array(seeds.length + 1);
  let maxAutoSideCount = 0;
  let omitForOvercrowdedSide = false;
  if (omitForUncertainMidline) {
    const ordered = [...selected].sort((a, b) => b.y - a.y || b.x - a.x);
    ordered.forEach((s) => {
      const value = 100 + rows.length;
      remap[labels[s.i]] = value;
      rows.push([
        value,
        null,
        "midline uncertain",
        s.n * size,
        s.x,
        s.y,
        s.z,
      ]);
    });
  } else {
    const splitX = effectiveMidline ?? 0;
    const groups = [true, false].map((right) => ({
      right,
      quadrant: arch === "upper" ? (right ? 1 : 2) : right ? 4 : 3,
      items: selected
        .filter((s) => s.x >= splitX === right)
        .sort((a, b) => b.y - a.y || Math.abs(a.x - splitX) - Math.abs(b.x - splitX)),
    }));
    maxAutoSideCount = Math.max(groups[0].items.length, groups[1].items.length);
    omitForOvercrowdedSide = arch !== "unassigned" && useAutoMidline && maxAutoSideCount > 8;
    for (const { quadrant, items } of groups) {
      items.forEach((s, k) => {
        const fdi =
          arch !== "unassigned" && !omitForOvercrowdedSide && items.length <= 8
            ? 10 * quadrant + k + 1
            : null;
        const value = fdi ?? 100 + rows.length;
        remap[labels[s.i]] = value;
        rows.push([
          value,
          fdi,
          arch === "unassigned"
            ? "partial arch"
            : omitForOvercrowdedSide
              ? "midline uncertain"
              : items.length === 8
                ? "review"
                : "incomplete or extra candidates",
          s.n * size,
          s.x,
          s.y,
          s.z,
        ]);
      });
    }
  }
  const canonicalTeeth = labels.map((v) => remap[v]);
  const teeth = mapLabelsBack(canonicalTeeth);
  const teethImage = imageResult("Candidate labels", grid, teeth, true);
  teethImage.preview.background = grayscaleUnderlay(grid.data, grid.dims);

  const manualOffsetWarning =
    !useAutoMidline
    && arch !== "unassigned"
    && autoEstimate.reliable
    && Math.abs(effectiveMidline - autoEstimate.x) > 4;

  let note;
  if (arch === "unassigned") {
    note = "Partial arch. Review the candidate masks. FDI numbers are omitted.";
  } else if (omitForUncertainMidline) {
    note = `Automatic midline could not be determined reliably (${autoEstimate.reason}); FDI numbers are omitted. Enter a manual Midline RAS X in More settings if known.`;
  } else if (omitForOvercrowdedSide) {
    note = `FDI numbers are omitted (${maxAutoSideCount} candidates on one side; check the midline in More settings).`;
  } else if (manualOffsetWarning) {
    note = `Warning: manual midline X = ${effectiveMidline.toFixed(1)} mm differs from the estimated arch midline (X = ${autoEstimate.x.toFixed(1)} mm); verify Midline RAS X in More settings. Provisional numbering assumes a complete, level arch that is not turned.`;
  } else if (useAutoMidline) {
    note = `Provisional numbering uses detected arch midline X = ${effectiveMidline.toFixed(1)} mm (adjust in More settings) and assumes a complete, level arch that is not turned. Check every mask and number.`;
  } else {
    note = `Provisional numbering uses manual midline X = ${effectiveMidline.toFixed(1)} mm and assumes a complete, level arch that is not turned. Check every mask and number.`;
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
      midlineReliable: useAutoMidline ? autoEstimate.reliable : true,
      effectiveMidlineMm: Number.isFinite(effectiveMidline) ? Number(effectiveMidline.toFixed(2)) : null,
      estimatedArchMidlineXMm: autoEstimate.reliable ? Number(autoEstimate.x.toFixed(2)) : null,
    },
  };
}
