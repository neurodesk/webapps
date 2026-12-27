// OpenADS + StrokeView Web Worker: runs SynthStrip, ANTs MNI152 registration,
// DAGMNet DWI & PWI 16-pass segmentation, 4D PWI -> TTP mapping, JHU-ICBM atlas
// quantification, 29 Random Forest ONNX classifiers, exact TreeSHAP, and StrokeView
// 1,861-patient UMAP cohort projection entirely client-side.
import * as ort from 'onnxruntime-web/wasm';
import wasmURL from 'onnxruntime-web/ort-wasm-simd-threaded.wasm?url';
import wasmModuleURL from 'onnxruntime-web/ort-wasm-simd-threaded.mjs?url';
import { fetchModel } from '@neurodesk/webapp-components/worker';
import { reportModels } from './report-models.js';
import { createRegistration, inflateNifti } from '@neurodesk/registration';
import { runSynthstrip } from '@neurodesk/synthstrip';
import { createBrowserSession } from '@neurodesk/synthstrip/browser';
import { SYNTHSTRIP_MODEL } from '@neurodesk/synthstrip/model';
import {
  assetIntegrity,
  loadNiftiBytes,
  loadNifti4DBytes,
  loadNifti4DRawBytes,
  reorientVolume4DToRAS,
  assertMatchingGeometry,
  extractFrame3D,
  writeNiftiFloat32,
  writeNiftiGz,
  maskVolume,
  parseBvals,
  parseBvalFromJson,
  extractDwiB0From4D,
  resolveAdcBValue,
  prepareDwiAdc,
  runDagmnetDwi,
  runDagmnetPwi,
  sliceTimeCorrection,
  computeTtpVolume,
  computeSymClassicPrior,
  TTP_DEFAULTS,
  ATLAS_SPECS,
  OPENADS_LIMITATION_NOTICE,
  VENTRICLES_SPEC,
  computeLesionVolumes,
  computeIcvMl,
  computeMismatch,
  computeAtlasOverlap,
  computeVentricleFeatures,
  computeQfvVectors,
  buildRfFeatureRequests,
  buildQfvCsv,
  buildLesionLoadCsv,
  buildRadiologicalReportText,
  decodeForestBinary,
  evaluateAtlasShap,
} from '@neurodesk/openads';

ort.env.wasm.wasmPaths = { wasm: wasmURL, mjs: wasmModuleURL };
ort.env.wasm.numThreads = self.crossOriginIsolated ? Math.min(4, navigator.hardwareConcurrency || 1) : 1;

const progress = (value, message) => self.postMessage({ type: 'progress', value, message });
const log = (message) => self.postMessage({ type: 'log', message: String(message) });

const bytesCache = new Map();
const jsonCache = new Map();
const niftiCache = new Map();
const rfSessionCache = new Map();
let antsPromise = null;

async function fetchVerifiedBytes(relPath, onProgress) {
  if (bytesCache.has(relPath)) return bytesCache.get(relPath);
  const spec = assetIntegrity(relPath);
  const bytes = await fetchModel(spec, { onProgress });
  bytesCache.set(relPath, bytes);
  return bytes;
}

async function fetchVerifiedJson(relPath) {
  if (jsonCache.has(relPath)) return jsonCache.get(relPath);
  const bytes = await fetchVerifiedBytes(relPath);
  const parsed = JSON.parse(new TextDecoder().decode(bytes));
  jsonCache.set(relPath, parsed);
  return parsed;
}

async function fetchVerifiedNifti(relPath) {
  if (niftiCache.has(relPath)) return niftiCache.get(relPath);
  const bytes = await fetchVerifiedBytes(relPath);
  const vol = await loadNiftiBytes(bytes);
  niftiCache.set(relPath, vol);
  return vol;
}

function getAnts(assetBase) {
  if (!antsPromise) {
    const modUrl = new URL('registration/syncro-registration.mjs', assetBase).href;
    antsPromise = import(/* @vite-ignore */ modUrl).then(({ default: createModule }) =>
      createRegistration({ createModule, onLog: (msg) => log(`[ANTs] ${msg}`) }),
    );
  }
  return antsPromise;
}

function flatToMat4(flat) {
  return [
    [flat[0], flat[1], flat[2], flat[3]],
    [flat[4], flat[5], flat[6], flat[7]],
    [flat[8], flat[9], flat[10], flat[11]],
    [flat[12], flat[13], flat[14], flat[15]],
  ];
}

async function stripBrain(vol, baseProgress, span) {
  log(`Running SynthStrip on ${vol.dims.join('×')} volume`);
  const cleanData = new Float32Array(vol.voxels.length);
  for (let i = 0; i < vol.voxels.length; i++) {
    cleanData[i] = Number.isFinite(vol.voxels[i]) ? vol.voxels[i] : 0;
  }
  const result = await runSynthstrip({
    volume: {
      dims: vol.dims,
      pixdim: vol.pixdim,
      data: cleanData,
      affine: flatToMat4(vol.affine),
    },
    async loadModel() {
      const { url, bytes, sha256 } = SYNTHSTRIP_MODEL;
      const model = await fetchModel(
        { url, integrity: { bytes, sha256 } },
        { onProgress: ({ fraction }) => progress(baseProgress + span * 0.25 * (fraction || 0), 'Downloading SynthStrip…') },
      );
      return { bytes: model, hash: sha256 };
    },
    createSession: (bytes, dims) => createBrowserSession(bytes, dims, ort, { asset: SYNTHSTRIP_MODEL }),
    Tensor: ort.Tensor,
    onProgress: (frac, msg) => progress(baseProgress + span * (0.25 + 0.75 * frac), msg || 'Skull stripping…'),
  });
  return result.mask.data;
}

function openAdsAffineArgs(fixed, moving, prefix, out) {
  return [
    '--dimensionality', '3',
    '--float', '1',
    '--random-seed', '42',
    '-r', `[${fixed},${moving},1]`,
    '--metric', `mattes[${fixed},${moving},1,32,regular,0.2]`,
    '--transform', 'Affine[0.25]',
    '--convergence', '2100x1200x1200x10',
    '--smoothing-sigmas', '3x2x1x0',
    '--shrink-factors', '6x4x2x1',
    '-u', '0',
    '-z', '1',
    '--output', `[${prefix},${out}]`,
    '-x', '[NA,NA]',
    '--write-composite-transform', '0',
  ];
}

function openAdsSynArgs(fixed, moving, prefix, out) {
  return [
    '--dimensionality', '3',
    '--float', '1',
    '--random-seed', '42',
    '-r', `[${fixed},${moving},1]`,
    '--metric', `mattes[${fixed},${moving},1,32,regular,0.2]`,
    '--transform', 'Affine[0.25]',
    '--convergence', '2100x1200x1200x0',
    '--smoothing-sigmas', '3x2x1x0',
    '--shrink-factors', '4x2x2x1',
    '-x', '[NA,NA]',
    '--metric', `mattes[${fixed},${moving},1,32]`,
    '--transform', 'SyN[0.2,3,0]',
    '--convergence', '[60x30x15,1e-7,8]',
    '--smoothing-sigmas', '2x1x0',
    '--shrink-factors', '4x2x1',
    '-u', '0',
    '-z', '1',
    '--output', `[${prefix},${out}]`,
    '-x', '[NA,NA]',
    '--write-composite-transform', '0',
  ];
}

async function runRfClassifier({ modelPath, features }, bytes) {
  let session = rfSessionCache.get(modelPath);
  if (!session) {
    session = await ort.InferenceSession.create(bytes, { executionProviders: ['wasm'] });
    rfSessionCache.set(modelPath, session);
  }
  const input = new ort.Tensor('float32', Float32Array.from(features), [1, features.length]);
  let outputs;
  try {
    outputs = await session.run({ [session.inputNames[0]]: input });
    const labelRaw = Number(outputs[session.outputNames[0]].data[0]);
    const probOut = session.outputNames.length > 1 ? outputs[session.outputNames[1]] : null;
    let prob = null;
    if (probOut?.data && probOut.data.length) {
      prob = probOut.data.length >= 2 ? Number(probOut.data[1]) : Number(probOut.data[0]);
    }
    return {
      predict: labelRaw === 1 ? 'AFFECTED' : 'NORMAL',
      probability: prob != null && Number.isFinite(prob) ? Math.round(prob * 1000) / 1000 : null,
    };
  } finally {
    input.dispose();
    for (const out of Object.values(outputs || {})) out.dispose();
  }
}

async function runReportingPipeline({
  subjectId,
  modality = 'DWI',
  lesionVol,
  adcMniVol = null,
  brainMaskVol = null,
  mismatch = null,
  spaceLabel = 'MNI152',
  nativeVolumeMl = null,
  runShap = true,
  baseProgress = 0.65,
  span = 0.35,
}) {
  progress(baseProgress, 'Computing lesion volumes and JHU-ICBM atlas overlap…');
  const volumes = computeLesionVolumes(lesionVol.voxels, lesionVol.dims, lesionVol.pixdim);
  const icvMl = computeIcvMl(brainMaskVol?.voxels ?? null, lesionVol.dims, lesionVol.pixdim);

  const atlasStats = {};
  for (const [key, spec] of Object.entries(ATLAS_SPECS)) {
    const [atlasVol, lookup] = await Promise.all([
      fetchVerifiedNifti(spec.niftiPath),
      fetchVerifiedJson(spec.lookupPath),
    ]);
    atlasStats[key] = computeAtlasOverlap(
      volumes.binaryMask,
      lesionVol.dims,
      atlasVol.voxels,
      atlasVol.dims,
      lookup,
      { maskAffine: lesionVol.affine, atlasAffine: atlasVol.affine },
    );
  }

  let ventricles = null;
  if (adcMniVol && brainMaskVol) {
    const [ventVol, ventLookup] = await Promise.all([
      fetchVerifiedNifti(VENTRICLES_SPEC.niftiPath),
      fetchVerifiedJson(VENTRICLES_SPEC.lookupPath),
    ]);
    ventricles = computeVentricleFeatures(
      adcMniVol.voxels,
      brainMaskVol.voxels,
      adcMniVol.dims,
      ventVol.voxels,
      ventVol.dims,
      ventLookup,
      VENTRICLES_SPEC.adcThreshold,
      {
        adcAffine: adcMniVol.affine,
        brainMaskDims: brainMaskVol.dims,
        brainMaskAffine: brainMaskVol.affine,
        ventAffine: ventVol.affine,
      },
    );
  }

  const qfv = computeQfvVectors(atlasStats, volumes.totalMl);
  const rfRequests = buildRfFeatureRequests(atlasStats, volumes.totalMl, lesionVol.pixdim, ventricles);

  progress(baseProgress + span * 0.25, 'Running 29 OpenADS Random Forest classifiers…');
  const interpretation = { vascular: [], lobe: [], aspects: [] };
  const totalModels =
    rfRequests.vascular.length +
    rfRequests.lobe.length +
    rfRequests.aspects.length +
    (rfRequests.hydrocephalus ? 1 : 0);
  let completed = 0;

  for (const cat of ['vascular', 'lobe', 'aspects']) {
    const models = reportModels(rfRequests[cat], req => fetchVerifiedBytes(req.modelPath));
    for await (const [req, bytes] of models) {
      const res = await runRfClassifier(req, bytes);
      interpretation[cat].push({
        region: req.region,
        volumeMl: Math.round(req.volumeMl * 1000) / 1000,
        ...res,
      });
      completed++;
      progress(
        baseProgress + span * (0.25 + 0.35 * (completed / Math.max(1, totalModels))),
        `Scoring regional classifiers (${completed}/${totalModels})…`,
      );
    }
  }

  let hydrocephalus = null;
  if (rfRequests.hydrocephalus) {
    const req = rfRequests.hydrocephalus;
    hydrocephalus = await runRfClassifier(req, await fetchVerifiedBytes(req.modelPath));
    completed++;
  }

  const shap = {};
  if (runShap) {
    progress(baseProgress + span * 0.65, 'Computing exact TreeSHAP feature attributions…');
    const shapCategories = [
      ['vascular', 'vascular', qfv.vascular],
      ['lobe', 'lobe', qfv.lobe],
      ['aspects', 'aspects', qfv.aspects],
      ['aspectpc', 'aspectspc', qfv.aspectpc],
    ];
    for (const [atlasKey, dir, qfvEntry] of shapCategories) {
      if (!qfvEntry) continue;
      try {
        const manifest = await fetchVerifiedJson(`models/aa-shap/${dir}/manifest.json`);
        const forestsByRoi = new Map();
        const entries = manifest.models.filter(entry => entry.kind !== 'linear' && entry.file);
        const models = reportModels(entries, entry => fetchVerifiedBytes(`models/aa-shap/${dir}/${entry.file}`));
        for await (const [entry, buf] of models) {
          const ab = buf instanceof ArrayBuffer ? buf : buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
          forestsByRoi.set(entry.roi, decodeForestBinary(ab, entry));
        }
        const qfvMap = new Map([['volml', qfvEntry.logml], ['logvol', qfvEntry.logml]]);
        qfvEntry.labels.forEach((lbl, idx) => qfvMap.set(lbl, qfvEntry.values[idx]));
        shap[atlasKey] = evaluateAtlasShap({ atlasKey, manifest, forestsByRoi, qfvMap });
      } catch (err) {
        log(`TreeSHAP (${atlasKey}) skipped: ${err.message}`);
      }
    }
  }

  progress(baseProgress + span * 0.85, 'Loading StrokeView 1,861-patient reference cohort…');
  const [cohortLobe, cohortVas] = await Promise.all([
    fetchVerifiedJson('cohort/cluster_lobe.json'),
    fetchVerifiedJson('cohort/cluster_vas.json'),
  ]);

  const report = buildRadiologicalReportText({
    subjectId,
    modality,
    volumes,
    icvMl,
    interpretation,
    hydrocephalus,
    mismatch,
    spaceLabel,
    nativeVolumeMl,
  });

  const csvFiles = {
    [`${subjectId}_VASCULAR_QFV.csv`]: buildQfvCsv(subjectId, qfv.vascular),
    [`${subjectId}_LOBE_QFV.csv`]: buildQfvCsv(subjectId, qfv.lobe),
    [`${subjectId}_ASPECTS_QFV.csv`]: buildQfvCsv(subjectId, qfv.aspects),
    ...(qfv.aspectpc ? { [`${subjectId}_ASPECTSPC_QFV.csv`]: buildQfvCsv(subjectId, qfv.aspectpc) } : {}),
    [`${subjectId}_VASCULAR_lesionload.csv`]: buildLesionLoadCsv(atlasStats.vascular),
    [`${subjectId}_LOBE_lesionload.csv`]: buildLesionLoadCsv(atlasStats.lobe),
    [`${subjectId}_ASPECTS_lesionload.csv`]: buildLesionLoadCsv(atlasStats.aspects),
  };

  return {
    subjectId,
    modality,
    spaceLabel,
    nativeVolumeMl,
    volumes: { totalMl: volumes.totalMl, leftMl: volumes.leftMl, rightMl: volumes.rightMl, totalVoxels: volumes.totalVoxels },
    icvMl,
    atlasStats,
    qfv,
    interpretation,
    hydrocephalus,
    mismatch,
    shap,
    report,
    notices: [OPENADS_LIMITATION_NOTICE],
    csvFiles,
    cohortRefs: { lobe: cohortLobe, vas: cohortVas },
  };
}

async function runDagmnetOnnx(modelPath, fn, params, baseProgress, span, label) {
  progress(baseProgress, `Downloading ${label} model…`);
  const bytes = await fetchVerifiedBytes(modelPath, ({ fraction }) =>
    progress(baseProgress + span * 0.2 * (fraction || 0), `Downloading ${label} model…`),
  );
  log(`Creating ONNX Runtime session for ${modelPath} (WASM, ${ort.env.wasm.numThreads} threads)`);
  const session = await ort.InferenceSession.create(bytes, {
    executionProviders: ['wasm'],
    graphOptimizationLevel: 'all',
  });
  try {
    return await fn({
      ...params,
      runPass: async (tensorData, shape) => {
        const input = new ort.Tensor('float32', tensorData, shape);
        let outputs;
        try {
          outputs = await session.run({ [session.inputNames[0]]: input });
          return new Float32Array(outputs[session.outputNames[0]].data);
        } finally {
          input.dispose();
          for (const out of Object.values(outputs || {})) out.dispose();
        }
      },
      onPass: (done, total) =>
        progress(baseProgress + span * (0.2 + 0.8 * (done / total)), `${label} · pass ${done}/${total}`),
    });
  } finally {
    await session.release();
  }
}

async function runJob(job) {
  const started = performance.now();
  const {
    mode,
    subjectId,
    files,
    bValue = null,
    b0Value = null,
    dicomBValues = null,
    runSyn,
    runShap,
    threshold = 0.5,
    pwiThreshold = 0.49,
    assetBase,
  } = job;
  const outputVolumes = [];

  if (mode === 'mni-report') {
    progress(0.05, 'Reading MNI152 volumes…');
    const maskVol = await loadNiftiBytes(await files.mask.arrayBuffer());
    const adcVol = files.adc ? await loadNiftiBytes(await files.adc.arrayBuffer()) : null;
    const brainMaskVol = files.brainmask ? await loadNiftiBytes(await files.brainmask.arrayBuffer()) : null;
    if (adcVol) assertMatchingGeometry(maskVol, adcVol, 'MNI lesion mask', 'MNI ADC');
    if (brainMaskVol) assertMatchingGeometry(maskVol, brainMaskVol, 'MNI lesion mask', 'MNI brain mask');

    const reporting = await runReportingPipeline({
      subjectId,
      modality: 'DWI',
      lesionVol: maskVol,
      adcMniVol: adcVol,
      brainMaskVol,
      runShap,
      baseProgress: 0.1,
      span: 0.88,
    });

    outputVolumes.push({
      key: 'stroke_mni',
      label: 'Stroke mask (MNI152)',
      filename: `${subjectId}_stroke-mask_space-MNI152.nii.gz`,
      bytes: await writeNiftiGz(maskVol),
      isOverlay: true,
      editable: true,
    });
    if (adcVol) {
      outputVolumes.push({
        key: 'adc_mni',
        label: 'ADC (MNI152)',
        filename: `${subjectId}_ADC_space-MNI152.nii.gz`,
        bytes: await writeNiftiGz(adcVol),
        isOverlay: false,
      });
    }

    progress(1, 'Analysis complete.');
    return {
      mode,
      elapsedSeconds: Math.round((performance.now() - started) / 100) / 10,
      reporting,
      outputVolumes,
    };
  }

  // Full native DWI (+ optional 4D PWI) pipeline
  progress(0.02, 'Reading native DWI/ADC volumes…');
  const dwiRawBytes = new Uint8Array(await files.dwi.arrayBuffer());
  const vol4d = await loadNifti4DBytes(dwiRawBytes);
  const bvals = files.bval ? parseBvals(await files.bval.text()) : null;
  const dwiJsonMeta = files['dwi-json'] ? parseBvalFromJson(await files['dwi-json'].text()) : null;
  const resolvedBvals = bvals ?? (dwiJsonMeta?.values?.length === vol4d.dims[3] ? dwiJsonMeta.values : null);
  const extracted = extractDwiB0From4D(vol4d, resolvedBvals);
  if (extracted.note) log(extracted.note);
  const adcInput = files.adc ? await loadNiftiBytes(await files.adc.arrayBuffer()) : null;
  const b0Input = files.b0 ? await loadNiftiBytes(await files.b0.arrayBuffer()) : null;
  let bHigh = null;
  let bLow = 0;
  let adcBInfo = null;
  if (!adcInput) {
    if (!(b0Input || extracted.b0)) {
      throw new Error('Provide an ADC image or a b0 volume alongside DWI so ADC can be computed.');
    }
    let b0MetaVal = dicomBValues?.b0 ?? null;
    if (files['b0-bval']) {
      const b0Bvals = parseBvals(await files['b0-bval'].text());
      if (!b0Bvals.every((v) => Math.abs(v - b0Bvals[0]) <= 1e-6)) {
        throw new Error(`Low-b .bval sidecar for b0 image contains multiple distinct b-values (${b0Bvals.join(', ')}).`);
      }
      b0MetaVal = b0Bvals[0];
    } else if (files['b0-json']) {
      const b0JsonMeta = parseBvalFromJson(await files['b0-json'].text());
      if (b0JsonMeta?.value != null) b0MetaVal = b0JsonMeta.value;
    }
    const dwiMetaBval = dwiJsonMeta?.value ?? dicomBValues?.dwi ?? null;
    adcBInfo = resolveAdcBValue({
      explicitBHigh: bValue,
      explicitBLow: b0Value,
      extracted,
      dwiMetaBval,
      b0Bval: b0MetaVal,
      hasSeparateB0: Boolean(b0Input),
      context: 'browser',
    });
    bHigh = adcBInfo.bHigh;
    bLow = adcBInfo.bLow;
  }
  const prep = prepareDwiAdc({
    dwi: extracted.dwi,
    b0: b0Input || extracted.b0,
    adc: adcInput,
    bvalue: bHigh,
    bLow,
    checkSwap: Boolean(extracted.checkSwap && !b0Input),
  });
  log(
    prep.adcWasComputed
      ? `Computed ADC from DWI + b0 using b_high=${prep.bHigh}, b_low=${prep.bLow} (Δb=${prep.effectiveB} s/mm², ${adcBInfo.source})${prep.orderWasSwapped ? ' (swapped 4D order corrected)' : ''}`
      : 'Using supplied ADC volume',
  );

  // Step 1: SynthStrip brain mask on DWI
  const brainMask = await stripBrain(prep.dwi, 0.05, 0.14);
  let brainVox = 0;
  for (let i = 0; i < brainMask.length; i++) if (brainMask[i]) brainVox++;
  log(`SynthStrip brain mask: ${brainVox.toLocaleString()} foreground voxels`);
  const dwiBrain = maskVolume(prep.dwi, brainMask);
  const adcBrain = maskVolume(prep.adc, brainMask);
  const brainMaskVol = { ...prep.dwi, voxels: Float32Array.from(brainMask) };

  // Step 2: ANTs MNI152 affine (+ optional SyN)
  progress(0.2, 'Loading ANTs WebAssembly registration kernel…');
  const ants = await getAnts(assetBase);
  const affineTemplateBytes = await inflateNifti(await fetchVerifiedBytes('atlases/JHU_MNI_SS_DWI_mask_to_MNI.nii.gz'));
  const movingMaskBytes = writeNiftiFloat32(brainMaskVol);

  progress(0.23, 'Registering brain mask to MNI152 (ANTs affine)…');
  log('Running ANTs Affine registration to JHU_MNI_SS_DWI_mask_to_MNI');
  const affRes = ants.registerWithArgs({
    fixed: affineTemplateBytes,
    moving: movingMaskBytes,
    buildArgs: openAdsAffineArgs,
    transformNames: ['0GenericAffine.mat'],
  });
  const dwiAffineMat = affRes.transforms['0GenericAffine.mat'];
  if (!dwiAffineMat) throw new Error('ANTs affine registration did not produce a transform.');

  const affMaskVol = await loadNiftiBytes(affRes.warped);
  const affMaskBin = new Uint8Array(affMaskVol.voxels.length);
  for (let i = 0; i < affMaskBin.length; i++) affMaskBin[i] = affMaskVol.voxels[i] > 0.5 ? 1 : 0;

  progress(0.3, 'Warping DWI and ADC into MNI152 space…');
  const affDwiBytes = ants.applyTransforms({
    fixed: affineTemplateBytes,
    moving: writeNiftiFloat32(dwiBrain),
    transforms: [{ name: 'aff.mat', bytes: dwiAffineMat }],
    interpolation: 'linear',
  });
  const affAdcBytes = ants.applyTransforms({
    fixed: affineTemplateBytes,
    moving: writeNiftiFloat32(adcBrain),
    transforms: [{ name: 'aff.mat', bytes: dwiAffineMat }],
    interpolation: 'linear',
  });
  const affDwiVol = await loadNiftiBytes(affDwiBytes);
  const affAdcVol = await loadNiftiBytes(affAdcBytes);

  let synState = null;
  if (runSyn) {
    progress(0.33, 'Running ANTs SyN nonlinear registration (may take several minutes)…');
    log('Running ANTs SyN nonlinear warp against JHU_MNI_SS_ADC_ss_to_MNI');
    const synTemplateBytes = await inflateNifti(await fetchVerifiedBytes('atlases/JHU_MNI_SS_ADC_ss_to_MNI.nii.gz'));
    const scaledAdc = { ...affAdcVol, voxels: affAdcVol.voxels.map((v) => v * 1000) };
    const synRes = ants.registerWithArgs({
      fixed: synTemplateBytes,
      moving: writeNiftiFloat32(scaledAdc),
      buildArgs: openAdsSynArgs,
      transformNames: ['0GenericAffine.mat', '1Warp.nii.gz', '1InverseWarp.nii.gz'],
    });
    if (synRes.transforms['1Warp.nii.gz'] && synRes.transforms['0GenericAffine.mat']) {
      const synTransforms = [
        { name: '1Warp.nii.gz', bytes: synRes.transforms['1Warp.nii.gz'] },
        { name: '0GenericAffine.mat', bytes: synRes.transforms['0GenericAffine.mat'] },
      ];
      synState = { templateBytes: synTemplateBytes, transforms: synTransforms };
      const synDwi = ants.applyTransforms({
        fixed: synTemplateBytes,
        moving: writeNiftiFloat32(affDwiVol),
        transforms: synTransforms,
        interpolation: 'linear',
      });
      outputVolumes.push({
        key: 'dwi_affsyn',
        label: 'DWI (MNI152 SyN)',
        filename: `${subjectId}_DWI_space-MNI152_affsyn.nii.gz`,
        bytes: synDwi,
        isOverlay: false,
      });
    }
  }

  // Step 3: DAGMNet DWI stroke core segmentation
  const dwiSeg = await runDagmnetOnnx(
    'models/dagmnet_dwi_ch3.onnx',
    runDagmnetDwi,
    {
      dwi: affDwiVol.voxels,
      adc: affAdcVol.voxels,
      dims: affDwiVol.dims,
      mask: affMaskBin,
      threshold,
    },
    0.35,
    mode === 'dwi-pwi' ? 0.2 : 0.35,
    'DAGMNet DWI',
  );
  log(`DAGMNet DWI segmented ${dwiSeg.lesionVoxels.toLocaleString()} core voxels in MNI152`);

  const strokeMniVol = {
    dims: affDwiVol.dims,
    pixdim: affDwiVol.pixdim,
    affine: affDwiVol.affine,
    voxels: Float32Array.from(dwiSeg.mask),
  };

  // Restore core mask to native DWI space
  const strokeNativeBytes = ants.applyTransforms({
    fixed: writeNiftiFloat32(prep.dwi),
    moving: writeNiftiFloat32(strokeMniVol),
    transforms: [{ name: 'aff.mat', bytes: dwiAffineMat, invert: true }],
    interpolation: 'nearest',
  });
  const strokeNativeVol = await loadNiftiBytes(strokeNativeBytes);
  const nativeVolumeMl = computeLesionVolumes(
    strokeNativeVol.voxels,
    strokeNativeVol.dims,
    strokeNativeVol.pixdim,
  ).totalMl;

  let reportLesionVol = strokeMniVol;
  let reportAdcVol = affAdcVol;
  let reportBrainMaskVol = { ...affDwiVol, voxels: Float32Array.from(affMaskBin) };
  let spaceLabel = 'MNI152 affine';
  if (synState) {
    progress(0.55, 'Warping lesion, ADC and brain mask into MNI152 affsyn space…');
    log('Warping stroke mask, ADC and brain mask through SyN transform for upstream affsyn reporting');
    const synStrokeBytes = ants.applyTransforms({
      fixed: synState.templateBytes,
      moving: writeNiftiFloat32(strokeMniVol),
      transforms: synState.transforms,
      interpolation: 'nearest',
    });
    const synAdcBytes = ants.applyTransforms({
      fixed: synState.templateBytes,
      moving: writeNiftiFloat32(affAdcVol),
      transforms: synState.transforms,
      interpolation: 'linear',
    });
    const synMaskBytes = ants.applyTransforms({
      fixed: synState.templateBytes,
      moving: writeNiftiFloat32(reportBrainMaskVol),
      transforms: synState.transforms,
      interpolation: 'nearest',
    });
    reportLesionVol = await loadNiftiBytes(synStrokeBytes);
    reportAdcVol = await loadNiftiBytes(synAdcBytes);
    reportBrainMaskVol = await loadNiftiBytes(synMaskBytes);
    spaceLabel = 'MNI152 affsyn';
    outputVolumes.push({
      key: 'stroke_mni_affsyn',
      label: 'Stroke core mask (MNI152 SyN)',
      filename: `${subjectId}_stroke-mask_space-MNI152_affsyn.nii.gz`,
      bytes: await writeNiftiGz(reportLesionVol),
      isOverlay: true,
      editable: true,
    });
  }

  outputVolumes.push(
    {
      key: 'dwi_mni',
      label: 'DWI (MNI152)',
      filename: `${subjectId}_DWI_space-MNI152_aff.nii.gz`,
      bytes: await writeNiftiGz(affDwiVol),
      isOverlay: false,
    },
    {
      key: 'adc_mni',
      label: 'ADC (MNI152)',
      filename: `${subjectId}_ADC_space-MNI152_aff.nii.gz`,
      bytes: await writeNiftiGz(affAdcVol),
      isOverlay: false,
    },
    {
      key: 'stroke_mni',
      label: 'Stroke core mask (MNI152)',
      filename: `${subjectId}_stroke-mask_space-MNI152.nii.gz`,
      bytes: await writeNiftiGz(strokeMniVol),
      isOverlay: true,
      editable: true,
    },
    {
      key: 'stroke_native',
      label: 'Stroke core mask (native)',
      filename: `${subjectId}_stroke-mask.nii.gz`,
      bytes: strokeNativeBytes,
      isOverlay: true,
      editable: true,
    },
    {
      key: 'brain_mask',
      label: 'DWI brain mask (native)',
      filename: `${subjectId}_DWIbrain-mask.nii.gz`,
      bytes: await writeNiftiGz(brainMaskVol),
      isOverlay: true,
    },
  );

  // Step 4: Optional 4D PWI -> TTP -> DAGMNet PWI hypoperfusion + mismatch
  let mismatch = null;
  if (mode === 'dwi-pwi' && files.pwi) {
    progress(0.56, 'Reading 4D PWI series…');
    // Load in native acquisition order first so BIDS SliceTiming aligns with acquisition slices.
    const pwiRaw = await loadNifti4DRawBytes(await files.pwi.arrayBuffer());
    const minPwiFrames = TTP_DEFAULTS.baselineVolumesMin + TTP_DEFAULTS.skipVolumes + 3;
    if (pwiRaw.dims[3] < minPwiFrames) {
      throw new Error(
        `PWI input must be a 4D perfusion series with at least ${minPwiFrames} time frames (received ${pwiRaw.dims[3]}).`,
      );
    }
    let pwiMeta = null;
    if (files['pwi-json']) {
      let parsed;
      try {
        parsed = JSON.parse(await files['pwi-json'].text());
      } catch (err) {
        throw new Error(`Invalid PWI JSON sidecar: ${err.message}`);
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('Invalid PWI JSON sidecar: expected a JSON object.');
      }
      pwiMeta = parsed;
    }
    let rawTr;
    if (pwiMeta && Object.hasOwn(pwiMeta, 'RepetitionTime')) {
      if (typeof pwiMeta.RepetitionTime !== 'number' || !Number.isFinite(pwiMeta.RepetitionTime) || pwiMeta.RepetitionTime <= 0) {
        throw new Error(`Invalid BIDS RepetitionTime (${pwiMeta.RepetitionTime}) in PWI JSON sidecar.`);
      }
      rawTr = pwiMeta.RepetitionTime;
    } else if (Number.isFinite(pwiRaw.pixdim[3]) && pwiRaw.pixdim[3] > 0) {
      rawTr = pwiRaw.pixdim[3];
    } else {
      rawTr = 1.7;
    }

    let echoTime = TTP_DEFAULTS.echoTime;
    if (pwiMeta && Object.hasOwn(pwiMeta, 'EchoTime')) {
      if (typeof pwiMeta.EchoTime !== 'number' || !Number.isFinite(pwiMeta.EchoTime) || pwiMeta.EchoTime <= 0) {
        throw new Error(`Invalid BIDS EchoTime (${pwiMeta.EchoTime}) in PWI JSON sidecar.`);
      }
      echoTime = pwiMeta.EchoTime;
    }

    let sliceEncodingDirection = 'k';
    if (pwiMeta && Object.hasOwn(pwiMeta, 'SliceEncodingDirection')) {
      if (typeof pwiMeta.SliceEncodingDirection !== 'string') {
        throw new Error(`Invalid BIDS SliceEncodingDirection (${pwiMeta.SliceEncodingDirection}) in PWI JSON sidecar.`);
      }
      sliceEncodingDirection = pwiMeta.SliceEncodingDirection;
    }

    let sliceTiming = null;
    if (pwiMeta && Object.hasOwn(pwiMeta, 'SliceTiming')) {
      if (!Array.isArray(pwiMeta.SliceTiming)) {
        throw new Error('Invalid BIDS SliceTiming in PWI JSON sidecar: expected an array of numbers.');
      }
      sliceTiming = pwiMeta.SliceTiming;
    }

    let pwi4d;
    if (sliceTiming) {
      progress(0.57, 'Applying slice-time correction in acquisition order…');
      const stcRaw = sliceTimeCorrection(pwiRaw.voxels, pwiRaw.dims, rawTr, sliceTiming, {
        sliceEncodingDirection,
      });
      pwi4d = reorientVolume4DToRAS({ ...pwiRaw, voxels: stcRaw.data });
    } else {
      log('No BIDS SliceTiming provided in PWI sidecar — skipping slice-time correction rather than assuming slice order.');
      pwi4d = reorientVolume4DToRAS(pwiRaw);
    }

    const pwiFrame0 = extractFrame3D(pwi4d, 0);
    const pwiMask = await stripBrain(pwiFrame0, 0.58, 0.06);
    const pwiMaskVol = { ...pwiFrame0, voxels: Float32Array.from(pwiMask) };

    progress(0.65, 'Computing Time-To-Peak (TTP) perfusion map…');
    const ttpRes = computeTtpVolume({
      pwi: pwi4d.voxels,
      dims: pwi4d.dims,
      pixdim: [pwi4d.pixdim[0], pwi4d.pixdim[1], pwi4d.pixdim[2], rawTr],
      mask: pwiMask,
      skipSliceTimeCorrection: true,
      echoTime,
      onProgress: (stage) => log(`TTP: ${stage}`),
    });
    const ttpNativeVol = { ...pwiFrame0, voxels: ttpRes.ttp };

    progress(0.7, 'Coregistering PWI/TTP to DWI and MNI152…');
    const coregRes = ants.registerWithArgs({
      fixed: movingMaskBytes,
      moving: writeNiftiFloat32(pwiMaskVol),
      buildArgs: openAdsAffineArgs,
      transformNames: ['0GenericAffine.mat'],
    });
    const coregMat = coregRes.transforms['0GenericAffine.mat'];
    const ttpOnDwiBytes = ants.applyTransforms({
      fixed: movingMaskBytes,
      moving: writeNiftiFloat32(ttpNativeVol),
      transforms: [{ name: 'coreg.mat', bytes: coregMat }],
      interpolation: 'linear',
    });
    const ttpOnDwiVol = maskVolume(await loadNiftiBytes(ttpOnDwiBytes), brainMask);
    const ttpMniBytes = ants.applyTransforms({
      fixed: affineTemplateBytes,
      moving: writeNiftiFloat32(ttpOnDwiVol),
      transforms: [{ name: 'dwi_aff.mat', bytes: dwiAffineMat }],
      interpolation: 'linear',
    });
    const ttpMniVol = await loadNiftiBytes(ttpMniBytes);

    // Match upstream DAGMNet PWI ch4: single z-score inside brainMask (zero background) + hemispheric TTP symClassic prior.
    const symClassicPrior = computeSymClassicPrior(ttpMniVol.voxels, affMaskBin, affDwiVol.dims);
    const hpSeg = await runDagmnetOnnx(
      'models/dagmnet_pwi_ch4.onnx',
      runDagmnetPwi,
      {
        dwi: affDwiVol.voxels,
        adc: affAdcVol.voxels,
        ttp: ttpMniVol.voxels,
        symclassic: symClassicPrior,
        dims: affDwiVol.dims,
        threshold: pwiThreshold,
      },
      0.73,
      0.13,
      'DAGMNet PWI',
    );
    log(`DAGMNet PWI segmented ${hpSeg.lesionVoxels.toLocaleString()} hypoperfusion voxels`);

    const hpMniVol = {
      dims: affDwiVol.dims,
      pixdim: affDwiVol.pixdim,
      affine: affDwiVol.affine,
      voxels: Float32Array.from(hpSeg.mask),
    };
    const hpNativeBytes = ants.applyTransforms({
      fixed: writeNiftiFloat32(pwiFrame0),
      moving: writeNiftiFloat32(hpMniVol),
      transforms: [
        { name: 'coreg.mat', bytes: coregMat, invert: true },
        { name: 'dwi_aff.mat', bytes: dwiAffineMat, invert: true },
      ],
      interpolation: 'nearest',
    });

    let reportHpVol = hpMniVol;
    if (synState) {
      const synHpBytes = ants.applyTransforms({
        fixed: synState.templateBytes,
        moving: writeNiftiFloat32(hpMniVol),
        transforms: synState.transforms,
        interpolation: 'nearest',
      });
      reportHpVol = await loadNiftiBytes(synHpBytes);
    }
    mismatch = computeMismatch(
      reportLesionVol.voxels,
      reportHpVol.voxels,
      reportLesionVol.dims,
      reportLesionVol.pixdim,
    );
    outputVolumes.push(
      {
        key: 'ttp_mni',
        label: 'TTP perfusion map (MNI152)',
        filename: `${subjectId}_TTP_space-MNI152_aff.nii.gz`,
        bytes: await writeNiftiGz(ttpMniVol),
        isOverlay: false,
      },
      {
        key: 'hp_mni',
        label: 'Hypoperfusion mask (MNI152)',
        filename: `${subjectId}_HP-mask_space-MNI152.nii.gz`,
        bytes: await writeNiftiGz(hpMniVol),
        isOverlay: true,
        editable: true,
      },
      {
        key: 'hp_native',
        label: 'Hypoperfusion mask (native PWI)',
        filename: `${subjectId}_HP-mask.nii.gz`,
        bytes: hpNativeBytes,
        isOverlay: true,
      },
    );
  }

  // Step 5: Reporting + 29 RF models + TreeSHAP + StrokeView 1,861-patient cohort
  const reporting = await runReportingPipeline({
    subjectId,
    modality: 'DWI',
    lesionVol: reportLesionVol,
    adcMniVol: reportAdcVol,
    brainMaskVol: reportBrainMaskVol,
    mismatch,
    spaceLabel,
    nativeVolumeMl,
    runShap,
    baseProgress: mode === 'dwi-pwi' ? 0.86 : 0.72,
    span: mode === 'dwi-pwi' ? 0.13 : 0.27,
  });

  progress(1, 'Analysis complete.');
  return {
    mode,
    elapsedSeconds: Math.round((performance.now() - started) / 100) / 10,
    reporting,
    outputVolumes,
  };
}

self.onmessage = async ({ data: job }) => {
  try {
    const result = await runJob(job);
    const transfers = result.outputVolumes.map((v) => v.bytes.buffer);
    self.postMessage({ type: 'result', result }, transfers);
  } catch (error) {
    self.postMessage({ type: 'error', message: error instanceof Error ? error.message : String(error) });
  }
};
