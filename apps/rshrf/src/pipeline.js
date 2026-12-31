// End-to-end 4D NIfTI and ROI time-series rsHRF pipelines.
// Pure JS (DOM-independent): runs in both the browser Web Worker and Node tests.

import {
  decodeNiftiBuffer,
  readNiftiFrames,
  readNiftiImageData,
  extractNiftiHeader,
  createNiftiFromData,
  sameNiftiGrid,
} from '@neurodesk/webapp-components/file-io';
import {
  runRsHrfMatrix,
  parseTimeSeriesText,
  summarizeArray,
  zscoreSeries,
} from './rshrf-core.js';

const MAX_ACTIVE_SAMPLES = 50_000_000;

function baseStem(name) {
  return String(name || 'bold')
    .replace(/\.(nii\.gz|nii|tsv|csv|txt)$/i, '')
    .replace(/_bold$/i, '');
}

// Convert NIfTI header pixdim[4] to seconds using xyzt_units temporal bits (bits 3..5).
export function niftiTrSeconds(header) {
  const raw = Number(header?.pixDims?.[4]);
  if (!(raw > 0) || !Number.isFinite(raw)) return null;
  const tCode = (header?.xyztUnits ?? 0) & 0x38;
  if (tCode === 16) return raw * 1e-3; // NIFTI_UNITS_MSEC
  if (tCode === 24) return raw * 1e-6; // NIFTI_UNITS_USEC
  return raw; // NIFTI_UNITS_SEC (8) or unspecified (0)
}

// Invert a 4×4 affine matrix (array of 4 rows) for exact world-mm -> native-voxel lookup.
export function invertAffine4(affine) {
  const a = [
    [affine[0][0], affine[0][1], affine[0][2], affine[0][3], 1, 0, 0, 0],
    [affine[1][0], affine[1][1], affine[1][2], affine[1][3], 0, 1, 0, 0],
    [affine[2][0], affine[2][1], affine[2][2], affine[2][3], 0, 0, 1, 0],
    [0, 0, 0, 1, 0, 0, 0, 1],
  ];
  for (let col = 0; col < 4; col++) {
    let pivot = col;
    let best = Math.abs(a[col][col]);
    for (let r = col + 1; r < 4; r++) {
      const v = Math.abs(a[r][col]);
      if (v > best) {
        best = v;
        pivot = r;
      }
    }
    if (best < 1e-12) return null;
    if (pivot !== col) {
      const tmp = a[col];
      a[col] = a[pivot];
      a[pivot] = tmp;
    }
    const diag = a[col][col];
    for (let j = 0; j < 8; j++) a[col][j] /= diag;
    for (let r = 0; r < 4; r++) {
      if (r === col) continue;
      const f = a[r][col];
      if (f === 0) continue;
      for (let j = 0; j < 8; j++) a[r][j] -= f * a[col][j];
    }
  }
  return a.map((row) => row.slice(4));
}

// Convert world RAS mm coordinate to native NIfTI storage voxel [i, j, k] (or null if out of bounds).
export function mmToNativeVoxel(mm, invAffine, dims) {
  if (!Array.isArray(mm) || mm.length < 3 || !invAffine || !dims) return null;
  const [mx, my, mz] = mm;
  if (!Number.isFinite(mx) || !Number.isFinite(my) || !Number.isFinite(mz)) return null;
  const vx = Math.round(invAffine[0][0] * mx + invAffine[0][1] * my + invAffine[0][2] * mz + invAffine[0][3]);
  const vy = Math.round(invAffine[1][0] * mx + invAffine[1][1] * my + invAffine[1][2] * mz + invAffine[1][3]);
  const vz = Math.round(invAffine[2][0] * mx + invAffine[2][1] * my + invAffine[2][2] * mz + invAffine[2][3]);
  if (vx < 0 || vx >= dims[0] || vy < 0 || vy >= dims[1] || vz < 0 || vz >= dims[2]) return null;
  return [vx, vy, vz];
}

// Sanitize a TSV label cell against tab/newline corruption and spreadsheet formula injection,
// including quoted cells such as `"=1+1"` that a TSV/CSV reader would unquote into a formula.
export function escapeTsvLabel(label) {
  const clean = String(label ?? '').replace(/[\t\r\n]+/g, ' ').trim();
  if (/^[\s"]*[=+\-@]/.test(clean)) return `'${clean}`;
  return clean;
}

function make4dNifti(data, sourceHeader, dims4, tr) {
  const buf = createNiftiFromData(data, sourceHeader, {
    dims: dims4,
    range: 'auto',
    clampCalMax: false,
  });
  const view = new DataView(buf);
  const le = view.getInt32(0, true) === 348;
  const origUnits = view.getUint8(123);
  const origTCode = origUnits & 0x38;
  const tScale = origTCode === 16 ? 1e-3 : origTCode === 24 ? 1e-6 : 1;
  const spatialUnits = (origUnits & 0x07) || 2; // preserve spatial units (default mm = 2)
  view.setUint8(123, spatialUnits | 8); // NIFTI_UNITS_SEC = 8
  if (tr > 0) view.setFloat32(92, tr, le); // pixdim[4] in seconds
  if (tScale !== 1) {
    const sliceDur = view.getFloat32(132, le);
    const toffset = view.getFloat32(136, le);
    if (Number.isFinite(sliceDur) && sliceDur !== 0) view.setFloat32(132, sliceDur * tScale, le);
    if (Number.isFinite(toffset) && toffset !== 0) view.setFloat32(136, toffset * tScale, le);
  }
  return buf;
}

function make3dNifti(data, sourceHeader, dims3) {
  const buf = createNiftiFromData(data, sourceHeader, {
    dims: dims3,
    range: 'auto',
    clampCalMax: false,
  });
  const view = new DataView(buf);
  const le = view.getInt32(0, true) === 348;
  const spatialUnits = (view.getUint8(123) & 0x07) || 2;
  view.setUint8(123, spatialUnits); // clear temporal unit bits for 3D maps
  view.setFloat32(92, 0, le); // clear pixdim[4]
  view.setFloat32(132, 0, le); // clear slice_duration
  view.setFloat32(136, 0, le); // clear toffset
  return buf;
}

function computeMeanHrf(hrfCurves, nActive, hrfLen) {
  const mean = new Float32Array(hrfLen);
  const sd = new Float32Array(hrfLen);
  if (nActive === 0) return { mean, sd, validCount: 0 };
  let valid = 0;
  for (let v = 0; v < nActive; v++) {
    const off = v * hrfLen;
    let nonZero = false;
    for (let i = 0; i < hrfLen; i++) {
      if (hrfCurves[off + i] !== 0) {
        nonZero = true;
        break;
      }
    }
    if (!nonZero) continue;
    valid++;
    for (let i = 0; i < hrfLen; i++) mean[i] += hrfCurves[off + i];
  }
  if (valid === 0) return { mean, sd, validCount: 0 };
  for (let i = 0; i < hrfLen; i++) mean[i] /= valid;
  for (let v = 0; v < nActive; v++) {
    const off = v * hrfLen;
    let nonZero = false;
    for (let i = 0; i < hrfLen; i++) {
      if (hrfCurves[off + i] !== 0) {
        nonZero = true;
        break;
      }
    }
    if (!nonZero) continue;
    for (let i = 0; i < hrfLen; i++) {
      const d = hrfCurves[off + i] - mean[i];
      sd[i] += d * d;
    }
  }
  if (valid > 1) {
    for (let i = 0; i < hrfLen; i++) sd[i] = Math.sqrt(sd[i] / (valid - 1));
  }
  return { mean, sd, validCount: valid };
}

function formatFloat(v, digits = 6) {
  return Number.isFinite(v) ? Number(v).toFixed(digits) : 'NaN';
}

export function buildParametersTsv(rows, { escapeFormulas = true } = {}) {
  const header = 'region\theight\ttime_to_peak_s\tfwhm_s\tevent_count\tonset_lag_s';
  const lines = [header];
  for (const r of rows) {
    const name = escapeFormulas ? escapeTsvLabel(r.label) : String(r.label).replace(/[\t\r\n]+/g, ' ');
    lines.push(
      [
        name,
        formatFloat(r.height, 6),
        formatFloat(r.timeToPeak, 4),
        formatFloat(r.fwhm, 4),
        String(Math.round(r.eventCount)),
        formatFloat(r.onsetLagSec, 4),
      ].join('\t'),
    );
  }
  return `${lines.join('\n')}\n`;
}

export function buildHrfCurvesTsv(labels, hrfCurves, hrfLen, dt, { escapeFormulas = true } = {}) {
  const cols = labels.map((l) => (escapeFormulas ? escapeTsvLabel(l) : String(l).replace(/[\t\r\n]+/g, ' ')));
  const header = ['time_s', ...cols].join('\t');
  const lines = [header];
  for (let i = 0; i < hrfLen; i++) {
    const row = [formatFloat(i * dt, 4)];
    for (let c = 0; c < labels.length; c++) {
      row.push(formatFloat(hrfCurves[c * hrfLen + i], 6));
    }
    lines.push(row.join('\t'));
  }
  return `${lines.join('\n')}\n`;
}

export function buildDeconvSeriesTsv(labels, boldDeconv, nobs, tr, { escapeFormulas = true } = {}) {
  const cols = labels.map((l) => (escapeFormulas ? escapeTsvLabel(l) : String(l).replace(/[\t\r\n]+/g, ' ')));
  const header = ['time_s', ...cols].join('\t');
  const lines = [header];
  for (let t = 0; t < nobs; t++) {
    const row = [formatFloat(t * tr, 4)];
    for (let c = 0; c < labels.length; c++) {
      row.push(formatFloat(boldDeconv[c * nobs + t], 6));
    }
    lines.push(row.join('\t'));
  }
  return `${lines.join('\n')}\n`;
}

export function buildSummaryTsv(summary) {
  const lines = [
    'metric\tn_voxels\tmean\tmedian\tsd\tmin\tmax',
    ...Object.entries(summary).map(([name, s]) =>
      [
        name,
        String(s.count),
        formatFloat(s.mean, 6),
        formatFloat(s.median, 6),
        formatFloat(s.sd, 6),
        formatFloat(s.min, 6),
        formatFloat(s.max, 6),
      ].join('\t'),
    ),
  ];
  return `${lines.join('\n')}\n`;
}

// Decode 4D BOLD NIfTI + optional 3D brain mask and extract active voxel time courses.
export async function extractNiftiActiveVoxels({
  boldBuffer,
  boldName = 'bold.nii.gz',
  maskBuffer = null,
  params = {},
  signal = null,
}) {
  if (signal?.aborted) throw new DOMException('Cancelled', 'AbortError');
  const rawBold = await decodeNiftiBuffer(boldBuffer);
  const sourceHeader = extractNiftiHeader(rawBold);
  const bold = readNiftiFrames(rawBold, Float32Array);

  // Reject 5D+ images with non-singleton trailing axes.
  const rawDims = bold.header.dims || [];
  if (rawDims[0] > 4) {
    for (let d = 5; d <= Math.min(7, rawDims[0]); d++) {
      if ((rawDims[d] ?? 1) > 1) {
        throw new Error(`Expected a 4D BOLD volume; found non-singleton dimension ${d} (${rawDims[d]}).`);
      }
    }
  }

  const [nx, ny, nz] = bold.dims;
  const nobs = bold.frames;
  if (nobs < 4) {
    throw new Error(`Expected a 4D BOLD NIfTI with at least 4 volumes; got ${nobs}.`);
  }
  const spatialSize = nx * ny * nz;

  let maskData = null;
  if (maskBuffer) {
    const rawMask = await decodeNiftiBuffer(maskBuffer);
    const maskHeader = extractNiftiHeader(rawMask);
    const mask = readNiftiImageData(rawMask, Float32Array);
    const mDims = mask.header.dims || [];
    if (mDims[0] > 3) {
      for (let d = 4; d <= Math.min(7, mDims[0]); d++) {
        if ((mDims[d] ?? 1) > 1) {
          throw new Error(`Brain mask must be a single 3D volume; found dimension ${d} = ${mDims[d]}.`);
        }
      }
    }
    if (mask.dims[0] !== nx || mask.dims[1] !== ny || mask.dims[2] !== nz) {
      throw new Error(
        `Mask dimensions (${mask.dims.join('×')}) do not match BOLD volume (${nx}×${ny}×${nz}).`,
      );
    }
    if (!sameNiftiGrid(sourceHeader, maskHeader)) {
      throw new Error('Brain mask voxel grid / physical orientation does not align with the 4D BOLD volume.');
    }
    maskData = mask.data;
  }

  const headerTr = niftiTrSeconds(bold.header);
  const resolvedTr = params.TR > 0 ? params.TR : (headerTr > 0 ? headerTr : 2.0);
  const runParams = { ...params, TR: resolvedTr };

  // Identify active voxels matching fourD_rsHRF.py: (brain > 0) & non-constant temporal signal.
  const activeVoxels = [];
  let maskVoxelCount = 0;
  let deadVoxelCount = 0;
  const data = bold.data;

  for (let idx = 0; idx < spatialSize; idx++) {
    const inMask = maskData ? maskData[idx] > 0 : true;
    if (inMask) maskVoxelCount++;
    if (!inMask) continue;

    let minVal = Number.POSITIVE_INFINITY;
    let maxVal = Number.NEGATIVE_INFINITY;
    let finite = 0;
    for (let t = 0; t < nobs; t++) {
      const val = data[t * spatialSize + idx];
      if (Number.isFinite(val)) {
        if (val < minVal) minVal = val;
        if (val > maxVal) maxVal = val;
        finite++;
      }
    }
    if (finite < 2) {
      deadVoxelCount++;
      continue;
    }
    if (maxVal > minVal) {
      activeVoxels.push(idx);
    } else if (maskData) {
      deadVoxelCount++;
    }
  }

  const nActive = activeVoxels.length;
  if (nActive === 0) {
    throw new Error('No active voxels with non-zero temporal variance found in the volume/mask.');
  }
  if (nActive * nobs > MAX_ACTIVE_SAMPLES) {
    throw new Error(
      `Volume size (${nActive.toLocaleString()} active voxels × ${nobs} volumes) exceeds the browser memory budget. Supply a tighter brain mask or use the rsHRF container CLI.`,
    );
  }

  const voxelIndices = Int32Array.from(activeVoxels);
  const voxelToActive = new Int32Array(spatialSize).fill(-1);
  const seriesByVoxel = new Float64Array(nActive * nobs);
  for (let a = 0; a < nActive; a++) {
    const idx = voxelIndices[a];
    voxelToActive[idx] = a;
    const dstOff = a * nobs;
    for (let t = 0; t < nobs; t++) {
      seriesByVoxel[dstOff + t] = data[t * spatialSize + idx];
    }
  }

  const affine = bold.header.affine.map((row) => Array.from(row));
  const invAffine = invertAffine4(affine);

  return {
    boldName,
    sourceHeader,
    dims: [nx, ny, nz],
    affine,
    invAffine,
    spatialSize,
    nobs,
    nActive,
    maskVoxelCount,
    deadVoxelCount,
    resolvedTr,
    runParams,
    voxelIndices,
    voxelToActive,
    seriesByVoxel,
  };
}

// Merge chunk outputs from parallel Web Workers into a single core result structure.
export function mergeChunkResults(chunks) {
  const first = chunks[0];
  const nobs = first.nobs;
  const hrfLen = first.hrfLen;
  const hrfTrLen = first.hrfTrLen;
  let totalActive = 0;
  for (const ch of chunks) totalActive += ch.nActive;

  const height = new Float32Array(totalActive);
  const timeToPeak = new Float32Array(totalActive);
  const fwhm = new Float32Array(totalActive);
  const eventCount = new Float32Array(totalActive);
  const bestLags = new Int32Array(totalActive);
  const hrfCurves = new Float32Array(totalActive * hrfLen);
  const hrfTrCurves = new Float32Array(totalActive * hrfTrLen);
  const boldFiltered = new Float32Array(totalActive * nobs);
  const boldDeconv = new Float32Array(totalActive * nobs);
  const eventsByVoxel = new Array(totalActive);

  let offset = 0;
  for (const ch of chunks) {
    height.set(ch.height, offset);
    timeToPeak.set(ch.timeToPeak, offset);
    fwhm.set(ch.fwhm, offset);
    eventCount.set(ch.eventCount, offset);
    bestLags.set(ch.bestLags, offset);
    hrfCurves.set(ch.hrfCurves, offset * hrfLen);
    hrfTrCurves.set(ch.hrfTrCurves, offset * hrfTrLen);
    boldFiltered.set(ch.boldFiltered, offset * nobs);
    boldDeconv.set(ch.boldDeconv, offset * nobs);
    for (let i = 0; i < ch.nActive; i++) eventsByVoxel[offset + i] = ch.eventsByVoxel[i];
    offset += ch.nActive;
  }

  return {
    params: first.params,
    nobs,
    nActive: totalActive,
    hrfLen,
    hrfTrLen,
    height,
    timeToPeak,
    fwhm,
    eventCount,
    bestLags,
    hrfCurves,
    hrfTrCurves,
    boldFiltered,
    boldDeconv,
    eventsByVoxel,
  };
}

// Assemble 3D/4D NIfTI volumes and TSV summaries from extracted volume metadata + core result.
export function assembleNiftiOutputs(extracted, core) {
  const {
    boldName,
    sourceHeader,
    dims,
    affine,
    invAffine,
    spatialSize,
    nobs,
    nActive,
    maskVoxelCount,
    deadVoxelCount,
    resolvedTr,
    voxelIndices,
    voxelToActive,
  } = extracted;
  const [nx, ny, nz] = dims;

  const heightMap = new Float32Array(spatialSize);
  const t2pMap = new Float32Array(spatialSize);
  const fwhmMap = new Float32Array(spatialSize);
  const eventMap = new Float32Array(spatialSize);
  const deconv4d = new Float32Array(spatialSize * nobs);

  for (let a = 0; a < nActive; a++) {
    const idx = voxelIndices[a];
    heightMap[idx] = core.height[a];
    t2pMap[idx] = core.timeToPeak[a];
    fwhmMap[idx] = core.fwhm[a];
    eventMap[idx] = core.eventCount[a];
    const srcOff = a * nobs;
    for (let t = 0; t < nobs; t++) {
      deconv4d[t * spatialSize + idx] = core.boldDeconv[srcOff + t];
    }
  }

  const dims3 = [nx, ny, nz];
  const dims4 = [nx, ny, nz, nobs];
  const stem = baseStem(boldName);

  const heightNii = make3dNifti(heightMap, sourceHeader, dims3);
  const t2pNii = make3dNifti(t2pMap, sourceHeader, dims3);
  const fwhmNii = make3dNifti(fwhmMap, sourceHeader, dims3);
  const eventNii = make3dNifti(eventMap, sourceHeader, dims3);
  const deconvNii = make4dNifti(deconv4d, sourceHeader, dims4, resolvedTr);

  const summary = {
    height: summarizeArray(core.height),
    time_to_peak_s: summarizeArray(core.timeToPeak),
    fwhm_s: summarizeArray(core.fwhm),
    event_count: summarizeArray(core.eventCount),
  };

  const meanHrf = computeMeanHrf(core.hrfCurves, nActive, core.hrfLen);

  let defaultActiveIdx = 0;
  for (let a = 0; a < nActive; a++) {
    if (core.eventCount[a] > 0 && core.height[a] > 0) {
      defaultActiveIdx = a;
      break;
    }
  }

  const meanHrfTsv = buildHrfCurvesTsv(['mean_hrf'], meanHrf.mean, core.hrfLen, core.params.dt);
  const summaryTsv = buildSummaryTsv(summary);

  return {
    mode: 'nifti',
    stem,
    dims: dims3,
    affine,
    invAffine,
    nobs,
    nActive,
    maskVoxelCount,
    deadVoxelCount,
    params: core.params,
    summary,
    meanHrf,
    defaultActiveIdx,
    voxelIndices,
    voxelToActive,
    hrfLen: core.hrfLen,
    hrfCurves: core.hrfCurves,
    boldFiltered: core.boldFiltered,
    boldDeconv: core.boldDeconv,
    eventsByVoxel: core.eventsByVoxel,
    height: core.height,
    timeToPeak: core.timeToPeak,
    fwhm: core.fwhm,
    eventCount: core.eventCount,
    bestLags: core.bestLags,
    maps: {
      height: heightMap,
      t2p: t2pMap,
      fwhm: fwhmMap,
      eventnumber: eventMap,
    },
    files: {
      height: { name: `${stem}_height.nii`, buffer: heightNii },
      t2p: { name: `${stem}_T2P.nii`, buffer: t2pNii },
      fwhm: { name: `${stem}_FWHM.nii`, buffer: fwhmNii },
      eventnumber: { name: `${stem}_eventnumber.nii`, buffer: eventNii },
      deconv: { name: `${stem}_deconv.nii`, buffer: deconvNii },
      summary: { name: `${stem}_hrf_summary.tsv`, text: summaryTsv },
      meanHrf: { name: `${stem}_mean_hrf.tsv`, text: meanHrfTsv },
    },
  };
}

// Run full rsHRF pipeline on a 4D BOLD NIfTI (+ optional 3D brain mask).
export async function runNiftiPipeline({
  boldBuffer,
  boldName = 'bold.nii.gz',
  maskBuffer = null,
  params = {},
  temporalMask = null,
  onProgress = null,
  signal = null,
}) {
  const extracted = await extractNiftiActiveVoxels({
    boldBuffer,
    boldName,
    maskBuffer,
    params,
    signal,
  });

  const core = runRsHrfMatrix({
    seriesByVoxel: extracted.seriesByVoxel,
    nobs: extracted.nobs,
    nActive: extracted.nActive,
    params: extracted.runParams,
    temporalMask,
    onProgress,
    signal,
  });

  return assembleNiftiOutputs(extracted, core);
}

// Run full rsHRF pipeline on an ROI time-series TSV/CSV/TXT file.
export function runTimeSeriesPipeline({
  text,
  fileName = 'timeseries.tsv',
  params = {},
  temporalMask = null,
  onProgress = null,
  signal = null,
}) {
  const parsed = parseTimeSeriesText(text);
  const { labels, nobs, nCols, seriesByCol, activeCols } = parsed;
  const nActive = activeCols.length;
  const activeSeries = new Float64Array(nActive * nobs);
  for (let a = 0; a < nActive; a++) {
    const col = activeCols[a];
    activeSeries.set(seriesByCol.subarray(col * nobs, (col + 1) * nobs), a * nobs);
  }

  const core = runRsHrfMatrix({
    seriesByVoxel: activeSeries,
    nobs,
    nActive,
    params,
    temporalMask,
    onProgress,
    signal,
  });

  // Scatter back to full column set (zero for constant columns), matching fourD_rsHRF.py.
  const fullHeight = new Float32Array(nCols);
  const fullT2p = new Float32Array(nCols);
  const fullFwhm = new Float32Array(nCols);
  const fullEvents = new Float32Array(nCols);
  const fullLags = new Int32Array(nCols).fill(-1);
  const fullHrfCurves = new Float32Array(nCols * core.hrfLen);
  const fullBoldFiltered = new Float32Array(nCols * nobs);
  const fullBoldDeconv = new Float32Array(nCols * nobs);
  const fullEventsList = Array.from({ length: nCols }, () => new Int32Array(0));

  for (let a = 0; a < nActive; a++) {
    const c = activeCols[a];
    fullHeight[c] = core.height[a];
    fullT2p[c] = core.timeToPeak[a];
    fullFwhm[c] = core.fwhm[a];
    fullEvents[c] = core.eventCount[a];
    fullLags[c] = core.bestLags[a];
    fullHrfCurves.set(core.hrfCurves.subarray(a * core.hrfLen, (a + 1) * core.hrfLen), c * core.hrfLen);
    fullBoldFiltered.set(core.boldFiltered.subarray(a * nobs, (a + 1) * nobs), c * nobs);
    fullBoldDeconv.set(core.boldDeconv.subarray(a * nobs, (a + 1) * nobs), c * nobs);
    fullEventsList[c] = core.eventsByVoxel[a];
  }

  const rows = labels.map((label, c) => ({
    label,
    height: fullHeight[c],
    timeToPeak: fullT2p[c],
    fwhm: fullFwhm[c],
    eventCount: fullEvents[c],
    onsetLagSec: fullLags[c] >= 0 ? fullLags[c] * core.params.dt : Number.NaN,
  }));

  const stem = baseStem(fileName);
  const parametersTsv = buildParametersTsv(rows, { escapeFormulas: true });
  const parametersRawTsv = buildParametersTsv(rows, { escapeFormulas: false });
  const curvesTsv = buildHrfCurvesTsv(labels, fullHrfCurves, core.hrfLen, core.params.dt, { escapeFormulas: true });
  const deconvTsv = buildDeconvSeriesTsv(labels, fullBoldDeconv, nobs, core.params.TR, { escapeFormulas: true });
  const meanHrf = computeMeanHrf(core.hrfCurves, nActive, core.hrfLen);

  const zFiltered = new Float64Array(nobs);
  const zDeconv = new Float64Array(nobs);
  const roiZFiltered = new Float32Array(nCols * nobs);
  const roiZDeconv = new Float32Array(nCols * nobs);
  for (let c = 0; c < nCols; c++) {
    zscoreSeries(fullBoldFiltered.subarray(c * nobs, (c + 1) * nobs), zFiltered);
    zscoreSeries(fullBoldDeconv.subarray(c * nobs, (c + 1) * nobs), zDeconv);
    roiZFiltered.set(zFiltered, c * nobs);
    roiZDeconv.set(zDeconv, c * nobs);
  }

  return {
    mode: 'timeseries',
    stem,
    labels,
    nCols,
    nActive,
    nobs,
    params: core.params,
    rows,
    meanHrf,
    hrfLen: core.hrfLen,
    hrfCurves: fullHrfCurves,
    boldFiltered: fullBoldFiltered,
    boldDeconv: fullBoldDeconv,
    roiZFiltered,
    roiZDeconv,
    eventsByVoxel: fullEventsList,
    height: fullHeight,
    timeToPeak: fullT2p,
    fwhm: fullFwhm,
    eventCount: fullEvents,
    bestLags: fullLags,
    summary: {
      height: summarizeArray(core.height),
      time_to_peak_s: summarizeArray(core.timeToPeak),
      fwhm_s: summarizeArray(core.fwhm),
      event_count: summarizeArray(core.eventCount),
    },
    files: {
      parameters: { name: `${stem}_hrf_parameters.tsv`, text: parametersTsv, rawText: parametersRawTsv },
      curves: { name: `${stem}_hrf_curves.tsv`, text: curvesTsv },
      deconv: { name: `${stem}_deconv_timeseries.tsv`, text: deconvTsv },
    },
  };
}
