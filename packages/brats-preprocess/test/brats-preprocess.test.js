import assert from 'node:assert/strict';
import test from 'node:test';
import { gunzipSync, gzipSync } from 'node:zlib';
import { loadGreedySingleThread } from '@neurodesk/greedy/single';
import { registerMultichannelAffineGreedy, resliceAffineGreedy } from '@neurodesk/greedy';
import {
  BRAIN_EXTRACTION_NOTICE,
  PreprocessingAlignmentError,
  QC_THRESHOLDS,
  SRI24_AFFINE,
  SRI24_BRAIN_ELLIPSOIDS,
  SRI24_DIMS,
  UserFacingError,
  backprojectLabelsNearest,
  backprojectProbabilities,
  classifyErrorReason,
  compareMaskToSri24Prior,
  composeAtlasToMoving,
  computeNmi,
  computeRobustNmi,
  computeSecondaryMetrics,
  decidePreprocessing,
  decodeRawNifti,
  encodeNiftiVolume,
  encodeUint8MatchingNative,
  evaluateBypassSecondaryQc,
  evaluatePreprocessingQc,
  formatBorderError,
  getSri24BrainPrior,
  inspectSkullState,
  invertGreedyMatrix,
  isOnAtlasGrid,
  mirrorVolumeX,
  multiplyMat4,
  noticesForRun,
  parseGreedyMatrix,
  preprocessForBrats,
  readNativeNifti,
  readNativeNiftiAsync,
  rigidRotationDegrees,
  selectCentreRole,
} from '../src/index.js';

function makeEllipsoidVolume({ dims, affine, radii, center = null, intensity = 500, background = 0, addNeck = false, addAsymmetricBlob = false }) {
  const [nx, ny, nz] = dims;
  const [cx, cy, cz] = center ?? [nx / 2, ny / 2, nz / 2];
  const [rx, ry, rz] = radii;
  const data = new Float32Array(nx * ny * nz);
  if (background !== 0) data.fill(background);
  for (let z = 0; z < nz; z++) {
    const dz = (z - cz) / rz;
    for (let y = 0; y < ny; y++) {
      const dy = (y - cy) / ry;
      const row = nx * (y + ny * z);
      for (let x = 0; x < nx; x++) {
        const dx = (x - cx) / rx;
        const r2 = dx * dx + dy * dy + dz * dz;
        if (r2 <= 1) {
          data[row + x] = intensity * (0.7 + 0.3 * Math.exp(-r2 * 2));
        }
        if (addNeck && z < 16 && dx * dx * 2 + dy * dy * 2 <= 1) {
          data[row + x] = intensity * 0.6;
        }
        // Asymmetric bright sphere strictly on the +x side (high x index) for L-R orientation check.
        if (addAsymmetricBlob) {
          const bx = (x - (cx + rx * 0.45)) / Math.max(2, rx * 0.18);
          const by = (y - (cy - ry * 0.2)) / Math.max(2, ry * 0.18);
          const bz = (z - (cz + rz * 0.15)) / Math.max(2, rz * 0.18);
          if (bx * bx + by * by + bz * bz <= 1) {
            data[row + x] = intensity * 1.8;
          }
        }
      }
    }
  }
  return { data, dims, affine };
}

test('selectCentreRole prefers t1c, then t1n, then t2f, then t2w', () => {
  assert.equal(selectCentreRole(['t2w', 't2f', 't1c']), 't1c');
  assert.equal(selectCentreRole(['t2w', 't2f', 't1n']), 't1n');
  assert.equal(selectCentreRole(['t2w', 't2f']), 't2f');
  assert.equal(selectCentreRole(['t2w']), 't2w');
});

function makeCanonicalBrainVolume({ affine = SRI24_AFFINE.map((r) => [...r]), flipXY = false, background = 0, addShell = false, shiftY = 0, carveCavity = false } = {}) {
  const dims = [...SRI24_DIMS];
  const [nx, ny, nz] = dims;
  const n = nx * ny * nz;
  const data = new Float32Array(n);
  if (background !== 0) data.fill(background);
  const prior0 = getSri24BrainPrior(0).mask;
  const prior12 = addShell ? getSri24BrainPrior(12).mask : null;
  const prior15 = addShell ? getSri24BrainPrior(15).mask : null;
  const plane = nx * ny;
  for (let z = 0; z < nz; z++) {
    const zOff = z * plane;
    for (let y = 0; y < ny; y++) {
      const sy = y - shiftY;
      const yOff = zOff + y * nx;
      for (let x = 0; x < nx; x++) {
        const lx = flipXY ? nx - 1 - x : x;
        const ly = flipXY ? ny - 1 - sy : sy;
        if (ly < 0 || ly >= ny) continue;
        const srcIdx = lx + nx * (ly + ny * z);
        if (prior0[srcIdx]) {
          // Spatially varying realistic intensity so NMI and histograms are non-degenerate.
          data[yOff + x] = 400 + ((lx * 3 + ly * 5 + z * 7) % 250);
        } else if (addShell && prior15[srcIdx] && !prior12[srcIdx]) {
          data[yOff + x] = 250;
        }
      }
    }
  }
  if (carveCavity) {
    for (let z = 65; z < 115; z++) {
      for (let y = 55; y < 110; y++) {
        for (let x = 65; x < 110; x++) {
          if (((x - 88) / 24) ** 2 + ((y - 82) / 26) ** 2 + ((z - 90) / 24) ** 2 <= 1) {
            data[x + nx * (y + ny * z)] = 0;
          }
        }
      }
    }
  }
  return { data, dims, affine };
}

test('decidePreprocessing requires positive SRI24 brain evidence and catches Astra shell, cropped head, shifts and axis flips', () => {
  // 1. Canonical LPS BraTS-style stripped brain -> bypasses in auto
  const strippedLps = makeCanonicalBrainVolume();
  const lpsState = inspectSkullState(strippedLps);
  assert.equal(lpsState.looksSkullStripped, true, lpsState.reason);
  assert.ok(lpsState.sri24PriorDice > 0.99);
  assert.equal(lpsState.outsideSri24Dilated8mmFraction, 0);
  assert.equal(decidePreprocessing({ volumes: { t1c: strippedLps }, mode: 'auto', skullStrip: 'synthstrip' }).run, false);
  assert.equal(decidePreprocessing({ volumes: { t1c: strippedLps }, mode: 'always', skullStrip: 'synthstrip' }).run, true);
  assert.equal(decidePreprocessing({ volumes: { t1c: strippedLps }, mode: 'never', skullStrip: 'synthstrip' }).run, false);

  // 2. Canonical BraTS-MET RAS-stored stripped brain (+1, +1, +1, origin [0, 239, 0]) -> bypasses in auto
  const rasAffine = [[1, 0, 0, 0], [0, 1, 0, 239], [0, 0, 1, 0], [0, 0, 0, 1]];
  const strippedRas = makeCanonicalBrainVolume({ affine: rasAffine, flipXY: true });
  assert.equal(isOnAtlasGrid(strippedRas), true);
  assert.equal(decidePreprocessing({ volumes: { t1c: strippedRas }, mode: 'auto', skullStrip: 'synthstrip' }).run, false);

  // 3. Large resection cavity on canonical SRI24 brain still bypasses cleanly
  const cavity = makeCanonicalBrainVolume({ carveCavity: true });
  assert.equal(decidePreprocessing({ volumes: { t1c: cavity }, mode: 'auto', skullStrip: 'synthstrip' }).run, false);

  // 4. Astra's synthetic extracranial shell (clean zero corners, vol < 2200 mL, empty border!) -> MUST preprocess
  const astraShell = makeCanonicalBrainVolume({ addShell: true });
  const shellState = inspectSkullState(astraShell);
  assert.equal(shellState.cornersClean, true);
  assert.ok(shellState.foregroundVolumeMl < 2200);
  assert.equal(shellState.looksSkullStripped, false);
  assert.ok(shellState.outsideSri24Dilated8mmFraction > 0.05);
  assert.equal(decidePreprocessing({ volumes: { t1c: astraShell }, mode: 'auto', skullStrip: 'synthstrip' }).run, true);
  // --preprocess never stays the explicit override
  assert.equal(decidePreprocessing({ volumes: { t1c: astraShell }, mode: 'never', skullStrip: 'synthstrip' }).run, false);

  // 5. Full-head / cropped zero-padded head on SRI24 grid -> MUST preprocess
  const affine = SRI24_AFFINE.map((r) => [...r]);
  const skullOn = makeEllipsoidVolume({ dims: [...SRI24_DIMS], affine, radii: [90, 108, 76], center: [120, 120, 72], addNeck: true });
  assert.equal(inspectSkullState(skullOn).looksSkullStripped, false);
  assert.equal(decidePreprocessing({ volumes: { t1c: skullOn }, mode: 'auto', skullStrip: 'synthstrip' }).run, true);

  // 6. Shifted brain inside 240x240x155 (25 mm Y shift) -> MUST preprocess
  const shiftedContent = makeCanonicalBrainVolume({ shiftY: 25 });
  assert.equal(inspectSkullState(shiftedContent).looksSkullStripped, false);
  assert.equal(decidePreprocessing({ volumes: { t1c: shiftedContent }, mode: 'auto', skullStrip: 'synthstrip' }).run, true);

  // 7. Shifted 1 mm affine origin [0, 0, 0] or axis-flipped (L-R / H-F) 240x240x155 -> rejected by isOnAtlasGrid
  assert.equal(isOnAtlasGrid({ dims: [...SRI24_DIMS], affine: [[1, 0, 0, 0], [0, 1, 0, 0], [0, 0, 1, 0], [0, 0, 0, 1]] }), false);
  assert.equal(isOnAtlasGrid({ dims: [...SRI24_DIMS], affine: [[1, 0, 0, 0], [0, -1, 0, 239], [0, 0, 1, 0], [0, 0, 0, 1]] }), false); // L-R flip
  assert.equal(isOnAtlasGrid({ dims: [...SRI24_DIMS], affine: [[-1, 0, 0, 0], [0, -1, 0, 239], [0, 0, -1, 154], [0, 0, 0, 1]] }), false); // H-F flip

  // 8. Non-uniform background noise on SRI24 grid -> MUST preprocess
  const noisyBg = makeCanonicalBrainVolume();
  noisyBg.data[0] = 25;
  noisyBg.data[SRI24_DIMS[0] - 1] = 85;
  assert.equal(decidePreprocessing({ volumes: { t1c: noisyBg }, mode: 'auto', skullStrip: 'synthstrip' }).run, true);

  // 9. Oblique 240x240x155 1 mm scan -> rejected by isOnAtlasGrid
  const deg = (15 * Math.PI) / 180;
  const obliqueAffine = [
    [-Math.cos(deg), Math.sin(deg), 0, 0],
    [-Math.sin(deg), -Math.cos(deg), 0, 239],
    [0, 0, 1, 0],
    [0, 0, 0, 1],
  ];
  assert.equal(isOnAtlasGrid({ dims: [...SRI24_DIMS], affine: obliqueAffine }), false);

  // 10. Mismatched affines across sequences trigger co-registration under auto
  const shiftedAffine = [[-1, 0, 0, 2], [0, -1, 0, 239], [0, 0, 1, 0], [0, 0, 0, 1]];
  assert.equal(
    decidePreprocessing({
      volumes: { t1c: strippedLps, t2f: { ...strippedLps, affine: shiftedAffine } },
      mode: 'auto',
      skullStrip: 'synthstrip',
    }).run,
    true,
  );
});

test('matrix composition and inversion satisfy M_atlas_to_s = M_center_to_s * M_atlas_to_center', () => {
  const rad = (20 * Math.PI) / 180;
  const c = Math.cos(rad);
  const s = Math.sin(rad);
  const atlasToCenter = `${c} ${-s} 0 10\n${s} ${c} 0 -5\n0 0 1 3\n0 0 0 1\n`;
  const centerToFlair = `1 0 0 -4\n0 ${c} ${-s} 6\n0 ${s} ${c} -2\n0 0 0 1\n`;
  const composed = composeAtlasToMoving(centerToFlair, atlasToCenter);
  const inv = invertGreedyMatrix(atlasToCenter);
  const identity = multiplyMat4(parseGreedyMatrix(atlasToCenter), parseGreedyMatrix(inv));
  for (let r = 0; r < 4; r++) {
    for (let k = 0; k < 4; k++) {
      assert.ok(Math.abs(identity[r][k] - (r === k ? 1 : 0)) < 1e-10);
    }
  }
  assert.ok(Math.abs(rigidRotationDegrees(atlasToCenter) - 20) < 1e-6);
  const prod = parseGreedyMatrix(composed);
  assert.ok(Math.abs(prod[0][3] - 6) < 1e-10);
});

test('evaluatePreprocessingQc enforces calibrated SRI24 anatomical error/warning gates and refuses bad secondary sequences by name', () => {
  const affine = SRI24_AFFINE.map((r) => [...r]);
  const tpl = makeCanonicalBrainVolume();
  const idMat = '1 0 0 0\n0 1 0 0\n0 0 1 0\n0 0 0 1\n';
  const prior0 = getSri24BrainPrior(0).mask;

  // 1. Aligned brain (including large resection cavity) passes cleanly with zero errors
  const cavity = makeCanonicalBrainVolume({ carveCavity: true });
  const cavityMask = Uint8Array.from(cavity.data, (v) => (v > 0 ? 1 : 0));
  const okQc = evaluatePreprocessingQc({
    centreSequence: 't1c',
    skullStripMethod: 'synthstrip',
    warpedCenterUnmasked: cavity,
    templateVol: tpl,
    atlasBrainMask: cavityMask,
    nativeBrainMask: cavityMask,
    nativeAffine: affine,
    atlasToCenterMatrix: idMat,
    coregMetrics: { t2f: { nmi: 1.03, brainCoverage: 0.98, isConstant: false } },
  });
  assert.equal(okQc.warnings.length, 0);
  assert.ok(okQc.registration.sri24_brain_dice > 0.9);

  // 2. Empty mask -> hard error
  const emptyMask = new Uint8Array(prior0.length);
  assert.throws(
    () => evaluatePreprocessingQc({
      centreSequence: 't1c',
      skullStripMethod: 'synthstrip',
      warpedCenterUnmasked: tpl,
      templateVol: tpl,
      atlasBrainMask: emptyMask,
      nativeBrainMask: emptyMask,
      nativeAffine: affine,
      atlasToCenterMatrix: idMat,
    }),
    PreprocessingAlignmentError,
  );

  // 3. 30 mm shift -> hard error (centroid > 18 mm, Dice < 0.72, outside > 10%)
  const shifted30 = makeCanonicalBrainVolume({ shiftY: 30 });
  const shifted30Mask = Uint8Array.from(shifted30.data, (v) => (v > 0 ? 1 : 0));
  assert.throws(
    () => evaluatePreprocessingQc({
      centreSequence: 't1c',
      skullStripMethod: 'synthstrip',
      warpedCenterUnmasked: shifted30,
      templateVol: tpl,
      atlasBrainMask: shifted30Mask,
      nativeBrainMask: shifted30Mask,
      nativeAffine: affine,
      atlasToCenterMatrix: idMat,
    }),
    PreprocessingAlignmentError,
  );

  // 4. 13 mm borderline shift -> delivers with warning rather than refusing
  const shifted13 = makeCanonicalBrainVolume({ shiftY: 13 });
  const shifted13Mask = Uint8Array.from(shifted13.data, (v) => (v > 0 ? 1 : 0));
  const warnQc = evaluatePreprocessingQc({
    centreSequence: 't1c',
    skullStripMethod: 'synthstrip',
    warpedCenterUnmasked: shifted13,
    templateVol: tpl,
    atlasBrainMask: shifted13Mask,
    nativeBrainMask: shifted13Mask,
    nativeAffine: affine,
    atlasToCenterMatrix: idMat,
  });
  assert.ok(warnQc.warnings.length >= 1, '13 mm borderline shift must emit warning');

  // 5. Constant secondary sequence -> hard error naming T2F
  assert.throws(
    () => evaluatePreprocessingQc({
      centreSequence: 't1c',
      skullStripMethod: 'synthstrip',
      warpedCenterUnmasked: tpl,
      templateVol: tpl,
      atlasBrainMask: prior0,
      nativeBrainMask: prior0,
      nativeAffine: affine,
      atlasToCenterMatrix: idMat,
      coregMetrics: { t2f: { nmi: 1.0, brainCoverage: 1.0, isConstant: true } },
    }),
    /T2F.*constant/i,
  );

  // 6. Uncorrelated secondary sequence (NMI ~1.000) -> hard error naming T2W
  assert.throws(
    () => evaluatePreprocessingQc({
      centreSequence: 't1c',
      skullStripMethod: 'synthstrip',
      warpedCenterUnmasked: tpl,
      templateVol: tpl,
      atlasBrainMask: prior0,
      nativeBrainMask: prior0,
      nativeAffine: affine,
      atlasToCenterMatrix: idMat,
      coregMetrics: { t2w: { nmi: 1.0002, brainCoverage: 0.99, isConstant: false } },
    }),
    /T2W.*mutual information/i,
  );

  assert.ok(computeNmi(tpl.data, tpl.data, prior0) > 1.5);
  assert.ok(computeRobustNmi(tpl.data, tpl.data, prior0) > 1.5);
  assert.ok(compareMaskToSri24Prior(prior0).dice > 0.99);
  assert.equal(SRI24_BRAIN_ELLIPSOIDS.length, 4);
});

test('Greedy round-trip preserves physical alignment and left-right handedness across oblique, LPS/RAS, anisotropic and multi-sequence motion', async () => {
  const api = await loadGreedySingleThread();
  const greedy = {
    registerRigid: async ({ fixed, moving, metric, iterations, imageCenters, initial }) =>
      registerMultichannelAffineGreedy({ api, channels: [{ fixed, moving }], dof: 6, metric, iterations, imageCenters, initial }),
    resliceAffine: async ({ fixed, moving, matrix, interpolation, fill }) =>
      resliceAffineGreedy({ api, fixed, moving, matrix, interpolation, fill }),
  };

  // Compact synthetic atlas (64x64x48 at 3 mm = 192x192x144 mm FOV) so the offline test runs in ~1s.
  // Use an asymmetric phantom (+RAS right hemisphere lesion blob) to verify zero left-right flip.
  const atlasDims = [64, 64, 48];
  const atlasAffine = [
    [-3, 0, 0, 96],
    [0, -3, 0, 96],
    [0, 0, 3, -72],
    [0, 0, 0, 1],
  ];
  const atlasVol = makeEllipsoidVolume({
    dims: atlasDims,
    affine: atlasAffine,
    radii: [20, 24, 16],
    center: [32, 32, 24],
    intensity: 600,
    addAsymmetricBlob: true,
  });
  const templateNii = encodeNiftiVolume(atlasVol, 'synthetic atlas');

  // Create an anisotropic (3x3x6 mm), oblique (12 deg tilt), RAS-oriented native T1c by reslicing the atlas
  const deg = (12 * Math.PI) / 180;
  const c = Math.cos(deg);
  const s = Math.sin(deg);
  const nativeDims = [64, 64, 24];
  const nativeAffine = [
    [3 * c, -3 * s, 0, -90],
    [3 * s, 3 * c, 0, -95],
    [0, 0, 6, -68],
    [0, 0, 0, 1],
  ];
  const nativeBlank = encodeNiftiVolume({ data: new Float32Array(64 * 64 * 24), dims: nativeDims, affine: nativeAffine }, 'native grid');
  const identity = '1 0 0 0\n0 1 0 0\n0 0 1 0\n0 0 0 1\n';
  const nativeT1cBytes = await greedy.resliceAffine({ fixed: nativeBlank, moving: templateNii, matrix: identity, interpolation: 'linear', fill: 0 });
  const nativeT1c = decodeRawNifti(nativeT1cBytes, 'native_t1c.nii');

  // Create a secondary FLAIR sequence with different grid + 8 mm head translation + 5 deg yaw
  const fDeg = (5 * Math.PI) / 180;
  const fc = Math.cos(fDeg);
  const fs = Math.sin(fDeg);
  const motionMat = `${fc} ${-fs} 0 8\n${fs} ${fc} 0 -6\n0 0 1 4\n0 0 0 1\n`;
  const flairDims = [56, 56, 28];
  const flairAffine = [
    [-3.4, 0, 0, 95],
    [0, 3.4, 0, -95],
    [0, 0, 5, -70],
    [0, 0, 0, 1],
  ];
  const flairBlank = encodeNiftiVolume({ data: new Float32Array(56 * 56 * 28), dims: flairDims, affine: flairAffine }, 'flair grid');
  const flairBytes = await greedy.resliceAffine({ fixed: flairBlank, moving: templateNii, matrix: motionMat, interpolation: 'linear', fill: 0 });
  const nativeFlair = decodeRawNifti(flairBytes, 'native_flair.nii');

  // Mock skull-stripper returning the positive phantom mask directly on the atlas grid
  const mockExtract = async ({ volume }) => ({
    mask: {
      dims: volume.dims,
      affine: volume.affine,
      data: Uint8Array.from(volume.data, (v) => (v > 100 ? 1 : 0)),
    },
    provenance: { method: 'mock' },
  });

  // Run registration + single-interpolation compose + backprojection directly through our helpers
  const matFlairToT1c = await greedy.registerRigid({
    fixed: nativeT1cBytes,
    moving: flairBytes,
    metric: 'NMI',
    iterations: '50x25x5',
    imageCenters: false,
    initial: null,
  });
  const matAtlasToT1c = await greedy.registerRigid({
    fixed: templateNii,
    moving: nativeT1cBytes,
    metric: 'NMI',
    iterations: '50x25x5',
    imageCenters: true,
    initial: null,
  });
  const matAtlasToFlair = composeAtlasToMoving(matFlairToT1c, matAtlasToT1c);
  const atlasT1c = decodeRawNifti(
    await greedy.resliceAffine({ fixed: templateNii, moving: nativeT1cBytes, matrix: matAtlasToT1c, interpolation: 'linear', fill: 0 }),
    'atlas_t1c.nii',
  );
  const atlasFlair = decodeRawNifti(
    await greedy.resliceAffine({ fixed: templateNii, moving: flairBytes, matrix: matAtlasToFlair, interpolation: 'linear', fill: 0 }),
    'atlas_flair.nii',
  );

  // Verify asymmetric bright blob stayed on the EXACT SAME physical side (no left-right flip!)
  // In atlasVol, blob is at high x index -> physical RAS x = -3 * x + 96 < 0 (left hemisphere).
  let blobSumX = 0;
  let blobCount = 0;
  for (let z = 0; z < atlasDims[2]; z++) {
    for (let y = 0; y < atlasDims[1]; y++) {
      for (let x = 0; x < atlasDims[0]; x++) {
        if (atlasT1c.data[x + atlasDims[0] * (y + atlasDims[1] * z)] > 800) {
          blobSumX += x;
          blobCount++;
        }
      }
    }
  }
  assert.ok(blobCount > 10, 'asymmetric blob must be preserved in atlas space');
  assert.ok(blobSumX / blobCount > 36, `expected blob on x > 36 (no L-R flip), got ${(blobSumX / blobCount).toFixed(1)}`);

  // Verify co-registered FLAIR aligns tightly with atlas T1c
  assert.ok(computeNmi(atlasT1c.data, atlasFlair.data, null) > 1.25, 'composed single-interpolation FLAIR must align with T1c');

  // Backproject a synthetic atlas probability map for the asymmetric blob onto the oblique anisotropic native T1c grid
  const atlasProb = Float32Array.from(atlasT1c.data, (v) => (v > 800 ? 0.95 : 0.02));
  const [nativeProb] = await backprojectProbabilities({
    channels: [atlasProb],
    atlasDims,
    atlasAffine,
    nativeCentreNii: nativeT1cBytes,
    centerToAtlasMatrix: invertGreedyMatrix(matAtlasToT1c),
    resliceAffine: greedy.resliceAffine,
  });
  const nativeLabelsNn = await backprojectLabelsNearest({
    labels: Uint8Array.from(atlasProb, (p) => (p >= 0.5 ? 2 : 0)),
    atlasDims,
    atlasAffine,
    nativeCentreNii: nativeT1cBytes,
    centerToAtlasMatrix: invertGreedyMatrix(matAtlasToT1c),
    resliceAffine: greedy.resliceAffine,
  });

  // Check Dice between backprojected native blob and ground-truth nativeT1c blob (> 800)
  let bothProb = 0;
  let bothNn = 0;
  let gtCount = 0;
  let predProbCount = 0;
  let predNnCount = 0;
  for (let i = 0; i < nativeT1c.data.length; i++) {
    const gt = nativeT1c.data[i] > 800 ? 1 : 0;
    const pProb = nativeProb[i] >= 0.5 ? 1 : 0;
    const pNn = nativeLabelsNn[i] === 2 ? 1 : 0;
    gtCount += gt;
    predProbCount += pProb;
    predNnCount += pNn;
    if (gt && pProb) bothProb++;
    if (gt && pNn) bothNn++;
  }
  const diceProb = (2 * bothProb) / (gtCount + predProbCount);
  const diceNn = (2 * bothNn) / (gtCount + predNnCount);
  assert.ok(diceProb > 0.85, `expected native round-trip probability Dice > 0.85, got ${diceProb.toFixed(3)}`);
  assert.ok(diceNn > 0.8, `expected native round-trip NN Dice > 0.80, got ${diceNn.toFixed(3)}`);

  // Also test preprocessForBrats bypass path on exact SRI24 volume
  const sriStripped = makeCanonicalBrainVolume();
  const bypassed = await preprocessForBrats({
    volumes: { t1c: sriStripped },
    mode: 'auto',
    skullStrip: 'synthstrip',
    extractBrain: mockExtract,
  });
  assert.equal(bypassed.preprocessed, false);
  assert.equal(bypassed.volumes.t1c, sriStripped);
});

function buildCustomNifti1({
  dims = [8, 10, 6],
  pixdim0 = 1,
  pixDims = [1, 1, 1],
  qformCode = 0,
  sformCode = 0,
  quat = [0, 0, 0],
  qoff = [0, 0, 0],
  srows = null,
  xyztUnits = 2,
}) {
  const [nx, ny, nz] = dims;
  const voxels = nx * ny * nz;
  const buf = new ArrayBuffer(352 + voxels * 4);
  const dv = new DataView(buf);
  dv.setInt32(0, 348, true);
  dv.setInt16(40, 3, true);
  dv.setInt16(42, nx, true);
  dv.setInt16(44, ny, true);
  dv.setInt16(46, nz, true);
  dv.setInt16(48, 1, true);
  dv.setInt16(70, 16, true);
  dv.setInt16(72, 32, true);
  dv.setFloat32(76, pixdim0, true);
  dv.setFloat32(80, pixDims[0], true);
  dv.setFloat32(84, pixDims[1], true);
  dv.setFloat32(88, pixDims[2], true);
  dv.setFloat32(108, 352, true);
  dv.setFloat32(112, 1, true);
  dv.setUint8(123, xyztUnits);
  dv.setInt16(252, qformCode, true);
  dv.setInt16(254, sformCode, true);
  dv.setFloat32(256, quat[0], true);
  dv.setFloat32(260, quat[1], true);
  dv.setFloat32(264, quat[2], true);
  dv.setFloat32(268, qoff[0], true);
  dv.setFloat32(272, qoff[1], true);
  dv.setFloat32(276, qoff[2], true);
  if (srows) {
    for (let c = 0; c < 4; c++) {
      dv.setFloat32(280 + c * 4, srows[0][c], true);
      dv.setFloat32(296 + c * 4, srows[1][c], true);
      dv.setFloat32(312 + c * 4, srows[2][c], true);
    }
  }
  new Uint8Array(buf).set([0x6e, 0x2b, 0x31, 0x00], 344);
  const data = new Float32Array(buf, 352, voxels);
  for (let i = 0; i < voxels; i++) data[i] = i + 1;
  return new Uint8Array(buf);
}

test('readNativeNifti enforces one unified orientation and unit rule across qform, sform, conflicts, missing codes, oblique and non-mm units', async () => {
  // 1. qform-only (like UPENN-GBM): uses qform cleanly, zero warnings, preserves header
  const qOnly = buildCustomNifti1({
    pixdim0: 1,
    pixDims: [1, 1, 1],
    qformCode: 1,
    sformCode: 0,
    quat: [0, 0, 1], // 180 deg around Z -> diag(-1, -1, 1)
    qoff: [0, 239, 0],
  });
  const qVol = readNativeNifti(qOnly, { label: 'qonly.nii' });
  assert.equal(qVol.affineSource, 'qform');
  assert.deepEqual(qVol.warnings, []);
  assert.ok(qVol.headerBytes !== null);
  assert.ok(Math.abs(qVol.affine[0][0] + 1) < 1e-6);
  assert.ok(Math.abs(qVol.affine[1][1] + 1) < 1e-6);
  assert.ok(Math.abs(qVol.affine[1][3] - 239) < 1e-6);

  // 2. sform-only: uses sform cleanly, zero warnings, preserves header
  const sOnly = buildCustomNifti1({
    qformCode: 0,
    sformCode: 1,
    srows: [[-1, 0, 0, 10], [0, -1, 0, 20], [0, 0, 1, 30]],
  });
  const sVol = readNativeNifti(sOnly, { label: 'sonly.nii' });
  assert.equal(sVol.affineSource, 'sform');
  assert.deepEqual(sVol.warnings, []);
  assert.ok(sVol.headerBytes !== null);

  // 3. Conflicting sform/qform with opposite handedness -> REFUSED
  const oppHand = buildCustomNifti1({
    pixdim0: -1, // det(qform) < 0
    pixDims: [1, 1, 1],
    qformCode: 1,
    sformCode: 1,
    quat: [0, 0, 0],
    qoff: [0, 0, 0],
    srows: [[1, 0, 0, 0], [0, 1, 0, 0], [0, 0, 1, 0]], // det(sform) > 0
  });
  assert.throws(() => readNativeNifti(oppHand, { label: 'opp.nii' }), /opposite handedness/);

  // 4. Conflicting sform/qform with SAME handedness (> 1 mm diff) -> uses sform, warns, clears ambiguous headerBytes
  const sameHandConflict = buildCustomNifti1({
    pixdim0: 1,
    pixDims: [1, 1, 1],
    qformCode: 1,
    sformCode: 1,
    quat: [0, 0, 0],
    qoff: [0, 0, 0],
    srows: [[1, 0, 0, 12], [0, 1, 0, -5], [0, 0, 1, 0]], // 13 mm shifted, same handedness
  });
  const conflictVol = readNativeNifti(sameHandConflict, { label: 'conflict.nii' });
  assert.equal(conflictVol.affineSource, 'sform');
  assert.equal(conflictVol.affine[0][3], 12);
  assert.equal(conflictVol.headerAmbiguous, true);
  assert.equal(conflictVol.headerBytes, null);
  assert.equal(conflictVol.warnings.length, 1);
  assert.match(conflictVol.warnings[0], /sform and qform differ/);
  // Preprocessed output written from ambiguous input must have clean sform-only mm header
  const cleanOut = encodeUint8MatchingNative(
    { data: new Uint8Array(8 * 10 * 6), dims: conflictVol.dims, affine: conflictVol.affine, headerBytes: conflictVol.headerBytes },
    'clean',
  );
  const rereadClean = readNativeNifti(cleanOut, { label: 'clean.nii' });
  assert.deepEqual(rereadClean.warnings, []);
  assert.equal(rereadClean.affine[0][3], 12);

  // 5. Missing both codes -> LAS-centered pixdim fallback + warning
  const noCodes = buildCustomNifti1({ pixDims: [2, 2, 3], qformCode: 0, sformCode: 0 });
  const fbVol = readNativeNifti(noCodes, { label: 'nocodes.nii' });
  assert.equal(fbVol.affineSource, 'fallback');
  assert.equal(fbVol.affine[0][0], -2);
  assert.equal(fbVol.affine[1][1], 2);
  assert.equal(fbVol.affine[2][2], 3);
  assert.equal(fbVol.warnings.length, 1);
  assert.match(fbVol.warnings[0], /missing both sform_code and qform_code/);

  // 6. Oblique matching sform + qform (30 deg around Z)
  const theta = Math.PI / 6;
  const c = Math.cos(theta);
  const s = Math.sin(theta);
  const oblique = buildCustomNifti1({
    pixdim0: 1,
    pixDims: [1, 1, 2],
    qformCode: 1,
    sformCode: 1,
    quat: [0, 0, Math.sin(theta / 2)],
    qoff: [5, -3, 2],
    srows: [[c, -s, 0, 5], [s, c, 0, -3], [0, 0, 2, 2]],
  });
  const obVol = readNativeNifti(oblique, { label: 'oblique.nii' });
  assert.deepEqual(obVol.warnings, []);
  assert.ok(Math.abs(obVol.affine[0][0] - c) < 1e-5);
  assert.ok(Math.abs(obVol.affine[0][1] + s) < 1e-5);

  // 7. Non-mm units: metres (1) and micrometres (3) scale consistently to mm; unknown unit code (5) refused
  const inMetres = buildCustomNifti1({
    pixDims: [0.001, 0.001, 0.002],
    sformCode: 1,
    srows: [[0.001, 0, 0, 0.01], [0, 0.001, 0, 0.02], [0, 0, 0.002, 0.03]],
    xyztUnits: 1,
  });
  const mVol = readNativeNifti(inMetres, { label: 'metres.nii' });
  assert.ok(Math.abs(mVol.affine[0][0] - 1) < 1e-5);
  assert.ok(Math.abs(mVol.affine[2][2] - 2) < 1e-5);
  assert.ok(Math.abs(mVol.affine[0][3] - 10) < 1e-4);
  assert.equal(mVol.headerBytes, null);

  const inMicrons = buildCustomNifti1({
    pixDims: [1000, 1000, 2000],
    sformCode: 1,
    srows: [[1000, 0, 0, 10000], [0, 1000, 0, 20000], [0, 0, 2000, 30000]],
    xyztUnits: 3,
  });
  const umVol = readNativeNifti(inMicrons, { label: 'microns.nii' });
  assert.ok(Math.abs(umVol.affine[0][0] - 1) < 1e-5);
  assert.ok(Math.abs(umVol.affine[2][2] - 2) < 1e-5);
  assert.ok(Math.abs(umVol.affine[0][3] - 10) < 1e-4);

  const badUnits = buildCustomNifti1({ sformCode: 1, srows: [[1, 0, 0, 0], [0, 1, 0, 0], [0, 0, 1, 0]], xyztUnits: 5 });
  assert.throws(() => readNativeNifti(badUnits, { label: 'badunits.nii' }), /unsupported NIfTI spatial unit code/);

  // 8. Browser async reader on gzipped input matches Node sync reader identically
  const gz = gzipSync(oblique);
  const syncVol = readNativeNifti(gz, { label: 'oblique.nii.gz', decompress: (b) => gunzipSync(b) });
  const asyncVol = await readNativeNiftiAsync(gz, { label: 'oblique.nii.gz' });
  assert.deepEqual(asyncVol.dims, syncVol.dims);
  assert.deepEqual(asyncVol.affine, syncVol.affine);
  assert.deepEqual(asyncVol.data, syncVol.data);
  assert.deepEqual(asyncVol.warnings, syncVol.warnings);

  // 9. NIfTI-1 with vox_offset > 352 (e.g. AFNI XML header extension) normalizes headerBytes cleanly
  const extBytes = 8128;
  const voxOff = 352 + extBytes;
  const extBuf = new ArrayBuffer(voxOff + 8 * 10 * 6 * 4);
  const extU8 = new Uint8Array(extBuf);
  extU8.set(sOnly.subarray(0, 352), 0);
  const extDv = new DataView(extBuf);
  extDv.setFloat32(108, voxOff, true);
  extU8.set([1, 0, 0, 0], 348); // extension flag set
  extU8.fill(0x41, 352, voxOff); // simulated XML payload
  extU8.set(sOnly.subarray(352), voxOff);
  const extVolNode = readNativeNifti(Buffer.from(extU8), { label: 'afni_ext.nii' });
  const extVolBrowser = readNativeNifti(extU8, { label: 'afni_ext.nii' });
  assert.equal(extVolNode.headerBytes.byteLength, 352);
  assert.equal(extVolBrowser.headerBytes.byteLength, 352);
  assert.deepEqual(new Uint8Array(extVolNode.headerBytes), new Uint8Array(extVolBrowser.headerBytes));
  const outFromNode = encodeUint8MatchingNative(
    { data: new Uint8Array(8 * 10 * 6).fill(1), dims: extVolNode.dims, affine: extVolNode.affine, headerBytes: extVolNode.headerBytes },
    'mask',
  );
  const outFromBrowser = encodeUint8MatchingNative(
    { data: new Uint8Array(8 * 10 * 6).fill(1), dims: extVolBrowser.dims, affine: extVolBrowser.affine, headerBytes: extVolBrowser.headerBytes },
    'mask',
  );
  assert.deepEqual(outFromNode, outFromBrowser, 'Node Buffer and browser Uint8Array outputs must be byte-identical');
  assert.equal(new DataView(outFromNode.buffer, outFromNode.byteOffset, 352).getFloat32(108, true), 352);
  assert.deepEqual(Array.from(outFromNode.subarray(348, 352)), [0, 0, 0, 0]);
});

test('atlas bypass refuses constant secondary sequences by name and warns on left-right reflected secondaries', async () => {
  // Build an asymmetric textured SRI24 brain pair (T1c + correlated FLAIR) so mirroring lowers NMI.
  const dims = SRI24_DIMS;
  const affine = SRI24_AFFINE.map((r) => [...r]);
  const prior = getSri24BrainPrior(0).mask;
  const [nx, ny, nz] = dims;
  const n = nx * ny * nz;
  const t1cData = new Float32Array(n);
  const flairData = new Float32Array(n);
  const constFlairData = new Float32Array(n);
  const plane = nx * ny;
  for (let z = 0; z < nz; z++) {
    const zOff = z * plane;
    for (let y = 0; y < ny; y++) {
      const yOff = zOff + y * nx;
      for (let x = 0; x < nx; x++) {
        const i = yOff + x;
        if (!prior[i]) continue;
        // Strongly left-right asymmetric internal anatomy (left hemisphere lesion + gradient)
        const lesion = Math.exp(-((x - 155) ** 2 + (y - 120) ** 2 + (z - 82) ** 2) / 280);
        const struct = Math.sin(x * 0.09 + z * 0.05) * Math.cos(y * 0.07) + 0.5 * ((x - 120) / 60);
        t1cData[i] = 400 + 180 * struct + 350 * lesion;
        flairData[i] = 350 + 160 * struct + 420 * lesion;
        constFlairData[i] = 250; // constant inside brain, 0 outside
      }
    }
  }
  const t1c = { data: t1cData, dims, affine };
  const flair = { data: flairData, dims, affine };
  const constFlair = { data: constFlairData, dims, affine };
  const reflectedFlair = { data: mirrorVolumeX(flairData, dims, prior), dims, affine };

  // 1. Valid multi-sequence atlas bypass: clean, zero warnings, untouched buffers, full fixed notice.
  const cleanBypass = await preprocessForBrats({
    volumes: { t1c, t2f: flair },
    roles: ['t1c', 't2f'],
    mode: 'auto',
    skullStrip: 'synthstrip',
  });
  assert.equal(cleanBypass.preprocessed, false);
  assert.equal(cleanBypass.volumes.t1c, t1c);
  assert.equal(cleanBypass.volumes.t2f, flair);
  assert.deepEqual(cleanBypass.qc.warnings, []);
  assert.deepEqual(cleanBypass.qc.notices, [BRAIN_EXTRACTION_NOTICE]);
  assert.ok(cleanBypass.qc.notices[0].includes('Check the brain mask.'));

  // 2. Constant FLAIR inside brain mask on atlas bypass -> REFUSED naming T2F (in both auto and never modes).
  for (const mode of ['auto', 'never']) {
    await assert.rejects(
      () => preprocessForBrats({
        volumes: { t1c, t2f: constFlair },
        roles: ['t1c', 't2f'],
        mode,
        skullStrip: 'synthstrip',
      }),
      (err) => err instanceof PreprocessingAlignmentError && /T2F/.test(err.message) && /constant/i.test(err.message),
    );
  }

  // 3. Left-right reflected FLAIR on atlas bypass -> warns naming T2F.
  const mirroredBypass = await preprocessForBrats({
    volumes: { t1c, t2f: reflectedFlair },
    roles: ['t1c', 't2f'],
    mode: 'auto',
    skullStrip: 'synthstrip',
  });
  assert.equal(mirroredBypass.preprocessed, false);
  assert.ok(
    mirroredBypass.qc.warnings.some((w) => /T2F/.test(w) && /mirrored/i.test(w)),
    `expected L-R mirror warning naming T2F, got: ${JSON.stringify(mirroredBypass.qc.warnings)}`,
  );

  // 4. Native-path secondary metrics & QC also detect reflected T2F and emit skull-strip notice.
  const secMir = computeSecondaryMetrics({ centreData: t1cData, secondaryData: reflectedFlair.data, dims, brainMask: prior });
  assert.ok(secMir.mirroredNmi - secMir.nmi > QC_THRESHOLDS.minCoregMirrorMarginWarn);
  const nativeQc = evaluatePreprocessingQc({
    centreSequence: 't1c',
    skullStripMethod: 'synthstrip',
    warpedCenterUnmasked: t1c,
    templateVol: t1c,
    atlasBrainMask: prior,
    nativeBrainMask: prior,
    nativeAffine: affine,
    atlasToCenterMatrix: '1 0 0 0\n0 1 0 0\n0 0 1 0\n0 0 0 1\n',
    coregMetrics: { t2f: secMir },
  });
  assert.ok(nativeQc.warnings.some((w) => /T2F/.test(w) && /mirrored/i.test(w)));
  assert.deepEqual(nativeQc.notices, [BRAIN_EXTRACTION_NOTICE]);
  assert.ok(nativeQc.notices[0].includes('Check the brain mask.'));
  const nativeNoStripQc = evaluatePreprocessingQc({
    centreSequence: 't1c',
    skullStripMethod: 'none',
    warpedCenterUnmasked: t1c,
    templateVol: t1c,
    atlasBrainMask: prior,
    nativeBrainMask: prior,
    nativeAffine: affine,
    atlasToCenterMatrix: '1 0 0 0\n0 1 0 0\n0 0 1 0\n0 0 0 1\n',
    coregMetrics: { t2f: secMir },
  });
  assert.deepEqual(nativeNoStripQc.notices, [BRAIN_EXTRACTION_NOTICE]);
  assert.deepEqual(noticesForRun(), [BRAIN_EXTRACTION_NOTICE]);
  assert.deepEqual(evaluateBypassSecondaryQc({ centreSequence: 't1c', centreVol: t1c, secondaryVolumes: { t2f: flair } }).warnings, []);
});

test('stricter QC thresholds enforce 1.0060 brain-union NMI error and 6 mm centroid warning', () => {
  assert.equal(QC_THRESHOLDS.minBrainUnionNmiError, 1.006);
  assert.equal(QC_THRESHOLDS.maxCentroidOffsetWarnMm, 6);
  const affine = SRI24_AFFINE.map((r) => [...r]);
  const tpl = makeCanonicalBrainVolume();
  const idMat = '1 0 0 0\n0 1 0 0\n0 0 1 0\n0 0 0 1\n';
  // 8 mm shift must trigger centroid warning (threshold 6 mm) without failing (error limit 18 mm).
  const shifted8 = makeCanonicalBrainVolume({ shiftY: 8 });
  const mask8 = Uint8Array.from(shifted8.data, (v) => (v > 0 ? 1 : 0));
  const qc8 = evaluatePreprocessingQc({
    centreSequence: 't1c',
    skullStripMethod: 'synthstrip',
    warpedCenterUnmasked: shifted8,
    templateVol: tpl,
    atlasBrainMask: mask8,
    nativeBrainMask: mask8,
    nativeAffine: affine,
    atlasToCenterMatrix: idMat,
  });
  assert.ok(qc8.warnings.some((w) => /centre is offset/i.test(w)), `expected centroid warning at 8 mm, got ${JSON.stringify(qc8.warnings)}`);
});

test('normalized, negative, skewed and non-zero-background sequences are accepted in auto, never and native QC while partial/constant/mirrored still fail or warn', async () => {
  const dims = SRI24_DIMS;
  const affine = SRI24_AFFINE.map((r) => [...r]);
  const prior = getSri24BrainPrior(0).mask;
  const [nx, ny, nz] = dims;
  const n = nx * ny * nz;
  const plane = nx * ny;

  // Build an asymmetric textured brain pair (positive raw T1c and FLAIR).
  const rawT1c = new Float32Array(n);
  const rawFlair = new Float32Array(n);
  for (let z = 0; z < nz; z++) {
    const zOff = z * plane;
    for (let y = 0; y < ny; y++) {
      const yOff = zOff + y * nx;
      for (let x = 0; x < nx; x++) {
        const i = yOff + x;
        if (!prior[i]) continue;
        const lesion = Math.exp(-((x - 155) ** 2 + (y - 120) ** 2 + (z - 82) ** 2) / 280);
        const struct = Math.sin(x * 0.09 + z * 0.05) * Math.cos(y * 0.07) + 0.5 * ((x - 120) / 60);
        rawT1c[i] = 400 + 180 * struct + 350 * lesion;
        rawFlair[i] = 350 + 160 * struct + 420 * lesion;
      }
    }
  }

  // Helper transforms:
  // (a) z-scored inside brain, background = 0
  function zScoreInside(src) {
    let sum = 0; let cnt = 0;
    for (let i = 0; i < n; i++) if (prior[i]) { sum += src[i]; cnt++; }
    const mean = sum / cnt;
    let sq = 0;
    for (let i = 0; i < n; i++) if (prior[i]) sq += (src[i] - mean) ** 2;
    const std = Math.sqrt(sq / cnt) || 1;
    const out = new Float32Array(n);
    for (let i = 0; i < n; i++) if (prior[i]) out[i] = (src[i] - mean) / std;
    return out;
  }
  // (b) z-scored over the whole image (constant negative background)
  function zScoreWhole(src) {
    let sum = 0;
    for (let i = 0; i < n; i++) sum += src[i];
    const mean = sum / n;
    let sq = 0;
    for (let i = 0; i < n; i++) sq += (src[i] - mean) ** 2;
    const std = Math.sqrt(sq / n) || 1;
    const out = new Float32Array(n);
    for (let i = 0; i < n; i++) out[i] = (src[i] - mean) / std;
    return out;
  }
  // (c) skewed z-scored (like Astra's 25.7% positive case: 74% negative, 26% positive, bg = 0)
  function skewedZScored(src) {
    const out = new Float32Array(n);
    let sum = 0; let cnt = 0;
    for (let i = 0; i < n; i++) {
      if (!prior[i]) continue;
      const v = Math.exp((src[i] - 350) / 140); // strongly right-skewed
      out[i] = v;
      sum += v;
      cnt++;
    }
    const mean = sum / cnt;
    let sq = 0;
    for (let i = 0; i < n; i++) if (prior[i]) sq += (out[i] - mean) ** 2;
    const std = Math.sqrt(sq / cnt) || 1;
    for (let i = 0; i < n; i++) if (prior[i]) out[i] = (out[i] - mean) / std;
    return out;
  }
  // (d) constant positive offset (bg = +100)
  function constantOffset(src, offset = 100) {
    return Float32Array.from(src, (v) => v + offset);
  }

  const vol = (data) => ({ data, dims, affine });
  const t1cRaw = vol(rawT1c);
  const flairRaw = vol(rawFlair);
  const t1cZIn = vol(zScoreInside(rawT1c));
  const flairZIn = vol(zScoreInside(rawFlair));
  const t1cZWhole = vol(zScoreWhole(rawT1c));
  const flairZWhole = vol(zScoreWhole(rawFlair));
  const flairSkewed = vol(skewedZScored(rawFlair));
  const t1cOffset = vol(constantOffset(rawT1c, 100));
  const flairOffset = vol(constantOffset(rawFlair, -50));

  // Verify skewedZScored actually has < 30% positive voxels (reproducing Astra's refusal!)
  let posCount = 0; let brainCount = 0;
  for (let i = 0; i < n; i++) if (prior[i]) { brainCount++; if (flairSkewed.data[i] > 0) posCount++; }
  assert.ok(posCount / brainCount < 0.35, `expected skewed z-scored positive fraction < 0.35, got ${(posCount / brainCount).toFixed(3)}`);

  // Every valid normalized pair MUST bypass cleanly in auto AND pass in never with zero warnings and untouched buffers.
  const validPairs = [
    ['z-scored inside brain (bg=0)', t1cZIn, flairZIn],
    ['z-scored whole image (neg bg)', t1cZWhole, flairZWhole],
    ['skewed z-scored secondary (<30% >0)', t1cRaw, flairSkewed],
    ['constant offset (+100 / -50)', t1cOffset, flairOffset],
    ['normalized centre + raw secondary', t1cZWhole, flairRaw],
    ['raw centre + normalized secondary', t1cRaw, flairZWhole],
  ];
  for (const [label, cVol, sVol] of validPairs) {
    for (const mode of ['auto', 'never']) {
      const res = await preprocessForBrats({
        volumes: { t1c: cVol, t2f: sVol },
        roles: ['t1c', 't2f'],
        mode,
        skullStrip: 'synthstrip',
      });
      assert.equal(res.preprocessed, false, `${label} (${mode}) must bypass preprocessing`);
      assert.equal(res.volumes.t1c, cVol, `${label} (${mode}) must preserve centre buffer untouched`);
      assert.equal(res.volumes.t2f, sVol, `${label} (${mode}) must preserve secondary buffer untouched`);
      assert.deepEqual(res.qc.warnings, [], `${label} (${mode}) must emit zero warnings, got ${JSON.stringify(res.qc.warnings)}`);
    }
    // Also verify native computeSecondaryMetrics reports ~100% coverage
    const m = computeSecondaryMetrics({ centreData: cVol.data, secondaryData: sVol.data, dims, brainMask: prior });
    assert.ok(m.brainCoverage >= 0.99, `${label}: expected native coverage >= 0.99, got ${m.brainCoverage}`);
  }

  // Single-sequence AURORA path: z-scored whole-image and constant-offset T1c must also bypass in auto.
  for (const [label, cVol] of [['z-scored whole T1c', t1cZWhole], ['offset T1c', t1cOffset], ['z-scored inside T1c', t1cZIn]]) {
    const res = await preprocessForBrats({ volumes: { t1c: cVol }, roles: ['t1c'], mode: 'auto', skullStrip: 'synthstrip' });
    assert.equal(res.preprocessed, false, `${label} must bypass in auto`);
    assert.deepEqual(res.qc.warnings, [], `${label} must have zero warnings`);
  }

  // Partial coverage on a z-scored secondary: 50% covered -> warns; 20% covered -> refuses naming T2F.
  const partial50 = Float32Array.from(flairSkewed.data);
  const partial20 = Float32Array.from(flairSkewed.data);
  for (let z = 0; z < nz; z++) {
    if (z >= 75) partial50.fill(0, z * plane, (z + 1) * plane);
    if (z >= 52) partial20.fill(0, z * plane, (z + 1) * plane);
  }
  const warn50 = await preprocessForBrats({
    volumes: { t1c: t1cRaw, t2f: vol(partial50) },
    roles: ['t1c', 't2f'],
    mode: 'never',
    skullStrip: 'synthstrip',
  });
  assert.ok(warn50.qc.warnings.some((w) => /T2F/.test(w) && /covers only/i.test(w)), `expected partial-coverage warning, got ${JSON.stringify(warn50.qc.warnings)}`);
  await assert.rejects(
    () => preprocessForBrats({
      volumes: { t1c: t1cRaw, t2f: vol(partial20) },
      roles: ['t1c', 't2f'],
      mode: 'never',
      skullStrip: 'synthstrip',
    }),
    (err) => err instanceof PreprocessingAlignmentError && /T2F/.test(err.message) && /coverage/i.test(err.message),
  );

  // Unknown background (noisy outer faces, no constant background): must NOT refuse, MUST warn that coverage could not be checked.
  const noisyBgFlair = Float32Array.from(flairZIn.data);
  for (let i = 0; i < n; i++) {
    if (!prior[i]) noisyBgFlair[i] = ((i * 37) % 100) - 50; // varying noise on all borders/corners
  }
  const mUnknown = computeSecondaryMetrics({ centreData: rawT1c, secondaryData: noisyBgFlair, dims, brainMask: prior });
  assert.equal(mUnknown.brainCoverage, null, 'unknown background must report null brainCoverage');
  assert.equal(mUnknown.isConstant, false);
  const unknownBypass = await preprocessForBrats({
    volumes: { t1c: t1cRaw, t2f: vol(noisyBgFlair) },
    roles: ['t1c', 't2f'],
    mode: 'never',
    skullStrip: 'synthstrip',
  });
  assert.ok(
    unknownBypass.qc.warnings.some((w) => /T2F/.test(w) && /coverage could not be checked/i.test(w)),
    `expected unknown-background coverage warning, got ${JSON.stringify(unknownBypass.qc.warnings)}`,
  );

  // Astra's single-noisy-corner bypass case: 20% coverage + ONE corner flipped to 1 MUST still be refused!
  const oneCornerPartial20 = Float32Array.from(partial20);
  oneCornerPartial20[0] = 1;
  await assert.rejects(
    () => preprocessForBrats({
      volumes: { t1c: t1cRaw, t2f: vol(oneCornerPartial20) },
      roles: ['t1c', 't2f'],
      mode: 'never',
      skullStrip: 'synthstrip',
    }),
    (err) => err instanceof PreprocessingAlignmentError && /T2F/.test(err.message) && /coverage/i.test(err.message),
    'single noisy corner must not defeat partial-coverage refusal',
  );

  // Constant and mirrored z-scored FLAIR are still caught!
  const constNeg = new Float32Array(n).fill(-0.45);
  await assert.rejects(
    () => preprocessForBrats({ volumes: { t1c: t1cZWhole, t2f: vol(constNeg) }, roles: ['t1c', 't2f'], mode: 'never', skullStrip: 'synthstrip' }),
    (err) => err instanceof PreprocessingAlignmentError && /T2F/.test(err.message) && /constant/i.test(err.message),
  );
  const mirroredZ = vol(mirrorVolumeX(flairZWhole.data, dims, prior));
  const mirRes = await preprocessForBrats({ volumes: { t1c: t1cZWhole, t2f: mirroredZ }, roles: ['t1c', 't2f'], mode: 'auto', skullStrip: 'synthstrip' });
  assert.ok(mirRes.qc.warnings.some((w) => /T2F/.test(w) && /mirrored/i.test(w)), `expected mirror warning on z-scored FLAIR, got ${JSON.stringify(mirRes.qc.warnings)}`);

  // NaN / Inf voxels inside brain do not crash or inflate coverage.
  const withNan = Float32Array.from(flairZIn.data);
  for (let i = 0; i < n; i += 97) if (prior[i]) withNan[i] = Number.NaN;
  const mNan = computeSecondaryMetrics({ centreData: rawT1c, secondaryData: withNan, dims, brainMask: prior });
  assert.equal(mNan.isConstant, false);
  assert.ok(mNan.brainCoverage > 0.95 && mNan.brainCoverage < 1.0);
});

test('native --skull-strip none with real Greedy reslicing produces identical mask for backgrounds 0, -5 and +100', async () => {
  const api = await loadGreedySingleThread();
  const resliceAffine = async ({ fixed, moving, matrix, interpolation, fill }) =>
    resliceAffineGreedy({ api, fixed, moving, matrix, interpolation, fill });
  const idMat = '1 0 0 0\n0 1 0 0\n0 0 1 0\n0 0 0 1\n';
  const registerRigid = async () => idMat;

  // Canonical 240x240x155 SRI24 template & Astra's cropped 224x240x155 off-grid stripped phantom.
  const tplVol = makeCanonicalBrainVolume();
  const tplNii = encodeNiftiVolume(tplVol, 'tpl');

  const [nx, ny, nz] = SRI24_DIMS;
  const cropDims = [224, ny, nz];
  const xStart = 8;
  const cropAffine = [[-1, 0, 0, -xStart], [0, -1, 0, 239], [0, 0, 1, 0], [0, 0, 0, 1]];
  const cropBase = new Float32Array(224 * ny * nz);
  for (let z = 0; z < nz; z++) {
    for (let y = 0; y < ny; y++) {
      const srcOff = (z * ny + y) * nx + xStart;
      const dstOff = (z * ny + y) * 224;
      cropBase.set(tplVol.data.subarray(srcOff, srcOff + 224), dstOff);
    }
  }

  const results = [];
  for (const bg of [0, -5, 100]) {
    const shifted = {
      data: Float32Array.from(cropBase, (v) => v + bg),
      dims: cropDims,
      affine: cropAffine,
    };
    const res = await preprocessForBrats({
      volumes: { t1c: shifted },
      roles: ['t1c'],
      mode: 'auto',
      skullStrip: 'none',
      templateNii: tplNii,
      registerRigid,
      resliceAffine,
    });
    assert.equal(res.preprocessed, true);
    results.push(res);
  }
  const [r0, rNeg5, rPos100] = results;
  assert.deepEqual(rNeg5.atlasBrainMask, r0.atlasBrainMask, 'bg=-5 atlasBrainMask must match bg=0 identically');
  assert.deepEqual(rPos100.atlasBrainMask, r0.atlasBrainMask, 'bg=+100 atlasBrainMask must match bg=0 identically');
  assert.deepEqual(rNeg5.nativeBrainMask, r0.nativeBrainMask, 'bg=-5 nativeBrainMask must match bg=0 identically');
  assert.deepEqual(rPos100.nativeBrainMask, r0.nativeBrainMask, 'bg=+100 nativeBrainMask must match bg=0 identically');
  assert.equal(rNeg5.qc.brain_volume_ml, r0.qc.brain_volume_ml);
  assert.equal(rPos100.qc.brain_volume_ml, r0.qc.brain_volume_ml);
});

test('native-path geometric FOV coverage handles noisy backgrounds cleanly and warns when half the slices are missing', async () => {
  const api = await loadGreedySingleThread();
  const resliceAffine = async ({ fixed, moving, matrix, interpolation, fill }) =>
    resliceAffineGreedy({ api, fixed, moving, matrix, interpolation, fill });
  const idMat = '1 0 0 0\n0 1 0 0\n0 0 1 0\n0 0 0 1\n';
  const registerRigid = async () => idMat;

  const dims = [...SRI24_DIMS];
  const affine = SRI24_AFFINE.map((r) => [...r]);
  const [nx, ny, nz] = dims;
  const n = nx * ny * nz;
  const plane = nx * ny;
  const prior = getSri24BrainPrior(0).mask;

  const tplData = new Float32Array(n);
  const fullNoisySec = new Float32Array(n);
  for (let z = 0; z < nz; z++) {
    const zOff = z * plane;
    for (let y = 0; y < ny; y++) {
      const yOff = zOff + y * nx;
      for (let x = 0; x < nx; x++) {
        const i = yOff + x;
        if (prior[i]) {
          const lesion = Math.exp(-((x - 155) ** 2 + (y - 120) ** 2 + (z - 82) ** 2) / 280);
          const struct = Math.sin(x * 0.09 + z * 0.05) * Math.cos(y * 0.07) + 0.5 * ((x - 120) / 60);
          tplData[i] = 400 + 180 * struct + 350 * lesion;
          fullNoisySec[i] = 350 + 160 * struct + 420 * lesion;
        } else {
          // Varying exterior noise on all outer faces & corners -> unknown background!
          fullNoisySec[i] = 10 + ((x * 13 + y * 29 + z * 43) % 70);
        }
      }
    }
  }
  const tplVol = { data: tplData, dims, affine };
  const tplNii = encodeNiftiVolume(tplVol, 'tpl');
  const extractBrain = async ({ volume }) => ({
    mask: { data: Uint8Array.from(prior), dims: volume.dims, affine: volume.affine },
  });

  // 1. Full-FOV noisy secondary on native path -> coverage = 1.0, NO coverage warning!
  const fullRes = await preprocessForBrats({
    volumes: { t1c: tplVol, t2f: { data: fullNoisySec, dims, affine } },
    roles: ['t1c', 't2f'],
    mode: 'always',
    skullStrip: 'synthstrip',
    templateNii: tplNii,
    registerRigid,
    resliceAffine,
    extractBrain,
  });
  assert.equal(fullRes.qc.registration.coregistration.t2f.brainCoverage, 1);
  assert.ok(
    !fullRes.qc.warnings.some((w) => /T2F/.test(w) && /covers only|coverage/i.test(w)),
    `noisy full-FOV secondary must not get a coverage warning, got ${JSON.stringify(fullRes.qc.warnings)}`,
  );

  // 2. Half-slices-missing noisy secondary (native FOV z = 0..77 -> ~50% of brain!) -> coverage ~0.5, WARNS!
  const halfDims = [nx, ny, 78];
  const halfData = fullNoisySec.subarray(0, plane * 78).slice();
  const halfRes = await preprocessForBrats({
    volumes: { t1c: tplVol, t2f: { data: halfData, dims: halfDims, affine } },
    roles: ['t1c', 't2f'],
    mode: 'always',
    skullStrip: 'synthstrip',
    templateNii: tplNii,
    registerRigid,
    resliceAffine,
    extractBrain,
  });
  const halfCov = halfRes.qc.registration.coregistration.t2f.brainCoverage;
  assert.ok(halfCov > 0.35 && halfCov < 0.65, `expected half-slab geometric coverage ~0.50, got ${halfCov}`);
  assert.ok(
    halfRes.qc.warnings.some((w) => /T2F/.test(w) && /covers only/i.test(w)),
    `half-slab noisy secondary must emit a partial-FOV coverage warning, got ${JSON.stringify(halfRes.qc.warnings)}`,
  );
});

test('border error classifier hides third-party filenames while keeping UserFacingError messages intact', () => {
  assert.equal(classifyErrorReason(new Error('invalid gzip header in /Smith Folder/001.nii.gz')), 'damaged gzip');
  assert.equal(classifyErrorReason(new Error('Not a valid NIfTI file: scan_Smith.nii')), 'not NIfTI');
  assert.equal(classifyErrorReason(new Error('Unsupported NIfTI datatype 512 in 患者_Müller.nii')), 'unsupported data type');
  assert.equal(classifyErrorReason(new Error('4D volume dimensions not supported for 1.nii')), 'wrong dimensions');
  assert.equal(classifyErrorReason(new Error('dcm2niix failed on /Smith Folder/001.dcm')), 'DICOM conversion failed');
  assert.equal(classifyErrorReason(new Error('RangeError: Array buffer allocation failed')), 'out of memory');
  assert.equal(classifyErrorReason(new Error('mystery failure in /private/path/patient.nii')), 'other');

  const safe = formatBorderError('T1c', 'could not read image', new Error('gunzip failed for /Smith Folder/scan_Smith.nii.gz'));
  assert.equal(safe, 'T1c: could not read image (damaged gzip).');
  assert.ok(!safe.includes('Smith'));

  const dicomMsg = formatBorderError('FLAIR', 'DICOM conversion failed', new Error('dcm2niix: /Smith Folder/001.dcm'));
  assert.equal(dicomMsg, 'FLAIR: DICOM conversion failed.');
  assert.ok(!dicomMsg.includes('Smith') && !dicomMsg.includes('001.dcm'));

  const own = new UserFacingError('T1c image is 32 × 32 × 32 at 1.00 × 1.00 × 1.00 mm. AURORA needs the 240 × 240 × 155, 1 mm BraTS/SRI24 grid.');
  assert.equal(formatBorderError('T1c', 'could not read image', own), own.message);

  const alignErr = new PreprocessingAlignmentError('Alignment failed: brain mask outside SRI24.');
  assert.equal(alignErr.userFacing, true);
  assert.equal(formatBorderError('T1c', 'segmentation failed', alignErr), alignErr.message);

  // Truncated uncompressed .nii must report "file is incomplete or damaged" (not "damaged gzip"),
  // and an invalid tiny file ("Choose a valid NIfTI...") must report "not NIfTI" (not "other").
  assert.equal(
    classifyErrorReason(new Error('The NIfTI voxel data is truncated or has an invalid vox_offset.')),
    'file is incomplete or damaged',
  );
  assert.equal(
    classifyErrorReason(new Error('Choose a valid NIfTI-1 or NIfTI-2 image (.nii or .nii.gz).')),
    'not NIfTI',
  );
  const fullNii = encodeNiftiVolume({ data: new Float32Array(8 * 8 * 8), dims: [8, 8, 8], affine: SRI24_AFFINE }, 'ok');
  const truncatedNii = fullNii.subarray(0, 352 + 64);
  assert.throws(
    () => readNativeNifti(truncatedNii, { label: 'T1c' }),
    (err) => err instanceof UserFacingError
      && err.message.includes('file is incomplete or damaged')
      && !err.message.includes('damaged gzip'),
  );
  assert.throws(
    () => readNativeNifti(Uint8Array.from([1, 2, 3, 4]), { label: 'T1c' }),
    (err) => err instanceof UserFacingError
      && err.message.includes('not NIfTI')
      && !err.message.includes('(other)'),
  );
});

test('strict cornersUniform rejects +0.0008 / -0.0008 opposite corners with six zero corners from auto bypass', () => {
  const base = makeCanonicalBrainVolume();
  // Scale to span = 100 so eps = 1e-5 * 100 = 0.001; +0.0008 and -0.0008 are each within eps
  // of 0, yet differ from each other by 0.0016 > eps, so strict bypass must NOT fire.
  let maxV = 0;
  for (let i = 0; i < base.data.length; i++) if (base.data[i] > maxV) maxV = base.data[i];
  const scale = 100 / maxV;
  const [nx, ny, nz] = base.dims;
  const idx = (x, y, z) => x + nx * (y + ny * z);

  for (const [posIdx, negIdx] of [
    [idx(0, 0, 0), idx(nx - 1, ny - 1, nz - 1)],
    [idx(nx - 1, 0, 0), idx(0, ny - 1, 0)],
  ]) {
    const data = Float32Array.from(base.data, (v) => v * scale);
    data[posIdx] = 0.0008;
    data[negIdx] = -0.0008;
    const vol = { data, dims: base.dims, affine: base.affine };
    const skull = inspectSkullState(vol);
    assert.equal(skull.cornersClean, false);
    assert.equal(skull.looksSkullStripped, false);
    const decision = decidePreprocessing({ volumes: { t1c: vol }, mode: 'auto' });
    assert.equal(decision.run, true, 'opposite +/-0.0008 corners must not bypass preprocessing in auto mode');
  }
});
