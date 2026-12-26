import assert from 'node:assert/strict';
import test from 'node:test';
import { createNiftiFromVolume, readNifti } from '@neurodesk/webapp-components/file-io/nifti';
import { runInference } from '../src/pipeline.js';
import { NNUNET, resolveModels } from '../src/assets.js';
import { runWithFallback } from '../src/session.js';

const input = createNiftiFromVolume({
  img: Float32Array.of(1, 2, 3, 4, 5, 6, 7, 8),
  hdr: {
    dims: [2, 2, 2],
    pixDims: [0.6875, 0.6875, 2],
    affine: [
      [0.6875, 0, 0, 4],
      [0, 0.6875, 0, 5],
      [0, 0, 2, 6],
      [0, 0, 0, 1],
    ],
  },
});

function adapter(loaded, released) {
  return {
    qsm: { makehomogeneous_wasm: (data) => data },
    Tensor: class {
      constructor(_type, _data, dims) {
        assert.deepEqual(dims, [1, 1, ...NNUNET.patch_size]);
      }
      dispose() {}
    },
    loadModel: async (asset) => {
      loaded.push(asset.id);
      return asset.fold;
    },
    createSession: async (fold) => ({
      run: async () => {
        const count = NNUNET.patch_size.reduce((a, b) => a * b, 1);
        const logits = new Float32Array(3 * count);
        logits.fill(Math.log(fold === '0' ? 2 : 6), count, 2 * count);
        return { logits: { data: logits, dispose() {} } };
      },
      release: async () => released.push(fold),
    }),
  };
}

test('public v2 default uses only fold 0 and emits ranked markers and world-coordinate detections', async () => {
  const loaded = [],
    released = [];
  const result = await runInference(input, adapter(loaded, released));
  assert.deepEqual(loaded, ['fold0-web']);
  assert.deepEqual(released, ['0']);
  assert.deepEqual(Object.keys(result.stages), ['probability', 'markers']);
  assert.equal(result.pipeline, 'nnunet-v2');
  assert.equal(result.detections.countFlag, true);
  assert.deepEqual(result.detections.markers[0].centroidVox, [0.5, 0.5, 0.5]);
  assert.deepEqual(result.detections.markers[0].centroidWorldMm, [4.34375, 5.34375, 7]);
  const probability = await readNifti(result.stages.probability.niftiData);
  assert.deepEqual(probability.dims, [2, 2, 2]);
  assert.ok(probability.data.every((value) => Math.abs(value - 0.5) < 1e-6));
});

test('fold ensemble averages per-fold probabilities, in published order, with one session at a time', async () => {
  const loaded = [],
    released = [];
  const result = await runInference(input, { ...adapter(loaded, released), folds: [1, 0] });
  assert.deepEqual(loaded, ['fold0-web', 'fold1-web']);
  assert.deepEqual(released, ['0', '1']);
  const probability = await readNifti(result.stages.probability.niftiData);
  assert.ok(probability.data.every((value) => Math.abs(value - 0.625) < 1e-6));
});

for (const failure of ['create', 'run', 'run-and-release']) {
  test(`WebGPU ${failure} failure retries the complete network on WASM and releases sessions`, async () => {
    const created = [],
      released = [],
      executed = [];
    const response = await runWithFallback({
      backend: 'webgpu',
      createSession: async (provider) => {
        created.push(provider);
        if (failure === 'create' && provider === 'webgpu') throw new Error('GPU create failed');
        return { provider, release: async () => {
          released.push(provider);
          if (failure === 'run-and-release' && provider === 'webgpu') throw new Error('GPU release failed');
        } };
      },
      execute: async (session) => {
        executed.push(session.provider);
        if (session.provider === 'webgpu') throw new Error('GPU tile failed');
        return 'complete fold';
      },
      onFallback: (error) => assert.match(error.message, /GPU/),
    });
    assert.deepEqual(created, ['webgpu', 'wasm']);
    assert.deepEqual(released, failure === 'create' ? ['wasm'] : ['webgpu', 'wasm']);
    assert.equal(response.result, 'complete fold');
    assert.equal(response.backend, 'wasm');
    assert.deepEqual(executed, failure === 'create' ? ['wasm'] : ['webgpu', 'wasm']);
  });
}

test('WASM inference errors survive a second failure during cleanup', async () => {
  const inferenceError = new Error('WASM inference failed');
  await assert.rejects(runWithFallback({
    backend: 'wasm',
    createSession: async () => ({ release: async () => { throw new Error('WASM release failed'); } }),
    execute: async () => { throw inferenceError; },
    onFallback: () => assert.fail('WASM has no further fallback'),
  }), error => error === inferenceError);
});

test('v2 fold and variant guards reject unknown and duplicate selections before work', () => {
  assert.deepEqual(
    resolveModels([4, 0]).map((asset) => asset.id),
    ['fold0-web', 'fold4-web'],
  );
  assert.equal(resolveModels([0], { model: 'fp32' })[0].id, 'fold0-fp32');
  for (const folds of [[], [0, '0'], [5], [''], [NaN]])
    assert.throws(() => resolveModels(folds), /distinct|Unknown/);
  assert.throws(() => resolveModels([0], { pipeline: 'unknown' }), /Unknown/);
  assert.throws(() => resolveModels([0], { model: 'unknown' }), /Unknown/);
});

test('invalid voxel spacing is rejected before bias correction and model loading', async () => {
  for (const value of [0, NaN, Infinity]) {
    const header = new DataView(input.slice(0));
    header.setFloat32(80, value, true);
    const loaded = [];
    const corrected = [];
    const run = adapter(loaded, []);
    run.qsm.makehomogeneous_wasm = (data) => {
      corrected.push(data);
      return data;
    };
    await assert.rejects(runInference(header.buffer, run), /Invalid voxel spacing .* finite and positive/, `pixdim ${value}`);
    assert.deepEqual(corrected, []);
    assert.deepEqual(loaded, []);
  }
});

test('nnU-Net v2 reorients LAS, LPS, RPI and PSL inputs to identical LAS voxels and returns matching world coordinates', async () => {
  // Ground-truth volume in LAS: dims [4, 6, 3], spacing [0.6875, 0.6875, 2.0].
  // Place an asymmetric intensity gradient + one bright point at LAS voxel (1, 4, 2).
  const lasDims = [4, 6, 3];
  const lasSpacing = [0.6875, 0.6875, 2.0];
  const lasData = new Float32Array(lasDims[0] * lasDims[1] * lasDims[2]);
  const lasIdx = (x, y, z) => x + lasDims[0] * (y + lasDims[1] * z);
  for (let z = 0; z < lasDims[2]; z++) {
    for (let y = 0; y < lasDims[1]; y++) {
      for (let x = 0; x < lasDims[0]; x++) {
        lasData[lasIdx(x, y, z)] = 10 + x + 10 * y + 100 * z;
      }
    }
  }
  const lasOrigin = [10, 20, 30];
  // World RAS of LAS voxel (x, y, z) is [10 - 0.6875*x, 20 + 0.6875*y, 30 + 2*z].
  const targetLas = [1, 4, 2];
  const expectedWorld = [
    lasOrigin[0] - lasSpacing[0] * targetLas[0],
    lasOrigin[1] + lasSpacing[1] * targetLas[1],
    lasOrigin[2] + lasSpacing[2] * targetLas[2],
  ];

  // Build NIfTI buffers for the exact same physical volume stored as LAS, LPS, RPI and PSL.
  const variants = [
    {
      name: 'LAS',
      dims: [4, 6, 3],
      pixDims: [0.6875, 0.6875, 2.0],
      affine: [
        [-0.6875, 0, 0, lasOrigin[0]],
        [0, 0.6875, 0, lasOrigin[1]],
        [0, 0, 2.0, lasOrigin[2]],
        [0, 0, 0, 1],
      ],
      fromLas: (x, y, z) => [x, y, z],
    },
    {
      name: 'LPS',
      dims: [4, 6, 3],
      pixDims: [0.6875, 0.6875, 2.0],
      affine: [
        [-0.6875, 0, 0, lasOrigin[0]],
        [0, -0.6875, 0, lasOrigin[1] + 5 * 0.6875],
        [0, 0, 2.0, lasOrigin[2]],
        [0, 0, 0, 1],
      ],
      fromLas: (x, y, z) => [x, 5 - y, z],
    },
    {
      name: 'RPI',
      dims: [4, 6, 3],
      pixDims: [0.6875, 0.6875, 2.0],
      affine: [
        [0.6875, 0, 0, lasOrigin[0] - 3 * 0.6875],
        [0, -0.6875, 0, lasOrigin[1] + 5 * 0.6875],
        [0, 0, -2.0, lasOrigin[2] + 2 * 2.0],
        [0, 0, 0, 1],
      ],
      fromLas: (x, y, z) => [3 - x, 5 - y, 2 - z],
    },
    {
      name: 'PSL',
      dims: [6, 3, 4],
      pixDims: [0.6875, 2.0, 0.6875],
      affine: [
        [0, 0, -0.6875, lasOrigin[0]],
        [-0.6875, 0, 0, lasOrigin[1] + 5 * 0.6875],
        [0, 2.0, 0, lasOrigin[2]],
        [0, 0, 0, 1],
      ],
      fromLas: (x, y, z) => [5 - y, z, x],
    },
  ];

  const seenCorrected = {};
  const seenWorlds = {};

  for (const variant of variants) {
    const [dx, dy, dz] = variant.dims;
    const img = new Float32Array(dx * dy * dz);
    for (let z = 0; z < lasDims[2]; z++) {
      for (let y = 0; y < lasDims[1]; y++) {
        for (let x = 0; x < lasDims[0]; x++) {
          const [ix, iy, iz] = variant.fromLas(x, y, z);
          img[ix + dx * (iy + dy * iz)] = lasData[lasIdx(x, y, z)];
        }
      }
    }
    const nifti = createNiftiFromVolume({ img, hdr: { dims: variant.dims, pixDims: variant.pixDims, affine: variant.affine } });
    // Session scores highest ONLY at the padded location corresponding to LAS voxel targetLas = (1, 4, 2).
    const [pz, py, px] = NNUNET.patch_size;
    const padLo = [Math.floor((pz - 3) / 2), Math.floor((py - 6) / 2), Math.floor((px - 4) / 2)];
    const targetPatchIndex = ((padLo[0] + targetLas[2]) * py + (padLo[1] + targetLas[1])) * px + (padLo[2] + targetLas[0]);

    const result = await runInference(nifti, {
      qsm: {
        makehomogeneous_wasm: (data, ox, oy, oz) => {
          seenCorrected[variant.name] = { dims: [ox, oy, oz], values: Array.from(data) };
          return data;
        },
      },
      Tensor: class {
        constructor(_type, data, dims) {
          this.data = data;
          this.dims = dims;
        }
        dispose() {}
      },
      loadModel: async () => '0',
      createSession: async () => ({
        run: async () => {
          const count = pz * py * px;
          const logits = new Float32Array(3 * count);
          // Background class (0) dominates everywhere except targetLas, where marker class (1) peaks.
          logits.fill(10, 0, count);
          logits[targetPatchIndex] = 0;
          logits[count + targetPatchIndex] = 10;
          return { logits: { data: logits, dispose() {} } };
        },
        release: async () => {},
      }),
    });

    assert.equal(result.detections.markers.length, 1, variant.name);
    seenWorlds[variant.name] = result.detections.markers[0].centroidWorldMm;
    for (let axis = 0; axis < 3; axis++) {
      assert.ok(
        Math.abs(seenWorlds[variant.name][axis] - expectedWorld[axis]) < 1e-4,
        `${variant.name} axis ${axis}: got ${seenWorlds[variant.name][axis]}, expected ${expectedWorld[axis]}`,
      );
    }
  }

  // Every orientation must feed the exact same LAS array into bias correction and nnU-Net.
  for (const name of ['LPS', 'RPI', 'PSL']) {
    assert.deepEqual(seenCorrected[name], seenCorrected.LAS, `${name} oriented array must match LAS`);
  }
});
