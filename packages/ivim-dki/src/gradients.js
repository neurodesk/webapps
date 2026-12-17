// BIDS/FSL diffusion gradient table (.bval / .bvec) parsing and shell grouping.

/**
 * Parse whitespace- or comma-separated BIDS/FSL b-values (in s/mm^2).
 */
export function parseBvals(text, expectedCount = null) {
  if (typeof text !== 'string' || !text.trim()) {
    throw new Error('bval file is empty.');
  }
  const tokens = text
    .trim()
    .split(/[\s,;]+/)
    .filter(Boolean);
  const bvals = new Float64Array(tokens.length);
  for (let i = 0; i < tokens.length; i++) {
    const v = Number(tokens[i]);
    if (!Number.isFinite(v) || v < 0) {
      throw new Error(`Invalid b-value "${tokens[i]}" at index ${i} (expected finite non-negative s/mm²).`);
    }
    bvals[i] = v;
  }
  if (expectedCount !== null && bvals.length !== expectedCount) {
    throw new Error(`bval count (${bvals.length}) does not match 4D DWI volume count (${expectedCount}).`);
  }
  return bvals;
}

/**
 * Parse FSL 3xN or transposed Nx3 gradient direction table (.bvec).
 * Returns an array of N `[gx, gy, gz]` unit vectors (or `[0, 0, 0]` on baseline or excluded volumes).
 * Rejects non-finite or grossly non-unit vectors (||g|| outside [0.9, 1.1]) on active weighted
 * volumes (baselineMax < b <= maxBValue when maxBValue > 0). Baseline (b <= baselineMax) rows may
 * contain zeros or NaN entries without failing, since their directions are unused.
 */
export function parseBvecs(text, bvals, { baselineMax = 50, maxBValue = 0 } = {}) {
  if (typeof text !== 'string' || !text.trim()) {
    throw new Error('bvec file is empty.');
  }
  const lines = text
    .trim()
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const rawRows = lines.map((line) => line.split(/[\s,;]+/).filter(Boolean));

  const N = bvals.length;
  let rawDirs;
  if (rawRows.length === 3 && rawRows[0].length === N && rawRows[1].length === N && rawRows[2].length === N) {
    // Standard FSL 3 x N layout
    rawDirs = new Array(N);
    for (let i = 0; i < N; i++) {
      rawDirs[i] = [rawRows[0][i], rawRows[1][i], rawRows[2][i]];
    }
  } else if (rawRows.length === N && rawRows.every((row) => row.length === 3)) {
    // Transposed N x 3 layout
    rawDirs = rawRows.map((row) => [row[0], row[1], row[2]]);
  } else {
    throw new Error(
      `bvec shape (${rawRows.length} rows × ${rawRows[0]?.length ?? 0} cols) does not match ${N} DWI volumes (expected 3×${N} or ${N}×3).`,
    );
  }

  const normalized = new Array(N);
  for (let i = 0; i < N; i++) {
    const gx = Number(rawDirs[i][0]);
    const gy = Number(rawDirs[i][1]);
    const gz = Number(rawDirs[i][2]);
    const allFinite = Number.isFinite(gx) && Number.isFinite(gy) && Number.isFinite(gz);
    const isBaseline = bvals[i] <= baselineMax;
    const isExcluded = maxBValue > 0 && bvals[i] > maxBValue;

    if (isBaseline || isExcluded) {
      if (allFinite) {
        const norm = Math.hypot(gx, gy, gz);
        normalized[i] = norm > 1e-6 ? [gx / norm, gy / norm, gz / norm] : [0, 0, 0];
      } else {
        normalized[i] = [0, 0, 0];
      }
      continue;
    }

    if (!allFinite) {
      throw new Error(`Invalid non-finite bvec entry at weighted volume ${i} (b=${bvals[i]} s/mm²).`);
    }
    const norm = Math.hypot(gx, gy, gz);
    if (norm < 0.9 || norm > 1.1) {
      throw new Error(
        `Gradient vector at volume ${i} (b=${bvals[i]} s/mm²) has non-unit norm ${norm.toFixed(4)} (expected 0.9–1.1).`,
      );
    }
    normalized[i] = [gx / norm, gy / norm, gz / norm];
  }
  return normalized;
}

/**
 * Cluster b-values within `tolerance` (s/mm²) ONLY for DKI shell-count checks and summary curves.
 * Fitting always uses the exact per-volume b-values.
 */
export function clusterDkiShells(bvals, { baselineMax = 50, tolerance = 50 } = {}) {
  const baselineIndices = [];
  const weighted = [];
  for (let i = 0; i < bvals.length; i++) {
    if (bvals[i] <= baselineMax) baselineIndices.push(i);
    else weighted.push({ index: i, b: bvals[i] });
  }
  weighted.sort((a, b) => a.b - b.b);

  const shells = [];
  for (const item of weighted) {
    const last = shells[shells.length - 1];
    if (last && item.b - last.meanB <= tolerance) {
      last.indices.push(item.index);
      last.sumB += item.b;
      last.meanB = last.sumB / last.indices.length;
    } else {
      shells.push({ indices: [item.index], sumB: item.b, meanB: item.b });
    }
  }
  return {
    baselineIndices,
    shells: shells.map((s) => ({ meanB: s.meanB, indices: s.indices })),
  };
}

/**
 * Group identical b-values (default tol = 0) for exact IVIM sufficient-statistic reduction.
 * Preserves every distinct b-value exactly so neither raw-volume SSE nor bSplit eligibility changes.
 */
export function groupExactIvimBvals(bvals, tol = 0) {
  const pairs = [];
  for (let i = 0; i < bvals.length; i++) pairs.push({ b: bvals[i], index: i });
  pairs.sort((a, b) => a.b - b.b);

  const groups = [];
  for (const item of pairs) {
    const last = groups[groups.length - 1];
    if (last && Math.abs(item.b - last.b) <= tol) {
      last.indices.push(item.index);
      last.sumB += item.b;
      last.b = last.sumB / last.indices.length;
    } else {
      groups.push({ b: item.b, sumB: item.b, indices: [item.index] });
    }
  }
  return groups.map((g) => ({ b: g.b, count: g.indices.length, indices: g.indices }));
}
