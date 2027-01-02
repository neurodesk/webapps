// Real h5wasm regression tests for Functionnectome custom regionwise HDF5 (.h5) prior loading.
// Verifies gzip-compressed priors, BigInt64 / int64 masks, unsupported LZF filter rejection,
// dataset shape validation, and required header affine validation.

import assert from "node:assert/strict";
import test from "node:test";
import h5wasm from "h5wasm";
import {
  assertDatasetShape,
  assertSupportedH5Filters,
  cOrderToFortranSparse,
  loadCustomH5Prior,
} from "../src/h5-prior.js";
import { computeRegionwiseFunctionnectome } from "../src/functionnectome-core.js";

const SAMPLE_HEADER =
  "{'dim': np.array([3, 4, 4, 4, 1, 1, 1, 1], dtype='int16'), " +
  "'srow_x': np.array([-2., 0., 0., 6.], dtype='float32'), " +
  "'srow_y': np.array([0., 2., 0., -4.], dtype='float32'), " +
  "'srow_z': np.array([0., 0., 2., -4.], dtype='float32')}";

async function buildTestH5Bytes({
  maskDtype = "<i4",
  maskShape = [4, 4, 4],
  includeHeader = true,
  compression = "gzip",
} = {}) {
  const { FS } = await h5wasm.ready;
  const path = `/tmp_test_${Date.now()}_${Math.random().toString(36).slice(2, 8)}.h5`;
  const f = new h5wasm.File(path, "w");
  try {
    const tmpl = new Uint8Array(64).fill(1);
    f.create_dataset({
      name: "template",
      data: tmpl,
      shape: [4, 4, 4],
      dtype: "B",
      chunks: [4, 4, 4],
      compression,
    });
    const gTract = f.create_group("tract_region");
    const gMask = f.create_group("mask_region");
    if (includeHeader) {
      gTract.create_attribute("header", SAMPLE_HEADER);
      gMask.create_attribute("header", SAMPLE_HEADER);
    }

    const maskLen = maskShape[0] * maskShape[1] * maskShape[2];
    const maskArr = maskDtype === "<q" ? new BigInt64Array(maskLen) : new Int32Array(maskLen);
    // Single voxel at C-order (1, 0, 0) -> index 16 in 4x4x4 (Fortran index 1)
    maskArr[16] = maskDtype === "<q" ? 1n : 1;

    const pmapArr = new Float32Array(64);
    // Single WM voxel at C-order (2, 1, 0) -> index 2*16 + 1*4 + 0 = 36 (Fortran index 2 + 1*4 = 6)
    pmapArr[36] = 0.75;

    gMask.create_dataset({
      name: "reg_01",
      data: maskArr,
      shape: maskShape,
      dtype: maskDtype,
      chunks: maskShape,
      compression,
    });
    gTract.create_dataset({
      name: "reg_01",
      data: pmapArr,
      shape: [4, 4, 4],
      dtype: "<f4",
      chunks: [4, 4, 4],
      compression,
    });
    f.close();
    const bytes = FS.readFile(path);
    return new Uint8Array(bytes);
  } finally {
    try {
      FS.unlink(path);
    } catch {
      // ignore cleanup
    }
  }
}

test("loadCustomH5Prior loads a real gzip-compressed HDF5 prior and projects accurately", async () => {
  const bytes = await buildTestH5Bytes({ maskDtype: "<i4", compression: "gzip" });
  const prior = await loadCustomH5Prior(bytes, { h5wasm });
  assert.deepEqual(prior.dims, [4, 4, 4]);
  assert.equal(prior.regions.length, 1);
  assert.deepEqual(Array.from(prior.regions[0].maskIndices), [1]);
  assert.deepEqual(Array.from(prior.regions[0].pmapIndices), [6]);

  const frame = new Float32Array(64);
  frame[1] = 200;
  const out = computeRegionwiseFunctionnectome({
    getFrame: () => frame,
    nFrames: 1,
    dims: prior.dims,
    prior,
  });
  assert.equal(out.outputData[6], 200);
  assert.equal(out.coveredVoxels, 1);
});

test("loadCustomH5Prior handles BigInt64 / int64 region masks without turning 0n into non-zero", async () => {
  const bytes = await buildTestH5Bytes({ maskDtype: "<q", compression: "gzip" });
  const prior = await loadCustomH5Prior(bytes, { h5wasm });
  assert.equal(prior.regions.length, 1);
  // Must contain ONLY the single 1n voxel (Fortran index 1), NOT all 64 voxels!
  assert.deepEqual(Array.from(prior.regions[0].maskIndices), [1]);

  const frame = new Float32Array(64);
  frame[1] = 200;
  const out = computeRegionwiseFunctionnectome({
    getFrame: () => frame,
    nFrames: 1,
    dims: prior.dims,
    prior,
  });
  assert.equal(out.outputData[6], 200);
});

test("loadCustomH5Prior rejects wrong-shape region masks and missing header affines", async () => {
  const wrongShape = await buildTestH5Bytes({ maskShape: [6, 6, 6] });
  await assert.rejects(
    () => loadCustomH5Prior(wrongShape, { h5wasm }),
    /has shape \[6,6,6\], expected \[4, 4, 4\]/,
  );

  const missingHeader = await buildTestH5Bytes({ includeHeader: false });
  await assert.rejects(
    () => loadCustomH5Prior(missingHeader, { h5wasm }),
    /missing a valid NIfTI affine/,
  );
});

test("assertSupportedH5Filters rejects LZF (id 32000) and allows gzip (id 1)", () => {
  assert.doesNotThrow(() => assertSupportedH5Filters({ filters: [{ id: 1, name: "deflate" }] }, "reg_01"));
  assert.throws(
    () => assertSupportedH5Filters({ filters: [{ id: 32000, name: "lzf" }] }, "tract_region/reg_01"),
    /unsupported compression filter "lzf" \(id 32000\)/,
  );
  assert.throws(
    () => assertDatasetShape({ shape: [2, 2, 2] }, [4, 4, 4], "mask_region/reg_01"),
    /expected \[4, 4, 4\]/,
  );
  const sparse = cOrderToFortranSparse(new BigInt64Array([0n, 5n, 0n, 0n, 0n, 0n, 0n, 0n]), [2, 2, 2], {
    binary: true,
  });
  assert.deepEqual(Array.from(sparse.indices), [4]);
});
