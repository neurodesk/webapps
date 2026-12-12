// Pure LST-AI pipeline: preprocessing, ensemble inference, small-lesion filtering,
// McDonald criteria anatomical annotation, and native-space resampling.
// No DOM, Node fs, or ONNX Runtime imports — all drivers are injected.
import { readVolume } from '@neurodesk/synthsr';
import { loadAndHarmonize, voxelSpacing, writeHarmonizedNifti } from './nifti.js';

export const INPUT_SHAPE = Object.freeze([192, 192, 192]);
export const MAX_INPUT_VOXELS = 128 * 1024 * 1024;

// FreeSurfer / SynthSeg aseg structure_label -> MSMask class:
//   2 = Cortex (Juxtacortical), 3 = WM/Subcortical, 4 = Ventricles/CSF (Periventricular), 5 = Infratentorial.
// Matches CompImg/LST-AI lst_ai/annotate.py FASTSURFER_LABEL_MAPPING, plus SynthSeg labels 5 and 44 (Inf-Lat-Vent -> 4).
export const ASEG_TO_MSMASK = Object.freeze({
  2: 3, 3: 2, 4: 4, 5: 4, 7: 5, 8: 5, 10: 3, 11: 3, 12: 3, 13: 3,
  14: 4, 15: 5, 16: 5, 17: 3, 18: 3, 24: 4, 26: 3, 28: 3, 31: 4,
  41: 3, 42: 2, 43: 4, 44: 4, 46: 5, 47: 5, 49: 3, 50: 3, 51: 3,
  52: 3, 53: 3, 54: 3, 58: 3, 60: 3, 63: 4, 77: 3,
});

export const MCDONALD_REGIONS = Object.freeze([
  { id: 1, key: 'periventricular', name: 'Periventricular', short: 'PV' },
  { id: 2, key: 'juxtacortical', name: 'Juxtacortical', short: 'JC' },
  { id: 3, key: 'subcortical', name: 'Subcortical', short: 'SC' },
  { id: 4, key: 'infratentorial', name: 'Infratentorial', short: 'IT' },
]);

export function cropOffsets(dims, target = INPUT_SHAPE) {
  return dims.map((size, axis) => {
    const diff = size - target[axis];
    if (diff < 0) throw new Error(`Volume axis ${axis} (${size}) is smaller than LST-AI input size ${target[axis]}.`);
    const left = Math.floor(diff / 2) + (diff % 2);
    const right = Math.floor(diff / 2);
    return { left, right };
  });
}

// Center-crop a NIfTI-order (x-fastest) volume to target shape in C-order (x slowest, z fastest)
// matching nibabel get_fdata() -> adapt_shape() in CompImg/LST-AI lst_ai/segment.py.
export function adaptShapeToCOrder(data, dims, mask = null, target = INPUT_SHAPE) {
  const [nx, ny] = dims;
  const [tx, ty, tz] = target;
  const offsets = cropOffsets(dims, target);
  const lx = offsets[0].left, ly = offsets[1].left, lz = offsets[2].left;
  const out = new Float32Array(tx * ty * tz);
  for (let x = 0; x < tx; x++) {
    const sx = x + lx;
    for (let y = 0; y < ty; y++) {
      const sy = y + ly;
      const baseOut = (x * ty + y) * tz;
      for (let z = 0; z < tz; z++) {
        const src = sx + nx * (sy + ny * (z + lz));
        out[baseOut + z] = mask && !mask[src] ? 0 : data[src];
      }
    }
  }
  return { data: out, offsets };
}

// Zero-pad a C-order target array back to NIfTI-order (x-fastest) full MNI volume.
export function unpadCOrderToNifti(data, target, dims, OutType = Float32Array) {
  const [nx, ny, nz] = dims;
  const [tx, ty, tz] = target;
  const offsets = cropOffsets(dims, target);
  const lx = offsets[0].left, ly = offsets[1].left, lz = offsets[2].left;
  const out = new OutType(nx * ny * nz);
  for (let x = 0; x < tx; x++) {
    const dx = x + lx;
    for (let y = 0; y < ty; y++) {
      const dy = y + ly;
      const baseIn = (x * ty + y) * tz;
      for (let z = 0; z < tz; z++) {
        out[dx + nx * (dy + ny * (z + lz))] = data[baseIn + z];
      }
    }
  }
  return out;
}

// Brain-masked percentile clipping [low, high] and min-max scaling to [0, 1],
// matching lst_ai/segment.py:preprocess_intensities.
export function preprocessIntensities(data, clipping = [0.5, 99.5]) {
  const nonzero = [];
  for (let i = 0; i < data.length; i++) {
    if (data[i] !== 0) nonzero.push(data[i]);
  }
  if (!nonzero.length) throw new Error('Brain-masked image contains no nonzero voxels.');
  nonzero.sort((a, b) => a - b);
  const percentile = (p) => {
    const pos = (nonzero.length - 1) * (p / 100);
    const lo = Math.floor(pos);
    const hi = Math.min(lo + 1, nonzero.length - 1);
    return nonzero[lo] + (nonzero[hi] - nonzero[lo]) * (pos - lo);
  };
  const lo = percentile(clipping[0]);
  const hi = percentile(clipping[1]);
  const out = new Float32Array(data.length);
  let minVal = Infinity;
  let maxVal = -Infinity;
  for (let i = 0; i < data.length; i++) {
    if (data[i] !== 0) {
      const clipped = Math.min(hi, Math.max(lo, data[i]));
      out[i] = clipped;
      if (clipped < minVal) minVal = clipped;
      if (clipped > maxVal) maxVal = clipped;
    }
  }
  const span = maxVal - minVal;
  if (!(span > 0)) return out;
  for (let i = 0; i < data.length; i++) {
    if (data[i] !== 0) out[i] = (out[i] - minVal) / span;
  }
  return out;
}

// Connected components on a 3D NIfTI-order (x-fastest) binary mask.
// connectivity: 1 = 6-connected, 2 = 18-connected (scipy generate_binary_structure(3, 2)), 3 = 26-connected.
export function connectedComponents3D(mask, dims, connectivity = 3) {
  const [nx, ny, nz] = dims;
  const plane = nx * ny;
  const labels = new Int32Array(mask.length);
  const offsets = [];
  for (let dz = -1; dz <= 1; dz++) {
    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        const manhattan = Math.abs(dx) + Math.abs(dy) + Math.abs(dz);
        if (manhattan === 0 || manhattan > connectivity) continue;
        offsets.push([dx, dy, dz, dx + nx * (dy + ny * dz)]);
      }
    }
  }
  const components = [];
  const queue = new Int32Array(mask.length);
  let nextLabel = 0;
  for (let i = 0; i < mask.length; i++) {
    if (!mask[i] || labels[i]) continue;
    nextLabel++;
    let head = 0;
    let tail = 0;
    queue[tail++] = i;
    labels[i] = nextLabel;
    while (head < tail) {
      const cur = queue[head++];
      const z = Math.floor(cur / plane);
      const rem = cur - z * plane;
      const y = Math.floor(rem / nx);
      const x = rem - y * nx;
      for (let k = 0; k < offsets.length; k++) {
        const [dx, dy, dz, delta] = offsets[k];
        const nx2 = x + dx, ny2 = y + dy, nz2 = z + dz;
        if (nx2 < 0 || nx2 >= nx || ny2 < 0 || ny2 >= ny || nz2 < 0 || nz2 >= nz) continue;
        const nb = cur + delta;
        if (mask[nb] && !labels[nb]) {
          labels[nb] = nextLabel;
          queue[tail++] = nb;
        }
      }
    }
    components.push(queue.slice(0, tail));
  }
  return { labels, components };
}

// Exact port of lst_ai/segment.py:remove_small_objects (18-connected, threshold in mm^3).
export function removeSmallObjects(mask, dims, spacing, minMm3 = 0) {
  const out = Uint8Array.from(mask, (v) => (v ? 1 : 0));
  if (!(minMm3 > 0)) return out;
  const voxelVol = spacing[0] * spacing[1] * spacing[2];
  const minVoxels = Math.round(minMm3 / voxelVol);
  if (minVoxels <= 1) return out;
  const { components } = connectedComponents3D(out, dims, 2);
  for (const voxels of components) {
    if (voxels.length < minVoxels) {
      for (let i = 0; i < voxels.length; i++) out[voxels[i]] = 0;
    }
  }
  return out;
}

export function convertAsegToMsMask(asegData) {
  const out = new Uint8Array(asegData.length);
  for (let i = 0; i < asegData.length; i++) {
    const code = Math.round(asegData[i]);
    out[i] = ASEG_TO_MSMASK[code] ?? 0;
  }
  return out;
}

// Exact port of CompImg/LST-AI lst_ai/annotate.py:annotate_lesions (connectivity=3, 3x3x3 dilation):
//   1 = Periventricular (adjacent to class 4)
//   4 = Infratentorial (adjacent to class 5)
//   2 = Juxtacortical (adjacent to class 2)
//   3 = Subcortical / Deep WM (otherwise)
export function annotateLesions(binaryMask, msMaskInput, dims) {
  const [nx, ny, nz] = dims;
  const plane = nx * ny;
  const msMask = Uint8Array.from(msMaskInput);
  const { components } = connectedComponents3D(binaryMask, dims, 3);
  const hasAdjacent = (voxels, targetClass) => {
    for (let i = 0; i < voxels.length; i++) {
      const idx = voxels[i];
      const z = Math.floor(idx / plane);
      const rem = idx - z * plane;
      const y = Math.floor(rem / nx);
      const x = rem - y * nx;
      for (let dz = -1; dz <= 1; dz++) {
        const nz2 = z + dz;
        if (nz2 < 0 || nz2 >= nz) continue;
        for (let dy = -1; dy <= 1; dy++) {
          const ny2 = y + dy;
          if (ny2 < 0 || ny2 >= ny) continue;
          const row = (nz2 * ny + ny2) * nx;
          for (let dx = -1; dx <= 1; dx++) {
            const nx2 = x + dx;
            if (nx2 < 0 || nx2 >= nx) continue;
            if (msMask[row + nx2] === targetClass) return true;
          }
        }
      }
    }
    return false;
  };

  // Pass 1: reset non-infratentorial lesion voxels in msMask to 3 (WM) so lesions do not
  // misclassify adjacent lesions as cortex/ventricle, matching lst_ai/annotate.py:970-992.
  for (const voxels of components) {
    if (!hasAdjacent(voxels, 5)) {
      for (let i = 0; i < voxels.length; i++) msMask[voxels[i]] = 3;
    }
  }

  // Pass 2: assign hierarchical McDonald region label per 26-connected lesion.
  const annotated = new Uint8Array(binaryMask.length);
  for (const voxels of components) {
    let label = 3; // Subcortical
    if (hasAdjacent(voxels, 4)) label = 1; // Periventricular
    else if (hasAdjacent(voxels, 5)) label = 4; // Infratentorial
    else if (hasAdjacent(voxels, 2)) label = 2; // Juxtacortical
    for (let i = 0; i < voxels.length; i++) annotated[voxels[i]] = label;
  }
  return annotated;
}

// Warp a discrete label mask back to native space using Greedy Gaussian-smoothed one-hot
// resampling + argmax (matching PICSL Greedy `-ri LABEL 0.2vox` behaviour without staircase artifacts).
async function warpLabelMaskToNative(greedy, fixedBytes, maskData, movingGeom, affine, maxLabel) {
  const toVolume = (raw) => readVolume(raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength));
  if (maxLabel === 1) {
    const floatMask = Float32Array.from(maskData, (v) => (v > 0 ? 1 : 0));
    const movingBytes = new Uint8Array(writeHarmonizedNifti({ ...movingGeom, data: floatMask }, 'LST-AI mask'));
    const warpedBytes = await greedy.resliceChain({
      fixed: fixedBytes,
      moving: movingBytes,
      transforms: [{ affine, invert: true }],
      interpolation: 'gaussian 0.2 1',
      fill: 0,
    });
    const warped = toVolume(warpedBytes);
    return Uint8Array.from(warped.data, (v) => (v >= 0.5 ? 1 : 0));
  }
  // Multi-class: warp each class indicator (0..maxLabel) with Gaussian 0.2 vox and take argmax.
  let bestScore = null;
  let bestLabel = null;
  for (let cls = 0; cls <= maxLabel; cls++) {
    const indicator = Float32Array.from(maskData, (v) => (v === cls ? 1 : 0));
    const movingBytes = new Uint8Array(writeHarmonizedNifti({ ...movingGeom, data: indicator }, `LST-AI class ${cls}`));
    const warpedBytes = await greedy.resliceChain({
      fixed: fixedBytes,
      moving: movingBytes,
      transforms: [{ affine, invert: true }],
      interpolation: 'gaussian 0.2 1',
      fill: cls === 0 ? 1 : 0,
    });
    const warped = toVolume(warpedBytes);
    if (!bestScore) {
      bestScore = new Float32Array(warped.data);
      bestLabel = new Uint8Array(warped.data.length);
    } else {
      for (let i = 0; i < warped.data.length; i++) {
        if (warped.data[i] > bestScore[i]) {
          bestScore[i] = warped.data[i];
          bestLabel[i] = cls;
        }
      }
    }
  }
  return bestLabel;
}

async function warpProbabilityToNative(greedy, fixedBytes, probData, movingGeom, affine) {
  const movingBytes = new Uint8Array(writeHarmonizedNifti({ ...movingGeom, data: probData }, 'LST-AI probability'));
  const warpedBytes = await greedy.resliceChain({
    fixed: fixedBytes,
    moving: movingBytes,
    transforms: [{ affine, invert: true }],
    interpolation: 'linear',
    fill: 0,
  });
  const vol = readVolume(warpedBytes.buffer.slice(warpedBytes.byteOffset, warpedBytes.byteOffset + warpedBytes.byteLength));
  for (let i = 0; i < vol.data.length; i++) vol.data[i] = Math.min(1, Math.max(0, vol.data[i]));
  return vol.data;
}

/**
 * Run the full LST-AI pipeline.
 *
 * Drivers contract:
 *   loadAtlas(key: 't1' | 't1bet' | 'msmask') -> Promise<Uint8Array> (raw or .nii.gz)
 *   createGreedy() -> Promise<{ rigid, resliceAffine, resliceChain, dispose? }>
 *   stripBrain(mniT1Vol, onProgress) -> Promise<Uint8Array>
 *   segmentModel(modelSpec, inputTensorData, dims, onProgress) -> Promise<{ data: Float32Array, backend: string }>
 *   runSynthseg?(mniT1Bytes, onProgress) -> Promise<Uint8Array> (NIfTI bytes of FreeSurfer aseg labels)
 */
export async function runLstAi({
  t1Buffer,
  flairBuffer,
  models,
  options = {},
  drivers,
  onProgress = () => {},
  onLog = () => {},
}) {
  const {
    skullStripped = false,
    threshold = 0.5,
    lesionThresholdMm3 = 0,
    clipping = [0.5, 99.5],
    annotation = 'atlas',
    saveModelProbabilities = false,
  } = options;

  const started = performance.now();
  const timings = {};
  const mark = (name, from) => { timings[name] = Math.round((performance.now() - from) / 100) / 10; };

  onProgress(0.02, 'Reading and harmonizing T1 and FLAIR…');
  const tRead = performance.now();
  const t1 = loadAndHarmonize(t1Buffer, { maxVoxels: MAX_INPUT_VOXELS });
  const flair = loadAndHarmonize(flairBuffer, { maxVoxels: MAX_INPUT_VOXELS });
  mark('read', tRead);
  onLog(`T1: ${t1.volume.dims.join(' × ')}; FLAIR: ${flair.volume.dims.join(' × ')}`);

  onProgress(0.06, 'Loading MNI152 template…');
  const atlasKey = skullStripped ? 't1bet' : 't1';
  const atlas = loadAndHarmonize(await drivers.loadAtlas(atlasKey));

  const greedy = await drivers.createGreedy();
  let mniT1Bytes, mniFlairBytes, t1Affine, flairAffine;
  try {
    const tReg = performance.now();
    onProgress(0.10, 'Registering T1 to MNI152…');
    t1Affine = await greedy.rigid({
      fixed: atlas.bytes,
      moving: t1.bytes,
      metric: 'NMI',
      iterations: '100x50x10',
      initMode: 'centers',
    });
    mniT1Bytes = await greedy.resliceAffine({
      fixed: atlas.bytes,
      moving: t1.bytes,
      matrix: t1Affine,
      interpolation: 'linear',
    });

    onProgress(0.20, 'Registering FLAIR to MNI152 T1…');
    flairAffine = await greedy.rigid({
      fixed: mniT1Bytes,
      moving: flair.bytes,
      metric: 'NMI',
      iterations: '100x50x10',
      initMode: 'centers',
    });
    mniFlairBytes = await greedy.resliceAffine({
      fixed: atlas.bytes,
      moving: flair.bytes,
      matrix: flairAffine,
      interpolation: 'linear',
    });
    mark('registration', tReg);
    onLog(`MNI rigid registration completed in ${timings.registration} s`);

    const mniT1Vol = readVolume(mniT1Bytes.buffer.slice(mniT1Bytes.byteOffset, mniT1Bytes.byteOffset + mniT1Bytes.byteLength));
    const mniFlairVol = readVolume(mniFlairBytes.buffer.slice(mniFlairBytes.byteOffset, mniFlairBytes.byteOffset + mniFlairBytes.byteLength));
    const mniGeom = { dims: mniT1Vol.dims, affine: mniT1Vol.affine };

    // Skull stripping (on MNI T1, mask applied to both MNI T1 and MNI FLAIR)
    let mniBrainMask = null;
    if (!skullStripped) {
      const tStrip = performance.now();
      onProgress(0.28, 'Extracting brain mask (SynthStrip)…');
      mniBrainMask = await drivers.stripBrain(mniT1Vol, (f, msg) => onProgress(0.28 + 0.12 * f, msg || 'Extracting brain mask…'));
      mark('skullStrip', tStrip);
      onLog(`Brain extraction completed in ${timings.skullStrip} s`);
    } else {
      onLog('Inputs marked skull-stripped; skipping brain extraction');
    }

    // Crop to 192^3 in C-order and standardize intensities
    onProgress(0.41, 'Preparing 192³ MNI inputs…');
    const flairCropped = preprocessIntensities(adaptShapeToCOrder(mniFlairVol.data, mniT1Vol.dims, mniBrainMask, INPUT_SHAPE).data, clipping);
    const t1Cropped = preprocessIntensities(adaptShapeToCOrder(mniT1Vol.data, mniT1Vol.dims, mniBrainMask, INPUT_SHAPE).data, clipping);
    const voxels192 = INPUT_SHAPE[0] * INPUT_SHAPE[1] * INPUT_SHAPE[2];
    const inputTensor = new Float32Array(2 * voxels192);
    inputTensor.set(flairCropped, 0);
    inputTensor.set(t1Cropped, voxels192);

    // Run ensemble models sequentially (one in memory at a time)
    const tInf = performance.now();
    const ensembleProb192 = new Float32Array(voxels192);
    const perModelProbMni = [];
    let backendUsed = null;
    for (let i = 0; i < models.length; i++) {
      const model = models[i];
      const baseP = 0.42 + (0.38 * i) / models.length;
      const spanP = 0.38 / models.length;
      const label = models.length === 1 ? `Segmenting lesions (${model.variant})…` : `Segmenting lesions (${model.variant}, ${i + 1} of ${models.length})…`;
      onProgress(baseP, label);
      const res = await drivers.segmentModel(model, inputTensor, INPUT_SHAPE, (f, msg) => onProgress(baseP + spanP * f, msg || label));
      backendUsed = res.backend;
      const prob = res.data;
      let finite = true;
      let minP = Infinity, maxP = -Infinity;
      for (let v = 0; v < voxels192; v++) {
        const val = prob[v];
        if (!Number.isFinite(val)) { finite = false; break; }
        if (val < minP) minP = val;
        if (val > maxP) maxP = val;
        ensembleProb192[v] += val / models.length;
      }
      if (!finite || maxP <= minP) {
        throw new Error(`Model ${model.variant} produced invalid probabilities.`);
      }
      if (saveModelProbabilities) {
        perModelProbMni.push({ variant: model.variant, data: unpadCOrderToNifti(prob, INPUT_SHAPE, mniT1Vol.dims, Float32Array) });
      }
      onLog(`Finished ${model.variant} on ${res.backend}`);
    }
    mark('inference', tInf);

    // Postprocess in MNI space: unpad -> threshold -> remove small objects (18-connected, mm^3)
    onProgress(0.82, 'Thresholding and filtering lesions…');
    const mniProb = unpadCOrderToNifti(ensembleProb192, INPUT_SHAPE, mniT1Vol.dims, Float32Array);
    let mniMask = Uint8Array.from(mniProb, (v) => (v > threshold ? 1 : 0));
    mniMask = removeSmallObjects(mniMask, mniT1Vol.dims, voxelSpacing(mniT1Vol.affine), lesionThresholdMm3);

    // Optional McDonald criteria anatomical annotation in MNI space
    let mniAnnotated = null;
    let annotationSource = 'none';
    if (annotation !== 'none') {
      const tAnn = performance.now();
      let msMaskData;
      if (annotation === 'synthseg' && drivers.runSynthseg) {
        onProgress(0.84, 'Segmenting brain anatomy for McDonald regions (SynthSeg)…');
        const asegBytes = await drivers.runSynthseg(mniT1Bytes, (f, msg) => onProgress(0.84 + 0.08 * f, msg || 'Segmenting anatomy (SynthSeg)…'));
        const asegVol = readVolume(asegBytes.buffer.slice(asegBytes.byteOffset, asegBytes.byteOffset + asegBytes.byteLength));
        // Resample SynthSeg 1mm output onto MNI grid if grids differ
        if (asegVol.dims.join() === mniT1Vol.dims.join()) {
          msMaskData = convertAsegToMsMask(asegVol.data);
        } else {
          const asegHarmonized = new Uint8Array(writeHarmonizedNifti(asegVol, 'SynthSeg aseg'));
          const identity = '1 0 0 0\n0 1 0 0\n0 0 1 0\n0 0 0 1\n';
          const resliced = await greedy.resliceAffine({
            fixed: atlas.bytes,
            moving: asegHarmonized,
            matrix: identity,
            interpolation: 'nearest',
          });
          const reslicedVol = readVolume(resliced.buffer.slice(resliced.byteOffset, resliced.byteOffset + resliced.byteLength));
          msMaskData = convertAsegToMsMask(reslicedVol.data);
        }
        annotationSource = 'synthseg';
      } else {
        onProgress(0.86, 'Annotating McDonald lesion regions (MNI atlas)…');
        const msMaskVol = loadAndHarmonize(await drivers.loadAtlas('msmask')).volume;
        msMaskData = Uint8Array.from(msMaskVol.data, (v) => Math.round(v));
        annotationSource = 'atlas';
      }
      mniAnnotated = annotateLesions(mniMask, msMaskData, mniT1Vol.dims);
      mark('annotation', tAnn);
      onLog(`Annotated lesion regions (${annotationSource}) in ${timings.annotation} s`);
    }

    // Inverse-warp masks and probability maps back to native FLAIR space
    const tWarp = performance.now();
    onProgress(0.93, 'Warping lesion maps back to native FLAIR space…');
    const nativeMask = await warpLabelMaskToNative(greedy, flair.bytes, mniMask, mniGeom, flairAffine, 1);
    const nativeProb = await warpProbabilityToNative(greedy, flair.bytes, mniProb, mniGeom, flairAffine);
    const nativeAnnotated = mniAnnotated
      ? await warpLabelMaskToNative(greedy, flair.bytes, mniAnnotated, mniGeom, flairAffine, 4)
      : null;
    const nativeModelProbs = [];
    for (const item of perModelProbMni) {
      nativeModelProbs.push({
        variant: item.variant,
        data: await warpProbabilityToNative(greedy, flair.bytes, item.data, mniGeom, flairAffine),
      });
    }
    mark('inverseWarp', tWarp);

    onProgress(1, 'Done');
    return {
      flairVolume: flair.volume,
      t1Volume: t1.volume,
      mask: nativeMask,
      annotatedMask: nativeAnnotated,
      probability: nativeProb,
      modelProbabilities: nativeModelProbs,
      provenance: {
        models: models.map(({ variant, filename, sha256 }) => ({ variant, file: filename, sha256 })),
        backend: backendUsed,
        brainMask: skullStripped ? 'already skull-stripped' : 'SynthStrip',
        annotation: annotationSource,
        threshold,
        lesionThresholdMm3,
        clipping,
        seconds: Math.round((performance.now() - started) / 100) / 10,
        timings,
      },
    };
  } finally {
    await greedy.dispose?.();
  }
}
