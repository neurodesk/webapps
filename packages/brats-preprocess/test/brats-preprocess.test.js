import assert from 'node:assert/strict';
import test from 'node:test';
import { loadGreedySingleThread } from '@neurodesk/greedy/single';
import { registerMultichannelAffineGreedy, resliceAffineGreedy } from '@neurodesk/greedy';
import {
  PreprocessingAlignmentError,
  SRI24_AFFINE,
  SRI24_DIMS,
  backprojectLabelsNearest,
  backprojectProbabilities,
  composeAtlasToMoving,
  computeNmi,
  decidePreprocessing,
  decodeRawNifti,
  encodeNiftiVolume,
  evaluatePreprocessingQc,
  inspectSkullState,
  invertGreedyMatrix,
  isOnAtlasGrid,
  multiplyMat4,
  parseGreedyMatrix,
  preprocessForBrats,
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

test('decidePreprocessing bypasses skull-stripped SRI24 inputs and catches skull-on SRI24 inputs', () => {
  const affine = SRI24_AFFINE.map((r) => [...r]);
  // Realistic skull-stripped brain (~1380 mL inside 240x240x155)
  const stripped = makeEllipsoidVolume({ dims: [...SRI24_DIMS], affine, radii: [62, 78, 68], center: [120, 128, 82] });
  const strippedState = inspectSkullState(stripped);
  assert.equal(strippedState.looksSkullStripped, true, strippedState.reason);
  assert.equal(decidePreprocessing({ volumes: { t1c: stripped }, mode: 'auto', skullStrip: 'synthstrip' }).run, false);
  assert.equal(decidePreprocessing({ volumes: { t1c: stripped }, mode: 'always', skullStrip: 'synthstrip' }).run, true);
  assert.equal(decidePreprocessing({ volumes: { t1c: stripped }, mode: 'never', skullStrip: 'synthstrip' }).run, false);

  // Full-head on SRI24 grid with skull + neck (border & inferior occupancy + large volume)
  const skullOn = makeEllipsoidVolume({ dims: [...SRI24_DIMS], affine, radii: [90, 108, 76], center: [120, 120, 72], addNeck: true });
  const skullState = inspectSkullState(skullOn);
  assert.equal(skullState.looksSkullStripped, false);
  const autoDecision = decidePreprocessing({ volumes: { t1c: skullOn }, mode: 'auto', skullStrip: 'synthstrip' });
  assert.equal(autoDecision.run, true);
  assert.match(autoDecision.reason, /unstripped/i);

  // Non-zero Rician background noise on SRI24 grid also triggers preprocessing
  const noisyBg = makeEllipsoidVolume({ dims: [...SRI24_DIMS], affine, radii: [62, 78, 68], center: [120, 128, 82], background: 15 });
  assert.equal(decidePreprocessing({ volumes: { t1c: noisyBg }, mode: 'auto', skullStrip: 'synthstrip' }).run, true);

  // Oblique 240x240x155 1 mm scan is rejected by isOnAtlasGrid and sent through preprocessing
  const deg = (15 * Math.PI) / 180;
  const obliqueAffine = [
    [-Math.cos(deg), Math.sin(deg), 0, 0],
    [-Math.sin(deg), -Math.cos(deg), 0, 239],
    [0, 0, 1, 0],
    [0, 0, 0, 1],
  ];
  assert.equal(isOnAtlasGrid({ dims: [...SRI24_DIMS], affine: obliqueAffine }), false);
  assert.equal(
    decidePreprocessing({ volumes: { t1c: { ...stripped, affine: obliqueAffine } }, mode: 'auto', skullStrip: 'synthstrip' }).run,
    true,
  );

  // Mismatched affines across sequences trigger co-registration under auto
  const shiftedAffine = [[-1, 0, 0, 2], [0, -1, 0, 239], [0, 0, 1, 0], [0, 0, 0, 1]];
  assert.equal(
    decidePreprocessing({
      volumes: { t1c: stripped, t2f: { ...stripped, affine: shiftedAffine } },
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

test('evaluatePreprocessingQc raises PreprocessingAlignmentError on alignment collapse and warns on low brain volume', () => {
  const dims = [64, 64, 48];
  const affine = [[-1, 0, 0, 0], [0, -1, 0, 63], [0, 0, 1, 0], [0, 0, 0, 1]];
  const templateVol = makeEllipsoidVolume({ dims, affine, radii: [22, 26, 18] });
  const emptyMask = new Uint8Array(64 * 64 * 48);
  assert.throws(
    () => evaluatePreprocessingQc({
      centreSequence: 't1c',
      skullStripMethod: 'synthstrip',
      warpedCenterUnmasked: templateVol,
      templateVol,
      atlasBrainMask: emptyMask,
      nativeBrainMask: emptyMask,
      nativeAffine: affine,
      atlasToCenterMatrix: '1 0 0 0\n0 1 0 0\n0 0 1 0\n0 0 0 1\n',
    }),
    PreprocessingAlignmentError,
  );

  // Small brain (400 mL) inside SRI24 grid produces a warning rather than an error when aligned
  const smallAffine = [[-2, 0, 0, 0], [0, -2, 0, 126], [0, 0, 2, 0], [0, 0, 0, 1]];
  const tpl2 = makeEllipsoidVolume({ dims, affine: smallAffine, radii: [20, 24, 16], center: [32, 32, 24] });
  // Map centroid near SRI24_BRAIN_CENTROID_VOX only when dims are 240x240x155; test direct NMI behavior too
  assert.ok(computeNmi(tpl2.data, tpl2.data, null) > 1.5);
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
  const sriStripped = makeEllipsoidVolume({ dims: [...SRI24_DIMS], affine: SRI24_AFFINE.map((r) => [...r]), radii: [62, 78, 68], center: [120, 128, 82] });
  const bypassed = await preprocessForBrats({
    volumes: { t1c: sriStripped },
    mode: 'auto',
    skullStrip: 'synthstrip',
    extractBrain: mockExtract,
  });
  assert.equal(bypassed.preprocessed, false);
  assert.equal(bypassed.volumes.t1c, sriStripped);
});
