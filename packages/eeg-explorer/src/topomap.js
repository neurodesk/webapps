// Perrin et al. (1989) Spherical Spline Topographic Interpolation (m = 4, N = 50 Legendre terms,
// regularization lambda = 1e-8) over unit-sphere electrode coordinates + azimuthal equidistant
// scalp disk evaluation + standalone publication-quality SVG figures (5-band topomap & Welch PSD).

import { diskToSphere, HEAD_RADIUS_NORM } from './montage.js';

export const SPLINE_ORDER_M = 4;
export const SPLINE_LEGENDRE_TERMS = 50;
export const SPLINE_LAMBDA = 1e-8;

// Precomputed weights (2n + 1) / (n * (n + 1))^m for Perrin spherical spline g_m(x)
const PERRIN_WEIGHTS = (() => {
  const w = new Float64Array(SPLINE_LEGENDRE_TERMS + 1);
  for (let n = 1; n <= SPLINE_LEGENDRE_TERMS; n++) {
    w[n] = (2 * n + 1) / Math.pow(n * (n + 1), SPLINE_ORDER_M);
  }
  return w;
})();

/**
 * Evaluate Perrin et al. (1989) spherical spline kernel g_m(x) at cosine distance x in [-1, 1].
 */
export function perrinKernel(cosGamma) {
  const x = Math.max(-1, Math.min(1, cosGamma));
  let pPrev = 1.0; // P_0(x)
  let pCurr = x; // P_1(x)
  let sum = PERRIN_WEIGHTS[1] * pCurr;
  for (let n = 2; n <= SPLINE_LEGENDRE_TERMS; n++) {
    const pNext = ((2 * n - 1) * x * pCurr - (n - 1) * pPrev) / n;
    sum += PERRIN_WEIGHTS[n] * pNext;
    pPrev = pCurr;
    pCurr = pNext;
  }
  return sum / (4 * Math.PI);
}

/**
 * Solve (n x n) linear system A * x = b via Gaussian elimination with partial pivoting.
 */
function solveLinearSystem(A, b) {
  const n = b.length;
  const M = A.map((row) => Float64Array.from(row));
  const rhs = Float64Array.from(b);

  for (let col = 0; col < n; col++) {
    let pivotRow = col;
    let maxAbs = Math.abs(M[col][col]);
    for (let r = col + 1; r < n; r++) {
      const v = Math.abs(M[r][col]);
      if (v > maxAbs) {
        maxAbs = v;
        pivotRow = r;
      }
    }
    if (!(maxAbs > 1e-18)) {
      throw new Error('Singular spherical spline interpolation matrix (coincident or degenerate electrodes).');
    }
    if (pivotRow !== col) {
      const tmpRow = M[col];
      M[col] = M[pivotRow];
      M[pivotRow] = tmpRow;
      const tmpRhs = rhs[col];
      rhs[col] = rhs[pivotRow];
      rhs[pivotRow] = tmpRhs;
    }

    const pivot = M[col][col];
    for (let r = col + 1; r < n; r++) {
      const factor = M[r][col] / pivot;
      if (factor === 0) continue;
      for (let k = col + 1; k < n; k++) {
        M[r][k] -= factor * M[col][k];
      }
      rhs[r] -= factor * rhs[col];
    }
  }

  const x = new Float64Array(n);
  for (let r = n - 1; r >= 0; r--) {
    let s = rhs[r];
    for (let k = r + 1; k < n; k++) s -= M[r][k] * x[k];
    x[r] = s / M[r][r];
  }
  return x;
}

/**
 * Fit Perrin et al. (1989) spherical spline coefficients (c_0, c_1..c_K) for electrode sites
 * electrodes: [{ x, y, z }] (unit sphere) and scalar values[K].
 * Solves:
 *   (G + lambda * I) * c + 1 * c0 = values
 *   1^T * c = 0
 */
export function fitSphericalSpline(electrodes, values, { lambda = SPLINE_LAMBDA } = {}) {
  const k = electrodes.length;
  if (k < 4) {
    throw new Error(`Spherical spline topomap requires at least 4 recognized scalp electrodes (found ${k}).`);
  }
  const n = k + 1;
  const A = Array.from({ length: n }, () => new Float64Array(n));
  const rhs = new Float64Array(n);

  // Row/col 0 is constant c0: 0 * c0 + sum(c_j) = 0
  for (let i = 0; i < k; i++) {
    A[0][i + 1] = 1.0;
    A[i + 1][0] = 1.0;
    rhs[i + 1] = values[i];
    const ei = electrodes[i];
    for (let j = i; j < k; j++) {
      const ej = electrodes[j];
      const cosG = ei.x * ej.x + ei.y * ej.y + ei.z * ej.z;
      const gij = perrinKernel(cosG) + (i === j ? lambda : 0);
      A[i + 1][j + 1] = gij;
      A[j + 1][i + 1] = gij;
    }
  }

  const sol = solveLinearSystem(A, rhs);
  const c0 = sol[0];
  const coeffs = sol.subarray(1);
  return { c0, coeffs, electrodes, lambda };
}

/**
 * Evaluate a fitted spherical spline at any unit-sphere query point (x, y, z).
 */
export function evalSphericalSpline(spline, x, y, z) {
  const { c0, coeffs, electrodes } = spline;
  let val = c0;
  for (let i = 0; i < electrodes.length; i++) {
    const e = electrodes[i];
    val += coeffs[i] * perrinKernel(x * e.x + y * e.y + z * e.z);
  }
  return val;
}

/**
 * Interpolate electrode values onto a (gridSize x gridSize) azimuthal equidistant scalp disk
 * (u, v in [-1, 1], r <= 1; outside disk is NaN). Row 0 is top (+v anterior/nasion) so canvas
 * rendering maps directly to screen coordinates.
 */
export function buildTopomapGrid(
  electrodes,
  values,
  { gridSize = 96, lambda = SPLINE_LAMBDA, clampMin = null, clampMax = null } = {},
) {
  if (electrodes.length < 4) return null;
  const spline = fitSphericalSpline(electrodes, values, { lambda });
  const grid = new Float32Array(gridSize * gridSize);
  let minVal = Infinity;
  let maxVal = -Infinity;

  for (let row = 0; row < gridSize; row++) {
    // Row 0 -> v = +1 (anterior / nose up), Row gridSize-1 -> v = -1 (posterior / inion down)
    const v = 1 - (2 * (row + 0.5)) / gridSize;
    for (let col = 0; col < gridSize; col++) {
      const u = -1 + (2 * (col + 0.5)) / gridSize;
      const pt = diskToSphere(u, v);
      const idx = row * gridSize + col;
      if (!pt) {
        grid[idx] = NaN;
        continue;
      }
      let val = evalSphericalSpline(spline, pt[0], pt[1], pt[2]);
      if (clampMin !== null && val < clampMin) val = clampMin;
      if (clampMax !== null && val > clampMax) val = clampMax;
      grid[idx] = val;
      if (val < minVal) minVal = val;
      if (val > maxVal) maxVal = val;
    }
  }

  return {
    gridSize,
    grid,
    minVal,
    maxVal,
    electrodes: electrodes.map((e, i) => ({ name: e.name, u: e.u, v: e.v, value: values[i] })),
    c0: spline.c0,
    coeffs: Array.from(spline.coeffs),
  };
}

/**
 * Viridis-inspired perceptually uniform RGB lookup for t in [0, 1].
 */
export function colormapRgb(t) {
  const c = Math.max(0, Math.min(1, t));
  const stops = [
    [0.0, 68, 1, 84],
    [0.25, 59, 82, 139],
    [0.5, 33, 145, 140],
    [0.75, 94, 201, 98],
    [1.0, 253, 231, 37],
  ];
  for (let i = 1; i < stops.length; i++) {
    if (c <= stops[i][0]) {
      const f = (c - stops[i - 1][0]) / (stops[i][0] - stops[i - 1][0]);
      return [
        Math.round(stops[i - 1][1] + f * (stops[i][1] - stops[i - 1][1])),
        Math.round(stops[i - 1][2] + f * (stops[i][2] - stops[i - 1][2])),
        Math.round(stops[i - 1][3] + f * (stops[i][3] - stops[i - 1][3])),
      ];
    }
  }
  return [253, 231, 37];
}

function escapeXml(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/**
 * Render a standalone multi-band SVG scalp topomap figure across all 5 canonical EEG bands.
 */
export function renderTopomapSvg(topomaps, { unitLabel = 'Relative power (%)' } = {}) {
  const bandMeta = [
    ['delta', 'Delta (1–4 Hz)'],
    ['theta', 'Theta (4–8 Hz)'],
    ['alpha', 'Alpha (8–13 Hz)'],
    ['beta', 'Beta (13–30 Hz)'],
    ['gamma', 'Gamma (30–45 Hz)'],
  ].filter(([id]) => topomaps?.[id]);

  if (bandMeta.length === 0) return null;

  const panelW = 190;
  const panelH = 225;
  const totalW = panelW * bandMeta.length + 24;
  const totalH = panelH + 44;
  const parts = [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${totalW} ${totalH}" width="${totalW}" height="${totalH}">`,
    `<rect width="${totalW}" height="${totalH}" fill="#ffffff"/>`,
    `<text x="${totalW / 2}" y="22" text-anchor="middle" font-family="Inter, sans-serif" font-size="13" font-weight="600" fill="#18181b">Scalp Topographic Maps — ${escapeXml(unitLabel)}</text>`,
  ];

  // Downsample 96x96 grid to 32x32 cells inside SVG for compact, crisp vector output
  const svgCells = 32;
  const radiusPx = 72;

  bandMeta.forEach(([id, title], idx) => {
    const tm = topomaps[id];
    const cx = 12 + idx * panelW + panelW / 2;
    const cy = 128;
    const { gridSize, grid, minVal, maxVal, electrodes } = tm;
    const span = Math.max(1e-6, maxVal - minVal);
    const cellW = (2 * radiusPx) / svgCells;
    const clipId = `scalp-clip-${id}`;

    parts.push(`<defs><clipPath id="${clipId}"><circle cx="${cx}" cy="${cy}" r="${radiusPx}"/></clipPath></defs>`);
    parts.push(`<text x="${cx}" y="46" text-anchor="middle" font-family="Inter, sans-serif" font-size="11.5" font-weight="600" fill="#27272a">${escapeXml(title)}</text>`);
    parts.push(`<g clip-path="url(#${clipId})">`);

    for (let r = 0; r < svgCells; r++) {
      const gr = Math.min(gridSize - 1, Math.floor(((r + 0.5) * gridSize) / svgCells));
      for (let c = 0; c < svgCells; c++) {
        const gc = Math.min(gridSize - 1, Math.floor(((c + 0.5) * gridSize) / svgCells));
        const val = grid[gr * gridSize + gc];
        if (!Number.isFinite(val)) continue;
        const [R, G, B] = colormapRgb((val - minVal) / span);
        const x = (cx - radiusPx + c * cellW).toFixed(1);
        const y = (cy - radiusPx + r * cellW).toFixed(1);
        parts.push(`<rect x="${x}" y="${y}" width="${(cellW + 0.6).toFixed(1)}" height="${(cellW + 0.6).toFixed(1)}" fill="rgb(${R},${G},${B})"/>`);
      }
    }
    parts.push('</g>');

    // Head outline at 92° equator ring (HEAD_RADIUS_NORM) + nose + ears + outer skirt ring
    const headR = radiusPx * HEAD_RADIUS_NORM;
    parts.push(`<circle cx="${cx}" cy="${cy}" r="${radiusPx}" fill="none" stroke="#d4d4d8" stroke-width="1" stroke-dasharray="3 3"/>`);
    parts.push(`<circle cx="${cx}" cy="${cy}" r="${headR.toFixed(1)}" fill="none" stroke="#18181b" stroke-width="1.6"/>`);
    // Nose
    parts.push(`<path d="M ${(cx - 7).toFixed(1)} ${(cy - headR + 1).toFixed(1)} L ${cx} ${(cy - headR - 11).toFixed(1)} L ${(cx + 7).toFixed(1)} ${(cy - headR + 1).toFixed(1)}" fill="none" stroke="#18181b" stroke-width="1.6" stroke-linejoin="round"/>`);
    // Ears
    parts.push(`<path d="M ${(cx - headR).toFixed(1)} ${(cy - 9).toFixed(1)} C ${(cx - headR - 7).toFixed(1)} ${(cy - 7).toFixed(1)} ${(cx - headR - 7).toFixed(1)} ${(cy + 7).toFixed(1)} ${(cx - headR).toFixed(1)} ${(cy + 9).toFixed(1)}" fill="none" stroke="#18181b" stroke-width="1.4"/>`);
    parts.push(`<path d="M ${(cx + headR).toFixed(1)} ${(cy - 9).toFixed(1)} C ${(cx + headR + 7).toFixed(1)} ${(cy - 7).toFixed(1)} ${(cx + headR + 7).toFixed(1)} ${(cy + 7).toFixed(1)} ${(cx + headR).toFixed(1)} ${(cy + 9).toFixed(1)}" fill="none" stroke="#18181b" stroke-width="1.4"/>`);

    // Electrode dots
    for (const e of electrodes) {
      const ex = cx + e.u * radiusPx;
      const ey = cy - e.v * radiusPx;
      parts.push(`<circle cx="${ex.toFixed(1)}" cy="${ey.toFixed(1)}" r="2" fill="#18181b" stroke="#ffffff" stroke-width="0.7"/>`);
    }

    // Mini scale bar label
    parts.push(
      `<text x="${cx}" y="${cy + radiusPx + 18}" text-anchor="middle" font-family="Inter, sans-serif" font-size="10" fill="#52525b">${minVal.toFixed(1)} – ${maxVal.toFixed(1)}%</text>`,
    );
  });

  parts.push('</svg>');
  return parts.join('\n') + '\n';
}

/**
 * Render a standalone SVG Welch PSD plot (median + selected channel in dB µV²/Hz with shaded canonical bands).
 */
export function renderPsdSvg({ freqsHz, medianPsd, selectedPsd, selectedLabel, maxFreqHz = 50 }) {
  const W = 720;
  const H = 340;
  const padL = 62;
  const padR = 24;
  const padT = 38;
  const padB = 46;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;

  const fMax = Math.min(maxFreqHz, freqsHz[freqsHz.length - 1]);
  const idxs = [];
  for (let i = 0; i < freqsHz.length; i++) {
    if (freqsHz[i] >= 0.5 && freqsHz[i] <= fMax) idxs.push(i);
  }
  const toDb = (p) => 10 * Math.log10(Math.max(p, 1e-6));
  const medDb = idxs.map((i) => toDb(medianPsd[i]));
  const selDb = selectedPsd ? idxs.map((i) => toDb(selectedPsd[i])) : [];
  const allDb = [...medDb, ...selDb];
  let yMin = Math.floor(Math.min(...allDb) / 5) * 5;
  let yMax = Math.ceil(Math.max(...allDb) / 5) * 5;
  if (yMax <= yMin) yMax = yMin + 10;

  const xOf = (f) => padL + (f / fMax) * plotW;
  const yOf = (db) => padT + ((yMax - db) / (yMax - yMin)) * plotH;

  const bandShades = [
    [1, 4, '#dbeafe', 'δ'],
    [4, 8, '#dcfce7', 'θ'],
    [8, 13, '#fef3c7', 'α'],
    [13, 30, '#fce7f3', 'β'],
    [30, 45, '#ede9fe', 'γ'],
  ];

  const parts = [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}">`,
    `<rect width="${W}" height="${H}" fill="#ffffff"/>`,
    `<text x="${W / 2}" y="22" text-anchor="middle" font-family="Inter, sans-serif" font-size="13" font-weight="600" fill="#18181b">Welch Power Spectral Density (dB re 1 µV²/Hz)</text>`,
  ];

  for (const [bLo, bHi, fill, sym] of bandShades) {
    if (bLo >= fMax) continue;
    const x1 = xOf(bLo);
    const x2 = xOf(Math.min(bHi, fMax));
    parts.push(`<rect x="${x1.toFixed(1)}" y="${padT}" width="${(x2 - x1).toFixed(1)}" height="${plotH}" fill="${fill}" opacity="0.55"/>`);
    parts.push(`<text x="${((x1 + x2) / 2).toFixed(1)}" y="${padT + 14}" text-anchor="middle" font-family="Inter, sans-serif" font-size="11" font-weight="600" fill="#52525b">${sym}</text>`);
  }

  // Axes and ticks
  parts.push(`<rect x="${padL}" y="${padT}" width="${plotW}" height="${plotH}" fill="none" stroke="#a1a1aa" stroke-width="1"/>`);
  for (let f = 0; f <= fMax; f += 5) {
    const x = xOf(f);
    parts.push(`<line x1="${x.toFixed(1)}" y1="${padT + plotH}" x2="${x.toFixed(1)}" y2="${padT + plotH + 4}" stroke="#52525b"/>`);
    parts.push(`<text x="${x.toFixed(1)}" y="${padT + plotH + 17}" text-anchor="middle" font-family="Inter, sans-serif" font-size="10" fill="#52525b">${f}</text>`);
  }
  const yStep = Math.max(5, Math.ceil((yMax - yMin) / 6 / 5) * 5);
  for (let db = yMin; db <= yMax; db += yStep) {
    const y = yOf(db);
    parts.push(`<line x1="${padL - 4}" y1="${y.toFixed(1)}" x2="${padL}" y2="${y.toFixed(1)}" stroke="#52525b"/>`);
    parts.push(`<text x="${padL - 8}" y="${(y + 3).toFixed(1)}" text-anchor="end" font-family="Inter, sans-serif" font-size="10" fill="#52525b">${db}</text>`);
  }

  const polyline = (vals) => idxs.map((idx, k) => `${xOf(freqsHz[idx]).toFixed(1)},${yOf(vals[k]).toFixed(1)}`).join(' ');
  parts.push(`<polyline fill="none" stroke="#18181b" stroke-width="2" points="${polyline(medDb)}"/>`);
  if (selDb.length) {
    parts.push(`<polyline fill="none" stroke="#16a34a" stroke-width="2" points="${polyline(selDb)}"/>`);
  }

  parts.push(`<text x="${W / 2}" y="${H - 8}" text-anchor="middle" font-family="Inter, sans-serif" font-size="11" fill="#27272a">Frequency (Hz)</text>`);
  parts.push(`<text x="16" y="${padT + plotH / 2}" text-anchor="middle" transform="rotate(-90 16 ${padT + plotH / 2})" font-family="Inter, sans-serif" font-size="11" fill="#27272a">PSD (dB µV²/Hz)</text>`);

  // Legend
  parts.push(`<line x1="${W - 220}" y1="${padT + 14}" x2="${W - 202}" y2="${padT + 14}" stroke="#18181b" stroke-width="2"/>`);
  parts.push(`<text x="${W - 196}" y="${padT + 18}" font-family="Inter, sans-serif" font-size="10.5" fill="#18181b">Channel median</text>`);
  if (selectedLabel) {
    parts.push(`<line x1="${W - 220}" y1="${padT + 30}" x2="${W - 202}" y2="${padT + 30}" stroke="#16a34a" stroke-width="2"/>`);
    parts.push(`<text x="${W - 196}" y="${padT + 34}" font-family="Inter, sans-serif" font-size="10.5" fill="#16a34a">${escapeXml(selectedLabel)}</text>`);
  }

  parts.push('</svg>');
  return parts.join('\n') + '\n';
}
