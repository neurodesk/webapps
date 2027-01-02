// End-to-end 4D NIfTI and ROI time-series GLMsingle pipelines.
// Pure JS (DOM-independent): runs in both the browser Web Worker and Node tests.

import {
  createNiftiFromData,
  decodeNiftiBuffer,
  extractNiftiHeader,
  readNiftiFrames,
  readNiftiImageData,
  sameNiftiGrid,
} from '@neurodesk/webapp-components/file-io';
import {
  buildMultiRunDesign,
  parseEventsOrDesignText,
  parseRoiBoldText,
  resolveParams,
  runGlmSingle,
  summarizeValues,
} from './glmsingle-core.js';
import { APP } from './config.js';

export const MAX_TOTAL_SAMPLES = 40_000_000;

export function baseStem(name) {
  return String(name || 'bold')
    .replace(/\.(nii\.gz|nii|tsv|csv|txt)$/i, '')
    .replace(/_run-\d+/i, '')
    .replace(/_bold$/i, '');
}

export function niftiTrSeconds(header) {
  const raw = Number(header?.pixDims?.[4]);
  if (!(raw > 0) || !Number.isFinite(raw)) return null;
  const tCode = (header?.xyztUnits ?? 0) & 0x38;
  if (tCode === 16) return raw * 1e-3;
  if (tCode === 24) return raw * 1e-6;
  return raw;
}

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

export function escapeTsvCell(val) {
  const clean = String(val ?? '').replace(/[\t\r\n]+/g, ' ').trim();
  if (/^[\s"]*[=+\-@]/.test(clean)) return `'${clean}`;
  return clean;
}

function fmtFloat(v, digits = 6) {
  return Number.isFinite(v) ? Number(v).toFixed(digits) : 'NaN';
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
  view.setUint8(123, spatialUnits);
  view.setFloat32(92, 0, le);
  view.setFloat32(132, 0, le);
  view.setFloat32(136, 0, le);
  return buf;
}

function make4dNifti(data, sourceHeader, dims4) {
  const buf = createNiftiFromData(data, sourceHeader, {
    dims: dims4,
    range: 'auto',
    clampCalMax: false,
  });
  const view = new DataView(buf);
  const le = view.getInt32(0, true) === 348;
  const spatialUnits = (view.getUint8(123) & 0x07) || 2;
  view.setUint8(123, spatialUnits);
  view.setFloat32(92, 1, le); // 4th dim = trial index
  view.setFloat32(132, 0, le);
  view.setFloat32(136, 0, le);
  return buf;
}

/**
 * Extract BIDS subject, session, task, and numeric run identifiers from a filename.
 */
export function extractBidsRunMeta(filename) {
  const name = String(filename || '');
  const subM = name.match(/(?:^|[_\-.])sub-([a-z0-9]+)(?:[_\-.]|$)/i);
  const sesM = name.match(/(?:^|[_\-.])ses-([a-z0-9]+)(?:[_\-.]|$)/i);
  const taskM = name.match(/(?:^|[_\-.])task-([a-z0-9]+)(?:[_\-.]|$)/i);
  const runM = name.match(/(?:^|[_\-.])run[-_]?(\d+)(?:[_\-.]|$)/i);
  return {
    sub: subM ? subM[1].toLowerCase() : null,
    ses: sesM ? sesM[1].toLowerCase() : null,
    task: taskM ? taskM[1].toLowerCase() : null,
    run: runM ? Number(runM[1]) : null,
  };
}

export function extractRunKey(filename) {
  return extractBidsRunMeta(filename).run;
}

export function sortRunEntries(entries) {
  return [...entries].sort((a, b) => {
    const ma = extractBidsRunMeta(a.name);
    const mb = extractBidsRunMeta(b.name);
    if (ma.sub !== null && mb.sub !== null && ma.sub !== mb.sub) {
      return ma.sub.localeCompare(mb.sub, undefined, { numeric: true });
    }
    if (ma.ses !== null && mb.ses !== null && ma.ses !== mb.ses) {
      return ma.ses.localeCompare(mb.ses, undefined, { numeric: true });
    }
    if (ma.task !== null && mb.task !== null && ma.task !== mb.task) {
      return ma.task.localeCompare(mb.task, undefined, { numeric: true });
    }
    if (ma.run !== null && mb.run !== null && ma.run !== mb.run) {
      return ma.run - mb.run;
    }
    return String(a.name).localeCompare(String(b.name), undefined, { numeric: true });
  });
}

/**
 * Verify that paired BOLD/ROI runs and event/design files agree on BIDS sub/ses/task/run labels
 * whenever both sides carry a label.
 */
export function validateRunPairing(dataEntries, eventEntries) {
  if (dataEntries.length !== eventEntries.length) {
    throw new Error(
      `Expected ${dataEntries.length} event/design file(s) matching the ${dataEntries.length} BOLD/ROI run(s) (got ${eventEntries.length}).`,
    );
  }
  for (let i = 0; i < dataEntries.length; i++) {
    const dm = extractBidsRunMeta(dataEntries[i].name);
    const em = extractBidsRunMeta(eventEntries[i].name);
    if (dm.sub !== null && em.sub !== null && dm.sub !== em.sub) {
      throw new Error(
        `Subject label mismatch at run ${i + 1}: "${dataEntries[i].name}" (sub-${dm.sub}) paired with "${eventEntries[i].name}" (sub-${em.sub}).`,
      );
    }
    if (dm.ses !== null && em.ses !== null && dm.ses !== em.ses) {
      throw new Error(
        `Session label mismatch at run ${i + 1}: "${dataEntries[i].name}" (ses-${dm.ses}) paired with "${eventEntries[i].name}" (ses-${em.ses}).`,
      );
    }
    if (dm.task !== null && em.task !== null && dm.task !== em.task) {
      throw new Error(
        `Task label mismatch at run ${i + 1}: "${dataEntries[i].name}" (task-${dm.task}) paired with "${eventEntries[i].name}" (task-${em.task}).`,
      );
    }
    if (dm.run !== null && em.run !== null && dm.run !== em.run) {
      throw new Error(
        `Run label mismatch at position ${i + 1}: "${dataEntries[i].name}" (run-${dm.run}) paired with "${eventEntries[i].name}" (run-${em.run}).`,
      );
    }
  }
}

function finiteZero(arr) {
  const out = new Float32Array(arr.length);
  for (let i = 0; i < arr.length; i++) out[i] = Number.isFinite(arr[i]) ? arr[i] : 0;
  return out;
}

/**
 * Reorder voxel-major (nVoxels x nTrials) betas into NIfTI 4D frame-major (nTrials x nVoxels).
 */
function voxelMajorToNifti4d(betas, nVoxels, nTrials) {
  const out = new Float32Array(nVoxels * nTrials);
  for (let k = 0; k < nTrials; k++) {
    const tOff = k * nVoxels;
    for (let v = 0; v < nVoxels; v++) {
      const val = betas[v * nTrials + k];
      out[tOff + v] = Number.isFinite(val) ? val : 0;
    }
  }
  return out;
}

export function buildStageSummaryTsv(coreResult) {
  const stages = [
    ['typeA_ONOFF', coreResult.typea.onoffR2, null],
    ['typeB_FITHRF', coreResult.typeb.R2, coreResult.dmetric.typeb],
    ...(coreResult.typec ? [['typeC_FITHRF_GLMDENOISE', coreResult.typec.R2, coreResult.dmetric.typec]] : []),
    ...(coreResult.typed ? [['typeD_FITHRF_GLMDENOISE_RR', coreResult.typed.R2, coreResult.dmetric.typed]] : []),
  ];
  const lines = ['stage\tn_voxels\tr2_median\tr2_mean\tr2_p95\tr2_max\tdmetric_median\tdmetric_p95'];
  for (const [name, r2, dm] of stages) {
    const s = summarizeValues(r2);
    const sd = dm ? summarizeValues(dm) : { median: Number.NaN, p95: Number.NaN };
    lines.push(
      [
        name,
        String(s.count),
        fmtFloat(s.median, 4),
        fmtFloat(s.mean, 4),
        fmtFloat(s.p95, 4),
        fmtFloat(s.max, 4),
        fmtFloat(sd.median, 4),
        fmtFloat(sd.p95, 4),
      ].join('\t'),
    );
  }
  return `${lines.join('\n')}\n`;
}

export function buildXvalDiagnosticsTsv(diagnostics) {
  const lines = ['n_pcs\txval_performance\tselected'];
  const trend = diagnostics.xvaltrend;
  if (Array.isArray(trend) && trend.length > 0) {
    for (let i = 0; i < trend.length; i++) {
      lines.push([String(i), fmtFloat(trend[i], 6), i === diagnostics.pcnum ? '1' : '0'].join('\t'));
    }
  } else {
    lines.push([String(diagnostics.pcnum), 'NaN', '1'].join('\t'));
  }
  return `${lines.join('\n')}\n`;
}

export function buildRoiBetasTsv(labels, betas, trialOnsets, conditions, { escapeFormulas = true } = {}) {
  const cols = labels.map((l) => (escapeFormulas ? escapeTsvCell(l) : String(l).replace(/[\t\r\n]+/g, ' ')));
  const lines = [['trial', 'run', 'onset_s', 'trial_type', ...cols].join('\t')];
  const nTrials = trialOnsets.length;
  for (let k = 0; k < nTrials; k++) {
    const info = trialOnsets[k];
    const condName = conditions[info.condition] ?? `cond_${info.condition + 1}`;
    const row = [
      String(k + 1),
      String(info.run + 1),
      fmtFloat(info.onsetSec, 3),
      escapeFormulas ? escapeTsvCell(condName) : condName,
    ];
    for (let v = 0; v < labels.length; v++) {
      row.push(fmtFloat(betas[v * nTrials + k], 6));
    }
    lines.push(row.join('\t'));
  }
  return `${lines.join('\n')}\n`;
}

export function buildRoiSummaryTsv(labels, coreResult, { escapeFormulas = true } = {}) {
  const finalObj = coreResult[coreResult.finalStage];
  const dm = coreResult.dmetric[coreResult.finalStage];
  const lines = ['roi\tmean_bold\tonoff_r2\tfinal_r2\thrf_index\tfrac_value\tnoise_pool\tdmetric'];
  for (let v = 0; v < labels.length; v++) {
    const name = escapeFormulas ? escapeTsvCell(labels[v]) : String(labels[v]).replace(/[\t\r\n]+/g, ' ');
    lines.push(
      [
        name,
        fmtFloat(coreResult.typea.meanvol[v], 4),
        fmtFloat(coreResult.typea.onoffR2[v], 4),
        fmtFloat(finalObj.R2[v], 4),
        String(coreResult.typeb.HRFindex[v] + 1),
        coreResult.typed ? fmtFloat(coreResult.typed.FRACvalue[v], 4) : '1.0000',
        coreResult.typec?.noisepool ? String(coreResult.typec.noisepool[v]) : '0',
        dm ? fmtFloat(dm[v], 4) : 'NaN',
      ].join('\t'),
    );
  }
  return `${lines.join('\n')}\n`;
}

function buildDesignInfoJson(coreResult, inputMeta) {
  const d = coreResult.diagnostics;
  const finalObj = coreResult[coreResult.finalStage];
  return `${JSON.stringify(
    {
      algorithm: 'GLMsingle',
      appVersion: APP.version,
      referenceVersion: '1.2.0',
      finalModel: coreResult.finalStage,
      input: inputMeta,
      tr: d.tr,
      stimdur: d.stimdur,
      parameters: {
        tr: d.tr,
        stimdur: d.stimdur,
        wantlibrary: d.wantlibrary,
        wantglmdenoise: d.wantglmdenoise,
        wantfracridge: d.wantfracridge,
        wantlss: d.wantlss,
        wantpercentbold: d.wantpercentbold,
        wantautoscale: d.wantautoscale,
        n_pcs: d.n_pcs,
        effectiveNPcs: d.effectiveNPcs,
        pcstop: d.pcstop,
        fracs: d.fracs,
        maxPolyDegs: d.maxPolyDegs,
      },
      numRuns: d.numRuns,
      nTimesList: d.nTimesList,
      conditions: d.conditions,
      numTrialRun: d.numTrialRun,
      totalTrials: d.totalTrials,
      condCounts: d.condCounts,
      condInRuns: d.condInRuns,
      endBuffersSec: d.endBuffers,
      maxPolyDegs: d.maxPolyDegs,
      brainR2Threshold: d.brainR2,
      pcR2Cutoff: d.pcR2cutoff,
      noisePoolCount: d.noisePoolCount,
      pcVoxelsCount: d.pcVoxelsCount,
      pcnum: d.pcnum,
      xvaltrend: d.xvaltrend,
      hrfIndexConvention: 'NIfTI HRFindex stores 1..20 (0 = inactive/masked); internal 0-based index matches Python GLMsingle 1.2.0.',
      stageR2Summary: {
        typeA: summarizeValues(coreResult.typea.onoffR2),
        typeB: summarizeValues(coreResult.typeb.R2),
        ...(coreResult.typec ? { typeC: summarizeValues(coreResult.typec.R2) } : {}),
        ...(coreResult.typed ? { typeD: summarizeValues(coreResult.typed.R2) } : {}),
      },
      finalFracSummary: coreResult.typed ? summarizeValues(coreResult.typed.FRACvalue) : null,
      finalR2Summary: summarizeValues(finalObj.R2),
      warnings: d.warnings,
    },
    null,
    2,
  )}\n`;
}

function scatterFloat32(compact, activeIndices, fullLen, fillVal = Number.NaN) {
  if (!activeIndices) return compact;
  const full = new Float32Array(fullLen);
  full.fill(fillVal);
  for (let i = 0; i < activeIndices.length; i++) full[activeIndices[i]] = compact[i];
  return full;
}

function scatterInt32(compact, activeIndices, fullLen, fillVal = 0) {
  if (!activeIndices) return compact;
  const full = new Int32Array(fullLen);
  full.fill(fillVal);
  for (let i = 0; i < activeIndices.length; i++) full[activeIndices[i]] = compact[i];
  return full;
}

function scatterUint8(compact, activeIndices, fullLen) {
  if (!activeIndices || !compact) return compact;
  const full = new Uint8Array(fullLen);
  for (let i = 0; i < activeIndices.length; i++) full[activeIndices[i]] = compact[i];
  return full;
}

function scatterBetasVoxelMajor(compact, activeIndices, fullLen, nTrials) {
  if (!activeIndices) return compact;
  const full = new Float32Array(fullLen * nTrials);
  for (let i = 0; i < activeIndices.length; i++) {
    full.set(compact.subarray(i * nTrials, (i + 1) * nTrials), activeIndices[i] * nTrials);
  }
  return full;
}

/**
 * Run GLMsingle on 1..N 4D BOLD NIfTI runs + matching event/design texts (+ optional 3D mask).
 */
export async function runNiftiPipeline({
  boldRuns, // [{ name, buffer }]
  eventTexts, // [{ name, text }]
  maskBuffer = null,
  params: rawParams = {},
  maxTotalSamples = MAX_TOTAL_SAMPLES,
  onProgress = null,
  signal = null,
}) {
  if (signal?.aborted) throw new DOMException('Cancelled', 'AbortError');
  if (!Array.isArray(boldRuns) || boldRuns.length === 0) {
    throw new Error('At least one 4D BOLD NIfTI file is required.');
  }
  if (!Array.isArray(eventTexts) || eventTexts.length !== boldRuns.length) {
    throw new Error(`Expected ${boldRuns.length} event/design file(s) matching the ${boldRuns.length} BOLD run(s).`);
  }
  validateRunPairing(boldRuns, eventTexts);

  const report = (frac, msg) => onProgress?.(frac, msg);
  const pipelineWarnings = [];

  // Decode optional 3D brain mask FIRST so sample-limit accounting & RAM only cover in-mask voxels.
  let masked = false;
  let maskSrcHdr = null;
  let activeMaskIndices = null;
  if (maskBuffer) {
    report(0.01, 'Decoding 3D brain mask…');
    const decodedMask = await decodeNiftiBuffer(maskBuffer);
    maskSrcHdr = extractNiftiHeader(decodedMask);
    const { data: rawMask } = readNiftiImageData(decodedMask, Float32Array);
    const activeList = [];
    for (let v = 0; v < rawMask.length; v++) {
      if (Number.isFinite(rawMask[v]) && rawMask[v] > 0) activeList.push(v);
    }
    if (activeList.length === 0) throw new Error('Brain mask contains zero active voxels.');
    activeMaskIndices = Int32Array.from(activeList);
    masked = true;
  }

  report(0.02, 'Decoding 4D BOLD NIfTI volume(s)…');

  let refHeader = null;
  let refSourceHeader = null;
  let dims3 = null;
  let nVoxels = 0;
  let nEffectiveVoxels = 0;
  let totalSamples = 0;
  const dataRuns = [];
  const nTimesList = [];
  let totalPartialNonFiniteSamples = 0;
  let totalPartialNonFiniteVoxels = 0;
  let totalAllNanVoxels = 0;

  for (let r = 0; r < boldRuns.length; r++) {
    if (signal?.aborted) throw new DOMException('Cancelled', 'AbortError');
    const decoded = await decodeNiftiBuffer(boldRuns[r].buffer);
    const srcHdr = extractNiftiHeader(decoded);
    const { data: runData, header: hdr, dims: thisDims3, frames: nt } = readNiftiFrames(decoded, Float32Array);
    if (nt < 10) {
      throw new Error(`${boldRuns[r].name}: expected a 4D BOLD volume with at least 10 timepoints (got ${nt}).`);
    }
    if (!refHeader) {
      refHeader = hdr;
      refSourceHeader = srcHdr;
      dims3 = thisDims3;
      nVoxels = dims3[0] * dims3[1] * dims3[2];
      if (masked && !sameNiftiGrid(refSourceHeader, maskSrcHdr)) {
        throw new Error('Brain mask grid/affine does not match the 4D BOLD volume.');
      }
      nEffectiveVoxels = masked ? activeMaskIndices.length : nVoxels;
    } else if (!sameNiftiGrid(refSourceHeader, srcHdr)) {
      throw new Error(
        `Run ${r + 1} (${boldRuns[r].name}) spatial grid does not match Run 1 (${boldRuns[0].name}).`,
      );
    }

    totalSamples += nt * nEffectiveVoxels;
    if (totalSamples > maxTotalSamples) {
      const limitStr = (maxTotalSamples / 1e6).toFixed(maxTotalSamples >= 1e6 ? 0 : 3);
      const hint = masked
        ? 'Use a tighter brain mask or a cropped slab.'
        : 'Supply a 3D brain mask or a cropped slab.';
      throw new Error(
        `Dataset has ${(totalSamples / 1e6).toFixed(2)}M active samples, exceeding the ${limitStr}M browser limit. ${hint}`,
      );
    }

    // Pack only in-mask voxels when masked, and audit non-finite samples
    const packed = masked ? new Float32Array(nt * nEffectiveVoxels) : runData;
    const finiteCount = new Int32Array(nEffectiveVoxels);
    const nonFiniteCount = new Int32Array(nEffectiveVoxels);

    for (let t = 0; t < nt; t++) {
      const srcOff = t * nVoxels;
      const dstOff = t * nEffectiveVoxels;
      if (masked) {
        for (let m = 0; m < nEffectiveVoxels; m++) {
          const val = runData[srcOff + activeMaskIndices[m]];
          if (Number.isFinite(val)) {
            packed[dstOff + m] = val;
            finiteCount[m]++;
          } else {
            packed[dstOff + m] = 0;
            nonFiniteCount[m]++;
          }
        }
      } else {
        for (let v = 0; v < nVoxels; v++) {
          const val = runData[srcOff + v];
          if (Number.isFinite(val)) {
            finiteCount[v]++;
          } else {
            runData[srcOff + v] = 0;
            nonFiniteCount[v]++;
          }
        }
      }
    }

    for (let m = 0; m < nEffectiveVoxels; m++) {
      if (nonFiniteCount[m] === 0) continue;
      if (finiteCount[m] === 0) {
        totalAllNanVoxels++;
      } else {
        totalPartialNonFiniteVoxels++;
        totalPartialNonFiniteSamples += nonFiniteCount[m];
      }
    }

    dataRuns.push(packed);
    nTimesList.push(nt);
  }

  if (totalPartialNonFiniteSamples > 0) {
    pipelineWarnings.push(
      `Replaced ${totalPartialNonFiniteSamples} non-finite (NaN/Inf) sample(s) across ${totalPartialNonFiniteVoxels} active voxel-run(s) with 0.`,
    );
  }
  if (totalAllNanVoxels > 0) {
    pipelineWarnings.push(`Excluded ${totalAllNanVoxels} all-NaN background voxel-run(s).`);
  }

  // Resolve TR and build multi-run design matrices
  const inferredTr = niftiTrSeconds(refHeader);
  const hasExplicitTr =
    rawParams.tr !== undefined && rawParams.tr !== null && rawParams.tr !== '' && Number.isFinite(Number(rawParams.tr)) && Number(rawParams.tr) > 0;
  let tr;
  if (hasExplicitTr) {
    tr = Number(rawParams.tr);
  } else if (inferredTr && inferredTr > 0) {
    tr = inferredTr;
  } else {
    tr = 2.0;
    pipelineWarnings.push('TR was not specified and was absent from the NIfTI header; defaulted to 2.0 s.');
  }

  const parsedRuns = eventTexts.map((ev, r) => parseEventsOrDesignText(ev.text, nTimesList[r], tr));
  const { designs, conditions, medianDuration, warnings: designWarnings } = buildMultiRunDesign(parsedRuns, nTimesList, tr);

  const hasExplicitStimdur =
    rawParams.stimdur !== undefined && rawParams.stimdur !== null && rawParams.stimdur !== '' && Number.isFinite(Number(rawParams.stimdur));
  let stimdur;
  if (hasExplicitStimdur) {
    stimdur = Number(rawParams.stimdur);
  } else if (medianDuration !== null) {
    stimdur = medianDuration;
  } else {
    stimdur = 1.0;
    pipelineWarnings.push('Stimulus duration was not specified and was absent from events; defaulted to 1.0 s.');
  }

  const params = resolveParams({ ...rawParams, tr, stimdur });

  const coreResult = runGlmSingle({
    dataRuns,
    designRuns: designs,
    nTimesList,
    nVoxels: nEffectiveVoxels,
    nConds: conditions.length,
    conditions,
    params,
    onProgress: (f, msg) => report(0.05 + 0.9 * f, msg),
    signal,
  });
  coreResult.diagnostics.warnings.unshift(...pipelineWarnings, ...designWarnings);

  report(0.96, 'Encoding NIfTI maps and diagnostic tables…');
  if (signal?.aborted) throw new DOMException('Cancelled', 'AbortError');

  const finalObj = coreResult[coreResult.finalStage];
  const nTrials = coreResult.diagnostics.totalTrials;

  // Scatter compact in-mask outputs back onto the full 3D/4D grid
  const fullFinalBetas = scatterBetasVoxelMajor(finalObj.betasmd, activeMaskIndices, nVoxels, nTrials);
  const fullFinalR2 = scatterFloat32(finalObj.R2, activeMaskIndices, nVoxels, Number.NaN);
  const fullTypeBR2 = scatterFloat32(coreResult.typeb.R2, activeMaskIndices, nVoxels, Number.NaN);
  const fullTypeBBetas =
    params.wantlss && coreResult.finalStage !== 'typeb'
      ? scatterBetasVoxelMajor(coreResult.typeb.betasmd, activeMaskIndices, nVoxels, nTrials)
      : null;
  const fullHrfIndex = scatterInt32(coreResult.typeb.HRFindex, activeMaskIndices, nVoxels, 0);
  const fullOnoffR2 = scatterFloat32(coreResult.typea.onoffR2, activeMaskIndices, nVoxels, Number.NaN);
  const fullMeanvol = scatterFloat32(coreResult.typea.meanvol, activeMaskIndices, nVoxels, 0);
  const fullFracValue = coreResult.typed
    ? scatterFloat32(coreResult.typed.FRACvalue, activeMaskIndices, nVoxels, Number.NaN)
    : null;
  const fullNoisePool = coreResult.typec?.noisepool
    ? scatterUint8(coreResult.typec.noisepool, activeMaskIndices, nVoxels)
    : null;

  // Build 1-based HRF index map (0 for background / inactive / outside-mask voxels)
  const hrfIndexNifti = new Float32Array(nVoxels);
  for (let v = 0; v < nVoxels; v++) {
    if (Number.isFinite(fullTypeBR2[v])) {
      hrfIndexNifti[v] = fullHrfIndex[v] + 1;
    }
  }

  // Find default voxel to inspect: highest final R2
  let bestVoxel = activeMaskIndices ? activeMaskIndices[0] : 0;
  let bestR2 = Number.NEGATIVE_INFINITY;
  for (let v = 0; v < nVoxels; v++) {
    const r2 = fullFinalR2[v];
    if (Number.isFinite(r2) && r2 > bestR2) {
      bestR2 = r2;
      bestVoxel = v;
    }
  }

  const stem = baseStem(boldRuns[0].name);
  const files = {
    betasmd: make4dNifti(voxelMajorToNifti4d(fullFinalBetas, nVoxels, nTrials), refSourceHeader, [...dims3, nTrials]),
    r2: make3dNifti(finiteZero(fullFinalR2), refSourceHeader, dims3),
    hrfIndex: make3dNifti(hrfIndexNifti, refSourceHeader, dims3),
    onoffR2: make3dNifti(finiteZero(fullOnoffR2), refSourceHeader, dims3),
    meanvol: make3dNifti(finiteZero(fullMeanvol), refSourceHeader, dims3),
    ...(fullTypeBBetas
      ? { betasLss: make4dNifti(voxelMajorToNifti4d(fullTypeBBetas, nVoxels, nTrials), refSourceHeader, [...dims3, nTrials]) }
      : {}),
    ...(fullFracValue
      ? { fracValue: make3dNifti(finiteZero(fullFracValue), refSourceHeader, dims3) }
      : {}),
    ...(fullNoisePool
      ? { noisePool: make3dNifti(fullNoisePool, refSourceHeader, dims3) }
      : {}),
  };

  const tables = {
    summaryTsv: buildStageSummaryTsv(coreResult),
    xvalTsv: buildXvalDiagnosticsTsv(coreResult.diagnostics),
    designInfoJson: buildDesignInfoJson(coreResult, {
      mode: 'nifti',
      runs: boldRuns.map((b) => b.name),
      events: eventTexts.map((e) => e.name),
      dims: dims3,
      masked,
      activeMaskVoxels: masked ? activeMaskIndices.length : null,
    }),
  };

  const affine = refHeader.affine;
  const invAffine = affine ? invertAffine4(affine) : null;

  // Compact voxel-level arrays for interactive browser inspection
  const hrfHistogram = new Int32Array(coreResult.hrfLibrary.length);
  for (let v = 0; v < nEffectiveVoxels; v++) {
    if (!Number.isFinite(coreResult.typeb.R2[v])) continue;
    const h = coreResult.typeb.HRFindex[v];
    if (h >= 0 && h < hrfHistogram.length) hrfHistogram[h]++;
  }

  return {
    mode: 'nifti',
    stem,
    dims: dims3,
    affine,
    invAffine,
    masked,
    finalStage: coreResult.finalStage,
    defaultVoxel: bestVoxel,
    files,
    tables,
    diagnostics: coreResult.diagnostics,
    fir: coreResult.fir,
    hrfToAssume: coreResult.hrfToAssume,
    hrfLibrary: coreResult.hrfLibrary,
    hrfHistogram: Array.from(hrfHistogram),
    stageSummary: {
      typea: { r2: summarizeValues(coreResult.typea.onoffR2) },
      typeb: { r2: summarizeValues(coreResult.typeb.R2), dmetric: summarizeValues(coreResult.dmetric.typeb) },
      ...(coreResult.typec
        ? { typec: { r2: summarizeValues(coreResult.typec.R2), dmetric: summarizeValues(coreResult.dmetric.typec) } }
        : {}),
      ...(coreResult.typed
        ? {
            typed: {
              r2: summarizeValues(coreResult.typed.R2),
              dmetric: summarizeValues(coreResult.dmetric.typed),
              frac: summarizeValues(coreResult.typed.FRACvalue),
            },
          }
        : {}),
    },
    inspectArrays: {
      finalBetas: fullFinalBetas,
      finalR2: fullFinalR2,
      onoffR2: fullOnoffR2,
      hrfIndex: fullHrfIndex,
      fracValue: fullFracValue,
      noisePool: fullNoisePool,
    },
  };
}

/**
 * Run GLMsingle on 1..N ROI time-series TSV/CSV/TXT runs + matching event/design texts.
 */
export function runRoiPipeline({
  roiRuns, // [{ name, text }]
  eventTexts, // [{ name, text }]
  params: rawParams = {},
  onProgress = null,
  signal = null,
}) {
  if (signal?.aborted) throw new DOMException('Cancelled', 'AbortError');
  if (!Array.isArray(roiRuns) || roiRuns.length === 0) {
    throw new Error('At least one ROI BOLD time-series file is required.');
  }
  if (!Array.isArray(eventTexts) || eventTexts.length !== roiRuns.length) {
    throw new Error(`Expected ${roiRuns.length} event/design file(s) matching the ${roiRuns.length} ROI run(s).`);
  }
  validateRunPairing(roiRuns, eventTexts);

  const pipelineWarnings = [];
  const parsedRois = roiRuns.map((r) => parseRoiBoldText(r.text));
  const nRois = parsedRois[0].nRois;
  const labels = parsedRois[0].labels;
  const labelOrder = new Map(labels.map((name, idx) => [name, idx]));

  const dataRuns = [parsedRois[0].data];
  const nTimesList = [parsedRois[0].nTimes];

  for (let r = 1; r < parsedRois.length; r++) {
    const pr = parsedRois[r];
    if (pr.nRois !== nRois) {
      throw new Error(`ROI run ${r + 1} (${roiRuns[r].name}) has ${pr.nRois} columns; expected ${nRois}.`);
    }
    const missing = labels.filter((name) => !pr.labels.includes(name));
    const extra = pr.labels.filter((name) => !labelOrder.has(name));
    if (missing.length > 0 || extra.length > 0) {
      throw new Error(
        `ROI run ${r + 1} (${roiRuns[r].name}) column names do not match run 1` +
          `${missing.length ? ` (missing: ${missing.slice(0, 5).join(', ')})` : ''}` +
          `${extra.length ? ` (unexpected: ${extra.slice(0, 5).join(', ')})` : ''}.`,
      );
    }
    let sameOrder = true;
    for (let v = 0; v < nRois; v++) {
      if (pr.labels[v] !== labels[v]) {
        sameOrder = false;
        break;
      }
    }
    if (sameOrder) {
      dataRuns.push(pr.data);
    } else {
      const perm = pr.labels.map((name) => labelOrder.get(name));
      const aligned = new Float32Array(pr.nTimes * nRois);
      for (let t = 0; t < pr.nTimes; t++) {
        const off = t * nRois;
        for (let srcCol = 0; srcCol < nRois; srcCol++) {
          aligned[off + perm[srcCol]] = pr.data[off + srcCol];
        }
      }
      dataRuns.push(aligned);
      pipelineWarnings.push(
        `ROI run ${r + 1} (${roiRuns[r].name}) columns were reordered to match run 1 (${roiRuns[0].name}) ROI labels.`,
      );
    }
    nTimesList.push(pr.nTimes);
  }

  const hasExplicitTr =
    rawParams.tr !== undefined && rawParams.tr !== null && rawParams.tr !== '' && Number.isFinite(Number(rawParams.tr)) && Number(rawParams.tr) > 0;
  let tr;
  if (hasExplicitTr) {
    tr = Number(rawParams.tr);
  } else {
    tr = 2.0;
    pipelineWarnings.push('TR was not specified for ROI time-series input; defaulted to 2.0 s.');
  }

  const parsedEvents = eventTexts.map((ev, r) => parseEventsOrDesignText(ev.text, nTimesList[r], tr));
  const { designs, conditions, medianDuration, warnings: designWarnings } = buildMultiRunDesign(parsedEvents, nTimesList, tr);
  const hasExplicitStimdur =
    rawParams.stimdur !== undefined && rawParams.stimdur !== null && rawParams.stimdur !== '' && Number.isFinite(Number(rawParams.stimdur));
  let stimdur;
  if (hasExplicitStimdur) {
    stimdur = Number(rawParams.stimdur);
  } else if (medianDuration !== null) {
    stimdur = medianDuration;
  } else {
    stimdur = 1.0;
    pipelineWarnings.push('Stimulus duration was not specified and was absent from events; defaulted to 1.0 s.');
  }

  // Default GLMdenoise to off for ROI matrices (small ROI parcellations lack a large brain-wide noise pool)
  const wantglmdenoise = rawParams.wantglmdenoise !== undefined ? Boolean(rawParams.wantglmdenoise) : false;

  const params = resolveParams({ ...rawParams, tr, stimdur, wantglmdenoise });
  const coreResult = runGlmSingle({
    dataRuns,
    designRuns: designs,
    nTimesList,
    nVoxels: nRois,
    nConds: conditions.length,
    conditions,
    params,
    onProgress,
    signal,
  });
  coreResult.diagnostics.warnings.unshift(...pipelineWarnings, ...designWarnings);

  const finalObj = coreResult[coreResult.finalStage];
  const stem = baseStem(roiRuns[0].name);
  const hrfHistogram = new Int32Array(coreResult.hrfLibrary.length);
  for (let v = 0; v < nRois; v++) {
    const h = coreResult.typeb.HRFindex[v];
    if (h >= 0 && h < hrfHistogram.length) hrfHistogram[h]++;
  }

  let bestRoi = 0;
  let bestR2 = Number.NEGATIVE_INFINITY;
  for (let v = 0; v < nRois; v++) {
    if (Number.isFinite(finalObj.R2[v]) && finalObj.R2[v] > bestR2) {
      bestR2 = finalObj.R2[v];
      bestRoi = v;
    }
  }

  const includeLssTsv = params.wantlss && coreResult.finalStage !== 'typeb';

  return {
    mode: 'roi',
    stem,
    labels,
    nRois,
    finalStage: coreResult.finalStage,
    defaultVoxel: bestRoi,
    diagnostics: coreResult.diagnostics,
    fir: coreResult.fir,
    hrfToAssume: coreResult.hrfToAssume,
    hrfLibrary: coreResult.hrfLibrary,
    hrfHistogram: Array.from(hrfHistogram),
    stageSummary: {
      typea: { r2: summarizeValues(coreResult.typea.onoffR2) },
      typeb: { r2: summarizeValues(coreResult.typeb.R2), dmetric: summarizeValues(coreResult.dmetric.typeb) },
      ...(coreResult.typec
        ? { typec: { r2: summarizeValues(coreResult.typec.R2), dmetric: summarizeValues(coreResult.dmetric.typec) } }
        : {}),
      ...(coreResult.typed
        ? {
            typed: {
              r2: summarizeValues(coreResult.typed.R2),
              dmetric: summarizeValues(coreResult.dmetric.typed),
              frac: summarizeValues(coreResult.typed.FRACvalue),
            },
          }
        : {}),
    },
    inspectArrays: {
      finalBetas: finalObj.betasmd,
      finalR2: finalObj.R2,
      onoffR2: coreResult.typea.onoffR2,
      hrfIndex: coreResult.typeb.HRFindex,
      fracValue: coreResult.typed ? coreResult.typed.FRACvalue : null,
      noisePool: coreResult.typec ? coreResult.typec.noisepool : null,
    },
    tables: {
      betasTsv: buildRoiBetasTsv(labels, finalObj.betasmd, coreResult.diagnostics.trialOnsets, conditions, { escapeFormulas: true }),
      betasRawTsv: buildRoiBetasTsv(labels, finalObj.betasmd, coreResult.diagnostics.trialOnsets, conditions, { escapeFormulas: false }),
      ...(includeLssTsv
        ? {
            betasLssTsv: buildRoiBetasTsv(labels, coreResult.typeb.betasmd, coreResult.diagnostics.trialOnsets, conditions, {
              escapeFormulas: true,
            }),
            betasLssRawTsv: buildRoiBetasTsv(labels, coreResult.typeb.betasmd, coreResult.diagnostics.trialOnsets, conditions, {
              escapeFormulas: false,
            }),
          }
        : {}),
      roiSummaryTsv: buildRoiSummaryTsv(labels, coreResult, { escapeFormulas: true }),
      roiSummaryRawTsv: buildRoiSummaryTsv(labels, coreResult, { escapeFormulas: false }),
      summaryTsv: buildStageSummaryTsv(coreResult),
      xvalTsv: buildXvalDiagnosticsTsv(coreResult.diagnostics),
      designInfoJson: buildDesignInfoJson(coreResult, {
        mode: 'roi',
        runs: roiRuns.map((r) => r.name),
        events: eventTexts.map((e) => e.name),
        nRois,
      }),
    },
  };
}
