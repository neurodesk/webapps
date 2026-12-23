import test from "node:test";
import assert from "node:assert/strict";
import { decodeNiftiBuffer, readNiftiImageData } from "@neurodesk/webapp-components/file-io/nifti";
import { buildPreviewNifti, choosePreviewLevel, createViewQueue, previewStrides, readPreviewVolume, resolvePreviewSpacingUm } from "../src/preview.js";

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

test("buildPreviewNifti applies anisotropic form voxel sizes, pyramid levelScale, strides, and axis permutation to NIfTI pixdim and sform", async () => {
  // Multi-level stack where level 1 has 2x Y/X scale (levelScale = [1, 2, 2])
  // and maxVoxels forces previewStrides [1, 2, 2] on level 1 shape [4, 16, 12] -> [4, 8, 6].
  const stack = {
    shape: [4, 32, 24],
    voxelSizeUm: { z: 5, y: 2, x: null },
    levels: [
      { shape: [4, 32, 24], scale: { z: 5, y: 2, x: 2 } },
      { shape: [4, 16, 12], scale: { z: 5, y: 4, x: 4 } },
    ],
    async readPlane(_z, level) {
      assert.equal(level, 1);
      return new Uint16Array(16 * 12).fill(42);
    },
  };
  const preview = await readPreviewVolume(stack, { maxVoxels: 250 });
  assert.equal(preview.level, 1);
  assert.deepEqual(preview.levelScale, [1, 2, 2]);
  assert.deepEqual(preview.strides, [1, 2, 2]);
  assert.deepEqual(preview.shape, [4, 8, 6]);

  // Manual form calibration [10, 3, 2.5] µm -> effective source spacing [10*1*1, 3*2*2, 2.5*2*2] = [10, 12, 10] µm.
  // Orientation "rps": stack z -> R (axis 2), stack y -> P/A (axis 0, flipped), stack x -> S (axis 1).
  // So atlas order (A, S, R) shape is [8, 6, 4] and spacingUm is [12, 10, 10] µm -> [0.012, 0.010, 0.010] mm.
  const built = buildPreviewNifti(preview, { orientation: "rps", voxelSizeUm: ["10", "3", "2.5"] });
  assert.deepEqual(built.shape, [8, 6, 4]);
  assert.deepEqual(built.spacingUm, [12, 10, 10]);

  const decoded = await decodeNiftiBuffer(
    built.bytes.buffer.slice(built.bytes.byteOffset, built.bytes.byteOffset + built.bytes.byteLength),
  );
  const { header } = readNiftiImageData(decoded, Float32Array);
  assert.ok(Math.abs(header.pixDims[1] - 0.012) < 1e-6);
  assert.ok(Math.abs(header.pixDims[2] - 0.010) < 1e-6);
  assert.ok(Math.abs(header.pixDims[3] - 0.010) < 1e-6);
  // gridHeader maps x = -sr, y = -sa, z = -ss (mm)
  assert.ok(Math.abs(header.affine[0][2] - (-0.010)) < 1e-6);
  assert.ok(Math.abs(header.affine[1][0] - (-0.012)) < 1e-6);
  assert.ok(Math.abs(header.affine[2][1] - (-0.010)) < 1e-6);

  // Blank or invalid form values fall back to stack metadata (z=5, y=2) and then 1 µm (x=null -> 1).
  assert.deepEqual(
    resolvePreviewSpacingUm(preview, ["", "-4", "abc"]),
    [5 * 1 * 1, 2 * 2 * 2, 1 * 2 * 2],
  );
});

test("createViewQueue serializes overlapping loads and skips superseded revisions", async () => {
  const viewQueue = createViewQueue();
  const events = [];
  let active = 0;
  let maxActive = 0;
  let markFirstStarted;
  const firstStarted = new Promise((resolve) => {
    markFirstStarted = resolve;
  });
  let releaseFirst;
  const firstGate = new Promise((resolve) => {
    releaseFirst = resolve;
  });

  const p1 = viewQueue.enqueue(async (isCurrent) => {
    active++;
    maxActive = Math.max(maxActive, active);
    events.push("start:1");
    markFirstStarted();
    await firstGate;
    active--;
    events.push(`end:1:current=${isCurrent()}`);
    return "first";
  });

  await firstStarted;

  const p2 = viewQueue.enqueue(async () => {
    active++;
    maxActive = Math.max(maxActive, active);
    events.push("start:2");
    active--;
    return "second";
  });

  const p3 = viewQueue.enqueue(async (isCurrent) => {
    active++;
    maxActive = Math.max(maxActive, active);
    events.push("start:3");
    await Promise.resolve();
    active--;
    events.push(`end:3:current=${isCurrent()}`);
    return "third";
  });

  assert.equal(viewQueue.revision, 3);
  releaseFirst();
  const [r1, r2, r3] = await Promise.all([p1, p2, p3]);

  assert.equal(maxActive, 1);
  assert.deepEqual(events, ["start:1", "end:1:current=false", "start:3", "end:3:current=true"]);
  assert.equal(r1.skipped, true);
  assert.equal(r2.skipped, true);
  assert.equal(r3.skipped, false);
  assert.equal(r3.value, "third");
});
