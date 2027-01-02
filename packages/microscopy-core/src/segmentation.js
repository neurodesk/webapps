// DOM-free instance segmentation helpers: parameter bounds, output naming, 2D morphometry,
// label outlines, instance evaluation metrics, CSV table formatting, and provenance builders.

/**
 * Validate a numeric parameter against `[min, max]` with a fallback for missing values.
 * Set `integer: true` to require whole numbers and `emptyAsFallback: true` to coerce string inputs.
 */
export function boundedNumber(value, fallback, min, max, name, { integer = false, emptyAsFallback = false } = {}) {
  if (emptyAsFallback) {
    if (value === undefined || value === null || value === '' || Number.isNaN(Number(value))) return fallback;
    const num = Number(value);
    if (!Number.isFinite(num) || num < min || num > max) {
      throw new Error(`${name} must be between ${min} and ${max}.`);
    }
    if (integer && !Number.isInteger(num)) throw new Error(`${name} must be a whole number.`);
    return num;
  }
  if (value === undefined || value === null || Number.isNaN(value)) return fallback;
  if (typeof value !== 'number' || value < min || value > max) {
    throw new Error(`${name} must be between ${min} and ${max}.`);
  }
  if (integer && !Number.isInteger(value)) throw new Error(`${name} must be a whole number.`);
  return value;
}

/** Filesystem-safe stem from an input name. */
export function safeStem(base, fallback = 'image') {
  const clean = String(base || fallback).replace(/[^A-Za-z0-9._-]+/g, '_');
  let start = 0;
  let end = clean.length;
  while (start < end && clean[start] === '_') start += 1;
  while (end > start && clean[end - 1] === '_') end -= 1;
  return clean.slice(start, end) || fallback;
}

/** `<safeStem>_<appId>_<suffix>`. */
export function outputName(base, appId, suffix) {
  return `${safeStem(base)}_${appId}_${suffix}`;
}

/**
 * Resolve export spacing `{ x, y, z, unit }` for 2D/3D label TIFF output.
 * Mirrors partial single-axis XY calibration to keep pixels square.
 */
export function exportSpacingFor(spacing, { is3d = false, anisotropy = null, preferAnisotropy = false } = {}) {
  const hasX = spacing?.x > 0;
  const hasY = spacing?.y > 0;
  if (preferAnisotropy) {
    if (!is3d) {
      if (hasX && hasY) return spacing;
      if (hasX || hasY) {
        const xy = hasX ? spacing.x : spacing.y;
        return { x: xy, y: xy, z: spacing.z ?? null, unit: spacing.unit ?? 'micron' };
      }
      return null;
    }
    if (hasX || hasY) {
      const x = hasX ? spacing.x : spacing.y;
      const y = hasY ? spacing.y : spacing.x;
      return { x, y, z: anisotropy * x, unit: spacing.unit ?? 'micron' };
    }
    return { x: null, y: null, z: anisotropy, unit: null };
  }
  if (hasX || hasY) {
    const x = hasX ? spacing.x : spacing.y;
    const y = hasY ? spacing.y : spacing.x;
    const z = is3d ? (spacing.z > 0 ? spacing.z : (anisotropy > 0 ? anisotropy * x : null)) : null;
    return { x, y, z, unit: spacing.unit ?? 'micron' };
  }
  if (is3d) {
    if (spacing?.z > 0 && spacing?.unit !== 'micron') return { x: null, y: null, z: spacing.z, unit: spacing.unit ?? null };
    if (anisotropy > 0) return { x: null, y: null, z: anisotropy, unit: null };
  }
  return null;
}

// --- CSV & File Builders ---

/** RFC 4180 CSV cell escaping. */
export function csvCell(value) {
  const text = value === null || value === undefined ? '' : String(value);
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

/** Build a CSV string with trailing newline from column headers and row arrays. */
export function formatCsv(headers, rows) {
  const lines = [headers.map(csvCell).join(',')];
  for (const row of rows) lines.push(row.map(csvCell).join(','));
  return `${lines.join('\n')}\n`;
}

/** 2D per-nucleus CSV table (StarDist format). */
export function nucleiCsv(nuclei) {
  const lines = ['id,centroid_x,centroid_y,area_px,mean_intensity,probability'];
  for (const row of nuclei) {
    lines.push([row.id, row.x.toFixed(3), row.y.toFixed(3), row.area, row.mean.toPrecision(7), row.probability.toFixed(4)].join(','));
  }
  return `${lines.join('\n')}\n`;
}

/** 3D per-nucleus CSV table (StarDist format). */
export function nucleiCsv3D(nuclei) {
  const lines = ['id,centroid_x,centroid_y,centroid_z,volume_vox,mean_intensity,probability'];
  for (const row of nuclei) {
    lines.push([row.id, row.x.toFixed(3), row.y.toFixed(3), row.z.toFixed(3), row.volume, row.mean.toPrecision(7), row.probability.toFixed(4)].join(','));
  }
  return `${lines.join('\n')}\n`;
}

/** 2D per-cell CSV table (Cellpose format). */
export function cellsCsv(cells) {
  const lines = ['id,centroid_x,centroid_y,area_px,mean_intensity'];
  for (const row of cells) {
    lines.push([row.id, row.x.toFixed(3), row.y.toFixed(3), row.area, row.mean.toFixed(3)].join(','));
  }
  return `${lines.join('\n')}\n`;
}

/** 3D per-cell CSV table (Cellpose format). */
export function cellsCsv3D(cells) {
  const lines = ['id,centroid_x,centroid_y,centroid_z,volume_vox,mean_intensity'];
  for (const row of cells) {
    lines.push([row.id, row.x.toFixed(3), row.y.toFixed(3), row.z.toFixed(3), row.volume, row.mean.toFixed(5)].join(','));
  }
  return `${lines.join('\n')}\n`;
}

/** Per-nucleus 2D morphometry CSV table with physical µm units when calibrated (InstanSeg format). */
export function morphometryCsv(rows) {
  const hasUm = rows.some((r) => r.areaUm2 !== null);
  const header = hasUm
    ? 'id,centroid_x_px,centroid_y_px,area_px,area_um2,equiv_diameter_um,bbox_x,bbox_y,bbox_w,bbox_h'
    : 'id,centroid_x_px,centroid_y_px,area_px,equiv_diameter_px,bbox_x,bbox_y,bbox_w,bbox_h';
  const lines = [header];
  for (const r of rows) {
    const cols = hasUm
      ? [
          r.id,
          r.centroidX.toFixed(3),
          r.centroidY.toFixed(3),
          r.areaPx,
          r.areaUm2.toFixed(3),
          r.equivDiameterUm.toFixed(3),
          ...r.bbox,
        ]
      : [
          r.id,
          r.centroidX.toFixed(3),
          r.centroidY.toFixed(3),
          r.areaPx,
          r.equivDiameterPx.toFixed(3),
          ...r.bbox,
        ];
    lines.push(cols.join(','));
  }
  return `${lines.join('\n')}\n`;
}

function promptSummary(prompt) {
  const positive = prompt.points.filter((point) => point[2] === 1).length;
  const negative = prompt.points.length - positive;
  return [prompt.box ? 'box' : '', positive ? `${positive}+` : '', negative ? `${negative}-` : ''].filter(Boolean).join(' ');
}

function meanHeaders(planes) {
  return planes.length === 1
    ? ['mean_intensity']
    : planes.map((plane, c) => `mean_${plane.kind?.match(/^(red|green|blue)$/) ? plane.kind : `channel${c + 1}`}`);
}

/** 2D per-object CSV table (micro-sam interactive prompt segmentation format). */
export function objectsCsv(rows, planes) {
  const header = ['id', 'area_px', 'centroid_x', 'centroid_y', 'bbox_x0', 'bbox_y0', 'bbox_x1', 'bbox_y1', ...meanHeaders(planes), 'predicted_iou', 'prompt'];
  const lines = [header.join(',')];
  for (const row of rows) {
    lines.push([
      row.id,
      row.area,
      row.x.toFixed(3),
      row.y.toFixed(3),
      ...row.box,
      ...row.means.map((mean) => mean.toPrecision(7)),
      row.score.toFixed(4),
      promptSummary(row.prompt),
    ].join(','));
  }
  return `${lines.join('\n')}\n`;
}

/** 3D per-object CSV table (micro-sam Z-stack segmentation format). */
export function objectsCsv3D(rows, planes) {
  const header = ['id', 'volume_vx', 'slices', 'centroid_x', 'centroid_y', 'centroid_z', 'bbox_x0', 'bbox_y0', 'bbox_z0', 'bbox_x1', 'bbox_y1', 'bbox_z1', ...meanHeaders(planes), 'predicted_iou', 'prompt'];
  const lines = [header.join(',')];
  for (const row of rows) {
    lines.push([
      row.id,
      row.volume,
      row.slices,
      row.x.toFixed(3),
      row.y.toFixed(3),
      row.z.toFixed(3),
      ...row.box,
      ...row.means.map((mean) => mean.toPrecision(7)),
      row.score.toFixed(4),
      promptSummary(row.prompt),
    ].join(','));
  }
  return `${lines.join('\n')}\n`;
}

// --- Instance Label Measurements, Outlines & Parity Metrics ---

/** Compute per-instance 2D morphometry (id, centroid, area in px and optional µm², equivalent diameter, bbox). */
export function measureLabels2D(labels, width, height, pixelSize = null) {
  let maxId = 0;
  for (let i = 0; i < labels.length; i += 1) if (labels[i] > maxId) maxId = labels[i];
  if (maxId === 0) return [];

  const area = new Int32Array(maxId + 1);
  const sumX = new Float64Array(maxId + 1);
  const sumY = new Float64Array(maxId + 1);
  const minX = new Int32Array(maxId + 1).fill(width);
  const maxX = new Int32Array(maxId + 1).fill(-1);
  const minY = new Int32Array(maxId + 1).fill(height);
  const maxY = new Int32Array(maxId + 1).fill(-1);

  for (let y = 0; y < height; y += 1) {
    const row = y * width;
    for (let x = 0; x < width; x += 1) {
      const id = labels[row + x];
      if (id <= 0) continue;
      area[id] += 1;
      sumX[id] += x;
      sumY[id] += y;
      if (x < minX[id]) minX[id] = x;
      if (x > maxX[id]) maxX[id] = x;
      if (y < minY[id]) minY[id] = y;
      if (y > maxY[id]) maxY[id] = y;
    }
  }

  const umPerPx = pixelSize && Number.isFinite(pixelSize) && pixelSize > 0 ? pixelSize : null;
  const rows = [];
  for (let id = 1; id <= maxId; id += 1) {
    const px = area[id];
    if (px === 0) continue;
    const eqDiamPx = 2 * Math.sqrt(px / Math.PI);
    rows.push({
      id,
      centroidX: sumX[id] / px,
      centroidY: sumY[id] / px,
      areaPx: px,
      areaUm2: umPerPx ? px * umPerPx * umPerPx : null,
      equivDiameterPx: eqDiamPx,
      equivDiameterUm: umPerPx ? eqDiamPx * umPerPx : null,
      bbox: [minX[id], minY[id], maxX[id] - minX[id] + 1, maxY[id] - minY[id] + 1],
    });
  }
  return rows;
}

/** Extract 1-pixel 4-connected interior boundary outlines from an instance label map. */
export function labelOutlines(labels, width, height) {
  const out = new Int32Array(labels.length);
  for (let y = 0; y < height; y += 1) {
    const row = y * width;
    for (let x = 0; x < width; x += 1) {
      const id = labels[row + x];
      if (id <= 0) continue;
      if (
        x === 0 || x === width - 1 || y === 0 || y === height - 1
        || labels[row + x - 1] !== id
        || labels[row + x + 1] !== id
        || labels[row - width + x] !== id
        || labels[row + width + x] !== id
      ) {
        out[row + x] = id;
      }
    }
  }
  return out;
}

/**
 * Permutation-invariant instance segmentation comparison against a reference label map:
 * computes foreground Dice, greedy 1-to-1 matched F1 at IoU >= 0.5, 0.75, 0.90, and mean matched IoU.
 */
export function compareInstanceLabels(pred, ref) {
  const areaP = new Map();
  const areaR = new Map();
  const inter = new Map();
  let fgBoth = 0;
  let fgP = 0;
  let fgR = 0;
  for (let i = 0; i < pred.length; i += 1) {
    const p = pred[i];
    const r = ref[i];
    if (p > 0) {
      fgP += 1;
      areaP.set(p, (areaP.get(p) || 0) + 1);
    }
    if (r > 0) {
      fgR += 1;
      areaR.set(r, (areaR.get(r) || 0) + 1);
    }
    if (p > 0 && r > 0) {
      fgBoth += 1;
      const key = `${p}:${r}`;
      inter.set(key, (inter.get(key) || 0) + 1);
    }
  }

  const pairs = [];
  for (const [key, cnt] of inter.entries()) {
    const sep = key.indexOf(':');
    const p = Number(key.slice(0, sep));
    const r = Number(key.slice(sep + 1));
    const iou = cnt / (areaP.get(p) + areaR.get(r) - cnt);
    pairs.push({ p, r, iou });
  }
  pairs.sort((a, b) => b.iou - a.iou);

  const usedP = new Set();
  const usedR = new Set();
  const matched = [];
  for (const pair of pairs) {
    if (usedP.has(pair.p) || usedR.has(pair.r)) continue;
    usedP.add(pair.p);
    usedR.add(pair.r);
    matched.push(pair.iou);
  }

  const nP = areaP.size;
  const nR = areaR.size;
  const f1At = (thr) => {
    const tp = matched.filter((v) => v >= thr).length;
    const denom = nP + nR;
    return denom ? (2 * tp) / denom : 1;
  };
  const meanIou = matched.length ? matched.reduce((s, v) => s + v, 0) / matched.length : 1;
  const fgDice = (fgP + fgR) ? (2 * fgBoth) / (fgP + fgR) : 1;

  return {
    predCount: nP,
    refCount: nR,
    matchedCount: matched.length,
    f1At50: Number(f1At(0.5).toFixed(6)),
    f1At75: Number(f1At(0.75).toFixed(6)),
    f1At90: Number(f1At(0.9).toFixed(6)),
    meanMatchedIou: Number(meanIou.toFixed(6)),
    foregroundDice: Number(fgDice.toFixed(6)),
  };
}

// --- Provenance & Output File Helpers ---

export function textFile(text, name, type = 'text/plain') {
  return new File([text], name, { type });
}

export function csvFile(text, name) {
  return new File([text], name, { type: 'text/csv' });
}

export function jsonFile(value, name) {
  return new File([`${JSON.stringify(value, null, 2)}\n`], name, { type: 'application/json' });
}

export function buildProvenance({ app, version, method, input, parameters, summary, seconds, ...extra }) {
  return {
    ...(app !== undefined ? { app } : {}),
    ...(version !== undefined ? { version } : {}),
    ...(method !== undefined ? { method } : {}),
    ...(input !== undefined ? { input } : {}),
    ...(parameters !== undefined ? { parameters } : {}),
    ...(summary !== undefined ? { summary } : {}),
    ...(seconds !== undefined ? { seconds } : {}),
    ...extra,
  };
}
