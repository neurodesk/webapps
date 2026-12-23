import assert from "node:assert/strict";
import test from "node:test";
import { assertBackendAvailable, detectWebGpuAdapter, syncReslicedReadout, WEBGPU_UNAVAILABLE_REASON } from "../src/webgpu.js";

test("assertBackendAvailable rejects explicit webgpu requests when no adapter is available", () => {
  assert.equal(assertBackendAvailable("cpu", false), "cpu");
  assert.equal(assertBackendAvailable("webgpu", true), "webgpu");
  assert.throws(
    () => assertBackendAvailable("webgpu", false),
    { message: WEBGPU_UNAVAILABLE_REASON },
  );
});

test("detectWebGpuAdapter returns null when navigator.gpu is missing, returns null, or rejects", async () => {
  assert.equal(await detectWebGpuAdapter(undefined), null);
  assert.equal(await detectWebGpuAdapter(null), null);
  assert.equal(await detectWebGpuAdapter({}), null);
  assert.equal(await detectWebGpuAdapter({ requestAdapter: async () => null }), null);
  assert.equal(
    await detectWebGpuAdapter({
      requestAdapter: async () => {
        throw new Error("adapter probe blocked");
      },
    }),
    null,
  );
});

test("detectWebGpuAdapter requests a high-performance adapter and returns it when available", async () => {
  const received = [];
  const fakeAdapter = { name: "TestGPU" };
  const result = await detectWebGpuAdapter({
    requestAdapter: async (options) => {
      received.push(options);
      return fakeAdapter;
    },
  });
  assert.equal(result, fakeAdapter);
  assert.deepEqual(received, [{ powerPreference: "high-performance" }]);
});

test("syncReslicedReadout refreshes resliced intensity at the fixed crosshair position", () => {
  const events = [];
  const ok = syncReslicedReadout({
    fixed: {
      volumes: [{ name: "MNI152_T1_1mm_brain.nii.gz" }],
      getCrosshairPos: () => [-6, 14, 22],
      createOnLocationChange: () => events.push(["fixed"]),
    },
    resliced: {
      setCrosshairPos: (mm) => events.push(["resliced", mm]),
    },
  });
  assert.equal(ok, true);
  assert.deepEqual(events, [
    ["fixed"],
    ["resliced", [-6, 14, 22]],
  ]);
});
