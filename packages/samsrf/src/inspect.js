// Per-vertex inspection, predicted-vs-observed time-series replay, 2D pRF / CF profile
// evaluation, and cross-vertex / cross-result comparisons backed by @neurodesk/samsrf.
// Imports the WebAssembly glue directly so index.js can re-export without a module cycle.
import * as core from '../wasm/samsrf_wasm.js';
import { Apertures } from '../wasm/samsrf_wasm.js';
import { findRawR2Name, findThresholdR2Name, isSubjectHrf } from './inputs.js';
import { indexToVoxel, sameNiftiGrid, spatialUnitToMm, voxelToMm } from './nifti.js';

/** Default 2D spatial grid resolution (side x side) for pRF profile heatmaps. */
const PROFILE_GRID_SIDE = 41;
const VALID_CONVENTIONS = new Set(['samsrf-10.4', 'samsrfx-10.003']);

function resolveExportConvention(value = 'samsrf-10.4') {
  if (typeof value !== 'string' || !VALID_CONVENTIONS.has(value)) {
    throw new Error(`Unknown export convention ${JSON.stringify(value)}.`);
  }
  return value;
}

function parseModel(kind, json, hrfFitOverride) {
  return JSON.parse(core.parseModel(kind, json, hrfFitOverride));
}

function prfProfileXy(source, params, xy) {
  return core.prfProfileXy(source, Float64Array.from(params), xy);
}

function predictTimecourse(rfp, apertures) {
  return core.predictTimecourse(rfp, apertures);
}

function predictResponse(source, params, xy, apertures, divisiveNormalisation = false) {
  return core.predictResponse(source, Float64Array.from(params), xy, apertures, Boolean(divisiveNormalisation)) ?? null;
}

function pearson(x, y) {
  return core.pearson(Float64Array.from(x), Float64Array.from(y));
}

function errfun({ prfFunction, apertures, xy, hrfSpec, params, observed, downsampling = 1, cssNonlinearity = false, divisiveNormalisation = false }) {
  const source = typeof prfFunction === 'string' ? prfFunction : prfFunction?.source;
  const fit = hrfSpec != null && !ArrayBuffer.isView(hrfSpec) && !Array.isArray(hrfSpec);
  const kernel = fit ? undefined : Float64Array.from(hrfSpec);
  return core.errfun(source, apertures, xy, kernel, fit ? hrfSpec.fit : undefined, Float64Array.from(params), observed, downsampling, cssNonlinearity, Boolean(divisiveNormalisation));
}

function subjectHrfKernel(model, fP) {
  if (!isSubjectHrf(model?.Hrf)) throw new Error(`model: Hrf ${JSON.stringify(model?.Hrf ?? null)} does not name a subject HRF fit (hrf_*)`);
  const tr = Array.isArray(model.TR) && model.TR.length === 1 ? model.TR[0] : model.TR;
  if (!(typeof tr === 'number' && Number.isFinite(tr) && tr > 0)) {
    throw new Error(`model: TR must be a positive number to build the subject HRF, not ${JSON.stringify(model.TR ?? null)}`);
  }
  const values = Array.from(fP);
  if (!values.every((value) => typeof value === 'number' && Number.isFinite(value))) {
    throw new Error('subject HRF fit: fP holds a value that is not finite');
  }
  return core.hrfOldSchool(tr, Float64Array.from(values));
}

function indexByVertex(vertices) {
  const map = new Map();
  if (!vertices) return map;
  for (let index = 0; index < vertices.length; index += 1) map.set(vertices[index], index);
  return map;
}

function rowIndex(values, name) {
  const exact = values.indexOf(name);
  if (exact >= 0) return exact;
  const lower = name.toLowerCase();
  return values.findIndex((candidate) => candidate.toLowerCase() === lower);
}

function findRow(map, candidates) {
  for (const name of candidates) {
    if (map.has(name)) return map.get(name);
  }
  const lower = candidates.map((name) => name.toLowerCase());
  for (const [key, row] of map) {
    if (lower.includes(key.toLowerCase())) return row;
  }
  return null;
}

/**
 * Derives Polar and Eccentricity by row name (not positional order) so reordered loose GIfTI
 * exports never feed the wrong rows into core.polarAndEccentricity.
 */
function derivePolarAndEccentricity(allRows, vertices, convention) {
  const x0 = findRow(allRows, ['x0']);
  const y0 = findRow(allRows, ['y0']);
  if (!x0 || !y0) return null;
  const r2 = findRow(allRows, ['R^2']);
  const packed = new Float64Array(vertices * 3);
  if (r2) {
    packed.set(r2, 0);
  } else {
    for (let i = 0; i < vertices; i += 1) {
      packed[i] = Number.isFinite(x0[i]) && Number.isFinite(y0[i]) && (x0[i] !== 0 || y0[i] !== 0) ? 1 : 0;
    }
  }
  packed.set(x0, vertices);
  packed.set(y0, vertices * 2);
  return core.polarAndEccentricity(['R^2', 'x0', 'y0'], vertices, packed, convention);
}

/** Physical quantity/unit tag used to prevent comparing incompatible maps across analyses. */
export function rowUnit(analysis, rowName) {
  const lower = String(rowName ?? '').toLowerCase();
  if (lower === 'r^2' || lower === 'nr^2' || lower === 'noise ceiling') return 'r2';
  if (lower === 'polar') return 'deg-angle';
  if (lower === 'eccentricity' || lower === 'x0' || lower === 'y0' || lower === 'sigma' || lower === 'sigma1' || lower === 'sigma2' || lower === 'centre' || lower === 'surround') {
    return 'deg';
  }
  if (lower === 'fwhm') return analysis === 'cf' ? 'mm' : 'deg';
  if (lower === 'vx') return 'vertex';
  if (lower === 'beta' || lower === 'baseline') return 'signal';
  if (lower === 'exponent') return 'exponent';
  if (lower === 'normconst') return 'percent-overlap';
  if (lower === 'rlat' || lower === 'ulat' || lower === 'rdisp' || lower === 'udisp' || lower === 'amprat') return 'hrf';
  return `custom:${lower}`;
}

function wrapAngleDeg(delta) {
  const wrapped = ((delta + 180) % 360 + 360) % 360 - 180;
  return wrapped === -180 ? 180 : wrapped;
}

function circularCorrelationDeg(xs, ys) {
  const n = xs.length;
  if (n < 2) return NaN;
  const toRad = Math.PI / 180;
  let sinX = 0;
  let cosX = 0;
  let sinY = 0;
  let cosY = 0;
  for (let i = 0; i < n; i += 1) {
    sinX += Math.sin(xs[i] * toRad);
    cosX += Math.cos(xs[i] * toRad);
    sinY += Math.sin(ys[i] * toRad);
    cosY += Math.cos(ys[i] * toRad);
  }
  const meanX = Math.atan2(sinX, cosX);
  const meanY = Math.atan2(sinY, cosY);
  let num = 0;
  let denX = 0;
  let denY = 0;
  for (let i = 0; i < n; i += 1) {
    const sx = Math.sin(xs[i] * toRad - meanX);
    const sy = Math.sin(ys[i] * toRad - meanY);
    num += sx * sy;
    denX += sx * sx;
    denY += sy * sy;
  }
  const denom = Math.sqrt(denX * denY);
  return denom > 0 ? num / denom : NaN;
}

function linearRegression(x, y) {
  const n = Math.min(x.length, y.length);
  if (n < 2) return { slope: NaN, intercept: NaN };
  let mx = 0;
  let my = 0;
  for (let i = 0; i < n; i += 1) {
    if (!Number.isFinite(x[i]) || !Number.isFinite(y[i])) return { slope: NaN, intercept: NaN };
    mx += x[i];
    my += y[i];
  }
  mx /= n;
  my /= n;
  let sxx = 0;
  let sxy = 0;
  for (let i = 0; i < n; i += 1) {
    const dx = x[i] - mx;
    sxx += dx * dx;
    sxy += dx * (y[i] - my);
  }
  if (sxx === 0) return { slope: 0, intercept: my };
  const slope = sxy / sxx;
  return { slope, intercept: my - slope * mx };
}

function extractCourse(data, vertexIndex, precision) {
  const { volumes, courses } = data;
  const start = vertexIndex * volumes;
  const out = new Float64Array(volumes);
  for (let t = 0; t < volumes; t += 1) {
    const value = courses[start + t];
    out[t] = precision === 'single' ? Math.fround(value) : value;
  }
  return out;
}

function resolveKernel(parsed, spec, meta) {
  if (spec?.hrf instanceof Float64Array) return spec.hrf;
  if (spec?.hrf === 'none') return null;
  if (spec?.hrf === 'fit') return core.hrfSpmCanonical(parsed.tr);
  if (parsed.hrf?.type === 'none') return null;
  if (parsed.hrf?.type === 'oldSchoolFile') {
    if (Array.isArray(meta?.subjectHrf?.fP)) return subjectHrfKernel(meta.model, meta.subjectHrf.fP);
    return null;
  }
  if (parsed.hrf?.type === 'vertexWiseFile') return null;
  if (parsed.hrf?.type === 'fit') return core.hrfSpmCanonical(parsed.tr);
  const values = parsed.hrf?.values === undefined ? undefined : Float64Array.from(parsed.hrf.values);
  const resolved = core.hrfResolve(parsed.hrf.type, values, parsed.hrf.file, parsed.tr);
  return resolved.type === 'kernel' ? resolved.values : null;
}

function buildVertexHrfRows(vertexHrf, vertices) {
  if (!vertexHrf || !Array.isArray(vertexHrf.values) || !(vertexHrf.data instanceof Float64Array)) return null;
  if (vertexHrf.vertices !== undefined && vertexHrf.vertices !== vertices) return null;
  if (vertexHrf.data.length !== vertexHrf.values.length * vertices) return null;
  const slots = new Array(5).fill(null);
  for (let row = 0; row < vertexHrf.values.length; row += 1) {
    const lower = String(vertexHrf.values[row]).toLowerCase();
    let slot = -1;
    if (lower === 'rlat') slot = 0;
    else if (lower === 'ulat') slot = 1;
    else if (lower === 'rdisp') slot = 2;
    else if (lower === 'udisp') slot = 3;
    else if (lower === 'amprat' || lower === 'r/u' || lower === 'r_u') slot = 4;
    if (slot >= 0) slots[slot] = vertexHrf.data.subarray(row * vertices, (row + 1) * vertices);
  }
  return slots.every(Boolean) ? slots : null;
}

function symmetricLinspace(half, n) {
  if (n <= 0) return [];
  if (n === 1) return [half];
  const steps = n - 1;
  const out = new Float64Array(n);
  for (let i = 0; i < n; i += 1) out[i] = (2 * i - steps) * (half / steps);
  out[0] = -half;
  out[n - 1] = half;
  return out;
}

/** Matches exes/samsrf/core/src/revcor_prf.rs pixel_grid (column-major). */
function rcPixelGrid(scalingFactor, rows, cols) {
  const xs = symmetricLinspace(scalingFactor, cols);
  const ys = symmetricLinspace(scalingFactor, rows);
  const pixels = rows * cols;
  const xc = new Float64Array(pixels);
  const yc = new Float64Array(pixels);
  for (let p = 0; p < pixels; p += 1) {
    xc[p] = xs[Math.floor(p / rows)];
    yc[p] = ys[rows - 1 - (p % rows)];
  }
  return { xc, yc };
}

function parityTier({ precision, arithmeticReference, mapsPrecision }) {
  if (mapsPrecision === 'float32') return 'approximate';
  if (precision === 'single') return 'single-precision';
  if (arithmeticReference && arithmeticReference !== 'current') return 'reference-arithmetic';
  return 'exact';
}

function parityTolerance({ precision, mapsPrecision }) {
  if (mapsPrecision === 'float32' || precision === 'single') return 5e-3;
  return 1e-4;
}

function buildSquareGridXy(side, extent) {
  const xy = new Float64Array(side * side * 2);
  let k = 0;
  for (let row = 0; row < side; row += 1) {
    const y = extent - (2 * extent * row) / (side - 1);
    for (let col = 0; col < side; col += 1) {
      const x = -extent + (2 * extent * col) / (side - 1);
      xy[k] = x;
      xy[k + 1] = y;
      k += 2;
    }
  }
  return xy;
}

function medianOf(values) {
  if (!values.length) return NaN;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function samplePoints(points, maxPoints, selectedVertex) {
  if (points.length <= maxPoints) return points;
  const step = points.length / maxPoints;
  const sampled = [];
  let hasSelected = false;
  for (let i = 0; i < maxPoints; i += 1) {
    const point = points[Math.floor(i * step)];
    if (point.vertex === selectedVertex) hasSelected = true;
    sampled.push(point);
  }
  if (selectedVertex != null && !hasSelected) {
    const selected = points.find((point) => point.vertex === selectedVertex);
    if (selected) sampled[sampled.length - 1] = selected;
  }
  return sampled;
}

/**
 * Formats a `timecourse(vertex)` result as CSV for download.
 */
export function formatTimecourseCsv(tc) {
  if (!tc?.observed) return '';
  const hasSecond = Array.isArray(tc.predicted) || ArrayBuffer.isView(tc.predicted);
  const xCol = tc.analysis === 'cf' ? 'volume' : 'time_s';
  const secondCol = tc.analysis === 'cf' ? 'seed_vx' : 'predicted';
  const header = hasSecond
    ? (tc.analysis === 'cf' ? `${xCol},observed,${secondCol}` : `${xCol},observed,${secondCol},residual`)
    : `${xCol},observed`;
  const lines = [header];
  for (let i = 0; i < tc.observed.length; i += 1) {
    const t = tc.times ? tc.times[i] : i;
    const obs = tc.observed[i];
    if (!hasSecond) {
      lines.push(`${t},${obs}`);
    } else {
      const pred = tc.predicted[i];
      if (tc.analysis === 'cf') lines.push(`${t},${obs},${pred}`);
      else lines.push(`${t},${obs},${pred},${obs - pred}`);
    }
  }
  return `${lines.join('\n')}\n`;
}

/**
 * Creates a scientific inspector over a merged SamSrf result (`job.merge` or `readLossless`),
 * optionally paired with the prepared `spec` (preprocessed courses, apertures / seed + template)
 * for per-vertex time-series replay and profile reconstruction.
 */
export function createInspector(initialSpec, merged, meta = {}) {
  if (!merged?.maps?.values || !merged?.maps?.data || !Number.isInteger(merged?.maps?.vertices)) {
    throw new Error('createInspector: merged.maps must provide { values, vertices, data }.');
  }
  let spec = initialSpec;
  const { maps, raw = null, imaginary = null } = merged;
  const vertices = maps.vertices;
  const analysis = meta.analysis ?? spec?.kind ?? null;
  const model = meta.model ?? (spec?.model ? JSON.parse(spec.model) : null);
  const convention = resolveExportConvention(meta.exportConvention ?? model?.Export_Convention);
  const precision = meta.precision ?? merged.precision ?? (model?.Data_Precision === 'single' ? 'single' : 'double');
  const arithmeticReference = meta.arithmeticReference ?? merged.arithmeticReference ?? model?.Arithmetic_Reference ?? 'current';
  const mapsPrecision = meta.mapsPrecision ?? 'float64';
  const hemisphere = meta.hemisphere ?? meta.options?.hemisphere ?? null;
  const rawNvertLh = meta.nvertLh ?? meta.options?.nvertLh ?? spec?.nvertLh ?? null;
  const nvertLh = Number.isInteger(rawNvertLh) && rawNvertLh > 0 && rawNvertLh < vertices ? rawNvertLh : null;
  const volume = meta.volume ?? merged.volume ?? initialSpec?.volume ?? null;
  const space = meta.space ?? (volume || hemisphere === 'vol' ? 'volume' : 'surface');
  // Prefer the HRF maps persisted with the result (lossless v2) over ambient UI inputs when inspecting saved results.
  const vertexHrfRows = buildVertexHrfRows(merged.vertexHrf ?? initialSpec?.vertexHrf ?? meta.vertexHrf ?? null, vertices);
  const vertexHrfKernelAt = (vertex, tr) => {
    if (!vertexHrfRows) return null;
    const params = Float64Array.of(
      vertexHrfRows[0][vertex],
      vertexHrfRows[1][vertex],
      vertexHrfRows[2][vertex],
      vertexHrfRows[3][vertex],
      vertexHrfRows[4][vertex],
    );
    return core.hrfDoublegamma(tr, params);
  };

  let parsed = null;
  if (analysis && model) {
    const hrfFitOverride = spec?.hrf === 'fit'
      ? true
      : (spec?.hrf !== undefined || vertexHrfRows)
        ? false
        : undefined;
    try {
      parsed = parseModel(analysis, typeof model === 'string' ? model : JSON.stringify(model), hrfFitOverride);
    } catch {
      parsed = null;
    }
  }

  const allRows = new Map();
  maps.values.forEach((name, index) => {
    allRows.set(name, maps.data.subarray(index * vertices, (index + 1) * vertices));
  });
  // Preserve supplied Polar/Eccentricity maps when present; derive by row name otherwise.
  const hasSuppliedPolar = Boolean(findRow(allRows, ['Polar']));
  const hasSuppliedEcc = Boolean(findRow(allRows, ['Eccentricity']));
  if (!hasSuppliedPolar || !hasSuppliedEcc) {
    const derived = derivePolarAndEccentricity(allRows, vertices, convention);
    if (derived) {
      if (!hasSuppliedPolar) allRows.set('Polar', derived.polar);
      if (!hasSuppliedEcc) allRows.set('Eccentricity', derived.eccentricity);
    }
  }

  const rawRows = new Map();
  if (raw?.values && raw?.data) {
    raw.values.forEach((name, index) => {
      rawRows.set(name, raw.data.subarray(index * vertices, (index + 1) * vertices));
    });
  }

  // Never fall back to an unrelated map (like x0) when R^2 is absent.
  const rawR2Name = findRawR2Name(allRows.keys());
  const thresholdR2Name = findThresholdR2Name(allRows.keys());
  const r2Row = rawR2Name ? allRows.get(rawR2Name) : null;
  const thresholdR2Row = thresholdR2Name ? allRows.get(thresholdR2Name) : null;

  const analysed = merged.analysed instanceof Uint32Array
    ? merged.analysed
    : Uint32Array.from(
      Array.from({ length: vertices }, (_, vertex) => vertex).filter((vertex) => {
        if (thresholdR2Row || r2Row) {
          return (thresholdR2Row && Number.isFinite(thresholdR2Row[vertex]) && thresholdR2Row[vertex] > 0)
            || (r2Row && Number.isFinite(r2Row[vertex]) && r2Row[vertex] > 0);
        }
        for (const row of allRows.values()) {
          if (Number.isFinite(row[vertex]) && row[vertex] !== 0) return true;
        }
        return false;
      }),
    );
  const analysedSet = new Set(analysed);

  const dataIndex = indexByVertex(spec?.data?.vertices);
  let aperturesHandle = null;
  let cfCorrectedData = null;
  let cfRoiMissingForGlobalSignal = false;
  let rcRegressors = null;
  let rcCache = null;
  let templateCache = null;
  let freed = false;

  function ensureApertures() {
    if (freed) throw new Error('Inspector has been freed.');
    if (!aperturesHandle && spec?.apertures) {
      aperturesHandle = Apertures.deserialize(spec.apertures);
    }
    return aperturesHandle;
  }

  function ensureTemplateCache() {
    if (templateCache !== null) return templateCache;
    const tpl = spec?.seed?.template;
    if (!tpl || tpl.vertices !== vertices || !tpl.values || !tpl.data || tpl.data.length < tpl.values.length * vertices) {
      templateCache = false;
      return false;
    }
    const tplRows = new Map();
    tpl.values.forEach((name, idx) => {
      tplRows.set(name, tpl.data.subarray(idx * vertices, (idx + 1) * vertices));
    });
    const derivedTpl = derivePolarAndEccentricity(tplRows, vertices, convention);
    templateCache = {
      rows: tplRows,
      polar: derivedTpl?.polar ?? null,
      eccentricity: derivedTpl?.eccentricity ?? null,
      x0: findRow(tplRows, ['x0']),
      y0: findRow(tplRows, ['y0']),
    };
    return templateCache;
  }

  function ensureCfData() {
    if (cfCorrectedData) return cfCorrectedData;
    if (!spec?.data) return null;
    const { volumes, vertices: kept, courses } = spec.data;
    const needsGlobalRegression = Boolean(parsed?.globalSignalCorrection && spec.globalSignal);
    const needsSingleRound = precision === 'single';
    if (!needsGlobalRegression && !needsSingleRound) {
      // Avoid duplicating a potentially whole-cortex matrix when neither correction nor rounding applies.
      cfCorrectedData = { volumes, vertices: kept, courses };
      return cfCorrectedData;
    }
    const out = Float64Array.from(courses, (value) => (needsSingleRound ? Math.fround(value) : value));
    if (needsGlobalRegression) {
      // Match exes/samsrf/core/src/job.rs: global-signal regression runs on the original ROI vertices only;
      // seed vertices outside that ROI remain uncorrected. Fall back to lossless merged.analysed when spec.roi is omitted.
      const effectiveRoi = spec.roi ?? (merged.analysed instanceof Uint32Array ? merged.analysed : null);
      cfRoiMissingForGlobalSignal = !effectiveRoi;
      const roiSet = effectiveRoi ? new Set(effectiveRoi) : null;
      const targetPos = [];
      for (let i = 0; i < kept.length; i += 1) {
        if (!roiSet || roiSet.has(kept[i])) targetPos.push(i);
      }
      if (targetPos.length) {
        const sub = new Float64Array(targetPos.length * volumes);
        for (let k = 0; k < targetPos.length; k += 1) {
          sub.set(out.subarray(targetPos[k] * volumes, (targetPos[k] + 1) * volumes), k * volumes);
        }
        const cleaned = core.removeNoise(volumes, targetPos.length, sub, spec.globalSignal, 1);
        for (let k = 0; k < targetPos.length; k += 1) {
          out.set(cleaned.subarray(k * volumes, (k + 1) * volumes), targetPos[k] * volumes);
        }
      }
    }
    cfCorrectedData = { volumes, vertices: kept, courses: out };
    return cfCorrectedData;
  }

  function ensureRcRegressors() {
    if (rcRegressors) return rcRegressors;
    const ap = ensureApertures();
    if (!ap || !parsed) return null;
    const dense = ap.toDense();
    const pixels = ap.width * ap.height;
    const volumes = ap.volumes;
    const { xc, yc } = rcPixelGrid(parsed.scalingFactor || 10, ap.height, ap.width);
    const usesVertexHrf = Boolean(!spec?.hrf && (vertexHrfRows || parsed.hrf?.type === 'vertexWiseFile'));
    if (usesVertexHrf) {
      if (!vertexHrfRows) {
        return { missingVertexHrf: true, file: parsed.hrf?.file ?? 'vertex-wise HRF' };
      }
      const rawCourses = new Array(pixels);
      for (let p = 0; p < pixels; p += 1) {
        const series = new Float64Array(volumes);
        for (let t = 0; t < volumes; t += 1) series[t] = dense[t * pixels + p];
        rawCourses[p] = series;
      }
      rcRegressors = { pixels, width: ap.width, height: ap.height, volumes, rawCourses, courses: null, vertexWise: true, xc, yc };
      return rcRegressors;
    }
    const kernel = resolveKernel(parsed, spec, meta);
    if (!spec?.hrf && parsed.hrf?.type === 'oldSchoolFile' && !kernel) {
      return { missingOldSchoolHrf: true, file: parsed.hrf.file };
    }
    const convKernel = kernel ?? Float64Array.of(1);
    const courses = new Array(pixels);
    for (let p = 0; p < pixels; p += 1) {
      const series = new Float64Array(volumes);
      for (let t = 0; t < volumes; t += 1) series[t] = dense[t * pixels + p];
      courses[p] = core.hrfConvolve(series, convKernel, 1);
    }
    rcRegressors = { pixels, width: ap.width, height: ap.height, volumes, courses, vertexWise: false, xc, yc };
    return rcRegressors;
  }

  function valueAt(name, vertex) {
    const row = allRows.get(name);
    if (row) return row[vertex];
    const idx = rowIndex(maps.values, name);
    return idx >= 0 ? maps.data[idx * vertices + vertex] : NaN;
  }

  function hasImaginaryAt(vertex) {
    if (!imaginary) return false;
    for (let r = 0; r < maps.values.length; r += 1) {
      if (imaginary[r * vertices + vertex] !== 0) return true;
    }
    return false;
  }

  function validateVertex(vertex) {
    if (!Number.isInteger(vertex) || vertex < 0 || vertex >= vertices) {
      throw new RangeError(`Vertex ${vertex} is outside [0, ${vertices - 1}].`);
    }
  }

  function templateReadout(seedVertex) {
    const cache = ensureTemplateCache();
    if (!cache || !Number.isInteger(seedVertex) || seedVertex < 0 || seedVertex >= vertices) return null;
    const out = {};
    for (const [name, row] of cache.rows) out[name] = row[seedVertex];
    if (cache.polar) out.Polar = cache.polar[seedVertex];
    if (cache.eccentricity) out.Eccentricity = cache.eccentricity[seedVertex];
    return out;
  }

  function peakVertex(rowName = rawR2Name) {
    if (!rowName) {
      return analysed.length ? { vertex: analysed[0], value: NaN } : null;
    }
    const row = allRows.get(rowName);
    if (!row) return null;
    let bestVertex = -1;
    let bestValue = -Infinity;
    for (let i = 0; i < analysed.length; i += 1) {
      const v = analysed[i];
      const value = row[v];
      if (Number.isFinite(value) && value > bestValue) {
        bestValue = value;
        bestVertex = v;
      }
    }
    return bestVertex >= 0 ? { vertex: bestVertex, value: bestValue } : null;
  }

  function parameters(vertex) {
    validateVertex(vertex);
    const values = {};
    for (const [name, row] of allRows) values[name] = row[vertex];
    const rawValues = {};
    for (const [name, row] of rawRows) rawValues[name] = row[vertex];
    let seedVertex = null;
    let seedTemplate = null;
    if (analysis === 'cf') {
      const vx = values.Vx;
      if (Number.isFinite(vx) && Math.round(vx) >= 1 && Math.round(vx) <= vertices) {
        seedVertex = Math.round(vx) - 1;
        seedTemplate = templateReadout(seedVertex);
      }
    }
    const ijk = volume?.dims ? indexToVoxel(vertex, volume.dims) : null;
    const unitScale = spatialUnitToMm(volume?.xyztUnits);
    const mm = ijk && volume?.affine
      ? voxelToMm(ijk[0], ijk[1], ijk[2], volume.affine).map((coord) => coord * unitScale)
      : null;
    return {
      vertex,
      matlabIndex: vertex + 1,
      analysed: analysedSet.has(vertex),
      analysis,
      hemisphere,
      space,
      ijk,
      mm,
      values,
      raw: rawRows.size ? rawValues : null,
      hasImaginary: hasImaginaryAt(vertex),
      seedVertex,
      seedMatlabIndex: seedVertex === null ? null : seedVertex + 1,
      seedTemplate,
    };
  }

  function prfTimecourse(vertex, observed, savedR2) {
    const ap = ensureApertures();
    const tr = parsed?.tr ?? model?.TR ?? 1;
    const downsample = parsed?.downsamplePredictions ?? 1;
    const times = Float64Array.from({ length: observed.length }, (_, i) => i * tr * downsample);
    if (!ap || !parsed?.prfFunction) {
      return {
        analysis: 'prf',
        vertex,
        times,
        observed,
        predicted: null,
        savedR2,
        traceR2: null,
        parity: 'observed-only',
        note: 'Attach the stimulus apertures and model to reconstruct the predicted BOLD response.',
      };
    }
    const rfParams = parsed.paramNames.map((name) => valueAt(name, vertex));
    const beta = valueAt('Beta', vertex);
    const baseline = valueAt('Baseline', vertex);
    const coarseOnly = Boolean(parsed.coarseFitOnly);
    const isCss = Boolean(parsed.compressiveNonlinearity && !coarseOnly);
    const exponent = isCss ? valueAt('Exponent', vertex) : null;
    const isVertexWiseHrf = Boolean(!coarseOnly && !spec?.hrf && (vertexHrfRows || parsed.hrf?.type === 'vertexWiseFile'));
    const isFittedHrf = Boolean(
      !coarseOnly && (spec?.hrf === 'fit' || (!spec?.hrf && !vertexHrfRows && parsed.hrf?.type === 'fit')),
    );
    const hrfParams = isFittedHrf ? ['RLat', 'ULat', 'RDisp', 'UDisp', 'AmpRat'].map((name) => valueAt(name, vertex)) : null;
    const allFinite = rfParams.every(Number.isFinite)
      && Number.isFinite(beta)
      && Number.isFinite(baseline)
      && (!isCss || Number.isFinite(exponent))
      && (!isFittedHrf || hrfParams.every(Number.isFinite));

    if (!allFinite || (Number.isFinite(savedR2) && savedR2 <= 0)) {
      return {
        analysis: 'prf',
        vertex,
        times,
        observed,
        predicted: null,
        savedR2,
        traceR2: null,
        parity: 'unfitted',
        note: 'This vertex has no fitted pRF model (R² = 0 or outside ROI).',
      };
    }

    if (hasImaginaryAt(vertex)) {
      return {
        analysis: 'prf',
        vertex,
        times,
        observed,
        predicted: null,
        savedR2,
        traceR2: null,
        parity: 'complex-css',
        note: 'SamSrf-compatible CSS produced complex values at this vertex; observed trace shown only.',
      };
    }

    let xy = ap.scaledXy(parsed.scalingFactor);
    if (parsed.apertureMeanResponse) {
      const extended = new Float64Array(xy.length + 2);
      extended.set(xy);
      extended[xy.length] = NaN;
      extended[xy.length + 1] = NaN;
      xy = extended;
    }

    const isDn = Boolean(parsed.divisiveNormalisation);
    let rawResponse;
    if (isDn) {
      rawResponse = predictResponse(parsed.prfFunction.source, rfParams, xy, ap, true);
      if (!rawResponse) {
        return {
          analysis: 'prf',
          vertex,
          times,
          observed,
          predicted: null,
          savedR2,
          traceR2: null,
          parity: 'unfitted',
          note: 'Divisive normalisation parameters are outside the valid domain (NormConst ≤ 0 or denominator ≤ 0) at this vertex.',
        };
      }
    } else {
      const rfp = prfProfileXy(parsed.prfFunction.source, rfParams, xy);
      rawResponse = predictTimecourse(rfp, ap);
    }

    // Match exes/samsrf/core/src/fit_prf.rs:313-317: SamSrf-convention CSS computes post-fit
    // Beta/Baseline with the final fitted parameter (AmpRat when HRF is fitted, else Exponent).
    const samsrfLegacyFittedHrfCss = Boolean(isCss && parsed.cssConvention === 'samsrf' && isFittedHrf);
    const postFitExponent = samsrfLegacyFittedHrfCss ? hrfParams[hrfParams.length - 1] : exponent;

    if (isCss && parsed.cssConvention === 'samsrf' && rawResponse.some((v) => v < 0) && (!Number.isInteger(exponent) || !Number.isInteger(postFitExponent))) {
      return {
        analysis: 'prf',
        vertex,
        times,
        observed,
        predicted: null,
        savedR2,
        traceR2: null,
        parity: 'complex-css',
        note: 'SamSrf-compatible CSS encountered negative responses at this vertex; observed trace shown only.',
      };
    }

    let kernel;
    if (isFittedHrf) {
      kernel = core.hrfDoublegamma(parsed.tr, Float64Array.from(hrfParams));
    } else if (isVertexWiseHrf) {
      kernel = vertexHrfKernelAt(vertex, parsed.tr);
      if (!kernel) {
        return {
          analysis: 'prf',
          vertex,
          times,
          observed,
          predicted: null,
          savedR2,
          traceR2: null,
          parity: 'missing-hrf',
          note: `Attach the vertex-wise HRF maps (${parsed.hrf?.file ?? 'RLat..AmpRat'}) or a lossless v2 result to reconstruct the prediction.`,
        };
      }
    } else if (coarseOnly && !spec?.hrf && parsed.hrf?.type === 'vertexWiseFile') {
      kernel = core.hrfSpmCanonical(parsed.tr);
    } else {
      kernel = resolveKernel(parsed, spec, meta);
      if (!spec?.hrf && parsed.hrf?.type === 'oldSchoolFile' && !kernel) {
        return {
          analysis: 'prf',
          vertex,
          times,
          observed,
          predicted: null,
          savedR2,
          traceR2: null,
          parity: 'missing-hrf',
          note: `Attach the subject HRF fit (${parsed.hrf.file}.mat) or provenance with fP to reconstruct the prediction.`,
        };
      }
    }
    const convKernel = kernel ?? Float64Array.of(1);

    const buildConvolved = (expValue) => {
      const response = Float64Array.from(rawResponse);
      if (isCss) {
        for (let i = 0; i < response.length; i += 1) {
          if (parsed.cssConvention === 'samsrf') {
            response[i] = response[i] < 0 ? ((-response[i]) ** expValue) * (expValue % 2 === 0 ? 1 : -1) : response[i] ** expValue;
          } else {
            response[i] = response[i] > 0 ? response[i] ** expValue : 0;
          }
        }
      }
      return core.hrfConvolve(response, convKernel, downsample);
    };

    const convolved = buildConvolved(postFitExponent);
    if (convolved.length !== observed.length) {
      return {
        analysis: 'prf',
        vertex,
        times,
        observed,
        predicted: null,
        savedR2,
        traceR2: null,
        parity: 'mismatch',
        note: `Length mismatch: apertures/downsampling yield ${convolved.length} volumes, but observed run has ${observed.length}.`,
      };
    }

    const n = observed.length;
    const predicted = new Float64Array(n);
    for (let i = 0; i < n; i += 1) predicted[i] = beta * convolved[i] + baseline;
    const r = pearson(observed, predicted);
    const traceR2 = Number.isFinite(r) ? r * r : NaN;

    let objectiveR2 = null;
    if (samsrfLegacyFittedHrfCss) {
      const objConv = buildConvolved(exponent);
      const objR = pearson(observed, objConv);
      if (Number.isFinite(objR)) objectiveR2 = objR * objR;
    }

    let exactR2 = null;
    if (precision === 'double' && arithmeticReference === 'current' && mapsPrecision === 'float64' && (!isCss || parsed.cssConvention !== 'samsrf')) {
      try {
        const errParams = [...rfParams, ...(isCss ? [exponent] : []), ...(isFittedHrf ? hrfParams : [])];
        const hrfArg = isFittedHrf ? { fit: parsed.tr } : convKernel;
        const loss = errfun({
          prfFunction: parsed.prfFunction.source,
          apertures: ap,
          xy,
          hrfSpec: hrfArg,
          params: errParams,
          observed,
          downsampling: downsample,
          cssNonlinearity: isCss,
          divisiveNormalisation: isDn,
        });
        if (Number.isFinite(loss)) exactR2 = 1 - loss;
      } catch {
        exactR2 = null;
      }
    }

    const baseTier = parityTier({ precision, arithmeticReference, mapsPrecision });
    const checkR2 = objectiveR2 ?? exactR2 ?? traceR2;
    const tol = parityTolerance({ precision, mapsPrecision });
    const hasSavedR2 = Number.isFinite(savedR2);
    const r2Mismatch = hasSavedR2 && (!Number.isFinite(checkR2) || Math.abs(checkR2 - savedR2) > tol);

    let tier = baseTier;
    let note;
    if (r2Mismatch) {
      tier = 'mismatch';
      note = coarseOnly
        ? `Replay differs from saved R² (saved ${savedR2.toFixed(4)}, replayed ${Number.isFinite(checkR2) ? checkR2.toFixed(4) : '—'}). Coarse-only tied candidates or mismatched runs/preprocessing can cause this.`
        : `Replay mismatch (saved R² = ${savedR2.toFixed(4)}, replayed r² = ${Number.isFinite(checkR2) ? checkR2.toFixed(4) : '—'}). Verify that the attached runs, apertures, HRF, and preprocessing match the saved result.`;
    } else if (samsrfLegacyFittedHrfCss) {
      tier = baseTier === 'exact' ? 'samsrf-css-hrf' : baseTier;
      note = `SamSrf CSS + fitted HRF post-fit replay using AmpRat exponent (fit R² = ${savedR2.toFixed(4)}, post-fit trace r² = ${traceR2.toFixed(4)}).`;
    } else if (baseTier === 'exact') {
      note = `Exact forward pRF replay (saved R² = ${hasSavedR2 ? savedR2.toFixed(4) : '—'}, trace r² = ${Number.isFinite(traceR2) ? traceR2.toFixed(4) : '—'}).`;
    } else {
      note = `Forward pRF replay (${baseTier}; saved R² = ${hasSavedR2 ? savedR2.toFixed(4) : '—'}, trace r² = ${Number.isFinite(traceR2) ? traceR2.toFixed(4) : '—'}).`;
    }

    return {
      analysis: 'prf',
      vertex,
      times,
      observed,
      predicted,
      predictedLabel: 'Predicted BOLD',
      savedR2,
      traceR2,
      exactR2: exactR2 ?? objectiveR2,
      parity: tier,
      note,
    };
  }

  function cfTimecourse(vertex, savedR2) {
    const cfData = ensureCfData();
    if (!cfData) return null;
    const targetIdx = dataIndex.get(vertex);
    if (targetIdx === undefined) {
      return {
        analysis: 'cf',
        vertex,
        times: null,
        observed: null,
        predicted: null,
        savedR2,
        traceR2: null,
        parity: 'unavailable',
        note: 'Vertex was not kept in the preprocessed ROI/seed data.',
      };
    }
    const observed = extractCourse(cfData, targetIdx, precision);
    const times = Float64Array.from({ length: observed.length }, (_, i) => i);
    const vx = valueAt('Vx', vertex);
    const seedVertex = Number.isFinite(vx) && Math.round(vx) >= 1 && Math.round(vx) <= vertices ? Math.round(vx) - 1 : null;
    if (seedVertex === null || (Number.isFinite(savedR2) && savedR2 <= 0)) {
      return {
        analysis: 'cf',
        vertex,
        times,
        observed,
        predicted: null,
        savedR2,
        traceR2: null,
        parity: 'unfitted',
        note: 'This vertex has no fitted connective field peak seed (Vx).',
      };
    }
    const seedIdx = dataIndex.get(seedVertex);
    if (seedIdx === undefined) {
      return {
        analysis: 'cf',
        vertex,
        times,
        observed,
        predicted: null,
        savedR2,
        traceR2: null,
        parity: 'missing-seed',
        note: `Peak seed vertex ${seedVertex} (Vx = ${seedVertex + 1}) is not present in the loaded runs.`,
      };
    }
    const seedCourse = extractCourse(cfData, seedIdx, precision);
    const r = pearson(observed, seedCourse);
    const traceR2 = Number.isFinite(r) ? r * r : NaN;
    const smoothed = Number(parsed?.smoothing ?? model?.Smoothing ?? 0) > 0;
    const isGaussian = parsed?.fitPrf === 'gaussian' || Number(model?.Fit_pRF) === 1;
    const baseTier = parityTier({ precision, arithmeticReference, mapsPrecision });
    const tol = parityTolerance({ precision, mapsPrecision });
    const hasSavedR2 = Number.isFinite(savedR2);
    const unsmoothedDirect = !smoothed && !isGaussian;
    const r2Mismatch = unsmoothedDirect && hasSavedR2 && (!Number.isFinite(traceR2) || Math.abs(traceR2 - savedR2) > tol);

    let parity = smoothed || isGaussian || cfRoiMissingForGlobalSignal ? 'approximate' : baseTier;
    let note;
    if (r2Mismatch) {
      parity = 'mismatch';
      note = `Target vs. peak seed Vx=${seedVertex + 1} mismatch (saved R² = ${savedR2.toFixed(4)}, pairwise r² = ${Number.isFinite(traceR2) ? traceR2.toFixed(4) : '—'}). Verify runs, ROI, seed, and preprocessing${cfRoiMissingForGlobalSignal ? ' (attach the original ROI label for ROI-only global-signal regression)' : ''}.`;
    } else if (smoothed) {
      note = `Target vs. peak seed Vx=${seedVertex + 1} (unsmoothed pairwise r² = ${Number.isFinite(traceR2) ? traceR2.toFixed(4) : '—'}). Surface smoothing (${parsed.smoothing}) was applied during CF fitting, so saved R² (${hasSavedR2 ? savedR2.toFixed(4) : '—'}) reflects smoothed correlations.`;
    } else if (isGaussian) {
      note = `Target vs. peak seed Vx=${seedVertex + 1} (unsmoothed pairwise r² = ${Number.isFinite(traceR2) ? traceR2.toFixed(4) : '—'}). Saved R² (${hasSavedR2 ? savedR2.toFixed(4) : '—'}) is the 2D Gaussian CF fit score.`;
    } else if (cfRoiMissingForGlobalSignal) {
      note = `Target vs. peak seed Vx=${seedVertex + 1} (saved R² = ${hasSavedR2 ? savedR2.toFixed(4) : '—'}, pairwise r² = ${Number.isFinite(traceR2) ? traceR2.toFixed(4) : '—'}). Global-signal correction ran without the original ROI label; attach ROI for exact replay.`;
    } else {
      note = `Target vs. peak seed Vx=${seedVertex + 1} (saved R² = ${hasSavedR2 ? savedR2.toFixed(4) : '—'}, pairwise r² = ${Number.isFinite(traceR2) ? traceR2.toFixed(4) : '—'}${parsed?.globalSignalCorrection ? ', global signal regressed on ROI' : ''}).`;
    }
    return {
      analysis: 'cf',
      vertex,
      seedVertex,
      seedMatlabIndex: seedVertex + 1,
      times,
      observed,
      predicted: seedCourse,
      predictedLabel: `Peak seed (Vx ${seedVertex + 1})`,
      savedR2,
      traceR2,
      pearsonR: r,
      parity,
      note,
    };
  }

  function computeRcProfile(vertex, observed) {
    if (rcCache && rcCache.vertex === vertex) return rcCache;
    const rc = ensureRcRegressors();
    if (!rc) return null;
    if (rc.missingVertexHrf || rc.missingOldSchoolHrf) return rc;
    if (rc.volumes !== observed.length) {
      return { mismatchVolumes: { expected: rc.volumes, actual: observed.length } };
    }
    let courses = rc.courses;
    if (rc.vertexWise) {
      const kernel = vertexHrfKernelAt(vertex, parsed.tr);
      courses = new Array(rc.pixels);
      for (let p = 0; p < rc.pixels; p += 1) {
        courses[p] = core.hrfConvolve(rc.rawCourses[p], kernel, 1);
      }
    }
    const profile = new Float64Array(rc.pixels);
    for (let p = 0; p < rc.pixels; p += 1) {
      profile[p] = linearRegression(observed, courses[p]).slope;
    }

    // Prefer the exact raw peak pixel saved by the Rust fitter (breaks near-ties under single/MKL).
    let peakIndex = -1;
    const rawX0 = rawRows.get('x0')?.[vertex];
    const rawY0 = rawRows.get('y0')?.[vertex];
    if (Number.isFinite(rawX0) && Number.isFinite(rawY0)) {
      let bestDist = Infinity;
      for (let p = 0; p < rc.pixels; p += 1) {
        const dx = rc.xc[p] - rawX0;
        const dy = rc.yc[p] - rawY0;
        const d2 = dx * dx + dy * dy;
        if (d2 < bestDist) {
          bestDist = d2;
          peakIndex = p;
        }
      }
      if (bestDist > 1e-4) peakIndex = -1;
    }

    let flip = false;
    if (parsed?.allowNegativePeaks) {
      let maxVal = -Infinity;
      let minVal = Infinity;
      for (let p = 0; p < rc.pixels; p += 1) {
        if (profile[p] > maxVal) maxVal = profile[p];
        if (profile[p] < minVal) minVal = profile[p];
      }
      flip = Math.abs(maxVal) < Math.abs(minVal);
    }
    if (peakIndex < 0) {
      let peakScore = -Infinity;
      for (let p = 0; p < rc.pixels; p += 1) {
        const score = flip ? -profile[p] : profile[p];
        if (Number.isFinite(score) && score > peakScore) {
          peakScore = score;
          peakIndex = p;
        }
      }
    }
    const peakCoords = peakIndex >= 0 ? { x: rc.xc[peakIndex], y: rc.yc[peakIndex] } : null;
    rcCache = { vertex, rc, courses, profile, peakIndex, flip, peakCoords };
    return rcCache;
  }

  function rcTimecourse(vertex, observed, savedR2) {
    const tr = parsed?.tr ?? model?.TR ?? 1;
    const times = Float64Array.from({ length: observed.length }, (_, i) => i * tr);
    const computed = computeRcProfile(vertex, observed);
    if (!computed) {
      return {
        analysis: 'rc',
        vertex,
        times,
        observed,
        predicted: null,
        savedR2,
        traceR2: null,
        parity: 'observed-only',
        note: 'Attach the stimulus apertures and model to reconstruct the peak reverse-correlation trace.',
      };
    }
    if (computed.missingVertexHrf) {
      return {
        analysis: 'rc',
        vertex,
        times,
        observed,
        predicted: null,
        savedR2,
        traceR2: null,
        parity: 'missing-hrf',
        note: `Attach the vertex-wise HRF maps (${computed.file}) or a lossless v2 result to reconstruct the peak reverse-correlation trace.`,
      };
    }
    if (computed.missingOldSchoolHrf) {
      return {
        analysis: 'rc',
        vertex,
        times,
        observed,
        predicted: null,
        savedR2,
        traceR2: null,
        parity: 'missing-hrf',
        note: `Attach the subject HRF fit (${computed.file}.mat) or provenance with fP to reconstruct the peak reverse-correlation trace.`,
      };
    }
    if (computed.mismatchVolumes) {
      return {
        analysis: 'rc',
        vertex,
        times,
        observed,
        predicted: null,
        savedR2,
        traceR2: null,
        parity: 'mismatch',
        note: `Length mismatch: apertures have ${computed.mismatchVolumes.expected} volumes, but observed run has ${computed.mismatchVolumes.actual}.`,
      };
    }
    const { rc, courses, profile, peakIndex } = computed;
    if (peakIndex < 0 || !Number.isFinite(profile[peakIndex])) {
      return {
        analysis: 'rc',
        vertex,
        times,
        observed,
        predicted: null,
        savedR2,
        traceR2: null,
        parity: 'unfitted',
        note: 'Reverse-correlation profile has no finite peak at this vertex.',
      };
    }
    const peakCourse = courses[peakIndex];
    const r = pearson(observed, peakCourse);
    const traceR2 = Number.isFinite(r) ? r * r : NaN;
    const { slope, intercept } = linearRegression(peakCourse, observed);
    const predicted = Float64Array.from(peakCourse, (v) => slope * v + intercept);
    const rawR2 = rawRows.get('R^2')?.[vertex] ?? savedR2;
    const rawBeta = rawRows.get('Beta')?.[vertex] ?? valueAt('Beta', vertex);
    const baseTier = parityTier({ precision, arithmeticReference, mapsPrecision });
    const tol = parityTolerance({ precision, mapsPrecision });
    const hasRawR2 = Number.isFinite(rawR2);
    const r2Mismatch = hasRawR2 && (!Number.isFinite(traceR2) || Math.abs(traceR2 - rawR2) > tol);
    const parity = r2Mismatch ? 'mismatch' : baseTier;
    const note = r2Mismatch
      ? `Peak RC pixel mismatch (raw R² = ${rawR2.toFixed(4)}, trace r² = ${Number.isFinite(traceR2) ? traceR2.toFixed(4) : '—'}). Verify that attached runs, apertures, HRF, and preprocessing match the saved result.`
      : `Peak RC pixel least-squares trace (raw R² = ${hasRawR2 ? rawR2.toFixed(4) : '—'}, trace r² = ${Number.isFinite(traceR2) ? traceR2.toFixed(4) : '—'}; trace scaling is distinct from saved RC Beta).`;
    return {
      analysis: 'rc',
      vertex,
      times,
      observed,
      predicted,
      predictedLabel: 'Peak pixel trace (OLS scaled)',
      savedR2: rawR2,
      traceR2,
      recomputedBeta: profile[peakIndex],
      savedBeta: rawBeta,
      peakPixel: peakIndex,
      peakCoords: computed.peakCoords,
      rcProfile: profile,
      rcDims: { width: rc.width, height: rc.height },
      parity,
      note,
    };
  }

  function timecourse(vertex) {
    validateVertex(vertex);
    const savedR2 = r2Row ? r2Row[vertex] : NaN;
    if (!spec?.data) {
      return {
        analysis,
        vertex,
        times: null,
        observed: null,
        predicted: null,
        savedR2,
        traceR2: null,
        parity: 'maps-only',
        note: 'Load the original functional runs (and apertures for pRF/RC, or seed + template for CF) to inspect observed and predicted time series.',
      };
    }
    if (analysis === 'cf') return cfTimecourse(vertex, savedR2);
    const idx = dataIndex.get(vertex);
    if (idx === undefined) {
      return {
        analysis,
        vertex,
        times: null,
        observed: null,
        predicted: null,
        savedR2,
        traceR2: null,
        parity: 'outside-roi',
        note: `${space === 'volume' ? 'Voxel' : 'Vertex'} is outside the analysed ROI; observed time series was not retained.`,
      };
    }
    const observed = extractCourse(spec.data, idx, precision);
    if (analysis === 'prf') return prfTimecourse(vertex, observed, savedR2);
    if (analysis === 'rc') return rcTimecourse(vertex, observed, savedR2);
    return {
      analysis,
      vertex,
      times: Float64Array.from({ length: observed.length }, (_, i) => i),
      observed,
      predicted: null,
      savedR2,
      traceR2: null,
      parity: 'observed-only',
      note: 'Observed time series.',
    };
  }

  function profile(vertex) {
    validateVertex(vertex);
    const savedR2 = r2Row ? r2Row[vertex] : NaN;
    if (analysis === 'cf') {
      const cfData = ensureCfData();
      const tpl = ensureTemplateCache();
      const seedVerts = spec?.seed?.vertices;
      if (!cfData || !tpl || !seedVerts) {
        return {
          kind: 'unavailable',
          note: 'Attach matching runs, seed label, and template map to plot the connective-field seed profile.',
        };
      }
      const targetIdx = dataIndex.get(vertex);
      if (targetIdx === undefined) {
        return { kind: 'unavailable', note: `${space === 'volume' ? 'Voxel' : 'Vertex'} is outside the analysed ROI.` };
      }
      const targetCourse = extractCourse(cfData, targetIdx, precision);
      const vx = valueAt('Vx', vertex);
      const peakSeed = Number.isFinite(vx) ? Math.round(vx) - 1 : -1;
      const points = [];
      let peakIndex = -1;
      let maxExtent = 0;
      for (let i = 0; i < seedVerts.length; i += 1) {
        const sv = seedVerts[i];
        const sIdx = dataIndex.get(sv);
        if (sIdx === undefined || sv < 0 || sv >= vertices) continue;
        const r = pearson(targetCourse, extractCourse(cfData, sIdx, precision));
        const x = tpl.x0 ? tpl.x0[sv] : NaN;
        const y = tpl.y0 ? tpl.y0[sv] : NaN;
        if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(r)) continue;
        maxExtent = Math.max(maxExtent, Math.abs(x), Math.abs(y));
        if (sv === peakSeed) peakIndex = points.length;
        points.push({ x, y, r, vertex: sv });
      }
      const smoothed = Number(parsed?.smoothing ?? model?.Smoothing ?? 0) > 0;
      return {
        kind: 'cf-seed-profile',
        points,
        peakIndex,
        extent: maxExtent || 10,
        note: `${points.length} seed vertices in template visual space${peakIndex >= 0 ? ` · peak Vx=${peakSeed + 1}` : ''}${smoothed ? ' (unsmoothed r; Vx from smoothed CF)' : ''}.`,
      };
    }

    if ((analysis === 'prf' || analysis === 'rc') && parsed?.prfFunction && (!Number.isFinite(savedR2) || savedR2 > 0)) {
      const rfParams = parsed.paramNames.map((name) => valueAt(name, vertex));
      if (rfParams.every(Number.isFinite)) {
        const x0 = valueAt('x0', vertex);
        const y0 = valueAt('y0', vertex);
        const baseExtent = parsed.scalingFactor || 10;
        const peakRadius = Number.isFinite(x0) && Number.isFinite(y0) ? Math.max(Math.abs(x0), Math.abs(y0)) : 0;
        const extent = peakRadius > baseExtent ? Math.ceil(peakRadius * 1.1) : baseExtent;
        const gridXy = buildSquareGridXy(PROFILE_GRID_SIDE, extent);
        const raw = prfProfileXy(parsed.prfFunction.source, rfParams, gridXy);
        if (parsed.divisiveNormalisation) {
          const pixels = PROFILE_GRID_SIDE * PROFILE_GRID_SIDE;
          if (raw.length === pixels * 2 && rfParams.length >= 3) {
            const g1 = raw.subarray(0, pixels);
            const g2 = raw.subarray(pixels, pixels * 2);
            let sum1 = 0;
            let sum2 = 0;
            for (let i = 0; i < pixels; i += 1) {
              sum1 += Math.abs(g1[i]);
              sum2 += Math.abs(g2[i]);
            }
            const delta = rfParams[rfParams.length - 2];
            const normConst = rfParams[rfParams.length - 1];
            const grid = new Float64Array(pixels);
            for (let i = 0; i < pixels; i += 1) {
              const t1 = sum1 > 0 ? g1[i] / sum1 : 0;
              const t2 = sum2 > 0 ? g2[i] / sum2 : 0;
              grid[i] = t1 - delta * t2;
            }
            const ncText = Number.isFinite(normConst) ? `${Number(normConst.toPrecision(3))}%` : '—';
            return {
              kind: '2d-prf',
              grid,
              side: PROFILE_GRID_SIDE,
              extent,
              peak: Number.isFinite(x0) && Number.isFinite(y0) ? { x: x0, y: y0 } : null,
              note: `Linear-regime 2D DN profile (±${extent}°; NormConst = ${ncText} overlap).`,
            };
          }
          return {
            kind: 'unavailable',
            note: 'Divisive normalisation 2D profile requires a 2-column [activation, normalisation] profile.',
          };
        } else {
          return {
            kind: '2d-prf',
            grid: raw,
            side: PROFILE_GRID_SIDE,
            extent,
            peak: Number.isFinite(x0) && Number.isFinite(y0) ? { x: x0, y: y0 } : null,
            note: `Fitted 2D pRF profile (±${extent}°).`,
          };
        }
      }
    }

    if (analysis === 'rc' && spec?.data && spec?.apertures) {
      const idx = dataIndex.get(vertex);
      if (idx !== undefined) {
        const observed = extractCourse(spec.data, idx, precision);
        const computed = computeRcProfile(vertex, observed);
        if (computed?.profile && computed?.rc) {
          const { width, height } = computed.rc;
          const grid = new Float64Array(width * height);
          for (let col = 0; col < width; col += 1) {
            for (let row = 0; row < height; row += 1) {
              grid[row * width + col] = computed.profile[col * height + row];
            }
          }
          const extent = parsed?.scalingFactor || 10;
          return {
            kind: '2d-prf',
            grid,
            side: width,
            height,
            extent,
            peak: computed.peakCoords,
            note: `Reverse-correlation profile (${width}×${height}, ±${extent}°; marker at raw peak pixel).`,
          };
        }
      }
    }

    return {
      kind: 'unavailable',
      note: `No 2D spatial profile available at this ${space === 'volume' ? 'voxel' : 'vertex'}.`,
    };
  }

  function scatter(xRowName, yRowName, { r2Threshold = 0.1, maxPoints = 4000, selectedVertex = null } = {}) {
    const xRow = allRows.get(xRowName);
    const yRow = allRows.get(yRowName);
    if (!xRow || !yRow) {
      return { points: [], count: 0, pearsonR: NaN, medianX: NaN, medianY: NaN };
    }
    const points = [];
    const xs = [];
    const ys = [];
    for (let i = 0; i < analysed.length; i += 1) {
      const v = analysed[i];
      if (thresholdR2Row && !(Number.isFinite(thresholdR2Row[v]) && thresholdR2Row[v] > r2Threshold)) continue;
      const x = xRow[v];
      const y = yRow[v];
      if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
      points.push({ x, y, vertex: v });
      xs.push(x);
      ys.push(y);
    }
    const r = xs.length >= 2 ? pearson(Float64Array.from(xs), Float64Array.from(ys)) : NaN;
    return {
      points: samplePoints(points, maxPoints, selectedVertex),
      count: points.length,
      pearsonR: r,
      medianX: medianOf(xs),
      medianY: medianOf(ys),
    };
  }

  function compareWith(other, rowName, { r2Threshold = 0.1, maxPoints = 4000, selectedVertex = null } = {}) {
    if (!other) throw new Error('A second result set is required for comparison.');
    if (other.space && other.space !== space) {
      throw new Error(`Cannot compare ${space} results with ${other.space} results.`);
    }
    if (volume && other.volume && !sameNiftiGrid(volume, other.volume)) {
      throw new Error(`Cannot compare volumetric results on different grids (${volume.dims.join('x')} vs ${other.volume.dims.join('x')}) or affines.`);
    }
    if (other.vertexCount !== vertices) {
      throw new Error(`Cannot compare results with different ${space === 'volume' ? 'voxel' : 'vertex'} counts (${vertices} vs ${other.vertexCount}).`);
    }
    if (hemisphere && other.hemisphere && hemisphere !== 'srf' && other.hemisphere !== 'srf' && hemisphere !== other.hemisphere) {
      throw new Error(`Cannot compare opposite hemispheres (${hemisphere} vs ${other.hemisphere}).`);
    }
    if (nvertLh !== null && other.nvertLh !== null && other.nvertLh !== undefined && nvertLh !== other.nvertLh) {
      throw new Error(`Cannot compare bilateral results with different LH/RH vertex splits (${nvertLh}/${vertices - nvertLh} vs ${other.nvertLh}/${other.vertexCount - other.nvertLh}).`);
    }
    const myUnit = rowUnit(analysis, rowName);
    const otherUnit = other.rowUnit ? other.rowUnit(rowName) : rowUnit(other.analysis, rowName);
    if (myUnit !== otherUnit) {
      throw new Error(`Cannot compare ${rowName} across incompatible units (${myUnit} vs ${otherUnit}).`);
    }
    const xRow = allRows.get(rowName);
    const yRow = other.rowValues(rowName);
    const otherThresholdName = other.thresholdR2Name ?? other.rawR2Name ?? null;
    const otherR2 = otherThresholdName ? other.rowValues(otherThresholdName) : null;
    if (!xRow || !yRow) {
      return { points: [], count: 0, pearsonR: NaN, mae: NaN, rmse: NaN, bias: NaN, circular: myUnit === 'deg-angle' };
    }
    const isCircular = myUnit === 'deg-angle';
    const points = [];
    const xs = [];
    const ys = [];
    let absSum = 0;
    let sqSum = 0;
    let diffSum = 0;
    for (let i = 0; i < analysed.length; i += 1) {
      const v = analysed[i];
      if (thresholdR2Row && !(Number.isFinite(thresholdR2Row[v]) && thresholdR2Row[v] > r2Threshold)) continue;
      if (otherR2 && !(Number.isFinite(otherR2[v]) && otherR2[v] > r2Threshold)) continue;
      const x = xRow[v];
      const y = yRow[v];
      if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
      points.push({ x, y, vertex: v });
      xs.push(x);
      ys.push(y);
      const d = isCircular ? wrapAngleDeg(y - x) : (y - x);
      absSum += Math.abs(d);
      sqSum += d * d;
      diffSum += d;
    }
    const count = points.length;
    const r = count >= 2
      ? (isCircular ? circularCorrelationDeg(xs, ys) : pearson(Float64Array.from(xs), Float64Array.from(ys)))
      : NaN;
    return {
      points: samplePoints(points, maxPoints, selectedVertex),
      count,
      pearsonR: r,
      mae: count ? absSum / count : NaN,
      rmse: count ? Math.sqrt(sqSum / count) : NaN,
      bias: count ? diffSum / count : NaN,
      circular: isCircular,
    };
  }

  return {
    analysis,
    hemisphere,
    nvertLh,
    space,
    volume,
    vertexCount: vertices,
    rawR2Name,
    thresholdR2Name,
    hasTimeSeries: Boolean(spec?.data),
    rowNames: () => [...allRows.keys()],
    rowValues: (name) => allRows.get(name) ?? null,
    rowUnit: (name) => rowUnit(analysis, name),
    analysedVertices: () => analysed,
    peakVertex,
    parameters,
    timecourse,
    profile,
    scatter,
    compareWith,
    free() {
      if (freed) return;
      freed = true;
      aperturesHandle?.free();
      aperturesHandle = null;
      cfCorrectedData = null;
      rcRegressors = null;
      rcCache = null;
      templateCache = null;
      spec = null;
    },
  };
}
