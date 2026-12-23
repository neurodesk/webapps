import test from "node:test";
import assert from "node:assert/strict";
import { decodeNiftiBuffer, readNiftiImageData } from "@neurodesk/webapp-components/file-io/nifti";
import { buildPreviewNifti, choosePreviewLevel, previewStrides, readPreviewVolume } from "../src/preview.js";

test("choosePreviewLevel selects the finest OME-Zarr level within the voxel budget", () => {
  const stack = {
    shape: [200, 1000, 1000],
    voxelSizeUm: { z: 5, y: 2, x: 2 },
    levels: [
      { shape: [200, 1000, 1000], scale: { z: 5, y: 2, x: 2 } },
      { shape: [200, 500, 500], scale: { z: 5, y: 4, x: 4 } },
      { shape: [200, 100, 100], scale: { z: 5, y: 20, x: 20 } },
    ],
  };
  const chosen = choosePreviewLevel(stack, { maxVoxels: 4_000_000 });
  assert.equal(chosen.level, 2);
  assert.deepEqual(chosen.shape, [200, 100, 100]);
  assert.deepEqual(chosen.voxelSizeUm, [5, 20, 20]);
});

test("previewStrides preserves thin z-stacks and bounds large 3D volumes", () => {
  assert.deepEqual(previewStrides([6, 24, 32], 4_000_000), [1, 1, 1]);
  const thin = previewStrides([26, 1116, 627], 4_000_000);
  assert.equal(thin[0], 1);
  assert.ok(thin[1] > 1 && thin[2] === thin[1]);
  assert.ok(26 * Math.ceil(1116 / thin[1]) * Math.ceil(627 / thin[2]) <= 4_000_000);

  const thick = previewStrides([270, 193, 271], 4_000_000);
  assert.ok(thick[0] >= 2);
  assert.ok(Math.ceil(270 / thick[0]) * Math.ceil(193 / thick[1]) * Math.ceil(271 / thick[2]) <= 4_000_000);
});

test("readPreviewVolume and buildPreviewNifti orient voxels and fall back cleanly on empty orientation", async () => {
  const [nz, ny, nx] = [4, 6, 8];
  const planes = Array.from({ length: nz }, (_, z) => {
    const plane = new Uint16Array(ny * nx);
    for (let y = 0; y < ny; y++) {
      for (let x = 0; x < nx; x++) plane[y * nx + x] = 100 * z + 10 * y + x;
    }
    return plane;
  });
  const readCalls = [];
  const stack = {
    shape: [nz, ny, nx],
    voxelSizeUm: { z: 5, y: 2, x: 2 },
    async readPlane(z, level) {
      readCalls.push([z, level]);
      return planes[z];
    },
  };
  const preview = await readPreviewVolume(stack, { maxVoxels: 1000 });
  assert.deepEqual(preview.shape, [4, 6, 8]);
  assert.deepEqual(preview.spacingUm, [5, 2, 2]);
  assert.equal(readCalls.length, 4);

  const psl = buildPreviewNifti(preview, { orientation: "psl" });
  assert.equal(psl.orientation, "psl");
  assert.deepEqual(psl.shape, [4, 6, 8]);
  const decoded = await decodeNiftiBuffer(psl.bytes.buffer.slice(psl.bytes.byteOffset, psl.bytes.byteOffset + psl.bytes.byteLength));
  const { data } = readNiftiImageData(decoded, Float32Array);
  // In "psl", z=0 is Posterior (a = 3), y=0 is Superior (s = 0), x=0 is Left (r = 7).
  assert.equal(data[3 + 4 * (0 + 6 * 7)], 0);
  // z=3, y=5, x=7 -> a=0, s=5, r=0.
  assert.equal(data[0 + 4 * (5 + 6 * 0)], 100 * 3 + 10 * 5 + 7);

  // Blank or invalid orientation falls back to "asr" instead of throwing during preview.
  const fallback = buildPreviewNifti(preview, { orientation: "" });
  assert.equal(fallback.orientation, "asr");
  assert.deepEqual(fallback.shape, [4, 6, 8]);
});

test("readPreviewVolume respects AbortSignal mid-read", async () => {
  const controller = new AbortController();
  let calls = 0;
  const stack = {
    shape: [10, 4, 4],
    voxelSizeUm: { z: 1, y: 1, x: 1 },
    async readPlane() {
      calls++;
      if (calls === 2) controller.abort(new DOMException("Cancelled", "AbortError"));
      return new Uint8Array(16);
    },
  };
  await assert.rejects(
    readPreviewVolume(stack, { signal: controller.signal }),
    { name: "AbortError" },
  );
  assert.equal(calls, 2);
});
