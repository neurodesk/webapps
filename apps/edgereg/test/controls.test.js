import assert from "node:assert/strict";
import { test } from "node:test";
import { handleRobustFovChange, registrationControlState, syncReslicedReadout } from "../src/controls.js";

test("robust FOV stays disabled until both images are loaded and while running", () => {
  assert.deepEqual(
    registrationControlState({ busy: false, viewersReady: false, pairReady: false }),
    { pairDisabled: true, robustFovDisabled: true, runDisabled: true },
  );
  assert.deepEqual(
    registrationControlState({ busy: false, viewersReady: true, pairReady: false }),
    { pairDisabled: false, robustFovDisabled: true, runDisabled: true },
  );
  assert.deepEqual(
    registrationControlState({ busy: false, viewersReady: true, pairReady: true }),
    { pairDisabled: false, robustFovDisabled: false, runDisabled: false },
  );
  assert.deepEqual(
    registrationControlState({ busy: true, viewersReady: true, pairReady: true }),
    { pairDisabled: true, robustFovDisabled: true, runDisabled: true },
  );
});

test("toggling robust FOV never launches registration and only invalidates stale output", () => {
  let invalidations = 0;
  assert.equal(handleRobustFovChange({ hasOutput: false, invalidate: () => { invalidations += 1; } }), false);
  assert.equal(invalidations, 0);

  assert.equal(handleRobustFovChange({ hasOutput: true, invalidate: () => { invalidations += 1; } }), true);
  assert.equal(invalidations, 1);
});

test("syncReslicedReadout aligns resliced crosshair to fixed coordinates and refreshes both values", () => {
  const calls = [];
  const fixed = {
    volumes: [{}],
    getCrosshairPos: () => [12, -24, 8],
    createOnLocationChange: () => calls.push(["fixed:location"]),
  };
  const resliced = {
    setCrosshairPos: (pos) => calls.push(["resliced:setCrosshairPos", pos]),
    createOnLocationChange: () => calls.push(["resliced:location"]),
  };

  assert.equal(syncReslicedReadout({ fixed, resliced }), true);
  assert.deepEqual(calls, [
    ["fixed:location"],
    ["resliced:setCrosshairPos", [12, -24, 8]],
  ]);

  const fallbackCalls = [];
  assert.equal(
    syncReslicedReadout({
      fixed: { volumes: [] },
      resliced: { createOnLocationChange: () => fallbackCalls.push("fallback") },
    }),
    true,
  );
  assert.deepEqual(fallbackCalls, ["fallback"]);
  assert.equal(syncReslicedReadout({ fixed: null, resliced: null }), false);
});
