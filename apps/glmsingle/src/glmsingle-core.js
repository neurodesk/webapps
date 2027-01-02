// Core GLMsingle single-trial fMRI beta estimation engine.
// Faithful JavaScript port of cvnlab/GLMsingle v1.2.0 (Prince et al., eLife 2022, BSD-3-Clause):
//   - Diagnostic run-wise FIR model
//   - Type A (ONOFF): assumed canonical HRF + GMM tail threshold (brainR2 / pcR2cutoff)
//   - Type B (FITHRF / optional LSS): 20-HRF library voxel-wise HRF selection
//   - Type C (FITHRF_GLMDENOISE): noise pool SVD PCs + cross-validated PC selection (pcstop)
//   - Type D (FITHRF_GLMDENOISE_RR): cross-validated fractional ridge regression + autoscale

import { altRound, convolveFull, getCanonicalHrf, getCanonicalHrfLibrary } from './hrf.js';
import {
  fracridgeMulti,
  makePolynomialMatrix,
  makeProjectionMatrix,
  olsMatrix,
  olsMatrix2,
  symmetricEigen,
} from './linalg.js';
import { findTailThreshold, percentile, percentileSorted } from './gmm.js';

export const DEFAULT_FRACS = Array.from({ length: 20 }, (_, i) => Number((1 - i * 0.05).toFixed(6)));

export function defaultMaxPolyDeg(nTimes, tr) {
  return Math.max(0, altRound(((nTimes * tr) / 60) / 2));
}

function checkAborted(signal) {
  if (signal?.aborted) {
    throw new DOMException('Cancelled', 'AbortError');
  }
}

function splitDelimitedLines(text) {
  const withoutBom = String(text ?? '').replace(/^\uFEFF/, '');
  if (!withoutBom.trim()) return [];
  const lines = withoutBom.split('\n').map((line) => line.replace(/\r$/, ''));
  // Strip ONLY trailing empty lines produced by final newline(s); never drop interior blank or tab-only rows.
  while (lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop();
  }
  return lines;
}

function detectDelimiter(headerLine) {
  if (headerLine.includes('\t')) return '\t';
  if (headerLine.includes(',')) return ',';
  return /\s+/;
}

function splitRowCells(line, sep) {
  if (typeof sep === 'string') {
    return line.split(sep).map((c) => c.trim());
  }
  return line.trim().split(sep).map((c) => c.trim());
}

const MISSING_OR_NONFINITE_TOKEN = /^(?:n\/a|<na>|[+-]?nan|na|null|none|[+-]?(?:inf|infinity))$/i;

function validateRow1HeaderOrData(rawFirstLine, cells, tableLabel) {
  if (rawFirstLine.trim() === '') {
    throw new Error(`${tableLabel} row 1 is blank or tab-only; remove leading blank or scrubbed rows before running.`);
  }
  let hasBlank = false;
  let hasMissingOrNonFinite = false;
  let hasTextLabel = false;
  for (const cell of cells) {
    if (cell === '') {
      hasBlank = true;
    } else if (MISSING_OR_NONFINITE_TOKEN.test(cell)) {
      hasMissingOrNonFinite = true;
    } else if (!Number.isFinite(Number(cell))) {
      hasTextLabel = true;
    }
  }
  if (hasBlank) {
    throw new Error(
      `${tableLabel} row 1 contains blank entries (possible scrubbed first volume or missing column header).`,
    );
  }
  if (hasMissingOrNonFinite && !hasTextLabel) {
    throw new Error(
      `${tableLabel} row 1 contains missing or non-finite values (NaN/NA/Inf) with no text header labels; remove or impute row 1 before running.`,
    );
  }
  return hasTextLabel;
}

/**
 * Parse a BIDS events TSV/CSV (`onset`, `duration`, `trial_type`) OR a binary/numeric
 * design matrix table (rows = timepoints, columns = conditions).
 */
export function parseEventsOrDesignText(text, nTimes, tr) {
  const rawLines = splitDelimitedLines(text);
  if (rawLines.length === 0) throw new Error('Events / design file is empty.');
  if (rawLines.length < 2) {
    throw new Error('Events / design file must contain a header and at least one row.');
  }

  const sep = detectDelimiter(rawLines[0]);
  const splitRow = (line) => splitRowCells(line, sep);
  const header = splitRow(rawLines[0]);
  const lower = header.map((h) => h.toLowerCase());

  const onsetCol = lower.indexOf('onset');
  if (onsetCol !== -1) {
    // BIDS events.tsv format
    const durCol = lower.indexOf('duration');
    const typeCol =
      lower.indexOf('trial_type') !== -1
        ? lower.indexOf('trial_type')
        : lower.indexOf('condition') !== -1
          ? lower.indexOf('condition')
          : lower.indexOf('stimulus');

    const events = [];
    const warnings = [];
    let skippedMissingType = 0;
    for (let i = 1; i < rawLines.length; i++) {
      if (rawLines[i].trim() === '') {
        throw new Error(`Events row ${i + 1} is blank; remove empty rows before running.`);
      }
      const cells = splitRow(rawLines[i]);
      if (cells.length <= onsetCol) {
        throw new Error(`Events row ${i + 1}: missing onset column.`);
      }
      const rawOnset = cells[onsetCol];
      if (rawOnset === '' || rawOnset.toLowerCase() === 'n/a') {
        throw new Error(`Events row ${i + 1}: blank or n/a onset value.`);
      }
      const onset = Number(rawOnset);
      if (!Number.isFinite(onset)) {
        throw new Error(`Events row ${i + 1}: non-numeric onset "${rawOnset}".`);
      }
      let duration = null;
      if (durCol !== -1 && cells[durCol] !== undefined) {
        const rawDur = cells[durCol];
        if (rawDur !== '' && rawDur.toLowerCase() !== 'n/a') {
          const parsedDur = Number(rawDur);
          if (!Number.isFinite(parsedDur) || parsedDur < 0) {
            throw new Error(`Events row ${i + 1}: invalid duration "${rawDur}".`);
          }
          duration = parsedDur;
        }
      }
      let trialType = 'trial';
      if (typeCol !== -1) {
        const rawType = cells[typeCol] ?? '';
        if (rawType === '' || rawType.toLowerCase() === 'n/a') {
          skippedMissingType++;
          continue;
        }
        trialType = rawType;
      }
      events.push({ onset, duration, trialType });
    }
    if (skippedMissingType > 0) {
      warnings.push(
        `Skipped ${skippedMissingType} event row(s) with blank or n/a trial_type instead of pooling them into a synthetic condition.`,
      );
    }
    if (events.length === 0) {
      throw new Error('No valid event rows with numeric onset and valid trial_type were found.');
    }
    return { format: 'events', events, warnings };
  }

  // Fallback: dense design matrix (rows = volumes, columns = conditions)
  const hasHeader = validateRow1HeaderOrData(rawLines[0], header, 'Design matrix');
  const dataLines = hasHeader ? rawLines.slice(1) : rawLines;
  const colNames = hasHeader ? header : header.map((_, idx) => `cond_${idx + 1}`);
  const rows = [];
  for (let i = 0; i < dataLines.length; i++) {
    if (dataLines[i].trim() === '') {
      throw new Error(`Design matrix row ${i + 1} is blank; every TR volume must have explicit 0/1 entries.`);
    }
    const cells = splitRow(dataLines[i]);
    if (cells.length !== colNames.length) {
      throw new Error(`Design matrix row ${i + 1} has ${cells.length} columns; expected ${colNames.length}.`);
    }
    const vals = new Array(colNames.length);
    for (let c = 0; c < colNames.length; c++) {
      if (cells[c] === '') {
        throw new Error(`Design matrix has a blank cell at row ${i + 1}, column ${c + 1}.`);
      }
      const v = Number(cells[c]);
      if (!Number.isFinite(v)) {
        throw new Error(`Design matrix contains non-numeric entry "${cells[c]}" at row ${i + 1}, column ${c + 1}.`);
      }
      vals[c] = v;
    }
    rows.push(vals);
  }
  if (nTimes && rows.length < nTimes) {
    throw new Error(`Design matrix has ${rows.length} rows, fewer than ${nTimes} volumes.`);
  }
  const useRows = nTimes ? Math.min(rows.length, nTimes) : rows.length;
  const nCond = colNames.length;
  const matrix = new Float32Array(useRows * nCond);
  for (let t = 0; t < useRows; t++) {
    for (let c = 0; c < nCond; c++) {
      const v = rows[t][c];
      if (v !== 0 && v !== 1) {
        throw new Error('Design matrix entries must be 0 or 1.');
      }
      matrix[t * nCond + c] = v;
    }
  }
  return { format: 'matrix', matrix, nTimes: useRows, conditions: colNames, tr, warnings: [] };
}

/**
 * Build aligned per-run binary design matrices from parsed events or design matrices.
 * Ensures a unified condition order across all runs.
 */
export function buildMultiRunDesign(parsedRuns, nTimesList, tr) {
  if (parsedRuns.length !== nTimesList.length) {
    throw new Error(
      `Number of event/design files (${parsedRuns.length}) must match number of BOLD runs (${nTimesList.length}).`,
    );
  }
  const condSet = new Set();
  const durations = [];
  for (const p of parsedRuns) {
    if (p.format === 'events') {
      for (const ev of p.events) {
        condSet.add(ev.trialType);
        if (ev.duration !== null && ev.duration > 0) durations.push(ev.duration);
      }
    } else {
      for (const c of p.conditions) condSet.add(c);
    }
  }
  const conditions = Array.from(condSet).sort();
  if (conditions.length === 0) {
    throw new Error('No experimental conditions found in design inputs.');
  }
  const condMap = new Map(conditions.map((c, idx) => [c, idx]));

  const designs = [];
  const warnings = [];
  for (let r = 0; r < parsedRuns.length; r++) {
    const p = parsedRuns[r];
    if (Array.isArray(p.warnings)) {
      for (const w of p.warnings) warnings.push(`Run ${r + 1}: ${w}`);
    }
    const nt = nTimesList[r];
    const nc = conditions.length;
    const dm = new Float32Array(nt * nc);
    if (p.format === 'events') {
      const occupied = new Int32Array(nt).fill(-1);
      let offGridCount = 0;
      let maxOffsetSec = 0;
      let mergedCount = 0;
      for (const ev of p.events) {
        const exactVol = ev.onset / tr;
        const volIdx = Math.round(exactVol);
        if (volIdx < 0 || volIdx >= nt) {
          warnings.push(`Run ${r + 1}: event at ${ev.onset}s falls outside [0, ${(nt - 1) * tr}s] and was skipped.`);
          continue;
        }
        const offsetVol = Math.abs(exactVol - volIdx);
        if (offsetVol > 1e-3) {
          offGridCount++;
          maxOffsetSec = Math.max(maxOffsetSec, offsetVol * tr);
        }
        const cIdx = condMap.get(ev.trialType);
        if (occupied[volIdx] !== -1 && occupied[volIdx] !== cIdx) {
          throw new Error(
            `Run ${r + 1}: two different conditions occur at the same volume index ${volIdx} (${ev.onset}s).`,
          );
        }
        if (occupied[volIdx] === cIdx) {
          mergedCount++;
        }
        occupied[volIdx] = cIdx;
        dm[volIdx * nc + cIdx] = 1;
      }
      if (offGridCount > 0) {
        warnings.push(
          `Run ${r + 1}: ${offGridCount} off-grid event onset(s) rounded to nearest TR volume (max offset ${maxOffsetSec.toFixed(3)} s).`,
        );
      }
      if (mergedCount > 0) {
        warnings.push(
          `Run ${r + 1}: merged ${mergedCount} duplicate same-condition event(s) rounding to the same volume index.`,
        );
      }
    } else {
      const useRows = Math.min(nt, p.nTimes);
      for (let t = 0; t < useRows; t++) {
        for (let c = 0; c < p.conditions.length; c++) {
          const target = condMap.get(p.conditions[c]);
          dm[t * nc + target] = p.matrix[t * p.conditions.length + c];
        }
      }
    }
    designs.push(dm);
  }

  let medianDuration = null;
  if (durations.length > 0) {
    durations.sort((a, b) => a - b);
    medianDuration = percentileSorted(durations, 50);
  }

  return { designs, conditions, medianDuration, warnings };
}

/**
 * Parse a multi-column ROI BOLD time-series table (TSV/CSV/TXT: rows = timepoints, cols = ROIs).
 */
export function parseRoiBoldText(text) {
  const rawLines = splitDelimitedLines(text);
  if (rawLines.length === 0) throw new Error('ROI time-series file is empty.');
  if (rawLines.length < 10) {
    throw new Error('ROI time-series must contain at least 10 timepoints.');
  }
  const sep = detectDelimiter(rawLines[0]);
  const splitRow = (line) => splitRowCells(line, sep);
  const first = splitRow(rawLines[0]);
  const hasHeader = validateRow1HeaderOrData(rawLines[0], first, 'ROI table');
  const dataLines = hasHeader ? rawLines.slice(1) : rawLines;
  const labels = hasHeader ? first : first.map((_, i) => `ROI_${i + 1}`);
  const nTimes = dataLines.length;
  const nRois = labels.length;
  if (nTimes < 10) throw new Error('ROI time-series must contain at least 10 timepoints.');
  if (nRois < 1) throw new Error('ROI time-series must contain at least 1 column.');
  if (new Set(labels).size !== labels.length) {
    throw new Error('ROI time-series contains duplicate column labels; each ROI column must have a unique name.');
  }

  // Stored as time x voxels (row-major: data[t * nRois + v])
  const data = new Float32Array(nTimes * nRois);
  for (let t = 0; t < nTimes; t++) {
    if (dataLines[t].trim() === '') {
      throw new Error(
        `Blank value in ROI table at row ${t + 1}: entire row is empty or tab-only. GLMsingle requires continuous TR timepoints without scrubbed blank rows.`,
      );
    }
    const cells = splitRow(dataLines[t]);
    if (cells.length !== nRois) {
      throw new Error(`Row ${t + 1} has ${cells.length} columns; expected ${nRois}.`);
    }
    for (let v = 0; v < nRois; v++) {
      if (cells[v] === '') {
        throw new Error(`Blank value in ROI table at row ${t + 1}, column ${v + 1}.`);
      }
      const val = Number(cells[v]);
      if (!Number.isFinite(val)) {
        throw new Error(`Non-finite value "${cells[v]}" at row ${t + 1}, column ${v + 1}.`);
      }
      data[t * nRois + v] = val;
    }
  }
  return { data, nTimes, nRois, labels };
}

/**
 * Validate and resolve GLMsingle parameters.
 */
export function resolveParams(raw = {}) {
  const tr = Number(raw.tr);
  if (!Number.isFinite(tr) || tr <= 0 || tr > 30) {
    throw new Error('TR must be a positive number between 0.05 and 30 s.');
  }
  const stimdur = Number(raw.stimdur);
  if (!Number.isFinite(stimdur) || stimdur < 0 || stimdur > 60) {
    throw new Error('Stimulus duration must be between 0 and 60 s.');
  }
  const wantlibrary = raw.wantlibrary !== undefined ? Boolean(raw.wantlibrary) : true;
  const wantglmdenoise = raw.wantglmdenoise !== undefined ? Boolean(raw.wantglmdenoise) : true;
  const wantfracridge = raw.wantfracridge !== undefined ? Boolean(raw.wantfracridge) : true;
  const wantlss = raw.wantlss !== undefined ? Boolean(raw.wantlss) : false;
  const wantpercentbold = raw.wantpercentbold !== undefined ? Boolean(raw.wantpercentbold) : true;
  const wantautoscale = raw.wantautoscale !== undefined ? Boolean(raw.wantautoscale) : true;
  const wantfir = raw.wantfir !== undefined ? Boolean(raw.wantfir) : true;

  const nPcs = raw.n_pcs !== undefined ? Math.round(Number(raw.n_pcs)) : 10;
  if (!Number.isInteger(nPcs) || nPcs < 0 || nPcs > 30) {
    throw new Error('Maximum GLMdenoise PCs must be an integer between 0 and 30.');
  }

  const pcstop = raw.pcstop !== undefined ? Number(raw.pcstop) : 1.05;
  if (!Number.isFinite(pcstop) || (pcstop > 0 && pcstop < 1)) {
    throw new Error('pcstop must be >= 1.0 (early stopping) or <= 0 (fixed -B PCs).');
  }

  const brainthresh = Array.isArray(raw.brainthresh) && raw.brainthresh.length === 2
    ? [Number(raw.brainthresh[0]), Number(raw.brainthresh[1])]
    : [99.0, 0.1];
  if (
    !Number.isFinite(brainthresh[0]) ||
    brainthresh[0] <= 0 ||
    brainthresh[0] > 100 ||
    !Number.isFinite(brainthresh[1]) ||
    brainthresh[1] < 0 ||
    brainthresh[1] > 1
  ) {
    throw new Error('brainthresh must be [percentile (0..100], fraction (0..1)].');
  }

  const maxpolydeg =
    raw.maxpolydeg === undefined || raw.maxpolydeg === null || raw.maxpolydeg === '' || raw.maxpolydeg === 'auto'
      ? null
      : Array.isArray(raw.maxpolydeg)
        ? raw.maxpolydeg.map((d) => Math.round(Number(d)))
        : Math.round(Number(raw.maxpolydeg));
  if (maxpolydeg !== null) {
    const arr = Array.isArray(maxpolydeg) ? maxpolydeg : [maxpolydeg];
    if (arr.some((d) => !Number.isInteger(d) || d < 0 || d > 10)) {
      throw new Error('Polynomial degree must be an integer between 0 and 10.');
    }
  }

  let fracs = DEFAULT_FRACS;
  if (Array.isArray(raw.fracs) && raw.fracs.length > 0) {
    const uniq = Array.from(new Set(raw.fracs.map(Number)));
    if (uniq.some((f) => !Number.isFinite(f) || f <= 0 || f > 1)) {
      throw new Error('All ridge fractions must satisfy 0 < frac <= 1.');
    }
    uniq.sort((a, b) => b - a);
    fracs = uniq;
  } else if (typeof raw.fracs === 'number' && Number.isFinite(raw.fracs)) {
    if (raw.fracs <= 0 || raw.fracs > 1) {
      throw new Error('Ridge fraction must satisfy 0 < frac <= 1.');
    }
    fracs = [raw.fracs];
  }

  const brainR2 = raw.brainR2 !== undefined && raw.brainR2 !== null && raw.brainR2 !== '' ? Number(raw.brainR2) : null;
  const pcR2cutoff =
    raw.pcR2cutoff !== undefined && raw.pcR2cutoff !== null && raw.pcR2cutoff !== '' ? Number(raw.pcR2cutoff) : null;
  if (brainR2 !== null && !Number.isFinite(brainR2)) throw new Error('brainR2 must be a finite number.');
  if (pcR2cutoff !== null && !Number.isFinite(pcR2cutoff)) throw new Error('pcR2cutoff must be a finite number.');

  return {
    tr,
    stimdur,
    wantlibrary,
    wantglmdenoise,
    wantfracridge,
    wantlss,
    wantpercentbold,
    wantautoscale,
    wantfir,
    n_pcs: nPcs,
    pcstop,
    brainthresh,
    maxpolydeg,
    fracs,
    brainR2,
    pcR2cutoff,
    firdelay: raw.firdelay !== undefined ? Number(raw.firdelay) : 30,
    firpct: raw.firpct !== undefined ? Number(raw.firpct) : 99,
    xvalscheme: raw.xvalscheme ?? null,
    sessionindicator: raw.sessionindicator ?? null,
  };
}

/**
 * Convolve a run design matrix (nt x nc) with a 1D HRF, truncating to nt rows.
 */
function convolveDesignMatrix(dm, nt, nc, hrf) {
  const out = new Float64Array(nt * nc);
  const hLen = hrf.length;
  for (let c = 0; c < nc; c++) {
    for (let t = 0; t < nt; t++) {
      const val = dm[t * nc + c];
      if (val === 0) continue;
      const limit = Math.min(nt - t, hLen);
      for (let k = 0; k < limit; k++) {
        out[(t + k) * nc + c] += val * hrf[k];
      }
    }
  }
  return out;
}

/**
 * Project matrix M (m x cols) with projection matrix P (m x m): returns P @ M (m x cols).
 * Optimized for applying symmetric/idempotent polynomial projections or general m x m projections.
 */
function applyProjectionToMatrix(P, M, m, cols) {
  const out = new Float64Array(m * cols);
  for (let i = 0; i < m; i++) {
    const pOff = i * m;
    const oOff = i * cols;
    for (let k = 0; k < m; k++) {
      const pik = P[pOff + k];
      if (pik === 0) continue;
      const mOff = k * cols;
      for (let c = 0; c < cols; c++) {
        out[oOff + c] += pik * M[mOff + c];
      }
    }
  }
  return out;
}

/**
 * Project out an orthonormal basis Q (m x q) from matrix Y (m x nVoxels):
 * returns Y_proj = Y - Q @ (Q^T @ Y). Exact match to (I - Q Q^T) @ Y, in O(m * q * nVoxels)!
 */
function projectOutOrthonormal(Q, m, q, Y, nVoxels) {
  const out = new Float32Array(m * nVoxels);
  // Compute C = Q^T @ Y (q x nVoxels) in Float64
  const C = new Float64Array(q * nVoxels);
  for (let k = 0; k < q; k++) {
    const cOff = k * nVoxels;
    for (let t = 0; t < m; t++) {
      const qtk = Q[t * q + k];
      if (qtk === 0) continue;
      const yOff = t * nVoxels;
      for (let v = 0; v < nVoxels; v++) {
        C[cOff + v] += qtk * Y[yOff + v];
      }
    }
  }
  for (let t = 0; t < m; t++) {
    const yOff = t * nVoxels;
    for (let v = 0; v < nVoxels; v++) {
      let sub = 0;
      for (let k = 0; k < q; k++) sub += Q[t * q + k] * C[k * nVoxels + v];
      out[yOff + v] = Y[yOff + v] - sub;
    }
  }
  return out;
}

/**
 * Build an orthonormal basis for [poly, extra] via modified Gram-Schmidt (2 passes for stability).
 * Exact span of [poly, extra], so Y - Q (Q^T Y) equals makeProjectionMatrix([poly, extra]) @ Y!
 */
function orthonormalizeColumns(colsMatrix, m, nCols) {
  const basis = [];
  for (let c = 0; c < nCols; c++) {
    const v = new Float64Array(m);
    for (let i = 0; i < m; i++) v[i] = colsMatrix[i * nCols + c];
    // 2 passes of classical/modified Gram-Schmidt
    for (let pass = 0; pass < 2; pass++) {
      for (const q of basis) {
        let dot = 0;
        for (let i = 0; i < m; i++) dot += q[i] * v[i];
        for (let i = 0; i < m; i++) v[i] -= dot * q[i];
      }
    }
    let norm2 = 0;
    for (let i = 0; i < m; i++) norm2 += v[i] * v[i];
    if (norm2 > 1e-22) {
      const inv = 1 / Math.sqrt(norm2);
      for (let i = 0; i < m; i++) v[i] *= inv;
      basis.push(v);
    }
  }
  const q = basis.length;
  const Q = new Float64Array(m * q);
  for (let k = 0; k < q; k++) {
    const bk = basis[k];
    for (let i = 0; i < m; i++) Q[i * q + k] = bk[i];
  }
  return { data: Q, rows: m, cols: q };
}

/**
 * Compute per-voxel R^2 (%) and per-run R^2 (%) from projected model fits and polynomial-projected data.
 * Matches glmsingle/cod/calc_cod.py (calc_cod_stack & calc_cod with wantmeansub=0).
 */
function computeR2FromFits(
  modelfits,
  datawRuns,
  nTimesList,
  nVoxels,
  runDenoms,
  totalDenom,
  activeMask = null,
) {
  const nRuns = nTimesList.length;
  const R2 = new Float32Array(nVoxels);
  const R2run = Array.from({ length: nRuns }, () => new Float32Array(nVoxels));
  const totalNumer = new Float64Array(nVoxels);

  for (let r = 0; r < nRuns; r++) {
    const nt = nTimesList[r];
    const mf = modelfits[r];
    const dw = datawRuns[r];
    const rDen = runDenoms[r];
    const rOut = R2run[r];
    const runNumer = new Float64Array(nVoxels);
    for (let t = 0; t < nt; t++) {
      const off = t * nVoxels;
      for (let v = 0; v < nVoxels; v++) {
        if (activeMask && !activeMask[v]) continue;
        const diff = mf[off + v] - dw[off + v];
        runNumer[v] += diff * diff;
      }
    }
    for (let v = 0; v < nVoxels; v++) {
      totalNumer[v] += runNumer[v];
      rOut[v] = rDen[v] === 0 ? Number.NaN : 100 * (1 - runNumer[v] / rDen[v]);
    }
  }
  for (let v = 0; v < nVoxels; v++) {
    R2[v] = totalDenom[v] === 0 ? Number.NaN : 100 * (1 - totalNumer[v] / totalDenom[v]);
  }
  return { R2, R2run };
}

/**
 * Matches glmsingle/ssq/calcbadness.py exactly, using O(trials) algebraic grouping per condition
 * instead of O(trials^2) nested loops — mathematically identical!
 *
 * `resultsList`: array of length nLevels, each Float32Array of shape (nVoxels x nTrials) voxel-major.
 * Returns Float32Array of shape (nVoxels x nLevels) voxel-major.
 */
export function calcBadness(xvalscheme, validcolumns, stimix, resultsList, sessionindicator, nVoxels, nTrials) {
  const nLevels = resultsList.length;
  const nRuns = validcolumns.length;
  const badness = new Float64Array(nVoxels * nLevels);

  // 1. Session-wise z-scoring using level 0 (unregularized) mean and sample std (ddof=1)
  let maxSess = 1;
  for (let r = 0; r < nRuns; r++) {
    if (sessionindicator[r] > maxSess) maxSess = sessionindicator[r];
  }
  const resultsDm = Array.from({ length: nLevels }, () => new Float64Array(nVoxels * nTrials));
  const base = resultsList[0];

  for (let sess = 1; sess <= maxSess; sess++) {
    const whCols = [];
    for (let r = 0; r < nRuns; r++) {
      if (sessionindicator[r] === sess) {
        for (const c of validcolumns[r]) whCols.push(c);
      }
    }
    const nc = whCols.length;
    if (nc === 0) continue;

    for (let v = 0; v < nVoxels; v++) {
      const vOff = v * nTrials;
      let sum = 0;
      for (let i = 0; i < nc; i++) sum += base[vOff + whCols[i]];
      const mn = sum / nc;
      let ss = 0;
      for (let i = 0; i < nc; i++) {
        const d = base[vOff + whCols[i]] - mn;
        ss += d * d;
      }
      const sd = nc > 1 ? Math.sqrt(ss / (nc - 1)) : 0;
      const invSd = sd !== 0 ? 1 / sd : 0;

      for (let lvl = 0; lvl < nLevels; lvl++) {
        const src = resultsList[lvl];
        const dst = resultsDm[lvl];
        if (invSd === 0) {
          for (let i = 0; i < nc; i++) dst[vOff + whCols[i]] = 0;
        } else {
          for (let i = 0; i < nc; i++) {
            const col = whCols[i];
            dst[vOff + col] = (src[vOff + col] - mn) * invSd;
          }
        }
      }
    }
  }

  // 2. Cross-validation folds
  const allRuns = Array.from({ length: nRuns }, (_, i) => i);
  for (let xx = 0; xx < xvalscheme.length; xx++) {
    const testEntry = xvalscheme[xx];
    const testRuns = Array.isArray(testEntry) ? testEntry : [testEntry];
    const testSet = new Set(testRuns);
    const trainRuns = allRuns.filter((r) => !testSet.has(r));

    const testColsByCond = new Map();
    for (const r of testRuns) {
      const cols = validcolumns[r];
      const ids = stimix[r];
      for (let i = 0; i < cols.length; i++) {
        const cid = ids[i];
        let list = testColsByCond.get(cid);
        if (!list) {
          list = [];
          testColsByCond.set(cid, list);
        }
        list.push(cols[i]);
      }
    }

    const trainColsByCond = new Map();
    for (const r of trainRuns) {
      const cols = validcolumns[r];
      const ids = stimix[r];
      for (let i = 0; i < cols.length; i++) {
        const cid = ids[i];
        let list = trainColsByCond.get(cid);
        if (!list) {
          list = [];
          trainColsByCond.set(cid, list);
        }
        list.push(cols[i]);
      }
    }

    // Algebraic identity in Float64 (O(nTe + nTr) instead of O(nTe * nTr)):
    // sum_{t} sum_{r} (a_r - b_t)^2 = nTe * sum(a_r^2) + nTr * sum(b_t^2) - 2 * (sum a_r) * (sum b_t)
    for (const [cid, testCols] of testColsByCond.entries()) {
      const trainCols = trainColsByCond.get(cid);
      if (!trainCols || trainCols.length === 0) continue;
      const nTe = testCols.length;
      const nTr = trainCols.length;
      const baseDm = resultsDm[0];

      // Precompute sumB and sumB2 per voxel once for this condition
      const sumB = new Float64Array(nVoxels);
      const sumB2 = new Float64Array(nVoxels);
      for (let v = 0; v < nVoxels; v++) {
        const vOff = v * nTrials;
        let sb = 0;
        let sb2 = 0;
        for (let ti = 0; ti < nTe; ti++) {
          const b = baseDm[vOff + testCols[ti]];
          sb += b;
          sb2 += b * b;
        }
        sumB[v] = sb;
        sumB2[v] = sb2;
      }

      for (let lvl = 0; lvl < nLevels; lvl++) {
        const lvlDm = resultsDm[lvl];
        for (let v = 0; v < nVoxels; v++) {
          const vOff = v * nTrials;
          let sa = 0;
          let sa2 = 0;
          for (let ri = 0; ri < nTr; ri++) {
            const a = lvlDm[vOff + trainCols[ri]];
            sa += a;
            sa2 += a * a;
          }
          badness[v * nLevels + lvl] += nTe * sa2 + nTr * sumB2[v] - 2 * sa * sumB[v];
        }
      }
    }
  }

  return Float32Array.from(badness);
}

/**
 * Matches glmsingle/utils/select_noise_regressors.py.
 */
export function selectNoiseRegressors(xvaltrend, pcstop = 1.05) {
  const n = xvaltrend.length;
  const curve = new Float64Array(n);
  let maxCurve = Number.NEGATIVE_INFINITY;
  for (let i = 0; i < n; i++) {
    curve[i] = xvaltrend[i] - xvaltrend[0];
    if (curve[i] > maxCurve) maxCurve = curve[i];
  }
  let chosen = 0;
  let best = Number.NEGATIVE_INFINITY;
  for (let p = 0; p < n; p++) {
    if (curve[p] > best) {
      chosen = p;
      best = curve[p];
      if (best * pcstop >= maxCurve) break;
    }
  }
  return chosen;
}

/**
 * Compute reliability d-metric matching glmsingle/utils/calcdmetric.py (across conditions with repeats).
 * Note: glmsingle/utils/calcdmetric.py iterates `for pin in range(max_stim)` (excluding max_stim)
 * or all conditions; here we include all conditions with >= 1 trial (and sd over conditions with > 1).
 */
export function calcDMetric(betas, stimorder, nVoxels, nTrials, nConds) {
  const condTrials = Array.from({ length: nConds }, () => []);
  for (let k = 0; k < nTrials; k++) {
    const c = stimorder[k];
    if (c >= 0 && c < nConds) condTrials[c].push(k);
  }
  const activeConds = condTrials.filter((list) => list.length > 0);
  const repeatConds = condTrials.filter((list) => list.length > 1);
  const out = new Float32Array(nVoxels);
  if (repeatConds.length === 0 || activeConds.length === 0) {
    out.fill(Number.NaN);
    return out;
  }

  for (let v = 0; v < nVoxels; v++) {
    const off = v * nTrials;
    let mnSqSum = 0;
    for (const idxs of activeConds) {
      let s = 0;
      for (const k of idxs) s += betas[off + k];
      const m = s / idxs.length;
      mnSqSum += m * m;
    }
    let varSum = 0;
    for (const idxs of repeatConds) {
      let s = 0;
      for (const k of idxs) s += betas[off + k];
      const m = s / idxs.length;
      let ss = 0;
      for (const k of idxs) {
        const d = betas[off + k] - m;
        ss += d * d;
      }
      varSum += ss / idxs.length; // numpy std default ddof=0
    }
    const rmsSignal = Math.sqrt(mnSqSum / activeConds.length);
    const rmsNoise = Math.sqrt(varSum / repeatConds.length);
    out[v] = rmsNoise > 0 ? rmsSignal / rmsNoise : Number.NaN;
  }
  return out;
}

/**
 * Compute summary statistics over finite entries of a Float32Array / Float64Array.
 */
export function summarizeValues(arr) {
  const finite = [];
  for (let i = 0; i < arr.length; i++) {
    if (Number.isFinite(arr[i])) finite.push(arr[i]);
  }
  if (finite.length === 0) {
    return { count: 0, mean: Number.NaN, median: Number.NaN, p95: Number.NaN, sd: Number.NaN, min: Number.NaN, max: Number.NaN };
  }
  finite.sort((a, b) => a - b);
  let sum = 0;
  for (let i = 0; i < finite.length; i++) sum += finite[i];
  const mean = sum / finite.length;
  let ss = 0;
  for (let i = 0; i < finite.length; i++) {
    const d = finite[i] - mean;
    ss += d * d;
  }
  const sd = finite.length > 1 ? Math.sqrt(ss / (finite.length - 1)) : 0;
  return {
    count: finite.length,
    mean,
    median: percentileSorted(finite, 50),
    p95: percentileSorted(finite, 95),
    sd,
    min: finite[0],
    max: finite[finite.length - 1],
  };
}

/**
 * Hot-loop kernel: compute ||Q_r^T Y_r||^2 across all active voxels with 4-way unrolling.
 * Extracted as a small top-level function so V8 TurboFan JIT-compiles it cleanly.
 */
function computeQrFitEnergy(qData, qCols, nt, dw, nActive) {
  const fitEnergy = new Float64Array(nActive);
  const z0 = new Float64Array(nActive);
  const z1 = new Float64Array(nActive);
  const z2 = new Float64Array(nActive);
  const z3 = new Float64Array(nActive);
  let q = 0;
  for (; q + 3 < qCols; q += 4) {
    z0.fill(0);
    z1.fill(0);
    z2.fill(0);
    z3.fill(0);
    for (let t = 0; t < nt; t++) {
      const qOff = t * qCols + q;
      const w0 = qData[qOff];
      const w1 = qData[qOff + 1];
      const w2 = qData[qOff + 2];
      const w3 = qData[qOff + 3];
      const dOff = t * nActive;
      for (let a = 0; a < nActive; a++) {
        const val = dw[dOff + a];
        z0[a] += w0 * val;
        z1[a] += w1 * val;
        z2[a] += w2 * val;
        z3[a] += w3 * val;
      }
    }
    for (let a = 0; a < nActive; a++) {
      fitEnergy[a] += z0[a] * z0[a] + z1[a] * z1[a] + z2[a] * z2[a] + z3[a] * z3[a];
    }
  }
  for (; q < qCols; q++) {
    z0.fill(0);
    for (let t = 0; t < nt; t++) {
      const w = qData[t * qCols + q];
      if (w === 0) continue;
      const dOff = t * nActive;
      for (let a = 0; a < nActive; a++) z0[a] += w * dw[dOff + a];
    }
    for (let a = 0; a < nActive; a++) fitEnergy[a] += z0[a] * z0[a];
  }
  return fitEnergy;
}

/**
 * Hot-loop kernel: compute unit-normalized noise pool Gram matrix G = npMat @ npMat^T (nt x nt).
 */
function computeNoisePoolGram(dw, nVoxels, nt, poolIdx) {
  const nPool = poolIdx.length;
  const npMat = new Float64Array(nt * nPool);
  for (let p = 0; p < nPool; p++) {
    const v = poolIdx[p];
    let norm2 = 0;
    for (let t = 0; t < nt; t++) {
      const val = dw[t * nVoxels + v];
      norm2 += val * val;
    }
    if (norm2 > 0) {
      const inv = 1 / Math.sqrt(norm2);
      for (let t = 0; t < nt; t++) npMat[t * nPool + p] = dw[t * nVoxels + v] * inv;
    }
  }
  const G = new Float64Array(nt * nt);
  for (let t1 = 0; t1 < nt; t1++) {
    const off1 = t1 * nPool;
    for (let t2 = t1; t2 < nt; t2++) {
      const off2 = t2 * nPool;
      let s = 0;
      for (let p = 0; p < nPool; p++) s += npMat[off1 + p] * npMat[off2 + p];
      G[t1 * nt + t2] = s;
      G[t2 * nt + t1] = s;
    }
  }
  return G;
}

/**
 * Hot-loop kernel: project run data with OLS matrix (nRCols x nt) @ packed (nt x nv) into voxel-major betas.
 */
function computeRunOlsBetas(olsR, rCols, nt, packed, nv, totalTrials, betas) {
  const bRow = new Float64Array(nv);
  const nRCols = rCols.length;
  for (let ci = 0; ci < nRCols; ci++) {
    const k = rCols[ci];
    const oOff = ci * nt;
    bRow.fill(0);
    for (let t = 0; t < nt; t++) {
      const w = olsR[oOff + t];
      if (w === 0) continue;
      const pOff = t * nv;
      for (let i = 0; i < nv; i++) bRow[i] += w * packed[pOff + i];
    }
    for (let i = 0; i < nv; i++) betas[i * totalTrials + k] = bRow[i];
  }
}

/**
 * Hot-loop kernel: accumulate residual sum of squares for a run across voxels sharing one HRF.
 */
function computeRunResidualSq(polyRaw, totalTrials, rCols, rawBetas, dw, nVoxels, hVoxels, nonZeroMask, nt) {
  const nv = hVoxels.length;
  const nRCols = rCols.length;
  const runNumer = new Float64Array(nv);
  for (let t = 0; t < nt; t++) {
    const pOff = t * totalTrials;
    const dOff = t * nVoxels;
    for (let i = 0; i < nv; i++) {
      const v = hVoxels[i];
      if (!nonZeroMask[v]) continue;
      const bOff = i * totalTrials;
      let pred = 0;
      for (let ci = 0; ci < nRCols; ci++) {
        const k = rCols[ci];
        pred += polyRaw[pOff + k] * rawBetas[bOff + k];
      }
      const diff = pred - dw[dOff + v];
      runNumer[i] += diff * diff;
    }
  }
  return runNumer;
}

/**
 * Run the full GLMsingle pipeline on multi-run or single-run data.
 *
 * @param {object} options
 * @param {Float32Array[]} options.dataRuns - Array of length nRuns; each is time x nVoxels (row-major: t * nVoxels + v).
 * @param {Float32Array[]} options.designRuns - Array of length nRuns; each is time x nConds (row-major: t * nConds + c).
 * @param {number[]} options.nTimesList - Number of volumes in each run.
 * @param {number} options.nVoxels - Number of voxels (or ROIs).
 * @param {number} options.nConds - Number of conditions.
 * @param {string[]} [options.conditions] - Optional condition names.
 * @param {object} options.params - Validated parameters from resolveParams().
 * @param {function} [options.onProgress] - Callback (fraction, message).
 * @param {AbortSignal} [options.signal] - Cancellation signal.
 */
export function runGlmSingle({
  dataRuns,
  designRuns,
  nTimesList,
  nVoxels,
  nConds,
  conditions = null,
  params: rawParams,
  onProgress = null,
  signal = null,
}) {
  checkAborted(signal);
  const params = resolveParams(rawParams);
  const numRuns = dataRuns.length;
  if (numRuns === 0) throw new Error('At least one run is required.');
  if (designRuns.length !== numRuns || nTimesList.length !== numRuns) {
    throw new Error('dataRuns, designRuns, and nTimesList must have identical run counts.');
  }

  const report = (frac, msg) => {
    if (onProgress) onProgress(Math.min(1, Math.max(0, frac)), msg);
  };

  const warnings = [];
  const totalTimes = nTimesList.reduce((a, b) => a + b, 0);

  // Per-run maxpolydeg
  const maxPolyDegs = nTimesList.map((nt, r) => {
    if (params.maxpolydeg === null) return defaultMaxPolyDeg(nt, params.tr);
    if (Array.isArray(params.maxpolydeg)) return params.maxpolydeg[r];
    return params.maxpolydeg;
  });

  // Cross-validation scheme & session indicator
  const xvalscheme = params.xvalscheme ?? Array.from({ length: numRuns }, (_, i) => [i]);
  const sessionindicator = params.sessionindicator ?? new Array(numRuns).fill(1);

  // HRF setup
  const hrfToAssume = getCanonicalHrf(params.stimdur, params.tr);
  const hrfLibrary = params.wantlibrary
    ? getCanonicalHrfLibrary(params.stimdur, params.tr)
    : [hrfToAssume];
  const nh = hrfLibrary.length;

  // Build single-trial design matrices & diagnostics (glmsingle.py lines 579-640)
  const numTrialRun = [];
  const stimorder = [];
  const validcolumns = [];
  const stimix = [];
  const trialOnsets = [];
  const endBuffers = [];

  let totalTrials = 0;
  for (let r = 0; r < numRuns; r++) {
    const nt = nTimesList[r];
    const dm = designRuns[r];
    let runCount = 0;
    let lastTrialVol = -1;
    const runValid = [];
    const runStim = [];
    for (let t = 0; t < nt; t++) {
      let found = -1;
      for (let c = 0; c < nConds; c++) {
        if (dm[t * nConds + c] !== 0) {
          if (found !== -1) {
            throw new Error(`Run ${r + 1}, volume ${t}: two conditions share the exact same trial onset.`);
          }
          found = c;
        }
      }
      if (found !== -1) {
        stimorder.push(found);
        runValid.push(totalTrials);
        runStim.push(found);
        trialOnsets.push({ trial: totalTrials, run: r, volume: t, onsetSec: t * params.tr, condition: found });
        totalTrials++;
        runCount++;
        lastTrialVol = t;
      }
    }
    if (runCount === 0) {
      throw new Error(`Run ${r + 1} has zero trial onsets in the design matrix.`);
    }
    numTrialRun.push(runCount);
    validcolumns.push(runValid);
    stimix.push(runStim);
    endBuffers.push((nt - lastTrialVol - 1) * params.tr);
  }

  const designSingle = [];
  let trialCursor = 0;
  for (let r = 0; r < numRuns; r++) {
    const nt = nTimesList[r];
    const ds = new Float32Array(nt * totalTrials);
    const runCount = numTrialRun[r];
    for (let i = 0; i < runCount; i++) {
      const trInfo = trialOnsets[trialCursor + i];
      ds[trInfo.volume * totalTrials + (trialCursor + i)] = 1;
    }
    trialCursor += runCount;
    designSingle.push(ds);
  }

  const condCounts = new Array(nConds).fill(0);
  for (const c of stimorder) condCounts[c]++;
  const condInRuns = new Array(nConds).fill(0);
  for (let c = 0; c < nConds; c++) {
    let cnt = 0;
    for (let r = 0; r < numRuns; r++) {
      if (stimix[r].includes(c)) cnt++;
    }
    condInRuns[c] = cnt;
  }

  if (endBuffers.some((b) => b < 8)) {
    warnings.push(
      `Some trial onsets occur within 8 s of run end (end buffers: ${endBuffers.map((b) => `${b.toFixed(1)}s`).join(', ')}).`,
    );
  }

  let wantGlmDenoise = params.wantglmdenoise;
  let wantFracRidge = params.wantfracridge;
  const hasRepeatsAcrossRuns = numRuns > 1 && condInRuns.some((c) => c > 1);
  if (!hasRepeatsAcrossRuns) {
    warnings.push('No condition repeats across multiple runs; cross-validation requires repeated conditions across >= 2 runs.');
    if (wantGlmDenoise && params.pcstop > 0) {
      warnings.push('Cross-validated GLMdenoise disabled because no conditions repeat across runs (use fixed pcstop <= 0 to force PCs).');
      wantGlmDenoise = false;
    }
    if (wantFracRidge && params.fracs.length > 1) {
      warnings.push('Cross-validated fractional ridge disabled because no conditions repeat across runs (supply a single scalar frac to apply fixed ridge).');
      wantFracRidge = false;
    }
  }

  report(0.04, 'Computing mean volume and polynomial projections…');
  checkAborted(signal);

  // Mean volume across all concatenated timepoints + per-run means (for LSS % BOLD scaling)
  const meanvol = new Float32Array(nVoxels);
  const runMeans = [];
  for (let r = 0; r < numRuns; r++) {
    const nt = nTimesList[r];
    const dr = dataRuns[r];
    const rMean = new Float32Array(nVoxels);
    for (let t = 0; t < nt; t++) {
      const off = t * nVoxels;
      for (let v = 0; v < nVoxels; v++) {
        const val = dr[off + v];
        meanvol[v] += val;
        rMean[v] += val;
      }
    }
    const invNt = 1 / nt;
    for (let v = 0; v < nVoxels; v++) rMean[v] *= invNt;
    runMeans.push(rMean);
  }
  const invTotalTimes = 1 / totalTimes;
  for (let v = 0; v < nVoxels; v++) meanvol[v] *= invTotalTimes;

  // Build orthonormal polynomial bases & project data once per run
  const polyBases = [];
  const polyMatrices = [];
  const datawRuns = [];
  const runDenoms = [];
  const totalDenom = new Float64Array(nVoxels);
  const nonZeroMask = new Uint8Array(nVoxels);

  for (let r = 0; r < numRuns; r++) {
    const nt = nTimesList[r];
    const poly = makePolynomialMatrix(nt, maxPolyDegs[r]);
    polyBases.push(poly);
    polyMatrices.push(makeProjectionMatrix(poly.data, nt, poly.cols));
    const dw = projectOutOrthonormal(poly.data, nt, poly.cols, dataRuns[r], nVoxels);
    datawRuns.push(dw);

    const rDen = new Float64Array(nVoxels);
    for (let t = 0; t < nt; t++) {
      const off = t * nVoxels;
      for (let v = 0; v < nVoxels; v++) {
        const val = dw[off + v];
        rDen[v] += val * val;
      }
    }
    runDenoms.push(rDen);
    for (let v = 0; v < nVoxels; v++) {
      totalDenom[v] += rDen[v];
      if (rDen[v] > 0) nonZeroMask[v] = 1;
    }
  }

  // Diagnostic run-wise FIR model (compact, fast, used for HRF vs empirical FIR curve)
  let firInfo = null;
  if (params.wantfir) {
    report(0.08, 'Fitting diagnostic run-wise FIR model…');
    checkAborted(signal);
    const firLags = Math.max(1, Math.floor(params.firdelay / params.tr));
    const firLen = firLags + 1;
    const firR2Runs = [];
    const firTcRuns = [];

    for (let r = 0; r < numRuns; r++) {
      const nt = nTimesList[r];
      const dm = designRuns[r];
      const rawFir = new Float64Array(nt * firLen);
      for (let t = 0; t < nt; t++) {
        let on = 0;
        for (let c = 0; c < nConds; c++) on += dm[t * nConds + c];
        if (on !== 0) {
          for (let lag = 0; lag < firLen; lag++) {
            if (t + lag < nt) rawFir[(t + lag) * firLen + lag] += on;
          }
        }
      }
      const projFir = applyProjectionToMatrix(polyMatrices[r], rawFir, nt, firLen);
      const olsFir = olsMatrix2(projFir, nt, firLen); // firLen x nt
      const dw = datawRuns[r];
      const betaFir = new Float32Array(nVoxels * firLen);
      for (let lag = 0; lag < firLen; lag++) {
        const oOff = lag * nt;
        for (let t = 0; t < nt; t++) {
          const w = olsFir[oOff + t];
          if (w === 0) continue;
          const dOff = t * nVoxels;
          for (let v = 0; v < nVoxels; v++) {
            if (!nonZeroMask[v]) continue;
            betaFir[v * firLen + lag] += w * dw[dOff + v];
          }
        }
      }
      // Compute FIR R^2 for run r
      const r2r = new Float32Array(nVoxels);
      const rDen = runDenoms[r];
      const numArr = new Float64Array(nVoxels);
      for (let t = 0; t < nt; t++) {
        const dOff = t * nVoxels;
        const pOff = t * firLen;
        for (let v = 0; v < nVoxels; v++) {
          if (!nonZeroMask[v]) continue;
          let pred = 0;
          const bOff = v * firLen;
          for (let lag = 0; lag < firLen; lag++) pred += projFir[pOff + lag] * betaFir[bOff + lag];
          const diff = pred - dw[dOff + v];
          numArr[v] += diff * diff;
        }
      }
      for (let v = 0; v < nVoxels; v++) {
        r2r[v] = rDen[v] === 0 ? Number.NaN : 100 * (1 - numArr[v] / rDen[v]);
      }
      // Convert to % BOLD if requested
      if (params.wantpercentbold) {
        for (let v = 0; v < nVoxels; v++) {
          const scale = meanvol[v] !== 0 ? 100 / Math.abs(meanvol[v]) : Number.NaN;
          const bOff = v * firLen;
          for (let lag = 0; lag < firLen; lag++) betaFir[bOff + lag] *= scale;
        }
      }
      firR2Runs.push(r2r);
      firTcRuns.push(betaFir);
    }

    const firR2Mean = new Float32Array(nVoxels);
    for (let v = 0; v < nVoxels; v++) {
      let s = 0;
      for (let r = 0; r < numRuns; r++) s += firR2Runs[r][v];
      firR2Mean[v] = s / numRuns;
    }
    const firThresh = percentile(firR2Mean, params.firpct);
    const firIdx = [];
    for (let v = 0; v < nVoxels; v++) {
      if (Number.isFinite(firR2Mean[v]) && firR2Mean[v] > firThresh) firIdx.push(v);
    }
    const firAvgByRun = [];
    const firGrandAvg = new Float32Array(firLen);
    for (let r = 0; r < numRuns; r++) {
      const avg = new Float32Array(firLen);
      if (firIdx.length > 0) {
        for (let lag = 0; lag < firLen; lag++) {
          const vals = firIdx.map((v) => firTcRuns[r][v * firLen + lag]).filter(Number.isFinite);
          vals.sort((a, b) => a - b);
          avg[lag] = vals.length > 0 ? percentileSorted(vals, 50) : 0;
          firGrandAvg[lag] += avg[lag] / numRuns;
        }
      }
      firAvgByRun.push(avg);
    }
    firInfo = {
      firLen,
      times: Array.from({ length: firLen }, (_, i) => i * params.tr),
      firAvgByRun: firAvgByRun.map((a) => Array.from(a)),
      firGrandAvg: Array.from(firGrandAvg),
      summaryVoxelCount: firIdx.length,
    };
  }

  // ==================== TYPE A: ON-OFF MODEL ====================
  report(0.14, 'Fitting Type A (ON-OFF assumed HRF) model…');
  checkAborted(signal);

  const onoffProjRuns = [];
  const onoffStacked = new Float64Array(totalTimes);
  let tCursor = 0;
  for (let r = 0; r < numRuns; r++) {
    const nt = nTimesList[r];
    const dm = designRuns[r];
    const sumCol = new Float32Array(nt);
    for (let t = 0; t < nt; t++) {
      let s = 0;
      for (let c = 0; c < nConds; c++) s += dm[t * nConds + c];
      sumCol[t] = s;
    }
    const conv = convolveDesignMatrix(sumCol, nt, 1, hrfToAssume);
    const proj = applyProjectionToMatrix(polyMatrices[r], conv, nt, 1);
    onoffProjRuns.push(proj);
    for (let t = 0; t < nt; t++) onoffStacked[tCursor + t] = proj[t];
    tCursor += nt;
  }

  let onoffXtx = 0;
  for (let t = 0; t < totalTimes; t++) onoffXtx += onoffStacked[t] * onoffStacked[t];
  const onoffBetaRaw = new Float32Array(nVoxels);
  if (onoffXtx > 0) {
    const invXtx = 1 / onoffXtx;
    for (let r = 0; r < numRuns; r++) {
      const nt = nTimesList[r];
      const proj = onoffProjRuns[r];
      const dw = datawRuns[r];
      for (let t = 0; t < nt; t++) {
        const w = proj[t] * invXtx;
        if (w === 0) continue;
        const off = t * nVoxels;
        for (let v = 0; v < nVoxels; v++) {
          if (!nonZeroMask[v]) continue;
          onoffBetaRaw[v] += w * dw[off + v];
        }
      }
    }
  }

  const onoffFits = [];
  for (let r = 0; r < numRuns; r++) {
    const nt = nTimesList[r];
    const proj = onoffProjRuns[r];
    const fit = new Float32Array(nt * nVoxels);
    for (let t = 0; t < nt; t++) {
      const pt = proj[t];
      const off = t * nVoxels;
      for (let v = 0; v < nVoxels; v++) fit[off + v] = pt * onoffBetaRaw[v];
    }
    onoffFits.push(fit);
  }
  const { R2: onoffR2 } = computeR2FromFits(onoffFits, datawRuns, nTimesList, nVoxels, runDenoms, totalDenom, nonZeroMask);

  const onoffBetas = new Float32Array(nVoxels);
  for (let v = 0; v < nVoxels; v++) {
    if (params.wantpercentbold) {
      onoffBetas[v] = meanvol[v] !== 0 ? (onoffBetaRaw[v] / Math.abs(meanvol[v])) * 100 : Number.NaN;
    } else {
      onoffBetas[v] = onoffBetaRaw[v];
    }
  }

  const typea = { onoffR2, meanvol, betasmd: onoffBetas };

  // Automatic brainR2 and pcR2cutoff thresholds via 2-component GMM
  const gmmResult = findTailThreshold(onoffR2);
  const brainR2 = params.brainR2 !== null ? params.brainR2 : gmmResult.threshold;
  const pcR2cutoff = params.pcR2cutoff !== null ? params.pcR2cutoff : gmmResult.threshold;

  // ==================== TYPE B: FITHRF (+ OPTIONAL LSS) ====================
  report(0.22, `Fitting Type B (single-trial ${nh}-HRF library)…`);
  checkAborted(signal);

  // Precompute projected single-trial design matrices for each HRF h
  const fitHrfR2 = new Float32Array(nVoxels * nh);
  const fitHrfR2Run = new Float32Array(nVoxels * numRuns * nh);
  const bestR2 = new Float32Array(nVoxels).fill(Number.NEGATIVE_INFINITY);
  const hrfIndex = new Int32Array(nVoxels);
  const hrfIndexRun = new Int32Array(nVoxels * numRuns);
  const bestRunR2Track = new Float32Array(nVoxels * numRuns).fill(Number.NEGATIVE_INFINITY);
  const typeBModelRaw = new Float32Array(nVoxels * totalTrials);

  // Active voxel list for fast Type B inner loop
  const activeVoxels = [];
  for (let v = 0; v < nVoxels; v++) {
    if (nonZeroMask[v]) activeVoxels.push(v);
  }
  const nActive = activeVoxels.length;

  // Pack active dataw into contiguous time x nActive Float32Array for cache-friendly matrix ops
  const activeDatawRuns = datawRuns.map((dw, r) => {
    const nt = nTimesList[r];
    const packed = new Float32Array(nt * nActive);
    for (let t = 0; t < nt; t++) {
      const srcOff = t * nVoxels;
      const dstOff = t * nActive;
      for (let a = 0; a < nActive; a++) packed[dstOff + a] = dw[srcOff + activeVoxels[a]];
    }
    return packed;
  });
  const activeRunDenoms = runDenoms.map((rd) => {
    const arr = new Float64Array(nActive);
    for (let a = 0; a < nActive; a++) arr[a] = rd[activeVoxels[a]];
    return arr;
  });
  const activeTotalDenom = new Float64Array(nActive);
  for (let a = 0; a < nActive; a++) activeTotalDenom[a] = totalDenom[activeVoxels[a]];

  // Pre-convolve raw single-trial design per HRF & run (reused across Type B, C, D!)
  const rawConvSingleByHrf = new Array(nh);

  for (let h = 0; h < nh; h++) {
    checkAborted(signal);
    report(0.22 + (0.28 * h) / nh, `Type B: evaluating HRF ${h + 1}/${nh}…`);

    const hrf = hrfLibrary[h];
    const rawRuns = [];
    const projRuns = [];
    for (let r = 0; r < numRuns; r++) {
      const nt = nTimesList[r];
      const raw = convolveDesignMatrix(designSingle[r], nt, totalTrials, hrf);
      rawRuns.push(raw);
      const proj = applyProjectionToMatrix(polyMatrices[r], raw, nt, totalTrials);
      projRuns.push(proj);
    }

    // Note: designSingle is strictly block-diagonal by run (run r only contains trials validcolumns[r]).
    // Therefore ols(X) = block_diag(ols(X_0), ..., ols(X_{R-1})) and ||Y_r - X_r beta_r||^2 = ||Y_r||^2 - ||Q_r^T Y_r||^2
    // where X_r = Q_r R_r (orthonormal Q_r). This is mathematically identical to full-matrix OLS + prediction!
    const totalNumer = new Float64Array(nActive);
    const runR2H = Array.from({ length: numRuns }, () => new Float32Array(nActive));
    const betasByRunH = new Array(numRuns);

    for (let r = 0; r < numRuns; r++) {
      const nt = nTimesList[r];
      const proj = projRuns[r];
      const dw = activeDatawRuns[r];
      const rDen = activeRunDenoms[r];
      const rCols = validcolumns[r];
      const nRCols = rCols.length;

      // Extract run-local projected design Xr (nt x nRCols)
      const Xr = new Float64Array(nt * nRCols);
      for (let t = 0; t < nt; t++) {
        const pOff = t * totalTrials;
        const xOff = t * nRCols;
        for (let ci = 0; ci < nRCols; ci++) Xr[xOff + ci] = proj[pOff + rCols[ci]];
      }

      // Thin orthonormal basis Qr of Xr for exact residual norm: ||Yr - Xr br||^2 = ||Yr||^2 - ||Qr^T Yr||^2
      const Qr = orthonormalizeColumns(Xr, nt, nRCols);
      const fitEnergy = computeQrFitEnergy(Qr.data, Qr.cols, nt, dw, nActive);

      const rOut = runR2H[r];
      for (let a = 0; a < nActive; a++) {
        const runNum = Math.max(0, rDen[a] - fitEnergy[a]);
        totalNumer[a] += runNum;
        rOut[a] = rDen[a] === 0 ? Number.NaN : 100 * (1 - runNum / rDen[a]);
      }

      // Keep Xr OLS matrix only (tiny: nRCols x nt); we compute betas ONLY for voxels where HRF h wins!
      betasByRunH[r] = olsMatrix2(Xr, nt, nRCols);
    }

    // Update FitHRFR2, FitHRFR2run, best HRFindex (and store per-HRF run OLS matrices for winning-voxel pass)
    for (let a = 0; a < nActive; a++) {
      const v = activeVoxels[a];
      const r2Val = activeTotalDenom[a] === 0 ? Number.NaN : 100 * (1 - totalNumer[a] / activeTotalDenom[a]);
      fitHrfR2[v * nh + h] = r2Val;

      for (let r = 0; r < numRuns; r++) {
        const rr2 = runR2H[r][a];
        fitHrfR2Run[(v * numRuns + r) * nh + h] = rr2;
        if (rr2 > bestRunR2Track[v * numRuns + r]) {
          bestRunR2Track[v * numRuns + r] = rr2;
          hrfIndexRun[v * numRuns + r] = h;
        }
      }

      if (r2Val > bestR2[v]) {
        bestR2[v] = r2Val;
        hrfIndex[v] = h;
      }
    }
    rawConvSingleByHrf[h] = { rawRuns, olsByRun: betasByRunH };
    // Inactive voxels get NaN R2 (matching Python argmax -> 0 when all NaN)
    for (let v = 0; v < nVoxels; v++) {
      if (!nonZeroMask[v]) {
        fitHrfR2[v * nh + h] = Number.NaN;
        for (let r = 0; r < numRuns; r++) fitHrfR2Run[(v * numRuns + r) * nh + h] = Number.NaN;
      }
    }
  }

  // Compute Type B betas ONLY for each voxel's winning HRF (20x faster than computing all 20 HRFs!)
  if (!params.wantlss) {
    for (let h = 0; h < nh; h++) {
      const hAct = [];
      for (let a = 0; a < nActive; a++) {
        if (hrfIndex[activeVoxels[a]] === h) hAct.push(a);
      }
      if (hAct.length === 0) continue;
      const { olsByRun } = rawConvSingleByHrf[h];
      for (let r = 0; r < numRuns; r++) {
        const nt = nTimesList[r];
        const dw = activeDatawRuns[r];
        const olsR = olsByRun[r];
        const rCols = validcolumns[r];
        const nRCols = rCols.length;
        const nvH = hAct.length;
        const packed = new Float32Array(nt * nvH);
        for (let t = 0; t < nt; t++) {
          const sOff = t * nActive;
          const pOff = t * nvH;
          for (let i = 0; i < nvH; i++) packed[pOff + i] = dw[sOff + hAct[i]];
        }
        const bRow = new Float64Array(nvH);
        for (let ci = 0; ci < nRCols; ci++) {
          const k = rCols[ci];
          const oOff = ci * nt;
          bRow.fill(0);
          for (let t = 0; t < nt; t++) {
            const w = olsR[oOff + t];
            if (w === 0) continue;
            const pOff = t * nvH;
            for (let i = 0; i < nvH; i++) bRow[i] += w * packed[pOff + i];
          }
          for (let i = 0; i < nvH; i++) {
            typeBModelRaw[activeVoxels[hAct[i]] * totalTrials + k] = bRow[i];
          }
        }
      }
    }
  }

  // Finalize Type B R2 and R2run (using each voxel's winning HRFindex)
  const typeBR2 = new Float32Array(nVoxels);
  const typeBR2Run = new Float32Array(nVoxels * numRuns);
  for (let v = 0; v < nVoxels; v++) {
    if (!nonZeroMask[v]) {
      typeBR2[v] = Number.NaN;
      hrfIndex[v] = 0;
      for (let r = 0; r < numRuns; r++) {
        typeBR2Run[v * numRuns + r] = Number.NaN;
        hrfIndexRun[v * numRuns + r] = 0;
      }
    } else {
      typeBR2[v] = bestR2[v];
      const h = hrfIndex[v];
      for (let r = 0; r < numRuns; r++) {
        typeBR2Run[v * numRuns + r] = fitHrfR2Run[(v * numRuns + r) * nh + h];
      }
    }
  }

  // Optional Type B LSS refit (matches glmsingle.py: per-run glm_estimatemodel scales each run by its own mean)
  const typeBBetas = new Float32Array(nVoxels * totalTrials);
  if (params.wantlss) {
    report(0.50, 'Refitting Type B with Least-Squares-Separate (LSS)…');
    checkAborted(signal);
    for (let h = 0; h < nh; h++) {
      const hVoxels = [];
      for (let a = 0; a < nActive; a++) {
        const v = activeVoxels[a];
        if (hrfIndex[v] === h) hVoxels.push(v);
      }
      if (hVoxels.length === 0) continue;
      const hrf = hrfLibrary[h];
      let cnt = 0;
      for (let r = 0; r < numRuns; r++) {
        const nt = nTimesList[r];
        const ds = designSingle[r];
        const dw = datawRuns[r];
        const rMean = runMeans[r];
        const runTrials = numTrialRun[r];
        for (let c = 0; c < runTrials; c++) {
          const targetCol = cnt + c;
          const dm2 = new Float32Array(nt * 2);
          for (let t = 0; t < nt; t++) {
            const tOff = t * totalTrials;
            dm2[t * 2] = ds[tOff + targetCol];
            let other = 0;
            for (let k = 0; k < totalTrials; k++) {
              if (k !== targetCol) other += ds[tOff + k];
            }
            dm2[t * 2 + 1] = other;
          }
          const conv = convolveDesignMatrix(dm2, nt, 2, hrf);
          const proj = applyProjectionToMatrix(polyMatrices[r], conv, nt, 2);
          const ols = olsMatrix2(proj, nt, 2); // 2 x nt; row 0 is target trial
          for (const v of hVoxels) {
            let beta = 0;
            for (let t = 0; t < nt; t++) beta += ols[t] * dw[t * nVoxels + v];
            const scale = params.wantpercentbold ? (rMean[v] !== 0 ? 100 / Math.abs(rMean[v]) : Number.NaN) : 1;
            typeBBetas[v * totalTrials + targetCol] = beta * scale;
          }
        }
        cnt += runTrials;
      }
    }
  } else {
    for (let v = 0; v < nVoxels; v++) {
      const scale = params.wantpercentbold ? (meanvol[v] !== 0 ? 100 / Math.abs(meanvol[v]) : Number.NaN) : 1;
      const off = v * totalTrials;
      for (let k = 0; k < totalTrials; k++) typeBBetas[off + k] = typeBModelRaw[off + k] * scale;
    }
  }

  const typeb = {
    HRFindex: hrfIndex,
    HRFindexrun: hrfIndexRun,
    R2: typeBR2,
    R2run: typeBR2Run,
    betasmd: typeBBetas,
    meanvol,
  };

  // ==================== GLMDENOISE NOISE POOL & PC REGRESSORS ====================
  let noisepool = null;
  let pcregressors = [];
  let pcnum = 0;
  let effectiveNPcs = params.n_pcs;
  let xvaltrend = null;
  let glmbadness = null;
  let pcvoxels = null;

  if (wantGlmDenoise) {
    report(0.54, 'Identifying GLMdenoise noise pool and nuisance PCs…');
    checkAborted(signal);

    const brightThresh = percentile(meanvol, params.brainthresh[0]) * params.brainthresh[1];
    noisepool = new Uint8Array(nVoxels);
    const poolIdx = [];
    for (let v = 0; v < nVoxels; v++) {
      if (meanvol[v] > brightThresh && onoffR2[v] < brainR2) {
        noisepool[v] = 1;
        poolIdx.push(v);
      }
    }

    const nPool = poolIdx.length;
    if (nPool < 2) {
      warnings.push(
        `GLMdenoise noise pool has only ${nPool} voxel(s)/ROI(s) (minimum 2 required); skipping GLMdenoise.`,
      );
      wantGlmDenoise = false;
      pcnum = 0;
      effectiveNPcs = 0;
    } else {
      const minRunNt = Math.min(...nTimesList);
      const maxRankSafePcs = Math.max(1, Math.min(Math.floor(nPool / 2), minRunNt - 1));
      effectiveNPcs = Math.min(params.n_pcs, maxRankSafePcs);
      if (effectiveNPcs < params.n_pcs) {
        warnings.push(
          `GLMdenoise noise pool contains only ${nPool} voxel(s)/ROI(s); capped max PCs from ${params.n_pcs} to ${effectiveNPcs} so nuisance PCs cannot span and wipe out the pool.`,
        );
      } else if (nPool < 20) {
        warnings.push(
          `GLMdenoise noise pool is small (${nPool} voxels/ROIs); consider disabling GLMdenoise for small ROI tables.`,
        );
      }

      for (let r = 0; r < numRuns; r++) {
        checkAborted(signal);
        const nt = nTimesList[r];
        const dw = datawRuns[r];

        const G = computeNoisePoolGram(dw, nVoxels, nt, poolIdx);

        const { vectors } = symmetricEigen(G, nt);
        const nKeep = Math.min(effectiveNPcs + 1, nt);
        // Normalize each kept column by sample std (ddof=1), matching glmsingle.py line 1344
        const pcs = new Float32Array(nt * nKeep);
        for (let c = 0; c < nKeep; c++) {
          let sum = 0;
          for (let t = 0; t < nt; t++) sum += vectors[t * nt + c];
          const mean = sum / nt;
          let ss = 0;
          for (let t = 0; t < nt; t++) {
            const d = vectors[t * nt + c] - mean;
            ss += d * d;
          }
          const sd = nt > 1 ? Math.sqrt(ss / (nt - 1)) : 1;
          const invSd = sd > 0 ? 1 / sd : 0;
          for (let t = 0; t < nt; t++) pcs[t * nKeep + c] = vectors[t * nt + c] * invSd;
        }
        pcregressors.push({ data: pcs, rows: nt, cols: nKeep });
      }
    }
  }

  // Group voxels by winning HRF index (used for Type C CV, Type C final, Type D)
  const voxelsByHrf = Array.from({ length: nh }, () => []);
  for (let v = 0; v < nVoxels; v++) {
    voxelsByHrf[hrfIndex[v]].push(v);
  }

  // Helper: build combined projection basis [poly, pc_1..nPc] per run
  function buildCombinedProjectionForPcs(nPc) {
    const bases = [];
    const projMats = [];
    for (let r = 0; r < numRuns; r++) {
      const nt = nTimesList[r];
      const poly = polyBases[r];
      if (nPc <= 0 || !pcregressors[r]) {
        bases.push(poly);
        projMats.push(polyMatrices[r]);
      } else {
        const usePc = Math.min(nPc, pcregressors[r].cols);
        const totalCols = poly.cols + usePc;
        const comb = new Float64Array(nt * totalCols);
        for (let t = 0; t < nt; t++) {
          for (let c = 0; c < poly.cols; c++) comb[t * totalCols + c] = poly.data[t * poly.cols + c];
          for (let c = 0; c < usePc; c++) comb[t * totalCols + poly.cols + c] = pcregressors[r].data[t * pcregressors[r].cols + c];
        }
        const ortho = orthonormalizeColumns(comb, nt, totalCols);
        bases.push(ortho);
        // Projection matrix I - Q Q^T
        const P = new Float64Array(nt * nt);
        for (let i = 0; i < nt; i++) {
          for (let j = 0; j < nt; j++) {
            let s = 0;
            for (let k = 0; k < ortho.cols; k++) s += ortho.data[i * ortho.cols + k] * ortho.data[j * ortho.cols + k];
            P[i * nt + j] = (i === j ? 1 : 0) - s;
          }
        }
        projMats.push(P);
      }
    }
    return { bases, projMats };
  }

  // ==================== TYPE C CROSS-VALIDATION ====================
  if (wantGlmDenoise) {
    if (params.pcstop <= 0) {
      pcnum = Math.min(effectiveNPcs, Math.round(-params.pcstop));
    } else {
      report(0.60, `Cross-validating 0..${effectiveNPcs} GLMdenoise PCs…`);
      checkAborted(signal);

      const nLevels = effectiveNPcs + 1;
      glmbadness = new Float32Array(nVoxels * nLevels);

      // Precompute combined projections & projected data for each n_pc = 0..n_pcs
      const combByPc = new Array(nLevels);
      const data2ByPc = new Array(nLevels);
      for (let nPc = 0; nPc < nLevels; nPc++) {
        checkAborted(signal);
        const comb = buildCombinedProjectionForPcs(nPc);
        combByPc[nPc] = comb;
        if (nPc === 0) {
          data2ByPc[0] = datawRuns;
        } else {
          data2ByPc[nPc] = dataRuns.map((dr, r) =>
            projectOutOrthonormal(comb.bases[r].data, nTimesList[r], comb.bases[r].cols, dr, nVoxels),
          );
        }
      }

      for (let h = 0; h < nh; h++) {
        checkAborted(signal);
        const hVoxels = voxelsByHrf[h];
        const nv = hVoxels.length;
        if (nv === 0) continue;
        report(0.60 + (0.14 * h) / nh, `GLMdenoise CV: HRF ${h + 1}/${nh}…`);

        const results0 = new Array(nLevels);
        const { rawRuns } = rawConvSingleByHrf[h];

        // Pre-pack per-run data2 once per nPc (block-diagonal per-run OLS!)
        for (let nPc = 0; nPc < nLevels; nPc++) {
          const { projMats } = combByPc[nPc];
          const d2Runs = data2ByPc[nPc];
          const betas = new Float32Array(nv * totalTrials);

          for (let r = 0; r < numRuns; r++) {
            const nt = nTimesList[r];
            const rCols = validcolumns[r];
            const nRCols = rCols.length;
            const rawR = rawRuns[r];

            // Extract run-local raw design (nt x nRCols) and project with combinedmatrix[r]
            const rawLocal = new Float64Array(nt * nRCols);
            for (let t = 0; t < nt; t++) {
              const sOff = t * totalTrials;
              const dOff = t * nRCols;
              for (let ci = 0; ci < nRCols; ci++) rawLocal[dOff + ci] = rawR[sOff + rCols[ci]];
            }
            const projLocal = applyProjectionToMatrix(projMats[r], rawLocal, nt, nRCols);
            const olsR = olsMatrix2(projLocal, nt, nRCols); // nRCols x nt

            const d2 = d2Runs[r];
            const packed = new Float32Array(nt * nv);
            for (let t = 0; t < nt; t++) {
              const sOff = t * nVoxels;
              const pOff = t * nv;
              for (let i = 0; i < nv; i++) packed[pOff + i] = d2[sOff + hVoxels[i]];
            }

            computeRunOlsBetas(olsR, rCols, nt, packed, nv, totalTrials, betas);
          }
          results0[nPc] = betas;
        }

        const badH = calcBadness(xvalscheme, validcolumns, stimix, results0, sessionindicator, nv, totalTrials);
        for (let i = 0; i < nv; i++) {
          const v = hVoxels[i];
          glmbadness.set(badH.subarray(i * nLevels, (i + 1) * nLevels), v * nLevels);
        }
      }

      // Select pcvoxels: onoffR2 > pcR2cutoff (fallback to top 100 by onoffR2 if empty)
      let pcIdx = [];
      for (let v = 0; v < nVoxels; v++) {
        if (Number.isFinite(onoffR2[v]) && onoffR2[v] > pcR2cutoff) pcIdx.push(v);
      }
      if (pcIdx.length === 0) {
        const order = Array.from({ length: nVoxels }, (_, i) => i)
          .filter((i) => Number.isFinite(onoffR2[i]))
          .sort((a, b) => onoffR2[b] - onoffR2[a]);
        pcIdx = order.slice(0, Math.min(100, order.length));
      }
      pcvoxels = new Uint8Array(nVoxels);
      for (const v of pcIdx) pcvoxels[v] = 1;

      xvaltrend = new Float64Array(nLevels);
      for (let lvl = 0; lvl < nLevels; lvl++) {
        const vals = pcIdx.map((v) => glmbadness[v * nLevels + lvl]).filter(Number.isFinite);
        vals.sort((a, b) => a - b);
        xvaltrend[lvl] = vals.length > 0 ? -percentileSorted(vals, 50) : Number.NaN;
      }
      pcnum = selectNoiseRegressors(xvaltrend, params.pcstop);
    }
  }

  // Build final combined projection for pcnum PCs (shared by Type C and Type D)
  const finalComb = buildCombinedProjectionForPcs(pcnum);
  const finalData2Runs =
    pcnum === 0
      ? datawRuns
      : dataRuns.map((dr, r) =>
          projectOutOrthonormal(finalComb.bases[r].data, nTimesList[r], finalComb.bases[r].cols, dr, nVoxels),
        );

  // Helper to compute R2 and R2run for a group of voxels sharing HRF h, given voxel-major raw betas
  function computeGroupR2(hVoxels, rawBetas, rawRuns) {
    const nv = hVoxels.length;
    const grpR2 = new Float32Array(nv);
    const grpR2Run = new Float32Array(nv * numRuns);
    const totalNumer = new Float64Array(nv);

    for (let r = 0; r < numRuns; r++) {
      const nt = nTimesList[r];
      const dw = datawRuns[r];
      const rDen = runDenoms[r];
      // Predict raw modelfit = rawRuns[r] @ betas^T, then project out polynomials with polyMatrices[r]
      // Since poly projection is linear: polyMatrices[r] @ (rawRuns[r] @ betas^T) = (polyMatrices[r] @ rawRuns[r]) @ betas^T!
      const polyRaw = applyProjectionToMatrix(polyMatrices[r], rawRuns[r], nt, totalTrials);
      const runNumer = computeRunResidualSq(
        polyRaw,
        totalTrials,
        validcolumns[r],
        rawBetas,
        dw,
        nVoxels,
        hVoxels,
        nonZeroMask,
        nt,
      );
      for (let i = 0; i < nv; i++) {
        const v = hVoxels[i];
        totalNumer[i] += runNumer[i];
        grpR2Run[i * numRuns + r] = rDen[v] === 0 ? Number.NaN : 100 * (1 - runNumer[i] / rDen[v]);
      }
    }
    for (let i = 0; i < nv; i++) {
      const v = hVoxels[i];
      grpR2[i] = totalDenom[v] === 0 ? Number.NaN : 100 * (1 - totalNumer[i] / totalDenom[v]);
    }
    return { grpR2, grpR2Run };
  }

  // ==================== TYPE C: FITHRF + GLMDENOISE ====================
  let typec = null;
  if (wantGlmDenoise) {
    report(0.76, `Fitting Type C (HRF + ${pcnum} GLMdenoise PCs)…`);
    checkAborted(signal);

    const modelC = new Float32Array(nVoxels * totalTrials);
    const R2C = new Float32Array(nVoxels);
    const R2runC = new Float32Array(nVoxels * numRuns);

    for (let h = 0; h < nh; h++) {
      checkAborted(signal);
      const hVoxels = voxelsByHrf[h];
      const nv = hVoxels.length;
      if (nv === 0) continue;

      const { rawRuns } = rawConvSingleByHrf[h];
      const stacked = new Float64Array(totalTimes * totalTrials);
      let off = 0;
      for (let r = 0; r < numRuns; r++) {
        const nt = nTimesList[r];
        const proj = applyProjectionToMatrix(finalComb.projMats[r], rawRuns[r], nt, totalTrials);
        stacked.set(proj, off * totalTrials);
        off += nt;
      }

      // Pack finalData2Runs for hVoxels (totalTimes x nv)
      const Y = new Float32Array(totalTimes * nv);
      let tOff = 0;
      for (let r = 0; r < numRuns; r++) {
        const nt = nTimesList[r];
        const d2 = finalData2Runs[r];
        for (let t = 0; t < nt; t++) {
          const sOff = t * nVoxels;
          const yOff = (tOff + t) * nv;
          for (let i = 0; i < nv; i++) Y[yOff + i] = d2[sOff + hVoxels[i]];
        }
        tOff += nt;
      }

      // Matches glmsingle.py Type C: calls fracridge with frac = 1
      const [betasH] = fracridgeMulti(stacked, totalTimes, totalTrials, Y, nv, [1.0]);
      const { grpR2, grpR2Run } = computeGroupR2(hVoxels, betasH, rawRuns);

      for (let i = 0; i < nv; i++) {
        const v = hVoxels[i];
        const scale = params.wantpercentbold ? (meanvol[v] !== 0 ? 100 / Math.abs(meanvol[v]) : Number.NaN) : 1;
        const srcOff = i * totalTrials;
        const dstOff = v * totalTrials;
        for (let k = 0; k < totalTrials; k++) modelC[dstOff + k] = betasH[srcOff + k] * scale;
        R2C[v] = grpR2[i];
        for (let r = 0; r < numRuns; r++) R2runC[v * numRuns + r] = grpR2Run[i * numRuns + r];
      }
    }

    typec = {
      HRFindex: hrfIndex,
      HRFindexrun: hrfIndexRun,
      glmbadness,
      pcvoxels,
      pcnum,
      xvaltrend: xvaltrend ? Array.from(xvaltrend) : null,
      noisepool,
      betasmd: modelC,
      R2: R2C,
      R2run: R2runC,
      meanvol,
    };
  }

  // ==================== TYPE D: FITHRF + GLMDENOISE + FRACRIDGE ====================
  let typed = null;
  if (wantFracRidge) {
    report(0.84, 'Fitting Type D (fractional ridge regression + CV)…');
    checkAborted(signal);

    // Setup fracsToUse & autoscale exactly as in glmsingle.py lines 1495-1532
    let fracsToUse;
    let fracToSelectIdx = null;
    let autoscaleToUse;
    if (params.fracs.length === 1) {
      if (params.fracs[0] === 1) {
        fracsToUse = [1];
        fracToSelectIdx = 0;
        autoscaleToUse = false;
      } else {
        fracsToUse = [1, params.fracs[0]];
        fracToSelectIdx = 1;
        autoscaleToUse = params.wantautoscale;
      }
    } else {
      fracToSelectIdx = null;
      autoscaleToUse = params.wantautoscale;
      fracsToUse = params.fracs[0] === 1 ? [...params.fracs] : [1, ...params.fracs];
    }

    const modelD = new Float32Array(nVoxels * totalTrials);
    const R2D = new Float32Array(nVoxels);
    const R2runD = new Float32Array(nVoxels * numRuns);
    const FRACvalue = new Float32Array(nVoxels);
    const scaleoffset = autoscaleToUse ? new Float32Array(nVoxels * 2) : null;
    const rrbadness = fracToSelectIdx === null ? new Float32Array(nVoxels * params.fracs.length) : null;

    for (let h = 0; h < nh; h++) {
      checkAborted(signal);
      const hVoxels = voxelsByHrf[h];
      const nv = hVoxels.length;
      if (nv === 0) continue;
      report(0.84 + (0.14 * h) / nh, `Type D FracRidge: HRF ${h + 1}/${nh}…`);

      const { rawRuns } = rawConvSingleByHrf[h];
      const stacked = new Float64Array(totalTimes * totalTrials);
      let off = 0;
      for (let r = 0; r < numRuns; r++) {
        const nt = nTimesList[r];
        const proj = applyProjectionToMatrix(finalComb.projMats[r], rawRuns[r], nt, totalTrials);
        stacked.set(proj, off * totalTrials);
        off += nt;
      }

      // Pack finalData2Runs for hVoxels (totalTimes x nv)
      const Y = new Float32Array(totalTimes * nv);
      let tOff = 0;
      for (let r = 0; r < numRuns; r++) {
        const nt = nTimesList[r];
        const d2 = finalData2Runs[r];
        for (let t = 0; t < nt; t++) {
          const sOff = t * nVoxels;
          const yOff = (tOff + t) * nv;
          for (let i = 0; i < nv; i++) Y[yOff + i] = d2[sOff + hVoxels[i]];
        }
        tOff += nt;
      }

      // Vectorized SVD + multi-fraction ridge: computes ALL fracsToUse in ONE SVD pass!
      const betasByFrac = fracridgeMulti(stacked, totalTimes, totalTrials, Y, nv, fracsToUse);

      // Select best fraction per voxel via cross-validation
      const fracIdxH = new Int32Array(nv);
      if (fracToSelectIdx === null) {
        const nF = fracsToUse.length;
        const rrBadH = calcBadness(xvalscheme, validcolumns, stimix, betasByFrac, sessionindicator, nv, totalTrials);
        const startCol = params.fracs[0] !== 1 ? 1 : 0;
        const nUserF = params.fracs.length;
        for (let i = 0; i < nv; i++) {
          const v = hVoxels[i];
          let bestF = startCol;
          let bestVal = Number.POSITIVE_INFINITY;
          for (let f = startCol; f < nF; f++) {
            const val = rrBadH[i * nF + f];
            rrbadness[v * nUserF + (f - startCol)] = val;
            if (val < bestVal) {
              bestVal = val;
              bestF = f;
            }
          }
          fracIdxH[i] = bestF;
        }
      } else {
        fracIdxH.fill(fracToSelectIdx);
      }

      // Gather selected (unscaled) betas for R^2 computation (matching Python: R2 is computed on unscaled betas!)
      const selectedRaw = new Float32Array(nv * totalTrials);
      const finalBetasH = new Float32Array(nv * totalTrials);
      const baseBetas = betasByFrac[0];

      for (let i = 0; i < nv; i++) {
        const v = hVoxels[i];
        const fIdx = fracIdxH[i];
        FRACvalue[v] = fracsToUse[fIdx];
        const src = betasByFrac[fIdx];
        const bOff = i * totalTrials;
        for (let k = 0; k < totalTrials; k++) selectedRaw[bOff + k] = src[bOff + k];

        if (autoscaleToUse) {
          // 2-parameter OLS: X = [nan_to_num(beta_rr), 1], h = olsmatrix(X) @ beta_ols
          const Xsc = new Float64Array(totalTrials * 2);
          for (let k = 0; k < totalTrials; k++) {
            const val = src[bOff + k];
            Xsc[k * 2] = Number.isFinite(val) ? val : 0;
            Xsc[k * 2 + 1] = 1;
          }
          const Fsc = olsMatrix(Xsc, totalTrials, 2); // 2 x totalTrials
          let h0 = 0;
          let h1 = 0;
          for (let k = 0; k < totalTrials; k++) {
            const yk = baseBetas[bOff + k];
            h0 += Fsc[k] * yk;
            h1 += Fsc[totalTrials + k] * yk;
          }
          if (!(h0 >= 0) || !Number.isFinite(h0) || !Number.isFinite(h1)) {
            h0 = 1;
            h1 = 0;
          }
          scaleoffset[v * 2] = h0;
          scaleoffset[v * 2 + 1] = h1;
          for (let k = 0; k < totalTrials; k++) {
            finalBetasH[bOff + k] = Xsc[k * 2] * h0 + h1;
          }
        } else {
          for (let k = 0; k < totalTrials; k++) finalBetasH[bOff + k] = src[bOff + k];
        }
      }

      const { grpR2, grpR2Run } = computeGroupR2(hVoxels, selectedRaw, rawRuns);
      for (let i = 0; i < nv; i++) {
        const v = hVoxels[i];
        const scale = params.wantpercentbold ? (meanvol[v] !== 0 ? 100 / Math.abs(meanvol[v]) : Number.NaN) : 1;
        const srcOff = i * totalTrials;
        const dstOff = v * totalTrials;
        for (let k = 0; k < totalTrials; k++) modelD[dstOff + k] = finalBetasH[srcOff + k] * scale;
        R2D[v] = grpR2[i];
        for (let r = 0; r < numRuns; r++) R2runD[v * numRuns + r] = grpR2Run[i * numRuns + r];
      }
    }

    typed = {
      HRFindex: hrfIndex,
      HRFindexrun: hrfIndexRun,
      glmbadness,
      pcvoxels,
      pcnum,
      xvaltrend: xvaltrend ? Array.from(xvaltrend) : null,
      noisepool,
      betasmd: modelD,
      R2: R2D,
      R2run: R2runD,
      rrbadness,
      FRACvalue,
      scaleoffset,
      meanvol,
    };
  }

  // Pick final primary model (D > C > B > A)
  const finalStage = typed ? 'typed' : typec ? 'typec' : 'typeb';
  const dmetricB = calcDMetric(typeb.betasmd, stimorder, nVoxels, totalTrials, nConds);
  const dmetricC = typec ? calcDMetric(typec.betasmd, stimorder, nVoxels, totalTrials, nConds) : null;
  const dmetricD = typed ? calcDMetric(typed.betasmd, stimorder, nVoxels, totalTrials, nConds) : null;

  report(1.0, 'GLMsingle estimation complete.');

  return {
    typea,
    typeb,
    typec,
    typed,
    finalStage,
    dmetric: { typeb: dmetricB, typec: dmetricC, typed: dmetricD },
    fir: firInfo,
    hrfToAssume: Array.from(hrfToAssume),
    hrfLibrary: hrfLibrary.map((h) => Array.from(h)),
    diagnostics: {
      numRuns,
      nTimesList,
      nVoxels,
      nConds,
      conditions: conditions ?? Array.from({ length: nConds }, (_, i) => `cond_${i + 1}`),
      numTrialRun,
      totalTrials,
      stimorder,
      trialOnsets,
      condCounts,
      condInRuns,
      endBuffers,
      maxPolyDegs,
      brainR2,
      pcR2cutoff,
      gmmMeans: gmmResult.means,
      gmmSds: gmmResult.sds,
      noisePoolCount: noisepool ? noisepool.reduce((a, b) => a + b, 0) : 0,
      pcVoxelsCount: pcvoxels ? pcvoxels.reduce((a, b) => a + b, 0) : 0,
      pcnum,
      n_pcs: params.n_pcs,
      effectiveNPcs: wantGlmDenoise ? effectiveNPcs : 0,
      pcstop: params.pcstop,
      xvaltrend: xvaltrend ? Array.from(xvaltrend) : null,
      fracs: params.fracs,
      tr: params.tr,
      stimdur: params.stimdur,
      wantlibrary: params.wantlibrary,
      wantglmdenoise: wantGlmDenoise,
      wantfracridge: wantFracRidge,
      wantlss: params.wantlss,
      wantpercentbold: params.wantpercentbold,
      wantautoscale: params.wantautoscale,
      warnings,
    },
  };
}
