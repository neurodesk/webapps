// End-to-end ARIA Report browser pipeline orchestrator with strict per-stage
// worker lifecycle and AbortSignal cancellation.
import { gzip } from '@neurodesk/greedy';
import { readVolume, writeVolume } from '@neurodesk/synthsr';
import { readNiftiVolumeAsync } from '@neurodesk/webapp-components/file-io/nifti-volume';
import {
  annotateFindingLocations,
  buildAriaReport,
  checkAriaProtocolWarnings,
  computeSlicePlaneAngleDeg,
  detectLongitudinalAriaE,
  detectSiderosisCandidates,
  extractMicrobleedFindings,
  extractSingleTimepointFlairFindings,
  invertGreedyMatrix,
  matchLongitudinalMicrobleeds,
  parseGreedyMatrix,
  pseudonymousCaseId,
  segmentMicrobleeds,
} from '@neurodesk/aria-report';
import { SHIVA_CMB_FOLDS, SYNTHSTRIP } from '@neurodesk/aria-report/assets';
import { invertAffine4, multiplyAffine4, validateVolume, voxelSpacingMm } from '@neurodesk/tumour-report/preprocess';
import { detectSequenceKind } from './config.js';

function checkAborted(signal) {
  if (signal?.aborted) {
    const err = new Error('Analysis cancelled.');
    err.name = 'AbortError';
    throw err;
  }
}

function runWorkerOnce(workerFactory, payload, transfer, { signal, onProgress, onLog } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      const err = new Error('Analysis cancelled.');
      err.name = 'AbortError';
      reject(err);
      return;
    }
    const worker = workerFactory();
    const cleanup = () => {
      signal?.removeEventListener('abort', onAbort);
      worker.terminate();
    };
    const onAbort = () => {
      cleanup();
      const err = new Error('Analysis cancelled.');
      err.name = 'AbortError';
      reject(err);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    worker.onmessage = ({ data }) => {
      if (data.type === 'progress') {
        onProgress?.(data.fraction || 0, data.message || '');
      } else if (data.type === 'log') {
        onLog?.(data.message);
      } else if (data.type === 'result') {
        cleanup();
        resolve(data);
      } else if (data.type === 'error') {
        cleanup();
        reject(new Error(data.message || 'Worker failed'));
      }
    };
    worker.onerror = (event) => {
      cleanup();
      reject(new Error(event.message || 'Worker crashed'));
    };
    worker.postMessage(payload, transfer || []);
  });
}

async function readNiftiAsVolume(file, label) {
  const buf = await file.arrayBuffer();
  let vol;
  try {
    vol = await readNiftiVolumeAsync(buf);
  } catch (firstErr) {
    try {
      vol = readVolume(buf);
    } catch (fallbackErr) {
      throw new Error(
        `Could not read ${label}: ${firstErr?.message || firstErr} (fallback: ${fallbackErr?.message || fallbackErr})`,
      );
    }
  }
  if (!vol || !vol.dims || vol.dims.length !== 3 || (vol.dims[3] && vol.dims[3] > 1)) {
    throw new Error(`${file.name} must be a single 3D volume.`);
  }
  const volume = {
    data: vol.data instanceof Float32Array ? vol.data : Float32Array.from(vol.data),
    dims: [vol.dims[0], vol.dims[1], vol.dims[2]],
    affine: vol.affine.map((r) => Array.from(r)),
  };
  validateVolume(volume, label);
  return volume;
}

function writeInt16Nifti({ data, dims, affine }, description = '') {
  const buffer = new ArrayBuffer(352 + data.length * 2);
  const v = new DataView(buffer);
  v.setInt32(0, 348, true);
  v.setInt16(40, 3, true);
  for (let a = 0; a < 7; a++) v.setInt16(42 + a * 2, dims[a] || 1, true);
  v.setInt16(70, 4, true); // NIFTI_TYPE_INT16
  v.setInt16(72, 16, true);
  v.setFloat32(76, 1, true);
  for (let a = 0; a < 3; a++) {
    v.setFloat32(80 + a * 4, Math.hypot(...affine.slice(0, 3).map((r) => r[a])), true);
  }
  v.setFloat32(108, 352, true);
  v.setFloat32(112, 1, true);
  v.setUint8(123, 2);
  v.setInt16(254, 1, true);
  for (let r = 0; r < 3; r++) {
    for (let c = 0; c < 4; c++) {
      v.setFloat32(280 + 16 * r + 4 * c, affine[r][c], true);
    }
  }
  new Uint8Array(buffer, 148, 80).set(new TextEncoder().encode(description).slice(0, 79));
  new Uint8Array(buffer, 344, 4).set([110, 43, 49, 0]);
  for (let i = 0; i < data.length; i++) v.setInt16(352 + i * 2, data[i], true);
  return buffer;
}

async function serializeNiftiGz(data, dims, affine, descrip) {
  const raw = data instanceof Int16Array
    ? writeInt16Nifti({ data, dims, affine }, descrip)
    : writeVolume({ data, dims, affine }, descrip);
  return gzip(new Uint8Array(raw));
}

function countNonZero(mask) {
  if (!mask) return 0;
  let c = 0;
  for (let i = 0; i < mask.length; i++) if (mask[i]) c++;
  return c;
}

function yieldToEventLoop() {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function extractPhysicsMeta(file, sidecar) {
  const s = sidecar || file?.sidecar || null;
  const meta = {};
  if (s && Number.isFinite(Number(s.MagneticFieldStrength))) {
    meta.MagneticFieldStrength = Number(s.MagneticFieldStrength);
  }
  if (s && Number.isFinite(Number(s.EchoTime))) {
    meta.EchoTime = Number(s.EchoTime);
  }
  const sequenceKind = detectSequenceKind(file?.name, s);
  if (sequenceKind) meta.sequenceKind = sequenceKind;
  return meta;
}

/**
 * Execute the complete ARIA-E + ARIA-H monitoring pipeline.
 */
export async function runAriaPipeline({
  files,
  params,
  extraWarnings = [],
  signal,
  onProgress = () => {},
  onLog = () => {},
}) {
  const started = performance.now();
  const modelsUsed = [];
  const warnings = [...extraWarnings];
  const registrationInfo = {};

  const flairFile = files.flair || null;
  const blFlairFile = files.baselineFlair || null;
  const hemoFile = files.hemo || null;
  const blHemoFile = files.baselineHemo || null;

  if (!flairFile && !hemoFile) {
    throw new Error('Provide at least one follow-up FLAIR or T2*-GRE/SWI scan.');
  }

  onProgress(0.02, 'Reading input volumes…');
  checkAborted(signal);

  const [flairVol, blFlairVol, hemoVol, blHemoVol] = await Promise.all([
    flairFile ? readNiftiAsVolume(flairFile, 'follow-up FLAIR') : null,
    blFlairFile ? readNiftiAsVolume(blFlairFile, 'baseline FLAIR') : null,
    hemoFile ? readNiftiAsVolume(hemoFile, 'follow-up T2*/SWI') : null,
    blHemoFile ? readNiftiAsVolume(blHemoFile, 'baseline T2*/SWI') : null,
  ]);
  checkAborted(signal);

  const flairSpacing = flairVol ? voxelSpacingMm(flairVol.affine) : null;
  const hemoSpacing = hemoVol ? voxelSpacingMm(hemoVol.affine) : null;
  const sidecars = files.sidecars || {};
  warnings.push(
    ...checkAriaProtocolWarnings({
      flairMeta: flairFile ? extractPhysicsMeta(flairFile, sidecars.flair) : null,
      hemoMeta: hemoFile ? extractPhysicsMeta(hemoFile, sidecars.hemo) : null,
      baselineHemoMeta: blHemoFile ? extractPhysicsMeta(blHemoFile, sidecars.baselineHemo) : null,
      flairSpacingMm: flairSpacing,
      hemoSpacingMm: hemoSpacing,
    }),
  );

  // Helper for SynthStrip brain extraction via reg-worker
  const runBrainMask = async (volume, label, pLo, pHi) => {
    const res = await runWorkerOnce(
      () => new Worker(new URL('./reg-worker.js', import.meta.url), { type: 'module' }),
      { op: 'synthstrip', volume, label },
      [],
      {
        signal,
        onProgress: (f, msg) => onProgress(pLo + (pHi - pLo) * f, msg),
        onLog,
      },
    );
    if (!modelsUsed.some((m) => m.id === 'synthstrip')) {
      modelsUsed.push({ id: 'synthstrip', file: SYNTHSTRIP.filename, sha256: SYNTHSTRIP.sha256, license: 'Apache-2.0' });
    }
    return res.mask;
  };

  // --- Stage 1: ARIA-E (FLAIR) ---
  let flairBrainMask = null;
  let flairComparable = true;
  let flairComparisonRun = false;
  let ariaESites = [];
  let ariaEMaskBytes = null;
  let flairChangeMapBytes = null;
  let registeredBlFlairBytes = null;

  if (flairVol) {
    onLog(`Follow-up FLAIR: ${flairVol.dims.join('×')} (${flairSpacing.map((v) => v.toFixed(2)).join('×')} mm)`);
    flairBrainMask = await runBrainMask(flairVol, 'FLAIR', 0.05, 0.16);
    checkAborted(signal);

    if (blFlairVol) {
      onLog(`Baseline FLAIR: ${blFlairVol.dims.join('×')} — running Greedy rigid registration`);
      const reg = await runWorkerOnce(
        () => new Worker(new URL('./reg-worker.js', import.meta.url), { type: 'module' }),
        { op: 'registerRigid', fixedVolume: flairVol, movingVolume: blFlairVol, label: 'baseline FLAIR', reslice: true, resliceCoverage: true },
        [],
        { signal, onProgress: (f, msg) => onProgress(0.16 + 0.1 * f, msg), onLog },
      );
      registrationInfo.flairRigidMatrix = reg.matrix;
      const flairSliceAngleDeg = computeSlicePlaneAngleDeg(
        flairVol.affine,
        blFlairVol.affine,
        parseGreedyMatrix(reg.matrix),
      );
      registrationInfo.flairSlicePlaneAngleDeg = flairSliceAngleDeg;
      const maxFlairSliceMm = Math.max(...flairSpacing);
      if (flairSliceAngleDeg >= 5 && (maxFlairSliceMm >= 1.5 * Math.min(...flairSpacing) || flairSliceAngleDeg >= 8)) {
        const msg = `Baseline and follow-up FLAIR slice planes differ by ${flairSliceAngleDeg.toFixed(1)}° (slice thickness ${maxFlairSliceMm.toFixed(1)} mm); oblique reslicing reduces longitudinal sensitivity and specificity.`;
        warnings.push(msg);
        onLog(msg);
      }
      registeredBlFlairBytes = await serializeNiftiGz(reg.reslicedData, flairVol.dims, flairVol.affine, 'Registered baseline FLAIR');

      let blWmhMask = null;
      let fuWmhMask = null;
      if (params.useFlamesWmh) {
        onLog('Running FLAMeS white-matter lesion filter on baseline and follow-up FLAIR…');
        const blRes = await runWorkerOnce(
          () => new Worker(new URL('./flames-worker.js', import.meta.url), { type: 'module' }),
          { volume: { data: reg.reslicedData, dims: flairVol.dims, affine: flairVol.affine }, brainMask: flairBrainMask, backend: params.backend },
          [],
          { signal, onProgress: (f, msg) => onProgress(0.26 + 0.08 * f, `Baseline ${msg}`), onLog },
        );
        blWmhMask = blRes.mask;
        const fuRes = await runWorkerOnce(
          () => new Worker(new URL('./flames-worker.js', import.meta.url), { type: 'module' }),
          { volume: flairVol, brainMask: flairBrainMask, backend: params.backend },
          [],
          { signal, onProgress: (f, msg) => onProgress(0.34 + 0.08 * f, `Follow-up ${msg}`), onLog },
        );
        fuWmhMask = fuRes.mask;
        modelsUsed.push(fuRes.model);
      }

      onProgress(0.43, 'Computing longitudinal FLAIR ARIA-E change…');
      await yieldToEventLoop();
      checkAborted(signal);
      const det = detectLongitudinalAriaE({
        followupVolume: flairVol,
        registeredBaselineData: reg.reslicedData,
        baselineCoverageData: reg.coverageData,
        slicePlaneAngleDeg: flairSliceAngleDeg,
        brainMask: flairBrainMask,
        baselineWmhMask: blWmhMask,
        followupWmhMask: fuWmhMask,
        options: { zThreshold: params.ariaEZThreshold },
      });
      flairComparable = Boolean(det.comparable);
      flairComparisonRun = flairComparable;
      if (!flairComparable) {
        const reason = det.incomparableReason || 'Baseline and follow-up FLAIR had insufficient overlap for longitudinal comparison.';
        warnings.push(reason);
        onLog(`FLAIR comparison marked non-comparable: ${reason}`);
      }
      ariaESites = det.sites;
      onLog(`Longitudinal FLAIR ARIA-E: ${ariaESites.length} candidate site(s) (diff SD=${det.stats.diffSd})`);
      ariaEMaskBytes = await serializeNiftiGz(det.siteLabelMask, flairVol.dims, flairVol.affine, 'ARIA-E candidate sites');
      flairChangeMapBytes = await serializeNiftiGz(det.changeZMap, flairVol.dims, flairVol.affine, 'Longitudinal FLAIR change Z-map');
    } else if (params.useFlamesWmh) {
      onLog('Single-timepoint FLAIR: running FLAMeS white-matter lesion context overlay…');
      const fuRes = await runWorkerOnce(
        () => new Worker(new URL('./flames-worker.js', import.meta.url), { type: 'module' }),
        { volume: flairVol, brainMask: flairBrainMask, backend: params.backend },
        [],
        { signal, onProgress: (f, msg) => onProgress(0.18 + 0.24 * f, msg), onLog },
      );
      modelsUsed.push(fuRes.model);
      const ext = extractSingleTimepointFlairFindings(fuRes.mask, flairVol.dims, flairVol.affine, { source: 'flames-wmh' });
      ariaESites = ext.sites;
      ariaEMaskBytes = await serializeNiftiGz(ext.siteLabelMask, flairVol.dims, flairVol.affine, 'FLAMeS FLAIR hyperintensity regions (chronicity undetermined)');
      onLog(`Single-timepoint FLAMeS: ${ariaESites.length} region(s) flagged as chronicity undetermined.`);
    } else {
      onLog('Single-timepoint FLAIR loaded without baseline; enable FLAMeS filter in Options for WMH overlay or add baseline FLAIR for longitudinal ARIA-E detection.');
    }
  }

  // --- Stage 2: ARIA-H (T2*-GRE / SWI microhemorrhages & superficial siderosis) ---
  let hemoBrainMask = null;
  let hemoComparable = true;
  let hemoMatchingRun = false;
  let hemoToFlairGreedyText = null;
  let ariaHMicro = [];
  let baselineMicrobleedCount = null;
  let ariaHSiderosis = [];
  let cmbLabelMaskBytes = null;
  let cmbProbMapBytes = null;
  let siderosisMaskBytes = null;

  const runShivaOnVolume = async (volume, brainMask, label, pLo, pHi) => {
    const foldCount = Math.max(1, Math.min(SHIVA_CMB_FOLDS.length, Number(params.cmbFolds) || 1));
    let usedBackend = params.backend;
    const { probMap } = await segmentMicrobleeds({
      volume,
      brainMask,
      foldCount,
      runFold: async (foldIdx, tensor, shape) => {
        const asset = SHIVA_CMB_FOLDS[foldIdx];
        const fLo = pLo + ((pHi - pLo) * foldIdx) / foldCount;
        const fHi = pLo + ((pHi - pLo) * (foldIdx + 1)) / foldCount;
        // Pass a copy so transfer doesn't neuter the shared preprocessed tensor across folds
        const tensorCopy = Float32Array.from(tensor);
        const res = await runWorkerOnce(
          () => new Worker(new URL('./cmb-worker.js', import.meta.url), { type: 'module' }),
          { asset, tensor: tensorCopy, shape, backend: params.backend },
          [tensorCopy.buffer],
          { signal, onProgress: (f, msg) => onProgress(fLo + (fHi - fLo) * f, `${label} (fold ${foldIdx + 1}/${foldCount}): ${msg}`), onLog },
        );
        usedBackend = res.backend;
        if (!modelsUsed.some((m) => m.id === asset.id)) {
          modelsUsed.push({ id: asset.id, file: asset.filename, sha256: asset.sha256, license: asset.license });
        }
        return res.prob;
      },
    });
    onLog(`SHIVA-CMB v5 (${label}, ${foldCount} fold${foldCount > 1 ? 's' : ''}, ${usedBackend}) finished.`);
    return probMap;
  };

  if (hemoVol) {
    onLog(`Follow-up T2*/SWI: ${hemoVol.dims.join('×')} (${hemoSpacing.map((v) => v.toFixed(2)).join('×')} mm)`);
    if (flairVol && flairBrainMask) {
      // Transfer the already-computed follow-up FLAIR brain mask to follow-up T2*/SWI via rigid Greedy
      // registration (10x faster than running a second SynthStrip and keeps a shared brain boundary).
      const regH2F = await runWorkerOnce(
        () => new Worker(new URL('./reg-worker.js', import.meta.url), { type: 'module' }),
        { op: 'registerRigid', fixedVolume: flairVol, movingVolume: hemoVol, label: 'T2*/SWI to FLAIR', reslice: false },
        [],
        { signal, onProgress: (f, msg) => onProgress(0.45 + 0.06 * f, msg), onLog },
      );
      hemoToFlairGreedyText = regH2F.matrix;
      registrationInfo.hemoToFlairRigidMatrix = regH2F.matrix;
      const maskRes = await runWorkerOnce(
        () => new Worker(new URL('./reg-worker.js', import.meta.url), { type: 'module' }),
        {
          op: 'resliceMask',
          fixedVolume: hemoVol,
          movingMaskVolume: { data: Float32Array.from(flairBrainMask), dims: flairVol.dims, affine: flairVol.affine },
          matrix: invertGreedyMatrix(regH2F.matrix),
        },
        [],
        { signal, onLog },
      );
      hemoBrainMask = maskRes.mask;
      onLog('Transferred SynthStrip brain mask from follow-up FLAIR to T2*/SWI via Greedy rigid alignment.');
    } else {
      hemoBrainMask = await runBrainMask(hemoVol, 'T2*/SWI', 0.45, 0.54);
    }
    const hemoMaskVoxels = countNonZero(hemoBrainMask);
    if (hemoMaskVoxels < 1000) {
      hemoComparable = false;
      warnings.push(
        `Follow-up T2*/SWI brain mask coverage is too small (${hemoMaskVoxels} voxels); verify scan registration and orientation.`,
      );
      onLog(`Follow-up T2*/SWI brain mask coverage warning: ${hemoMaskVoxels} voxels.`);
    }
    checkAborted(signal);

    const fuProb = await runShivaOnVolume(hemoVol, hemoBrainMask, 'Follow-up T2*/SWI', 0.54, 0.72);
    await yieldToEventLoop();
    checkAborted(signal);
    const fuExt = extractMicrobleedFindings({
      probMap: fuProb,
      dims: hemoVol.dims,
      affine: hemoVol.affine,
      brainMask: hemoBrainMask,
      options: { threshold: params.cmbThreshold },
      visit: 'followup',
    });
    ariaHMicro = fuExt.findings;
    cmbLabelMaskBytes = await serializeNiftiGz(fuExt.labelMask, hemoVol.dims, hemoVol.affine, 'SHIVA-CMB microhemorrhage candidates');
    cmbProbMapBytes = await serializeNiftiGz(fuProb, hemoVol.dims, hemoVol.affine, 'SHIVA-CMB probability map');

    let regBlHemoData = null;
    if (blHemoVol) {
      onLog(`Baseline T2*/SWI: ${blHemoVol.dims.join('×')} — registering baseline to follow-up`);
      const regH = await runWorkerOnce(
        () => new Worker(new URL('./reg-worker.js', import.meta.url), { type: 'module' }),
        { op: 'registerRigid', fixedVolume: hemoVol, movingVolume: blHemoVol, label: 'baseline T2*/SWI', reslice: true },
        [],
        { signal, onProgress: (f, msg) => onProgress(0.73 + 0.06 * f, msg), onLog },
      );
      registrationInfo.hemoRigidMatrix = regH.matrix;
      regBlHemoData = regH.reslicedData;

      // Transfer follow-up T2*/SWI brain mask onto baseline T2*/SWI via inverse rigid transform
      const blMaskRes = await runWorkerOnce(
        () => new Worker(new URL('./reg-worker.js', import.meta.url), { type: 'module' }),
        {
          op: 'resliceMask',
          fixedVolume: blHemoVol,
          movingMaskVolume: { data: Float32Array.from(hemoBrainMask), dims: hemoVol.dims, affine: hemoVol.affine },
          matrix: invertGreedyMatrix(regH.matrix),
        },
        [],
        { signal, onLog },
      );
      const blMask = blMaskRes.mask;
      const blMaskVoxels = countNonZero(blMask);
      if (blMaskVoxels < 1000) {
        hemoComparable = false;
        warnings.push(
          `Baseline T2*/SWI transferred brain mask coverage is too small (${blMaskVoxels} voxels); longitudinal ARIA-H comparison marked non-comparable.`,
        );
        onLog(`Baseline T2*/SWI comparison marked non-comparable (${blMaskVoxels} mask voxels).`);
      } else {
        const blProb = await runShivaOnVolume(blHemoVol, blMask, 'Baseline T2*/SWI', 0.80, 0.92);
        await yieldToEventLoop();
        checkAborted(signal);
        const blExt = extractMicrobleedFindings({
          probMap: blProb,
          dims: blHemoVol.dims,
          affine: blHemoVol.affine,
          brainMask: blMask,
          options: { threshold: params.cmbThreshold },
          visit: 'baseline',
        });
        baselineMicrobleedCount = blExt.findings.filter((f) => !f.possibleMacrohemorrhage).length;
        const baselineToFollowup = invertAffine4(parseGreedyMatrix(regH.matrix));
        ariaHMicro = matchLongitudinalMicrobleeds({
          followupFindings: ariaHMicro,
          baselineFindings: blExt.findings,
          baselineToFollowupMatrix: baselineToFollowup,
        });
        hemoMatchingRun = true;
        onLog(`Longitudinal microhemorrhages: ${baselineMicrobleedCount} baseline, ${ariaHMicro.length} follow-up total.`);
      }
    }

    onProgress(0.93, 'Scanning cortical shell for superficial siderosis candidates…');
    await yieldToEventLoop();
    checkAborted(signal);
    const css = detectSiderosisCandidates({
      followupVolume: hemoVol,
      brainMask: hemoBrainMask,
      registeredBaselineData: hemoComparable ? regBlHemoData : null,
      microbleedMask: fuExt.labelMask,
    });
    if (blHemoVol && hemoComparable && !css.comparable) {
      hemoComparable = false;
      warnings.push('Insufficient baseline-to-follow-up cortical overlap on T2*/SWI; longitudinal ARIA-H comparison marked non-comparable.');
    }
    ariaHSiderosis = css.candidates;
    if (ariaHSiderosis.length > 0) {
      siderosisMaskBytes = await serializeNiftiGz(css.labelMask, hemoVol.dims, hemoVol.affine, 'Superficial siderosis candidates (unreviewed)');
    }
    onLog(`Superficial siderosis: ${ariaHSiderosis.length} unreviewed candidate(s) (excluded from grade until confirmed).`);
  }

  // --- Stage 3: Optional MNI152 anatomical localization ---
  let mniUsed = false;
  if (params.computeMniLocation && (ariaESites.length || ariaHMicro.length || ariaHSiderosis.length)) {
    try {
      const anchorVol = flairVol || hemoVol;
      const anchorMask = flairVol ? flairBrainMask : hemoBrainMask;
      onProgress(0.95, 'Aligning to MNI ICBM152 for anatomical localization…');
      const mni = await runWorkerOnce(
        () => new Worker(new URL('./reg-worker.js', import.meta.url), { type: 'module' }),
        { op: 'mniLocate', volume: anchorVol, brainMask: anchorMask },
        [],
        { signal, onProgress: (f, msg) => onProgress(0.95 + 0.03 * f, msg), onLog },
      );
      mniUsed = true;
      const atlasCtx = {
        atlasDims: mni.atlasDims,
        atlasAffine: mni.atlasAffine,
        lobesData: mni.lobesData,
        latData: mni.latData,
      };
      if (flairVol && ariaESites.length) {
        ariaESites = annotateFindingLocations(ariaESites, { nativeToMniMatrix: mni.nativeToMniMatrix, ...atlasCtx });
      }
      if (hemoVol && (ariaHMicro.length || ariaHSiderosis.length)) {
        let hemoToMni = mni.nativeToMniMatrix;
        if (flairVol && hemoToFlairGreedyText) {
          const hemoToFlair = invertAffine4(parseGreedyMatrix(hemoToFlairGreedyText));
          hemoToMni = multiplyAffine4(mni.nativeToMniMatrix, hemoToFlair);
        }
        ariaHMicro = annotateFindingLocations(ariaHMicro, { nativeToMniMatrix: hemoToMni, ...atlasCtx });
        ariaHSiderosis = annotateFindingLocations(ariaHSiderosis, { nativeToMniMatrix: hemoToMni, ...atlasCtx });
      }
    } catch (err) {
      if (err?.name === 'AbortError') throw err;
      onLog(`MNI localization skipped (${err.message || err}); findings keep native RAS coordinates.`);
      warnings.push('MNI152 anatomical lobe localization could not be completed for this scan; native RAS coordinates are reported.');
    }
  }

  onProgress(0.99, 'Building ARIA report…');
  checkAborted(signal);
  const seedParts = [
    flairVol ? `f:${flairVol.dims.join('x')}:${flairFile?.size || 0}` : '',
    blFlairVol ? `bf:${blFlairVol.dims.join('x')}:${blFlairFile?.size || 0}` : '',
    hemoVol ? `h:${hemoVol.dims.join('x')}:${hemoFile?.size || 0}` : '',
    blHemoVol ? `bh:${blHemoVol.dims.join('x')}:${blHemoFile?.size || 0}` : '',
  ].join('|');
  const built = buildAriaReport({
    caseId: pseudonymousCaseId(seedParts),
    inputs: {
      hasFlair: Boolean(flairVol),
      hasBaselineFlair: Boolean(blFlairVol),
      hasHemo: Boolean(hemoVol),
      hasBaselineHemo: Boolean(blHemoVol),
      flairComparisonRun: Boolean(blFlairVol && flairComparisonRun),
      hemoMatchingRun: Boolean(blHemoVol && hemoMatchingRun && hemoComparable),
      baselineMicrobleedCount,
      geometry: {
        flair: flairVol ? { dims: flairVol.dims, spacingMm: flairSpacing.map((v) => Number(v.toFixed(3))) } : null,
        hemo: hemoVol ? { dims: hemoVol.dims, spacingMm: hemoSpacing.map((v) => Number(v.toFixed(3))) } : null,
      },
    },
    findings: {
      ariaE: ariaESites,
      ariaHMicrohemorrhages: ariaHMicro,
      ariaHSiderosis,
    },
    review: {
      referenceLabel: params.referenceLabel || 'leqembi',
      flairComparable,
      hemoComparable,
    },
    warnings,
    models: modelsUsed,
    parameters: {
      ...params,
      elapsedSeconds: Number(((performance.now() - started) / 1000).toFixed(1)),
    },
    registration: registrationInfo,
    mniUsed,
  });

  onLog(`ARIA analysis finished in ${built.report.parameters.elapsedSeconds} s.`);
  return {
    ...built,
    volumes: {
      ariaEMaskBytes,
      flairChangeMapBytes,
      registeredBlFlairBytes,
      cmbLabelMaskBytes,
      cmbProbMapBytes,
      siderosisMaskBytes,
    },
  };
}
