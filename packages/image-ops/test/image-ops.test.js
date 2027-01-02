import assert from 'node:assert/strict';
import test from 'node:test';
import {
  anisotropicAxis,
  computeIbsiMeshMetrics,
  computeOtsuThreshold,
  computeSquaredEdt3D,
  computeSurfaceAreaMm2,
  connectedComponents3D,
  dice,
  dilateMask3D,
  edt3dSquaredMm,
  erodeMask3D,
  euclideanDistanceTransform3D,
  fillHoles3D,
  gaussianSmooth3d,
  gaussianSmooth3dReflect,
  hausdorffDistance95,
  index3D,
  jaccard,
  keepLargestComponent,
  keepLargestComponent6,
  modifyBinaryMask,
  psnr,
  resampleAffineVolume,
  resampleAnisotropic,
  resampleVolume,
  resampleZoom,
} from '../src/index.js';

test('anisotropic 3D EDT matches brute-force physical distances for both seed conventions', () => {
  const dims = [6, 5, 4];
  const spacing = [0.5, 1.0, 2.0];
  const n = dims[0] * dims[1] * dims[2];
  const fg = new Uint8Array(n);
  for (let z = 1; z <= 2; z += 1) {
    for (let y = 1; y <= 3; y += 1) {
      for (let x = 2; x <= 4; x += 1) {
        fg[index3D(x, y, z, dims)] = 1;
      }
    }
  }
  const distBgZero = euclideanDistanceTransform3D(fg, dims, spacing);
  const distSeedZero = computeSquaredEdt3D(fg, dims, spacing, { seedIsZero: true });
  const { distSq, hasBackground } = edt3dSquaredMm(fg, dims, { dx: 0.5, dy: 1.0, dz: 2.0 });
  assert.equal(hasBackground, true);

  for (let z = 0; z < dims[2]; z += 1) {
    for (let y = 0; y < dims[1]; y += 1) {
      for (let x = 0; x < dims[0]; x += 1) {
        const idx = index3D(x, y, z, dims);
        let bestBgSq = Infinity;
        let bestFgSq = Infinity;
        for (let qz = 0; qz < dims[2]; qz += 1) {
          for (let qy = 0; qy < dims[1]; qy += 1) {
            for (let qx = 0; qx < dims[0]; qx += 1) {
              const d2 = ((x - qx) * spacing[0]) ** 2 + ((y - qy) * spacing[1]) ** 2 + ((z - qz) * spacing[2]) ** 2;
              if (fg[index3D(qx, qy, qz, dims)]) {
                if (d2 < bestFgSq) bestFgSq = d2;
              } else if (d2 < bestBgSq) {
                bestBgSq = d2;
              }
            }
          }
        }
        assert.ok(Math.abs(distBgZero[idx] - Math.sqrt(bestBgSq)) < 1e-12);
        assert.ok(Math.abs(distSq[idx] - bestBgSq) < 1e-12);
        assert.ok(Math.abs(distSeedZero[idx] - bestFgSq) < 1e-12);
      }
    }
  }
});

test('Marching Cubes surface area and IBSI mesh volume match exact slab and cube geometry', () => {
  const dims = [8, 8, 8];
  const n = 512;
  const slab = new Uint8Array(n);
  for (let z = 2; z <= 5; z += 1) {
    for (let y = 0; y < 8; y += 1) {
      for (let x = 0; x < 8; x += 1) {
        slab[index3D(x, y, z, dims)] = 1;
      }
    }
  }
  const area = computeSurfaceAreaMm2(slab, dims, [0.5, 0.5, 0.5]);
  // Replicate-padded slab spans 4mm x 4mm on two faces -> 2 * 16 = 32 mm^2.
  assert.ok(Math.abs(area - 32) < 1e-9, `expected 32 mm^2, got ${area}`);

  const voxels = [];
  for (let z = 2; z <= 4; z += 1) {
    for (let y = 2; y <= 4; y += 1) {
      for (let x = 2; x <= 4; x += 1) {
        voxels.push([x, y, z]);
      }
    }
  }
  const identity = [[1, 0, 0, 0], [0, 1, 0, 0], [0, 0, 1, 0], [0, 0, 0, 1]];
  // bbox uses half-open upper bounds [minX, minY, minZ, maxXExcl, maxYExcl, maxZExcl].
  const mesh = computeIbsiMeshMetrics(voxels, [2, 2, 2, 5, 5, 5], identity, [3, 3, 3]);
  assert.ok(mesh.meshVolumeMm3 > 20 && mesh.meshVolumeMm3 < 27);
  assert.ok(mesh.surfaceAreaMm2 > 40 && mesh.surfaceAreaMm2 < 60);
  assert.ok(mesh.sphericity > 0.7 && mesh.sphericity <= 1);
});

test('connected components, morphology, Gaussian smoothing, Otsu, and resampling satisfy invariants', () => {
  const dims = [9, 9, 9];
  const mask = new Uint8Array(729);
  for (let z = 2; z <= 6; z += 1) {
    for (let y = 2; y <= 6; y += 1) {
      for (let x = 2; x <= 6; x += 1) {
        mask[index3D(x, y, z, dims)] = 1;
      }
    }
  }
  // Punch an interior hole and add a 1-voxel island.
  mask[index3D(4, 4, 4, dims)] = 0;
  mask[index3D(0, 0, 0, dims)] = 1;

  const cc = connectedComponents3D(mask, dims);
  assert.equal(cc.numComponents, 2);
  const largest = keepLargestComponent(mask, dims);
  assert.equal(largest[index3D(0, 0, 0, dims)], 0);
  const largest6 = keepLargestComponent6(mask, [9, 9, 9]);
  assert.equal(largest6[index3D(0, 0, 0, dims)], 0);

  const filled = fillHoles3D(largest, dims);
  assert.equal(filled[index3D(4, 4, 4, dims)], 1);
  const eroded = erodeMask3D(filled, dims);
  assert.equal(eroded[index3D(2, 4, 4, dims)], 0);
  assert.equal(eroded[index3D(4, 4, 4, dims)], 1);
  const dilated = dilateMask3D(eroded, dims, 1);
  assert.equal(dilated[index3D(2, 4, 4, dims)], 1);
  const cubeDil = modifyBinaryMask(eroded, dims, 'cube', 3, 'dilate');
  assert.equal(cubeDil[index3D(2, 2, 2, dims)], 1);

  // Constant field is preserved by both Gaussian smoothers and all resamplers.
  const field = new Float32Array(729).fill(42);
  const g1 = gaussianSmooth3d(field, dims, [1, 1, 1], 1.5);
  const g2 = gaussianSmooth3dReflect(field, dims, [1.5, 1.5, 1.5]);
  assert.ok(Math.abs(g1[index3D(4, 4, 4, dims)] - 42) < 1e-4);
  assert.ok(Math.abs(g2[index3D(4, 4, 4, dims)] - 42) < 1e-4);

  const bimodal = new Float32Array(200);
  bimodal.fill(10, 0, 100);
  bimodal.fill(90, 100, 200);
  const otsu = computeOtsuThreshold(bimodal);
  assert.ok(otsu.thresholdValue > 10 && otsu.thresholdValue < 90);

  const res = resampleVolume(field, dims, [1, 1, 1], [1.5, 1.5, 1.5]);
  assert.deepEqual(res.dims, [6, 6, 6]);
  assert.ok(Math.abs(res.data[0] - 42) < 1e-4);

  const affineA = [[1, 0, 0, 0], [0, 1, 0, 0], [0, 0, 1, 0], [0, 0, 0, 1]];
  const affineB = [[2, 0, 0, 0], [0, 2, 0, 0], [0, 0, 2, 0], [0, 0, 0, 1]];
  const affRes = resampleAffineVolume(field, dims, affineA, [5, 5, 5], affineB, { order: 1, mode: 'nearest' });
  assert.ok(Math.abs(affRes[0] - 42) < 1e-6);

  const zoomed = resampleZoom(field, [9, 9, 9], [5, 5, 5], 1);
  assert.equal(zoomed.length, 125);
  assert.ok(Math.abs(zoomed[62] - 42) < 1e-4);

  assert.equal(anisotropicAxis([1, 1, 5]), 2);
  const aniso = resampleAnisotropic(field, [9, 9, 9], [5, 5, 5], [1, 1, 5], [2, 2, 5], 3);
  assert.ok(Math.abs(aniso[62] - 42) < 1e-4);
});

test('Dice, Jaccard, PSNR, and HD95 match analytical expectations', () => {
  const dims = [10, 10, 10];
  const a = new Uint8Array(1000);
  const b = new Uint8Array(1000);
  for (let z = 2; z <= 5; z += 1) {
    for (let y = 2; y <= 5; y += 1) {
      for (let x = 2; x <= 5; x += 1) a[index3D(x, y, z, dims)] = 1;
      for (let x = 4; x <= 7; x += 1) b[index3D(x, y, z, dims)] = 1;
    }
  }
  // 4x4x4 cubes shifted by 2 voxels along X: overlap is 2x4x4=32, each has 64 -> Dice=0.5, Jaccard=1/3, HD95=2mm.
  assert.equal(dice(a, b), 0.5);
  assert.ok(Math.abs(jaccard(a, b) - 1 / 3) < 1e-12);
  assert.ok(Math.abs(hausdorffDistance95(a, b, dims, [1, 1, 1]) - 2) < 1e-9);
  assert.equal(psnr(Float32Array.of(0, 10), Float32Array.of(0, 10)), Infinity);
  assert.ok(Math.abs(psnr(Float32Array.of(0, 10), Float32Array.of(0, 9), 10) - 10 * Math.log10(200)) < 1e-9);
});
