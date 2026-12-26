// Runtime-agnostic BraTS/SRI24 preprocessing and native-grid back-projection pipeline.
//
// Pipeline order (aligned with BrainLesion's AtlasCentricPreprocessor):
//   1. Co-register secondary sequences rigidly to the centre sequence (6 DOF NMI).
//   2. Register centre sequence rigidly to the SRI24 1 mm template (6 DOF NMI).
//   3. Compose transforms (M_atlas_to_s = M_center_to_s * M_atlas_to_center) and reslice
//      every sequence ONCE onto the 240 x 240 x 155 SRI24 atlas grid (single interpolation).
//      (Difference vs brainles-preprocessing: brainles reslices secondary sequences twice—
//      once onto center and once onto atlas—whereas we compose the two rigid matrices so
//      each sequence is interpolated only once.)
//   4. Skull-strip the atlas-space centre image with our existing tools (SynthStrip default,
//      BET, MindGrab, or none) and apply that one binary mask to all atlas-space sequences.
//   5. Map the brain mask back onto the native centre grid (linear resampling of 0/1 mask
//      thresholded at >= 0.5) and compute QC metrics (NMI, containment, centroid offset,
//      native brain volume in mL), failing closed on alignment collapse.
//   6. After unchanged model inference in atlas space, backproject per-channel probabilities
//      linearly onto the native centre grid and threshold on the native grid (or nearest
//      neighbour on discrete labels when probabilities are unavailable).
import {
  decidePreprocessing,
  estimateVolumeBackground,
  selectCentreRole,
  validatePreprocessMode,
  validateSkullStripMethod,
} from './detect.js';
import {
  applyAffinePoint,
  assertProperRigidMatrix,
  composeAtlasToMoving,
  invertGreedyMatrix,
  rigidRotationDegrees,
  translationGreedyMatrix,
} from './matrix.js';
import { decodeRawNifti, encodeNiftiVolume } from './nifti.js';
import {
  PreprocessingAlignmentError,
  computeNmi,
  computeSecondaryMetrics,
  evaluateBypassSecondaryQc,
  evaluatePreprocessingQc,
  noticesForRun,
} from './qc.js';
import { compareMaskToSri24Prior, getSri24BrainPrior } from './sri24-prior.js';
import { SRI24_DIMS } from './template.js';

export const DEFAULT_RIGID_ITERATIONS = '100x50x5';
export const DEFAULT_COREG_ITERATIONS = '100x50x0';
export const DEFAULT_REFINE_ITERATIONS = '100x50x10';

function downsample2x(volume) {
  const [ax, ay, az] = volume.dims;
  const dx = Math.floor(ax / 2);
  const dy = Math.floor(ay / 2);
  const dz = Math.floor(az / 2);
  const out = new Float32Array(dx * dy * dz);
  for (let z = 0; z < dz; z++) {
    for (let y = 0; y < dy; y++) {
      for (let x = 0; x < dx; x++) {
        out[x + dx * (y + dy * z)] = volume.data[2 * x + ax * (2 * y + ay * (2 * z))];
      }
    }
  }
  const affine = volume.affine.map((row) => Array.from(row));
  for (let r = 0; r < 3; r++) {
    for (let c = 0; c < 3; c++) affine[r][c] *= 2;
  }
  return { data: out, dims: [dx, dy, dz], affine };
}

/** Intensity-weighted foreground physical RAS centroid of a 3D volume. */
export function foregroundCentroidRas(volume) {
  const { data, dims, affine } = volume;
  const [nx, ny, nz] = dims;
  const bgInfo = estimateVolumeBackground(volume);
  let minVal = Infinity;
  let maxVal = -Infinity;
  for (let i = 0; i < data.length; i++) {
    const v = data[i];
    if (!Number.isFinite(v)) continue;
    if (v < minVal) minVal = v;
    if (v > maxVal) maxVal = v;
  }
  const span = maxVal - minVal;
  const plane = nx * ny;
  let sx = 0;
  let sy = 0;
  let sz = 0;
  let sw = 0;
  if (span > 0) {
    const thresh = bgInfo.known ? Math.max(bgInfo.eps, span * 0.1) : span * 0.1;
    for (let z = 0; z < nz; z++) {
      const zOff = z * plane;
      for (let y = 0; y < ny; y++) {
        const yOff = zOff + y * nx;
        for (let x = 0; x < nx; x++) {
          const v = data[yOff + x];
          if (!Number.isFinite(v)) continue;
          const w = bgInfo.known ? Math.abs(v - bgInfo.value) : (v - minVal);
          if (w > thresh) {
            sx += x * w;
            sy += y * w;
            sz += z * w;
            sw += w;
          }
        }
      }
    }
  }
  if (!(sw > 0)) {
    return applyAffinePoint(affine, (nx - 1) / 2, (ny - 1) / 2, (nz - 1) / 2);
  }
  return applyAffinePoint(affine, sx / sw, sy / sw, sz / sw);
}

function geometricCenterRas(volume) {
  const [nx, ny, nz] = volume.dims;
  return applyAffinePoint(volume.affine, (nx - 1) / 2, (ny - 1) / 2, (nz - 1) / 2);
}

function isConstantData(data) {
  let min = Infinity;
  let max = -Infinity;
  for (let i = 0; i < data.length; i++) {
    const v = data[i];
    if (!Number.isFinite(v)) continue;
    if (v < min) min = v;
    if (v > max) max = v;
  }
  return !(max > min);
}

/**
 * Clean non-finite values to 0 and clamp extreme negative interpolation artefacts before
 * registration without mutating the caller's input buffer.
 */
function sanitizeVolume(volume) {
  const bgInfo = estimateVolumeBackground(volume);
  const fill = bgInfo.known ? bgInfo.value : 0;
  const out = new Float32Array(volume.data.length);
  for (let i = 0; i < volume.data.length; i++) {
    const v = volume.data[i];
    out[i] = Number.isFinite(v) ? v : fill;
  }
  return { data: out, dims: volume.dims, affine: volume.affine, headerBytes: volume.headerBytes ?? null };
}

function foregroundUnionMask(dataA, bgA, dataB, bgB) {
  const nonZeroA = Boolean(bgA?.known && bgA.value !== 0);
  const nonZeroB = Boolean(bgB?.known && bgB.value !== 0);
  if (!nonZeroA && !nonZeroB) return null;
  return (i) => {
    const a = dataA[i];
    const b = dataB[i];
    const fgA = nonZeroA ? (Number.isFinite(a) && Math.abs(a - bgA.value) > bgA.eps) : a !== 0;
    const fgB = nonZeroB ? (Number.isFinite(b) && Math.abs(b - bgB.value) > bgB.eps) : b !== 0;
    return fgA || fgB;
  };
}

/**
 * Robust rigid NMI registration of a secondary sequence to the centre sequence.
 * Starts from scanner physical coordinates (identity) because sequences in one MRI exam
 * usually share patient space even when FOVs differ (e.g. thick-slice FLAIR vs 3D T1c);
 * also tries image-center initialization when centers are far apart or NMI is low, picking
 * whichever achieves higher NMI on the centre image.
 */
async function registerSecondaryToCentre({
  centreVol,
  centreNii,
  centreBg = null,
  movingVol,
  movingNii,
  movingBg = null,
  movingFill = 0,
  iterations,
  registerRigid,
  resliceAffine,
  signal,
}) {
  signal?.throwIfAborted();
  const cCenter = geometricCenterRas(centreVol);
  const mCenter = geometricCenterRas(movingVol);
  const centerDistMm = Math.hypot(cCenter[0] - mCenter[0], cCenter[1] - mCenter[1], cCenter[2] - mCenter[2]);

  const matId = await registerRigid({
    fixed: centreNii,
    moving: movingNii,
    metric: 'NMI',
    iterations,
    imageCenters: false,
    initial: null,
  });
  signal?.throwIfAborted();
  assertProperRigidMatrix(matId, 'co-registration');

  const warpedIdBytes = await resliceAffine({
    fixed: centreNii,
    moving: movingNii,
    matrix: matId,
    interpolation: 'linear',
    fill: movingFill,
  });
  const warpedIdVol = decodeRawNifti(warpedIdBytes, 'coreg-id.nii');
  const nmiId = computeNmi(
    centreVol.data,
    warpedIdVol.data,
    foregroundUnionMask(centreVol.data, centreBg, warpedIdVol.data, movingBg),
  );

  if (centerDistMm <= 15 && nmiId >= 1.08) {
    return matId;
  }

  signal?.throwIfAborted();
  const matIc = await registerRigid({
    fixed: centreNii,
    moving: movingNii,
    metric: 'NMI',
    iterations,
    imageCenters: true,
    initial: null,
  });
  signal?.throwIfAborted();
  assertProperRigidMatrix(matIc, 'co-registration');
  const warpedIcBytes = await resliceAffine({
    fixed: centreNii,
    moving: movingNii,
    matrix: matIc,
    interpolation: 'linear',
    fill: movingFill,
  });
  const warpedIcVol = decodeRawNifti(warpedIcBytes, 'coreg-ic.nii');
  const nmiIc = computeNmi(
    centreVol.data,
    warpedIcVol.data,
    foregroundUnionMask(centreVol.data, centreBg, warpedIcVol.data, movingBg),
  );

  return nmiIc > nmiId ? matIc : matId;
}

/**
 * Robust rigid NMI registration of the centre sequence to the SRI24 atlas template.
 * Uses BrainLesion/CaPTk's `-ia-image-centers` start first; if NMI is borderline (< 1.05,
 * e.g. large neck/shoulder FOV or cropped slab), also tries an intensity-weighted foreground
 * center-of-mass start and keeps whichever gives higher NMI with SRI24.
 */
async function registerCentreToAtlas({
  templateVol,
  templateNii,
  centreVol,
  centreNii,
  centreBg = null,
  centreFill = 0,
  movingMaskNii = null,
  iterations,
  registerRigid,
  resliceAffine,
  signal,
}) {
  signal?.throwIfAborted();
  const matIc = await registerRigid({
    fixed: templateNii,
    moving: centreNii,
    movingMask: movingMaskNii,
    metric: 'NMI',
    iterations,
    imageCenters: true,
    initial: null,
  });
  signal?.throwIfAborted();
  assertProperRigidMatrix(matIc, 'SRI24 atlas registration');

  const warpedIcBytes = await resliceAffine({
    fixed: templateNii,
    moving: centreNii,
    matrix: matIc,
    interpolation: 'linear',
    fill: centreFill,
  });
  const warpedIcVol = decodeRawNifti(warpedIcBytes, 'atlas-ic.nii');
  const nmiIc = computeNmi(
    warpedIcVol.data,
    templateVol.data,
    foregroundUnionMask(warpedIcVol.data, centreBg, templateVol.data, null),
  );

  if (nmiIc >= 1.06) {
    return { matrix: matIc, warpedVol: warpedIcVol };
  }

  // Fallback for cropped slabs or huge-neck FOVs where geometric image center is shifted from brain.
  signal?.throwIfAborted();
  const fixedCom = foregroundCentroidRas(templateVol);
  const movingCom = foregroundCentroidRas(centreVol);
  const initialCom = translationGreedyMatrix(
    movingCom[0] - fixedCom[0],
    movingCom[1] - fixedCom[1],
    movingCom[2] - fixedCom[2],
  );
  const matCom = await registerRigid({
    fixed: templateNii,
    moving: centreNii,
    movingMask: movingMaskNii,
    metric: 'NMI',
    iterations,
    imageCenters: false,
    initial: initialCom,
  });
  signal?.throwIfAborted();
  assertProperRigidMatrix(matCom, 'SRI24 atlas registration');

  const warpedComBytes = await resliceAffine({
    fixed: templateNii,
    moving: centreNii,
    matrix: matCom,
    interpolation: 'linear',
    fill: centreFill,
  });
  const warpedComVol = decodeRawNifti(warpedComBytes, 'atlas-com.nii');
  const nmiCom = computeNmi(
    warpedComVol.data,
    templateVol.data,
    foregroundUnionMask(warpedComVol.data, centreBg, templateVol.data, null),
  );

  if (nmiCom > nmiIc) {
    return { matrix: matCom, warpedVol: warpedComVol };
  }
  return { matrix: matIc, warpedVol: warpedIcVol };
}

/**
 * Run BraTS/SRI24 preprocessing when needed according to `--preprocess auto|always|never`
 * and `--skull-strip synthstrip|bet|mindgrab|none`.
 *
 * Returns `{ preprocessed: false, volumes, centreRole, qc }` unchanged when bypassed.
 * When preprocessing runs, returns atlas-space skull-stripped volumes, native & atlas brain
 * masks, composed transforms, and QC metrics (or throws PreprocessingAlignmentError on
 * alignment/extraction failure).
 */
export async function preprocessForBrats({
  volumes,
  roles = Object.keys(volumes),
  mode = 'auto',
  skullStrip = 'synthstrip',
  iterations = DEFAULT_RIGID_ITERATIONS,
  decision = null,
  templateNii,
  registerRigid,
  resliceAffine,
  extractBrain,
  onProgress = () => {},
  onLog = () => {},
  signal,
}) {
  validatePreprocessMode(mode);
  validateSkullStripMethod(skullStrip);
  const activeRoles = roles.filter((r) => Boolean(volumes[r]));
  if (!activeRoles.length) throw new Error('At least one input volume is required.');
  const centreRole = selectCentreRole(activeRoles);

  const selectedVolumes = Object.fromEntries(activeRoles.map((r) => [r, volumes[r]]));
  const inputWarnings = [];
  for (const role of activeRoles) {
    for (const w of selectedVolumes[role]?.warnings ?? []) {
      inputWarnings.push(w);
      onLog(`Warning: ${w}`);
    }
  }
  const resolvedDecision = decision ?? decidePreprocessing({ volumes: selectedVolumes, mode, skullStrip });
  onLog(`Preprocessing (${mode}): ${resolvedDecision.reason}`);

  if (!resolvedDecision.run) {
    const secondaryRoles = activeRoles.filter((r) => r !== centreRole);
    const secondaryVolumes = Object.fromEntries(secondaryRoles.map((r) => [r, selectedVolumes[r]]));
    const bypassSec = evaluateBypassSecondaryQc({
      centreSequence: centreRole,
      centreVol: selectedVolumes[centreRole],
      secondaryVolumes,
    });
    for (const w of bypassSec.warnings) onLog(`Warning: ${w}`);
    const warnings = [...inputWarnings, ...bypassSec.warnings];
    return {
      preprocessed: false,
      centreRole,
      volumes: selectedVolumes,
      nativeCentre: selectedVolumes[centreRole],
      atlasBrainMask: null,
      nativeBrainMask: null,
      atlasToCenterMatrix: null,
      centerToAtlasMatrix: null,
      qc: {
        preprocessed: false,
        centre_sequence: centreRole,
        skull_strip_method: 'none',
        output_grid: 'atlas',
        ...(Object.keys(bypassSec.coregMetrics).length
          ? { registration: { coregistration: bypassSec.coregMetrics } }
          : {}),
        warnings,
        notices: noticesForRun({ skullStripped: false }),
      },
    };
  }

  if (!templateNii) throw new Error('SRI24 template NIfTI bytes are required for preprocessing.');
  if (!registerRigid || !resliceAffine) throw new Error('Greedy registration callbacks are required for preprocessing.');
  if (skullStrip !== 'none' && !extractBrain) throw new Error('Brain extraction callback is required.');

  const templateVol = decodeRawNifti(templateNii, 'sri24.nii');
  const cleanVolumes = Object.fromEntries(activeRoles.map((r) => [r, sanitizeVolume(selectedVolumes[r])]));
  for (const role of activeRoles) {
    if (isConstantData(cleanVolumes[role].data)) {
      throw new PreprocessingAlignmentError(
        `${role.toUpperCase()} image is constant or empty and cannot be preprocessed.`,
      );
    }
  }
  const rawNii = Object.fromEntries(activeRoles.map((r) => [r, encodeNiftiVolume(cleanVolumes[r], `${r} native`)]));
  const secondaryRoles = activeRoles.filter((r) => r !== centreRole);

  // Step 1: Co-register secondary sequences rigidly to centre sequence.
  const roleBgInfo = Object.fromEntries(activeRoles.map((r) => [r, estimateVolumeBackground(cleanVolumes[r])]));
  const centerToMoving = {};
  for (let i = 0; i < secondaryRoles.length; i++) {
    const role = secondaryRoles[i];
    signal?.throwIfAborted();
    onProgress(0.05 + 0.2 * (i / Math.max(1, secondaryRoles.length)), `Co-registering ${role.toUpperCase()} to ${centreRole.toUpperCase()}…`);
    onLog(`Rigidly co-registering ${role.toUpperCase()} to ${centreRole.toUpperCase()}…`);
    centerToMoving[role] = await registerSecondaryToCentre({
      centreVol: cleanVolumes[centreRole],
      centreNii: rawNii[centreRole],
      centreBg: roleBgInfo[centreRole],
      movingVol: cleanVolumes[role],
      movingNii: rawNii[role],
      movingBg: roleBgInfo[role],
      movingFill: roleBgInfo[role].known ? roleBgInfo[role].value : 0,
      iterations: DEFAULT_COREG_ITERATIONS,
      registerRigid,
      resliceAffine,
      signal,
    });
  }

  // Step 2: Register centre sequence rigidly to SRI24 template.
  // When --skull-strip none (already skull-stripped off-grid input), build the source foreground
  // mask (voxels differing from its estimated background) and reslice both intensities (with
  // source-background fill) and that source mask (nearest-neighbour, zero fill).
  signal?.throwIfAborted();
  onProgress(0.3, `Registering ${centreRole.toUpperCase()} to SRI24 atlas…`);
  onLog(`Rigidly registering ${centreRole.toUpperCase()} to SRI24 atlas…`);
  const centreBg = roleBgInfo[centreRole];
  const centreFill = centreBg.known ? centreBg.value : 0;
  const sourceFgMaskNii = skullStrip === 'none'
    ? encodeNiftiVolume(
      {
        data: Uint8Array.from(
          cleanVolumes[centreRole].data,
          (v) => (centreBg.known
            ? (Number.isFinite(v) && Math.abs(v - centreBg.value) > centreBg.eps ? 1 : 0)
            : (Number.isFinite(v) && v !== 0 ? 1 : 0)),
        ),
        dims: cleanVolumes[centreRole].dims,
        affine: cleanVolumes[centreRole].affine,
      },
      'moving brain mask',
    )
    : null;
  const movingMaskNii = skullStrip === 'none' && centreBg.known ? sourceFgMaskNii : null;
  const { matrix: atlasToCenterPass1, warpedVol: warpedCenterPass1 } = await registerCentreToAtlas({
    templateVol,
    templateNii,
    centreVol: cleanVolumes[centreRole],
    centreNii: rawNii[centreRole],
    centreBg,
    centreFill,
    movingMaskNii,
    iterations,
    registerRigid,
    resliceAffine,
    signal,
  });

  // Step 3: Skull-strip the pass-1 atlas-space centre image.
  signal?.throwIfAborted();
  let atlasBrainMask;
  let skullStripProvenance = null;
  if (skullStrip === 'none') {
    onProgress(0.55, 'Using existing brain support (--skull-strip none)…');
    onLog('Skipping skull stripping (--skull-strip none); reslicing source foreground mask to SRI24.');
    const reslicedMaskVol = decodeRawNifti(
      await resliceAffine({
        fixed: templateNii,
        moving: sourceFgMaskNii,
        matrix: atlasToCenterPass1,
        interpolation: 'nearest',
        fill: 0,
      }),
      'atlas_source_brain_mask.nii',
    );
    atlasBrainMask = Uint8Array.from(reslicedMaskVol.data, (v) => (v >= 0.5 ? 1 : 0));
  } else {
    onProgress(0.45, `Skull-stripping ${centreRole.toUpperCase()} with ${skullStrip}…`);
    onLog(`Running ${skullStrip} brain extraction on SRI24-aligned ${centreRole.toUpperCase()}…`);
    const stripped = await extractBrain({
      volume: warpedCenterPass1,
      method: skullStrip,
      onProgress: (frac, msg) => onProgress(0.45 + 0.25 * (frac || 0), msg || `Skull-stripping (${skullStrip})…`),
      onLog,
      signal,
    });
    signal?.throwIfAborted();
    atlasBrainMask = Uint8Array.from(stripped.mask.data, (v) => (v ? 1 : 0));
    skullStripProvenance = stripped.provenance ?? null;
  }

  // Step 4: Pass-2 stripped-brain rigid refinement against stripped SRI24 (2 mm, 6 DOF NMI).
  // Eliminates neck/jaw/skull/defacing rotation bias from Pass 1, then composes
  // M_atlas_to_center = M_pass1 * M_refine so every final sequence is interpolated ONCE from native.
  let atlasToCenterMatrix = atlasToCenterPass1;
  let warpedCenterUnmasked = warpedCenterPass1;
  let refinementApplied = false;
  let refinementRotationDeg = 0;
  const isFullSri24 = templateVol.dims[0] === SRI24_DIMS[0]
    && templateVol.dims[1] === SRI24_DIMS[1]
    && templateVol.dims[2] === SRI24_DIMS[2];

  if (skullStrip !== 'none' && isFullSri24) {
    const pass1Prior = compareMaskToSri24Prior(atlasBrainMask, templateVol.dims);
    if (pass1Prior && pass1Prior.voxelCount > 100000) {
      signal?.throwIfAborted();
      onProgress(0.72, 'Refining brain alignment to SRI24…');
      onLog('Running pass-2 rigid brain-to-brain refinement against stripped SRI24 (2 mm NMI)…');
      const sriPriorMask = getSri24BrainPrior(0).mask;
      const strippedTpl2mm = encodeNiftiVolume(
        downsample2x({
          data: Float32Array.from(templateVol.data, (v, i) => (sriPriorMask[i] ? v : 0)),
          dims: templateVol.dims,
          affine: templateVol.affine,
        }),
        'sri24 stripped 2mm',
      );
      const strippedCenter2mm = encodeNiftiVolume(
        downsample2x({
          data: Float32Array.from(warpedCenterPass1.data, (v, i) => (atlasBrainMask[i] ? v : 0)),
          dims: warpedCenterPass1.dims,
          affine: warpedCenterPass1.affine,
        }),
        'center stripped 2mm',
      );
      const refineMatrix = await registerRigid({
        fixed: strippedTpl2mm,
        moving: strippedCenter2mm,
        metric: 'NMI',
        iterations: DEFAULT_REFINE_ITERATIONS,
        imageCenters: false,
        initial: null,
      });
      signal?.throwIfAborted();
      assertProperRigidMatrix(refineMatrix, 'SRI24 brain refinement');
      const rotDeg = rigidRotationDegrees(refineMatrix);
      if (rotDeg <= 25) {
        const maskPass1Nii = encodeNiftiVolume(
          {
            data: Float32Array.from(atlasBrainMask, (v) => (v ? 1 : 0)),
            dims: templateVol.dims,
            affine: templateVol.affine,
          },
          'pass1 brain mask',
        );
        const refinedMaskVol = decodeRawNifti(
          await resliceAffine({
            fixed: templateNii,
            moving: maskPass1Nii,
            matrix: refineMatrix,
            interpolation: 'linear',
            fill: 0,
          }),
          'refined_brain_mask.nii',
        );
        const refinedMask = Uint8Array.from(refinedMaskVol.data, (v) => (v >= 0.5 ? 1 : 0));
        const refinedPrior = compareMaskToSri24Prior(refinedMask, templateVol.dims);
        if (
          refinedPrior
          && refinedPrior.voxelCount > 100000
          && refinedPrior.dice >= pass1Prior.dice - 0.005
          && refinedPrior.outsideDilated8mmFraction <= pass1Prior.outsideDilated8mmFraction + 0.02
        ) {
          const composedCenter = composeAtlasToMoving(atlasToCenterPass1, refineMatrix);
          assertProperRigidMatrix(composedCenter, 'composed SRI24 center transform');
          atlasToCenterMatrix = composedCenter;
          atlasBrainMask = refinedMask;
          // Single-interpolation final reslice of native centre onto refined SRI24 grid.
          warpedCenterUnmasked = decodeRawNifti(
            await resliceAffine({
              fixed: templateNii,
              moving: rawNii[centreRole],
              matrix: atlasToCenterMatrix,
              interpolation: 'linear',
              fill: centreFill,
            }),
            `${centreRole}_atlas.nii`,
          );
          refinementApplied = true;
          refinementRotationDeg = rotDeg;
          onLog(`Refined SRI24 alignment (${rotDeg.toFixed(2)}°; prior Dice ${pass1Prior.dice.toFixed(4)} → ${refinedPrior.dice.toFixed(4)}).`);
        }
      }
    }
  }

  const centerToAtlasMatrix = invertGreedyMatrix(atlasToCenterMatrix);

  // Step 5: Compose transforms and reslice each secondary sequence ONCE directly onto final SRI24,
  // plus a geometric FOV mask (all-ones native grid, nearest-neighbour, zero fill) for coverage QC.
  const warpedUnmasked = { [centreRole]: warpedCenterUnmasked };
  const atlasToMoving = { [centreRole]: atlasToCenterMatrix };
  const secondaryFovMasks = {};
  for (let i = 0; i < secondaryRoles.length; i++) {
    const role = secondaryRoles[i];
    signal?.throwIfAborted();
    onProgress(0.78 + 0.1 * (i / Math.max(1, secondaryRoles.length)), `Resampling ${role.toUpperCase()} to SRI24…`);
    const composed = composeAtlasToMoving(centerToMoving[role], atlasToCenterMatrix);
    assertProperRigidMatrix(composed, `composed atlas->${role}`);
    atlasToMoving[role] = composed;
    const secBg = roleBgInfo[role];
    const warpedBytes = await resliceAffine({
      fixed: templateNii,
      moving: rawNii[role],
      matrix: composed,
      interpolation: 'linear',
      fill: secBg.known ? secBg.value : 0,
    });
    warpedUnmasked[role] = decodeRawNifti(warpedBytes, `${role}_atlas.nii`);

    const secDims = cleanVolumes[role].dims;
    const fovNativeNii = encodeNiftiVolume(
      {
        data: new Uint8Array(secDims[0] * secDims[1] * secDims[2]).fill(1),
        dims: secDims,
        affine: cleanVolumes[role].affine,
      },
      `${role} fov mask`,
    );
    const fovAtlasVol = decodeRawNifti(
      await resliceAffine({
        fixed: templateNii,
        moving: fovNativeNii,
        matrix: composed,
        interpolation: 'nearest',
        fill: 0,
      }),
      `${role}_fov_atlas.nii`,
    );
    secondaryFovMasks[role] = Uint8Array.from(fovAtlasVol.data, (v) => (v >= 0.5 ? 1 : 0));
  }

  const atlasVolumes = {};
  for (const role of activeRoles) {
    const src = warpedUnmasked[role].data;
    const masked = new Float32Array(src.length);
    for (let i = 0; i < src.length; i++) {
      masked[i] = atlasBrainMask[i] ? src[i] : 0;
    }
    atlasVolumes[role] = {
      data: masked,
      dims: templateVol.dims,
      affine: templateVol.affine,
    };
  }

  // Compute inter-sequence co-registration QC (including geometric FOV coverage & L–R mirror check).
  const coregMetrics = {};
  for (const role of secondaryRoles) {
    coregMetrics[role] = computeSecondaryMetrics({
      centreData: warpedCenterUnmasked.data,
      secondaryData: warpedUnmasked[role].data,
      dims: templateVol.dims,
      brainMask: atlasBrainMask,
      fovMask: secondaryFovMasks[role],
    });
  }

  // Step 5: Map the atlas brain mask back onto the native centre grid.
  signal?.throwIfAborted();
  onProgress(0.9, 'Mapping brain mask to native grid…');
  const atlasMaskFloat = Float32Array.from(atlasBrainMask, (v) => (v ? 1 : 0));
  const atlasMaskNii = encodeNiftiVolume(
    { data: atlasMaskFloat, dims: templateVol.dims, affine: templateVol.affine },
    'atlas brain mask',
  );
  const nativeMaskBytes = await resliceAffine({
    fixed: rawNii[centreRole],
    moving: atlasMaskNii,
    matrix: centerToAtlasMatrix,
    interpolation: 'linear',
    fill: 0,
  });
  const nativeMaskVol = decodeRawNifti(nativeMaskBytes, 'native_brain_mask.nii');
  const nativeBrainMask = new Uint8Array(nativeMaskVol.data.length);
  for (let i = 0; i < nativeBrainMask.length; i++) {
    nativeBrainMask[i] = nativeMaskVol.data[i] >= 0.5 ? 1 : 0;
  }

  // Step 6: Evaluate QC metrics and enforce hard-error vs warning gates.
  const qc = evaluatePreprocessingQc({
    centreSequence: centreRole,
    skullStripMethod: skullStrip,
    warpedCenterUnmasked,
    templateVol,
    atlasBrainMask,
    nativeBrainMask,
    nativeAffine: selectedVolumes[centreRole].affine,
    atlasToCenterMatrix,
    coregMetrics,
  });
  qc.registration.refinement_applied = refinementApplied;
  if (refinementApplied) {
    qc.registration.refinement_rotation_degrees = Number(refinementRotationDeg.toFixed(2));
  }
  for (const w of qc.warnings) onLog(`Warning: ${w}`);
  if (inputWarnings.length) {
    qc.warnings = [...inputWarnings, ...qc.warnings];
  }
  onProgress(1, 'Preprocessing complete');

  return {
    preprocessed: true,
    centreRole,
    volumes: atlasVolumes,
    nativeCentre: selectedVolumes[centreRole],
    nativeCentreNii: rawNii[centreRole],
    atlasDims: templateVol.dims,
    atlasAffine: templateVol.affine,
    atlasBrainMask,
    nativeBrainMask,
    atlasToCenterMatrix,
    centerToAtlasMatrix,
    atlasToMoving,
    skullStripProvenance,
    qc,
  };
}

/**
 * Resample one or more atlas-space Float32 probability channels linearly back onto the native
 * centre grid so thresholding happens cleanly in native space.
 */
export async function backprojectProbabilities({
  channels,
  atlasDims,
  atlasAffine,
  nativeCentreNii,
  centerToAtlasMatrix,
  resliceAffine,
  signal,
}) {
  const nativeChannels = [];
  for (let c = 0; c < channels.length; c++) {
    signal?.throwIfAborted();
    const probNii = encodeNiftiVolume(
      { data: channels[c], dims: atlasDims, affine: atlasAffine },
      `atlas prob channel ${c}`,
    );
    const nativeBytes = await resliceAffine({
      fixed: nativeCentreNii,
      moving: probNii,
      matrix: centerToAtlasMatrix,
      interpolation: 'linear',
      fill: 0,
    });
    const nativeVol = decodeRawNifti(nativeBytes, `native_prob_${c}.nii`);
    nativeChannels.push(nativeVol.data);
  }
  return nativeChannels;
}

/**
 * Fallback: resample a discrete atlas-space Uint8 label volume onto the native centre grid
 * with nearest-neighbour interpolation.
 */
export async function backprojectLabelsNearest({
  labels,
  atlasDims,
  atlasAffine,
  nativeCentreNii,
  centerToAtlasMatrix,
  resliceAffine,
  signal,
}) {
  signal?.throwIfAborted();
  const lblNii = encodeNiftiVolume(
    { data: Uint8Array.from(labels), dims: atlasDims, affine: atlasAffine },
    'atlas labels',
  );
  const nativeBytes = await resliceAffine({
    fixed: nativeCentreNii,
    moving: lblNii,
    matrix: centerToAtlasMatrix,
    interpolation: 'nearest',
    fill: 0,
  });
  const nativeVol = decodeRawNifti(nativeBytes, 'native_labels.nii');
  return Uint8Array.from(nativeVol.data, (v) => Math.max(0, Math.min(255, Math.round(v))));
}
