/**
 * Dedicated Web Worker for PhantomKit imaging, ANTs WASM rigid registration,
 * browser-native DWI preprocessing (gradcheck, Patch2Self dwidenoise, MRtrix mrdegibbs,
 * ANTs N4 dwibiascorrect), optional rigid T1-to-DWI coregistration, inverse-affine
 * vial atlas + template propagation, 4D DWI WLLS tensor fitting (ADC/FA/b0-diff SNR),
 * and per-vial ROI statistics + per-volume Raw vs Preprocessed SNR/CNR.
 * Raw NIfTI volumes stay in this worker and never cross into Pyodide.
 */
import { createRegistration, inflateNifti } from '@neurodesk/registration';
import { loadDegibbs, sliceAxes } from '@neurodesk/degibbs';
import degibbsWasmUrl from '@neurodesk/degibbs/wasm?url';
import { loadDwidenoise } from '@neurodesk/dwidenoise';
import dwidenoiseWasmUrl from '@neurodesk/dwidenoise/wasm?url';
import { createN4, divideVolumes, rescaleBias } from '@neurodesk/n4';
import {
  buildDwiForegroundMask,
  buildMriRigidArgs,
  buildPetMovingMask,
  buildPetRigidArgs,
  checkDwiGradients,
  combineVialMasks,
  computeB0DiffSnr,
  computeSnrCnr,
  computeTemplateSimilarity,
  decodeNifti,
  extract3dVolume,
  extractVialStats,
  fitDiffusionTensorVolume,
  getPhantomSpec,
  getVialFormulations,
  gzipBytes,
  padSingleSliceVolume,
  regridLabelsNearest,
  regridVolumeNearest,
  stripNiftiExtension,
  writeFloat32Nifti,
  writeUint8Nifti,
} from '@neurodesk/phantomkit';

const NON_SIGNAL_ROLES = new Set(['adc', 'fa', 'vendor_adc', 'vendor_t1', 'vendor_t2', 'derived']);

let registrationPromise = null;
let degibbsPromise = null;
let dwidenoisePromise = null;
let n4Promise = null;
const assetCache = new Map();

function postLog(message, level = 'info') {
  self.postMessage({ type: 'log', message, level });
}

function postProgress(fraction, message) {
  self.postMessage({ type: 'progress', fraction, message });
}

async function loadRegistrationKernel(baseUrl) {
  if (!registrationPromise) {
    const moduleUrl = new URL('registration/syncro-registration.mjs', baseUrl).href;
    registrationPromise = import(/* @vite-ignore */ moduleUrl)
      .then(({ default: createModule }) =>
        createRegistration({
          createModule,
          onLog: (line) => {
            if (/Stage|Level|Elapsed|Total elapsed|Error|Exception|mask/i.test(line)) {
              postLog(`[ANTs] ${line}`);
            }
          },
        }),
      )
      .catch((error) => {
        registrationPromise = null;
        throw error;
      });
  }
  return registrationPromise;
}

async function loadDegibbsKernel() {
  if (!degibbsPromise) {
    degibbsPromise = loadDegibbs(fetch(degibbsWasmUrl)).catch((error) => {
      degibbsPromise = null;
      throw error;
    });
  }
  return degibbsPromise;
}

async function loadDwidenoiseKernel() {
  if (!dwidenoisePromise) {
    dwidenoisePromise = loadDwidenoise(fetch(dwidenoiseWasmUrl)).catch((error) => {
      dwidenoisePromise = null;
      throw error;
    });
  }
  return dwidenoisePromise;
}

async function loadN4Kernel(baseUrl) {
  if (!n4Promise) {
    const moduleUrl = new URL('n4/n4-bias.mjs', baseUrl).href;
    n4Promise = import(/* @vite-ignore */ moduleUrl)
      .then(({ default: createModule }) =>
        createN4({
          createModule,
          onLog: (line) => {
            if (/Shrink|Iteration|Elapsed|Error|Exception|Converg/i.test(line)) {
              postLog(`[N4] ${line}`);
            }
          },
        }),
      )
      .catch((error) => {
        n4Promise = null;
        throw error;
      });
  }
  return n4Promise;
}

async function fetchPinnedBytes(url, label) {
  if (assetCache.has(url)) {
    return assetCache.get(url);
  }
  const resp = await fetch(url);
  if (!resp.ok) {
    throw new Error(`Failed to fetch ${label} (HTTP ${resp.status}).`);
  }
  const bytes = new Uint8Array(await resp.arrayBuffer());
  assetCache.set(url, bytes);
  return bytes;
}

async function fetchPhantomTemplateBundle(spec) {
  postProgress(0.1, `Downloading ${spec.id} phantom template and vial atlas…`);
  const templateBytes = await fetchPinnedBytes(spec.templateUrl, `${spec.id} template`);
  const maskBytes = spec.maskUrl ? await fetchPinnedBytes(spec.maskUrl, `${spec.id} foreground mask`) : null;

  const entries = new Array(spec.vialAssets.length);
  let nextIdx = 0;
  let completed = 0;
  const workerCount = 6;
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (nextIdx < spec.vialAssets.length) {
        const idx = nextIdx;
        nextIdx += 1;
        const asset = spec.vialAssets[idx];
        const bytes = await fetchPinnedBytes(asset.url, `${spec.id} vial ${asset.vial}`);
        entries[idx] = { vial: asset.vial, bytes };
        completed += 1;
        postProgress(0.1 + 0.14 * (completed / spec.vialAssets.length), `Loaded ${completed}/${spec.vialAssets.length} ${spec.id} vial masks…`);
      }
    }),
  );

  const combined = await combineVialMasks(entries);
  postLog(`Combined ${spec.vialAssets.length} disjoint ${spec.id} vial masks (${combined.header.dims.slice(0, 3).join('×')}).`);
  return { templateBytes, maskBytes, combined };
}

async function preprocessDwiSeries(decodedRaw, item, dwiSteps, baseUrl, coverageWarnings, setStage) {
  const stepSet = new Set(Array.isArray(dwiSteps) ? dwiSteps : []);
  const appliedSteps = [];
  let gradcheck = null;
  let n4BiasFieldGz = null;

  if (stepSet.has('gradcheck')) {
    setStage(`DWI gradient check (${item.name})`);
    gradcheck = checkDwiGradients(item.bvals, item.bvecs || null);
    appliedSteps.push('gradcheck');
    postLog(
      `[gradcheck] ${item.name}: ${gradcheck.nB0} b0, ${gradcheck.nDw} DW, shells [${gradcheck.shells.join(', ')}], unique dirs=${gradcheck.uniqueDirections}, DTI rank=${gradcheck.tensorRankOk ? 'full' : 'deficient'}.`,
    );
    for (const w of gradcheck.warnings) {
      postLog(`[gradcheck] ${item.name}: ${w}`, 'warning');
      coverageWarnings.push(`[gradcheck] ${item.name}: ${w}`);
    }
  }

  const wantsVoxelModify = stepSet.has('dwidenoise') || stepSet.has('mrgibbs') || stepSet.has('dwibiascorrect');
  if (!wantsVoxelModify) {
    return {
      preprocDecoded: decodedRaw,
      modified: false,
      appliedSteps,
      gradcheck,
      dwiPreprocGz: null,
      n4BiasFieldGz: null,
    };
  }

  const [nx, ny, nz, ntRaw] = decodedRaw.dims;
  const nVols = Math.max(1, ntRaw || 1);
  const nvox = nx * ny * nz;
  let curData = Float32Array.from(decodedRaw.data);
  let modified = false;

  if (stepSet.has('dwidenoise')) {
    setStage(`Patch2Self DWI denoising (${item.name})`);
    postProgress(0.24, `Denoising DWI with Patch2Self (${item.name})…`);
    const engine = await loadDwidenoiseKernel();
    const dwCount = item.bvals.filter((b) => b >= engine.B0_THRESHOLD).length;
    if (dwCount < 2) {
      const msg = `${item.name}: Patch2Self denoising skipped (needs at least 2 diffusion-weighted volumes with b >= ${engine.B0_THRESHOLD}; found ${dwCount}).`;
      postLog(msg, 'warning');
      coverageWarnings.push(msg);
    } else {
      curData = engine.denoiseArray(curData, nvox, item.bvals, {
        onProgress: (done, total) => {
          postProgress(0.24 + 0.03 * (done / Math.max(1, total)), `Denoising DWI (${item.name}, ${Math.round((done / Math.max(1, total)) * 100)}%)…`);
        },
      });
      appliedSteps.push('dwidenoise');
      modified = true;
      postLog(`Applied Patch2Self DWI denoising to ${item.name} (${nVols} volumes).`);
    }
  }

  if (stepSet.has('mrgibbs')) {
    setStage(`MRtrix mrdegibbs unringing (${item.name})`);
    postProgress(0.27, `Removing Gibbs ringing with mrdegibbs (${item.name})…`);
    const { degibbs } = await loadDegibbsKernel();
    const axes = sliceAxes(item.sidecar?.SliceEncodingDirection);
    curData = degibbs(curData, [nx, ny, nz], nVols, { axes });
    appliedSteps.push('mrgibbs');
    modified = true;
    postLog(`Applied MRtrix mrdegibbs unringing to ${item.name} (in-plane axes [${axes.join(', ')}]).`);
  }

  if (stepSet.has('dwibiascorrect')) {
    setStage(`ANTs N4 bias-field correction (${item.name})`);
    if (Math.min(nx, ny, nz) < 4) {
      const msg = `${item.name}: ANTs N4 bias correction skipped (3D N4 requires at least 4 voxels per axis; image is ${nx}×${ny}×${nz}).`;
      postLog(msg, 'warning');
      coverageWarnings.push(msg);
    } else {
      postProgress(0.29, `Estimating ANTs N4 bias field (${item.name})…`);
      const curDecoded = { ...decodedRaw, data: curData };
      const fg = buildDwiForegroundMask(curDecoded, item.bvals, { thresholdFraction: 0.1 });
      if (fg.maskVoxels < 16) {
        const msg = `${item.name}: ANTs N4 bias correction skipped (foreground b0 mask has only ${fg.maskVoxels} voxels).`;
        postLog(msg, 'warning');
        coverageWarnings.push(msg);
      } else {
        const n4 = await loadN4Kernel(baseUrl);
        const { corrected, bias } = await n4.correct({ image: fg.b0MeanNifti, weight: fg.maskNifti });
        const correctedDec = await decodeNifti(corrected);
        const biasDec = await decodeNifti(bias);
        const { bias: scaledBias, multiplier } = rescaleBias(fg.b0MeanData, correctedDec.data, fg.maskData, biasDec.data);
        curData = divideVolumes(curData, nvox, nVols, scaledBias);
        n4BiasFieldGz = await gzipBytes(writeFloat32Nifti(fg.header3d, scaledBias));
        appliedSteps.push('dwibiascorrect');
        modified = true;
        postLog(`Applied ANTs N4 bias-field correction to ${item.name} (mask ${fg.maskVoxels} voxels, scale ${multiplier.toFixed(4)}).`);
      }
    }
  }

  const preprocDecoded = modified ? { ...decodedRaw, data: curData } : decodedRaw;
  const dwiPreprocGz = modified ? await gzipBytes(writeFloat32Nifti(decodedRaw, curData, [nx, ny, nz, nVols])) : null;
  return {
    preprocDecoded,
    modified,
    appliedSteps,
    gradcheck,
    dwiPreprocGz,
    n4BiasFieldGz,
  };
}

self.onmessage = async (event) => {
  const { id, type, payload } = event.data || {};
  if (type !== 'run') {
    return;
  }

  let currentStage = 'phantom QA initialization';
  const setStage = (label) => {
    currentStage = label;
  };

  try {
    const {
      baseUrl,
      phantomId,
      registrationMode,
      registrationPreset,
      petMaskThreshold,
      rayleighCorrection = false,
      dwiShell = 'all',
      dwiSteps = [],
      coregisterT1ToDwi = false,
      series,
      referenceIndex,
    } = payload;

    const spec = getPhantomSpec(phantomId);
    const formulations = getVialFormulations(spec.id);
    setStage(`loading ${spec.id} phantom templates`);
    const bundle = await fetchPhantomTemplateBundle(spec);

    const refItem = series[referenceIndex] || series[0];
    if (!refItem) {
      throw new Error('No reference image provided.');
    }

    setStage(`decoding ${refItem.name}`);
    const refDecoded = await decodeNifti(refItem.bytes);

    // Preprocess & fit raw 4D DWI series (with .bval) so if the DWI itself is the reference,
    // its mean b0 serves as the crisp 3D registration target.
    const dwiFitsByIndex = new Map();
    const coverageWarnings = [];
    const dwiAcquisitions = [];
    let dwiSummary = null;
    let computedAdcGz = null;
    let computedFaGz = null;
    let dwiPreprocGz = null;
    let dwiPreprocSeriesName = null;
    let n4BiasFieldGz = null;
    let n4BiasSeriesName = null;

    for (let sIdx = 0; sIdx < series.length; sIdx += 1) {
      const item = series[sIdx];
      if (item.role !== 'dwi' || !Array.isArray(item.bvals) || item.bvals.length < 2) {
        continue;
      }
      setStage(`decoding DWI ${item.name}`);
      const rawDecoded = sIdx === referenceIndex ? refDecoded : await decodeNifti(item.bytes);
      const prep = await preprocessDwiSeries(rawDecoded, item, dwiSteps, baseUrl, coverageWarnings, setStage);

      setStage(`fitting diffusion tensor (${item.name})`);
      postProgress(0.31, `Fitting diffusion model (${item.name})…`);
      const fit = fitDiffusionTensorVolume(prep.preprocDecoded, item.bvals, item.bvecs || null, {
        shellFilter: dwiShell,
        onProgress: (frac) => postProgress(0.31 + 0.05 * frac, `Fitting diffusion model (${item.name}, ${Math.round(frac * 100)}%)…`),
      });
      dwiFitsByIndex.set(sIdx, {
        rawDecoded: prep.modified ? rawDecoded : null,
        decoded: prep.preprocDecoded,
        modified: prep.modified,
        appliedSteps: prep.appliedSteps,
        gradcheck: prep.gradcheck,
        fit,
      });
      dwiAcquisitions.push({
        seriesId: item.id,
        seriesName: item.name,
        steps: prep.appliedSteps,
        modified: prep.modified,
        gradcheck: prep.gradcheck,
        t1CoregisteredToDwi: false,
      });
      postLog(
        `DWI ${item.name}: ${fit.method} (${fit.nB0} b0 <= ${fit.b0Threshold}, ${fit.nDw} DW, shells [${fit.shells.join(', ')}], shell=${fit.shell}, ${fit.fittedVoxels} fitted voxels).`,
      );
      if (fit.fallbackReason) {
        postLog(`${item.name}: ${fit.fallbackReason}`, 'warning');
        coverageWarnings.push(`${item.name}: ${fit.fallbackReason}`);
      }
      if (!dwiSummary) {
        dwiSummary = {
          seriesName: item.name,
          method: fit.method,
          hasTensorMetrics: fit.hasTensorMetrics,
          b0Threshold: fit.b0Threshold,
          shell: fit.shell,
          shells: fit.shells,
          nB0: fit.nB0,
          nDw: fit.nDw,
          fittedVoxels: fit.fittedVoxels,
        };
        computedAdcGz = await gzipBytes(fit.adcNifti);
        computedFaGz = fit.faNifti ? await gzipBytes(fit.faNifti) : null;
      }
      if (prep.dwiPreprocGz && !dwiPreprocGz) {
        dwiPreprocGz = prep.dwiPreprocGz;
        dwiPreprocSeriesName = item.name;
      }
      if (prep.n4BiasFieldGz && !n4BiasFieldGz) {
        n4BiasFieldGz = prep.n4BiasFieldGz;
        n4BiasSeriesName = item.name;
      }
    }

    const ref3dBytes = dwiFitsByIndex.has(referenceIndex)
      ? dwiFitsByIndex.get(referenceIndex).fit.b0MeanNifti
      : extract3dVolume(refDecoded, 0);
    const ref3dDecoded = await decodeNifti(ref3dBytes);
    const refPadded = padSingleSliceVolume(ref3dDecoded);
    const movingForReg = refPadded.niftiBytes;
    if (refPadded.padded) {
      postLog(`Padded single-slice reference ${refItem.name} to 3 slices for 3D registration.`);
    }

    let warpedReferenceGz = null;
    let templateScannerSpaceGz = null;
    let t1InDwiGz = null;
    let dwiVialAtlasGz = null;
    let subjectVialAtlasDecoded;
    let subjectVialAtlasGz;
    let affineMatBytes = null;
    let antsRegKernel = null;
    let templateInRefData = null;
    const dwiAtlasByIndex = new Map();

    if (registrationMode === 'rigid') {
      setStage('loading ANTs 2.6.2 registration kernel');
      postProgress(0.38, 'Loading ANTs 2.6.2 WebAssembly kernel…');
      antsRegKernel = await loadRegistrationKernel(baseUrl);
      const reg = antsRegKernel;
      const fixedNii = await inflateNifti(bundle.templateBytes);

      let regResult;
      if (spec.modality === 'pet') {
        setStage('ANTs masked PET rigid registration');
        postProgress(0.44, 'Building PET foreground mask and running masked rigid MI registration…');
        const petPrep = buildPetMovingMask(await decodeNifti(movingForReg), Number(petMaskThreshold) || 0.15);
        postLog(
          `PET moving foreground mask: ${petPrep.maskVoxels} voxels above ${(Number(petMaskThreshold) || 0.15) * 100}% of max (${petPrep.maxVal.toPrecision(4)}).`,
        );
        const fixedMaskNii = await inflateNifti(bundle.maskBytes);
        const maskDir = `/pet-masks-${id}`;
        reg.FS.mkdirTree(maskDir);
        const fixedMaskPath = `${maskDir}/fixed_mask.nii`;
        const movingMaskPath = `${maskDir}/moving_mask.nii`;
        const normMovingPath = `${maskDir}/moving_norm.nii`;
        reg.FS.writeFile(fixedMaskPath, fixedMaskNii);
        reg.FS.writeFile(movingMaskPath, petPrep.maskNifti);
        reg.FS.writeFile(normMovingPath, petPrep.normalisedNifti);
        try {
          regResult = reg.registerWithArgs({
            fixed: fixedNii,
            moving: movingForReg,
            transformNames: ['0GenericAffine.mat'],
            buildArgs: (fixedPath, movingPath, prefix, outPath) =>
              buildPetRigidArgs({
                fixedPath,
                movingPath,
                normalisedMovingPath: normMovingPath,
                fixedMaskPath,
                movingMaskPath,
                prefix,
                outPath,
                preset: registrationPreset,
                seed: 42,
              }),
          });
        } finally {
          for (const p of [fixedMaskPath, movingMaskPath, normMovingPath]) {
            try { reg.FS.unlink(p); } catch { /* ignore */ }
          }
          try { reg.FS.rmdir(maskDir); } catch { /* ignore */ }
        }
      } else {
        setStage(`ANTs MRI rigid registration (${spec.id})`);
        postProgress(0.44, `Running ANTs rigid registration to ${spec.id} template…`);
        regResult = reg.registerWithArgs({
          fixed: fixedNii,
          moving: movingForReg,
          transformNames: ['0GenericAffine.mat'],
          buildArgs: (fixedPath, movingPath, prefix, outPath) =>
            buildMriRigidArgs({
              fixedPath,
              movingPath,
              prefix,
              outPath,
              preset: registrationPreset,
              seed: 42,
            }),
        });
      }

      affineMatBytes = regResult.transforms['0GenericAffine.mat'];
      if (!affineMatBytes || !affineMatBytes.length) {
        throw new Error('ANTs rigid registration did not produce 0GenericAffine.mat.');
      }
      warpedReferenceGz = await gzipBytes(regResult.warped);
      postLog(`Rigid registration complete (0GenericAffine.mat: ${affineMatBytes.length} bytes).`);

      setStage('inverse-affine atlas and template propagation');
      postProgress(0.64, 'Propagating labeled vial atlas and template to scanner space (inverse affine)…');
      const warpedAtlasGz = reg.applyTransforms({
        fixed: ref3dBytes,
        moving: bundle.combined.niftiBytes,
        transforms: [{ name: '0GenericAffine.mat', bytes: affineMatBytes, invert: true }],
        interpolation: 'nearest',
        fill: 0,
      });
      subjectVialAtlasDecoded = await decodeNifti(warpedAtlasGz);
      const cleanLabels = new Uint8Array(subjectVialAtlasDecoded.data.length);
      for (let i = 0; i < cleanLabels.length; i += 1) {
        cleanLabels[i] = Math.max(0, Math.min(spec.vials.length, Math.round(subjectVialAtlasDecoded.data[i])));
      }
      subjectVialAtlasGz = await gzipBytes(writeUint8Nifti(subjectVialAtlasDecoded, cleanLabels, spec.vials.length));
      subjectVialAtlasDecoded = { ...subjectVialAtlasDecoded, data: Float32Array.from(cleanLabels) };

      // applyTransforms() already returns gzip-compressed .nii.gz bytes (do NOT gzip a second time).
      const scannerTemplateGz = reg.applyTransforms({
        fixed: ref3dBytes,
        moving: fixedNii,
        transforms: [{ name: '0GenericAffine.mat', bytes: affineMatBytes, invert: true }],
        interpolation: 'linear',
        fill: 0,
      });
      templateScannerSpaceGz = new Uint8Array(scannerTemplateGz);
      const scannerTemplateDecoded = await decodeNifti(templateScannerSpaceGz);
      templateInRefData = scannerTemplateDecoded.data;
      postLog('Exported TemplatePhantom_ScannerSpace.nii.gz via inverse affine.');
    } else {
      setStage('regridding template vial atlas');
      postProgress(0.55, 'Skipping registration; regridding template vial atlas onto reference grid…');
      const templateAtlasDecoded = await decodeNifti(bundle.combined.niftiBytes);
      const regridded = regridLabelsNearest(templateAtlasDecoded, ref3dDecoded);
      subjectVialAtlasGz = await gzipBytes(writeUint8Nifti(ref3dDecoded, regridded, spec.vials.length));
      subjectVialAtlasDecoded = {
        ...ref3dDecoded,
        dims: [ref3dDecoded.dims[0], ref3dDecoded.dims[1], ref3dDecoded.dims[2], 1],
        data: Float32Array.from(regridded),
      };
      const templateDecoded = await decodeNifti(bundle.templateBytes);
      templateInRefData = regridVolumeNearest(templateDecoded, ref3dDecoded);
    }

    const templateSimilarity = templateInRefData
      ? computeTemplateSimilarity(ref3dDecoded.data, templateInRefData)
      : null;
    if (templateSimilarity) {
      const summary = `Template similarity (${spec.id}): foreground Dice=${templateSimilarity.foregroundDice.toFixed(3)}, r=${templateSimilarity.pearsonR.toFixed(3)}, NMI=${templateSimilarity.nmi.toFixed(3)}.`;
      postLog(summary, templateSimilarity.lowFit ? 'warning' : 'info');
      if (templateSimilarity.lowFit) {
        coverageWarnings.push(
          `Low template alignment for ${spec.id} (Dice ${templateSimilarity.foregroundDice.toFixed(2)}, r ${templateSimilarity.pearsonR.toFixed(2)}, NMI ${templateSimilarity.nmi.toFixed(2)}): the scan may not match this phantom or registration failed; inspect the vial overlay before trusting these measurements.`,
        );
      }
    }

    // Optional rigid T1-to-DWI coregistration: strictly requires a structural T1 reference (`role === 'reference'`).
    if (coregisterT1ToDwi && dwiFitsByIndex.size > 0 && refItem.role === 'reference' && !dwiFitsByIndex.has(referenceIndex)) {
      if (!antsRegKernel) {
        setStage('loading ANTs 2.6.2 registration kernel for T1-to-DWI coregistration');
        antsRegKernel = await loadRegistrationKernel(baseUrl);
      }
      for (const [dIdx, dwiPack] of dwiFitsByIndex.entries()) {
        const dwiItem = series[dIdx];
        setStage(`ANTs rigid T1-to-DWI coregistration (${dwiItem.name})`);
        postProgress(0.7, `Coregistering ${refItem.name} to DWI (${dwiItem.name}) with ANTs rigid…`);
        const b0Padded = padSingleSliceVolume(await decodeNifti(dwiPack.fit.b0MeanNifti));
        const b0ToT1Res = antsRegKernel.registerWithArgs({
          fixed: movingForReg,
          moving: b0Padded.niftiBytes,
          transformNames: ['0GenericAffine.mat'],
          buildArgs: (fixedPath, movingPath, prefix, outPath) =>
            buildMriRigidArgs({
              fixedPath,
              movingPath,
              prefix,
              outPath,
              preset: registrationPreset,
              seed: 42,
            }),
        });
        const b0ToT1Mat = b0ToT1Res.transforms['0GenericAffine.mat'];
        if (!b0ToT1Mat || !b0ToT1Mat.length) {
          throw new Error(`T1-to-DWI rigid coregistration failed for ${dwiItem.name}.`);
        }

        // applyTransforms() already returns gzip-compressed .nii.gz bytes (do NOT double-gzip).
        const t1InDwiOutGz = antsRegKernel.applyTransforms({
          fixed: dwiPack.fit.b0MeanNifti,
          moving: ref3dBytes,
          transforms: [{ name: 'b0ToT1.mat', bytes: b0ToT1Mat, invert: true }],
          interpolation: 'linear',
          fill: 0,
        });

        const dwiLabelsGz = affineMatBytes
          ? antsRegKernel.applyTransforms({
              fixed: dwiPack.fit.b0MeanNifti,
              moving: bundle.combined.niftiBytes,
              transforms: [
                { name: 'b0ToT1.mat', bytes: b0ToT1Mat, invert: true },
                { name: 'templateToT1.mat', bytes: affineMatBytes, invert: true },
              ],
              interpolation: 'nearest',
              fill: 0,
            })
          : antsRegKernel.applyTransforms({
              fixed: dwiPack.fit.b0MeanNifti,
              moving: writeUint8Nifti(
                subjectVialAtlasDecoded,
                Uint8Array.from(subjectVialAtlasDecoded.data),
                spec.vials.length,
              ),
              transforms: [{ name: 'b0ToT1.mat', bytes: b0ToT1Mat, invert: true }],
              interpolation: 'nearest',
              fill: 0,
            });
        const dwiLabelsDec = await decodeNifti(dwiLabelsGz);
        const dwiLabels = new Uint8Array(dwiLabelsDec.data.length);
        for (let i = 0; i < dwiLabels.length; i += 1) {
          dwiLabels[i] = Math.max(0, Math.min(spec.vials.length, Math.round(dwiLabelsDec.data[i])));
        }
        dwiAtlasByIndex.set(dIdx, dwiLabels);
        const acq = dwiAcquisitions.find((a) => a.seriesId === dwiItem.id);
        if (acq) acq.t1CoregisteredToDwi = true;

        if (!t1InDwiGz) {
          t1InDwiGz = new Uint8Array(t1InDwiOutGz);
          dwiVialAtlasGz = await gzipBytes(writeUint8Nifti(dwiLabelsDec, dwiLabels, spec.vials.length));
          postLog(`Rigid T1-to-DWI coregistration complete for ${dwiItem.name} (exported T1_in_DWI_space.nii.gz and DWI-space vial atlas).`);
        } else {
          postLog(`Rigid T1-to-DWI coregistration complete for ${dwiItem.name} (applied coregistered vial masks).`);
        }
      }
    }

    setStage('extracting per-vial ROI statistics');
    postProgress(0.76, `Extracting per-vial ROI statistics across ${series.length} series…`);
    const seriesStats = [];
    const snrSignalStats = [];
    const rawSnrSignalStats = [];
    let hasRawVsPreprocDwi = false;
    let diffSnr = null;
    let rawDiffSnr = null;
    let diffSnrSeriesName = null;

    const annotateRows = (rows, stripSnr = false) =>
      rows.map((row) => ({
        ...row,
        snr: stripSnr ? null : row.snr,
        formulation: formulations.get(row.vial.toUpperCase()) || '',
      }));

    const checkReferenceOverlap = (rows, seriesName) => {
      const nonNoise = rows.filter((r) => r.vial.toLowerCase() !== 'noise');
      const measured = nonNoise.filter((r) => r.count > 0);
      if (measured.length === 0) {
        throw new Error(
          `Zero ${spec.id} phantom vials overlapped the reference scan (${seriesName}). Check the selected phantom model or enable rigid registration.`,
        );
      }
      const emptyVials = nonNoise.filter((r) => r.count === 0).map((r) => r.vial);
      if (emptyVials.length > 0) {
        coverageWarnings.push(
          `${emptyVials.length} vial(s) had zero overlap on ${seriesName} (${emptyVials.join(', ')}); inspect the vial overlay in the viewer.`,
        );
      }
    };

    for (let sIdx = 0; sIdx < series.length; sIdx += 1) {
      const item = series[sIdx];
      const dwiPack = dwiFitsByIndex.get(sIdx);
      const decoded = dwiPack ? dwiPack.decoded : sIdx === referenceIndex ? refDecoded : await decodeNifti(item.bytes);
      const labelsOnContrast = dwiAtlasByIndex.get(sIdx) || regridLabelsNearest(subjectVialAtlasDecoded, decoded);

      if (dwiPack) {
        const { fit, rawDecoded, modified } = dwiPack;
        const dwiStem = stripNiftiExtension(item.name);
        const adcDecoded = { ...fit.header3d, data: fit.adcData };
        const b0Decoded = { ...fit.header3d, data: fit.b0MeanData };

        const b0Rows = annotateRows(extractVialStats(b0Decoded, labelsOnContrast, spec.vials, { rayleighCorrection }), false);
        if (sIdx === referenceIndex) {
          checkReferenceOverlap(b0Rows, item.name);
        }
        seriesStats.push({
          id: `${item.id}-b0`,
          name: `${dwiStem} (${modified ? 'preproc ' : ''}mean b0)`,
          role: 'dwi',
          ambiguous: false,
          paramMs: null,
          volumeIndex: 0,
          totalVolumes: 1,
          rows: b0Rows,
        });

        // Compute per-volume SNR/CNR across EVERY acquired DWI frame (0..nVols-1) for both preprocessed and raw DWI.
        const nDwiVols = Math.max(1, decoded.dims[3] || 1);
        for (let volIdx = 0; volIdx < nDwiVols; volIdx += 1) {
          const procVolRows = annotateRows(
            extractVialStats(decoded, labelsOnContrast, spec.vials, { volumeIndex: volIdx, rayleighCorrection }),
            false,
          );
          const volEntry = {
            id: `${item.id}-vol`,
            name: `${dwiStem} (b=${Math.round(item.bvals[volIdx] ?? 0)})`,
            role: 'dwi',
            volumeIndex: volIdx,
            totalVolumes: nDwiVols,
            rows: procVolRows,
          };
          snrSignalStats.push(volEntry);

          if (modified && rawDecoded) {
            hasRawVsPreprocDwi = true;
            const rawVolRows = annotateRows(
              extractVialStats(rawDecoded, labelsOnContrast, spec.vials, { volumeIndex: volIdx, rayleighCorrection }),
              false,
            );
            rawSnrSignalStats.push({
              ...volEntry,
              rows: rawVolRows,
            });
          } else {
            rawSnrSignalStats.push(volEntry);
          }
        }

        // Parametric ADC/FA maps never report noise-ROI SNR; unfitted NaN voxels are skipped by extractVialStats.
        const adcRows = annotateRows(extractVialStats(adcDecoded, labelsOnContrast, spec.vials, { rayleighCorrection: false }), true);
        seriesStats.push({
          id: `${item.id}-adc`,
          name: `${dwiStem}_ADC.nii.gz`,
          role: 'adc',
          computed: true,
          ambiguous: false,
          paramMs: null,
          volumeIndex: 0,
          totalVolumes: 1,
          rows: adcRows,
        });

        if (fit.faData) {
          const faDecoded = { ...fit.header3d, data: fit.faData };
          const faRows = annotateRows(extractVialStats(faDecoded, labelsOnContrast, spec.vials, { rayleighCorrection: false }), true);
          seriesStats.push({
            id: `${item.id}-fa`,
            name: `${dwiStem}_FA.nii.gz`,
            role: 'fa',
            computed: true,
            ambiguous: false,
            paramMs: null,
            volumeIndex: 0,
            totalVolumes: 1,
            rows: faRows,
          });
        }

        const curDiffSnr = computeB0DiffSnr(decoded, labelsOnContrast, spec.vials, item.bvals);
        const acq = dwiAcquisitions.find((a) => a.seriesId === item.id);
        if (acq) acq.hasDiffSnr = Boolean(curDiffSnr);
        if (curDiffSnr && !diffSnr) {
          diffSnr = curDiffSnr;
          diffSnrSeriesName = item.name;
          postLog(`Computed b0 difference SNR for ${item.name} across ${diffSnr.n_b0} b0 volumes (${Object.keys(diffSnr.pairs).length} pairs).`);
          if (modified && rawDecoded) {
            rawDiffSnr = computeB0DiffSnr(rawDecoded, labelsOnContrast, spec.vials, item.bvals);
          }
        }
      } else {
        const isNonSignal = NON_SIGNAL_ROLES.has(item.role);
        const nVols = Math.max(1, decoded.dims[3] || 1);
        const perFrame = Array.isArray(item.paramTimesMs) && item.paramTimesMs.length === nVols ? item.paramTimesMs : null;
        for (let volIdx = 0; volIdx < nVols; volIdx += 1) {
          const rows = annotateRows(
            extractVialStats(decoded, labelsOnContrast, spec.vials, {
              volumeIndex: volIdx,
              rayleighCorrection: !isNonSignal && rayleighCorrection,
            }),
            isNonSignal,
          );
          const entry = {
            id: item.id,
            name: item.name,
            role: item.role,
            ambiguous: Boolean(item.ambiguous),
            paramMs: perFrame ? perFrame[volIdx] : item.paramMs,
            hasPerFrameTimes: Boolean(perFrame),
            volumeIndex: volIdx,
            totalVolumes: nVols,
            rows,
          };
          seriesStats.push(entry);
          if (!isNonSignal) {
            snrSignalStats.push(entry);
            rawSnrSignalStats.push(entry);
          }
          if (sIdx === referenceIndex && volIdx === 0) {
            checkReferenceOverlap(rows, item.name);
          }
        }
      }
      postProgress(0.76 + 0.14 * ((sIdx + 1) / series.length), `Measured ${item.name}…`);
    }

    // Restrict SNR/CNR strictly to raw signal contrasts (never parametric ADC/FA/vendor or derived maps).
    const snrCnr = computeSnrCnr(snrSignalStats, { rayleighCorrection });
    const rawSnrCnr = hasRawVsPreprocDwi ? computeSnrCnr(rawSnrSignalStats, { rayleighCorrection }) : null;

    const anyPreproc = dwiAcquisitions.some((a) => a.steps.length > 0 || a.t1CoregisteredToDwi);
    const dwiPreprocessing = anyPreproc
      ? {
          steps: Array.from(new Set(dwiAcquisitions.flatMap((a) => a.steps))),
          modified: dwiAcquisitions.some((a) => a.modified),
          t1CoregisteredToDwi: dwiAcquisitions.some((a) => a.t1CoregisteredToDwi),
          exportedPreprocSeries: dwiPreprocSeriesName,
          exportedN4Series: n4BiasSeriesName,
          diffSnrSeries: diffSnrSeriesName,
          gradcheck: dwiAcquisitions.find((a) => a.gradcheck)?.gradcheck || null,
          acquisitions: dwiAcquisitions,
        }
      : null;

    const transfers = [subjectVialAtlasGz.buffer];
    if (warpedReferenceGz) transfers.push(warpedReferenceGz.buffer);
    if (templateScannerSpaceGz) transfers.push(templateScannerSpaceGz.buffer);
    if (t1InDwiGz) transfers.push(t1InDwiGz.buffer);
    if (dwiVialAtlasGz) transfers.push(dwiVialAtlasGz.buffer);
    if (affineMatBytes) transfers.push(affineMatBytes.buffer);
    if (computedAdcGz) transfers.push(computedAdcGz.buffer);
    if (computedFaGz) transfers.push(computedFaGz.buffer);
    if (dwiPreprocGz) transfers.push(dwiPreprocGz.buffer);
    if (n4BiasFieldGz) transfers.push(n4BiasFieldGz.buffer);

    self.postMessage(
      {
        type: 'result',
        id,
        result: {
          phantom: spec.id,
          subjectVialAtlasGz,
          dwiVialAtlasGz,
          warpedReferenceGz,
          templateScannerSpaceGz,
          t1InDwiGz,
          affineMatBytes,
          computedAdcGz,
          computedFaGz,
          dwiPreprocGz,
          n4BiasFieldGz,
          dwiSummary,
          dwiPreprocessing,
          snrCnr,
          rawSnrCnr,
          diffSnr,
          rawDiffSnr,
          seriesStats,
          templateSimilarity,
          coverageWarnings,
        },
      },
      transfers,
    );
  } catch (error) {
    const message =
      typeof error === 'number'
        ? `${currentStage} failed internally (WASM C++ exception). Check phantom selection, image dimensions, and overlap in the processing log.`
        : error?.message || String(error);
    self.postMessage({
      type: 'error',
      id,
      error: message,
    });
  }
};
