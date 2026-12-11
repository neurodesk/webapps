// Unit tests for Implant Site Planner pure 3D CBCT planning engine (Node, DOM-free).
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { decodeNiftiVolume } from "@neurodesk/dental-core/volume3d";
import { generateMandibleCbctPhantom } from "@neurodesk/dental-core/phantoms3d";
import {
  EXAMPLE_REFERENCE,
  SettingsError,
  matchesPinnedExample,
  readSettings,
} from "../src/config.js";
import {
  CBCT_GREY_VALUE_NOTE,
  CLINICAL_CLEARANCE_NOTE,
  classifySafetyMargin,
  evaluateImplantPlan,
  pointToFrustumDistance,
} from "../src/core/implantPlanner.js";

const phantomPromise = (async () => {
  const generated = await generateMandibleCbctPhantom();
  const volume = await decodeNiftiVolume(generated.niiGz);
  const sha256 = createHash("sha256").update(generated.niiGz).digest("hex");
  return { generated, volume, sha256 };
})();

test("pinned example matches ONLY when both filename and SHA-256 match", async () => {
  const { sha256 } = await phantomPromise;
  assert.equal(sha256, EXAMPLE_REFERENCE.sha256);
  assert.equal(matchesPinnedExample(EXAMPLE_REFERENCE.filename, sha256), true);
  assert.equal(matchesPinnedExample("other-scan.nii.gz", sha256), false);
  assert.equal(matchesPinnedExample(EXAMPLE_REFERENCE.filename, "0".repeat(64)), false);
  assert.equal(matchesPinnedExample("", ""), false);
});

test("10 mm implant at #46 on mandible CBCT phantom measures 6-9 mm ridge width, > 2 mm adequate canal clearance, and valid binary STL", async () => {
  const { generated, volume } = await phantomPromise;
  const plan = evaluateImplantPlan(volume, {
    toothFdi: "46",
    diameterMm: 4.1,
    lengthMm: 10.0,
    taperRatio: 0.85,
    buccolingualTiltDeg: 0,
    mesiodistalTiltDeg: 0,
    subcrestalDepthMm: 0.5,
    boneThreshold: 250,
    crestMm: generated.groundTruth.implantCrestMm,
    hazardMm: generated.groundTruth.implantCanalMm,
  });

  // Alveolar ridge dimensions at 1, 3, and 5 mm apical to crest (~6-9 mm)
  assert.ok(plan.ridge.width1Mm >= 6.0 && plan.ridge.width1Mm <= 9.0, `width1Mm=${plan.ridge.width1Mm}`);
  assert.ok(plan.ridge.width3Mm >= 6.0 && plan.ridge.width3Mm <= 9.0, `width3Mm=${plan.ridge.width3Mm}`);
  assert.ok(plan.ridge.width5Mm >= 6.0 && plan.ridge.width5Mm <= 9.0, `width5Mm=${plan.ridge.width5Mm}`);
  assert.ok(plan.ridge.ridgeHeightMm >= 17.0 && plan.ridge.ridgeHeightMm <= 23.0, `ridgeHeightMm=${plan.ridge.ridgeHeightMm}`);

  // Residual buccal and lingual walls should be positive (~1.5-2.0 mm for 4.1 mm implant)
  assert.ok(plan.walls.minBuccalWallMm >= 1.2 && plan.walls.minBuccalWallMm <= 2.5, `minBuccalWallMm=${plan.walls.minBuccalWallMm}`);
  assert.ok(plan.walls.minLingualWallMm >= 1.2 && plan.walls.minLingualWallMm <= 2.5, `minLingualWallMm=${plan.walls.minLingualWallMm}`);

  // 10 mm implant at #46 gives > 2.0 mm clearance to canal (adequate)
  assert.ok(plan.clearance !== null);
  assert.ok(plan.clearance.clearanceMm > 2.0, `expected > 2.0 mm clearance, got ${plan.clearance.clearanceMm}`);
  assert.equal(plan.clearance.status, "adequate");
  assert.equal(plan.clearance.safetyMarginMet, true);
  assert.equal(plan.clearance.note, CLINICAL_CLEARANCE_NOTE);

  // Per-implant relative CBCT grey-value summary
  assert.ok(plan.greyValues.sampleCount > 100);
  assert.ok(Number.isFinite(plan.greyValues.mean));
  assert.ok(Number.isFinite(plan.greyValues.sd) && plan.greyValues.sd >= 0);
  assert.ok(plan.greyValues.p10 <= plan.greyValues.p50 && plan.greyValues.p50 <= plan.greyValues.p90);
  const histSum = plan.greyValues.histogram.reduce((acc, bin) => acc + bin.count, 0);
  assert.equal(histSum, plan.greyValues.sampleCount);
  assert.equal(plan.greyValues.calibratedHu, false);
  assert.equal(plan.greyValues.note, CBCT_GREY_VALUE_NOTE);

  // Binary STL validity: 80-byte header + 4-byte uint32 count + 50 bytes per triangle
  const { stlBytes, triangleCount } = plan.stl;
  assert.ok(stlBytes instanceof Uint8Array);
  assert.ok(triangleCount >= 100);
  assert.equal(stlBytes.byteLength, 84 + triangleCount * 50);
  const dv = new DataView(stlBytes.buffer, stlBytes.byteOffset, stlBytes.byteLength);
  assert.equal(dv.getUint32(80, true), triangleCount);
  // Check first and last triangle coordinates are finite floats near #46
  for (const idx of [0, triangleCount - 1]) {
    const off = 84 + idx * 50;
    const nx = dv.getFloat32(off, true);
    const ny = dv.getFloat32(off + 4, true);
    const nz = dv.getFloat32(off + 8, true);
    assert.ok(Math.hypot(nx, ny, nz) > 0.9);
    const vx = dv.getFloat32(off + 12, true);
    const vy = dv.getFloat32(off + 16, true);
    const vz = dv.getFloat32(off + 20, true);
    assert.ok(Number.isFinite(vx) && Number.isFinite(vy) && Number.isFinite(vz));
  }
});

test("14 mm implant at #46 triggers < 2 mm safety margin violation flag, and 11 mm triggers caution", async () => {
  const { generated, volume } = await phantomPromise;

  const plan14 = evaluateImplantPlan(volume, {
    toothFdi: "46",
    diameterMm: 4.1,
    lengthMm: 14.0,
    taperRatio: 0.85,
    subcrestalDepthMm: 0.5,
    crestMm: generated.groundTruth.implantCrestMm,
    hazardMm: generated.groundTruth.implantCanalMm,
  });
  assert.ok(plan14.clearance.clearanceMm < 2.0);
  assert.equal(plan14.clearance.status, "violation");
  assert.equal(plan14.clearance.safetyMarginMet, false);
  assert.equal(plan14.clearance.intersects, true);
  assert.ok(plan14.warnings.some((w) => /violation/i.test(w)));

  const plan11 = evaluateImplantPlan(volume, {
    toothFdi: "46",
    diameterMm: 4.1,
    lengthMm: 11.0,
    taperRatio: 0.85,
    subcrestalDepthMm: 0.5,
    crestMm: generated.groundTruth.implantCrestMm,
    hazardMm: generated.groundTruth.implantCanalMm,
  });
  assert.ok(plan11.clearance.clearanceMm >= 1.0 && plan11.clearance.clearanceMm < 2.0);
  assert.equal(plan11.clearance.status, "caution");
  assert.equal(plan11.clearance.safetyMarginMet, false);
});

test("rejects evaluation when crest entry landmark is missing on a non-example volume", async () => {
  const { volume } = await phantomPromise;
  assert.throws(
    () =>
      evaluateImplantPlan(volume, {
        toothFdi: "46",
        diameterMm: 4.1,
        lengthMm: 10.0,
        crestMm: null,
      }),
    /crest entry landmark is required/i,
  );
});

test("wide or severely tilted implant triggers buccal residual bone wall warning", async () => {
  const { generated, volume } = await phantomPromise;
  const plan = evaluateImplantPlan(volume, {
    toothFdi: "46",
    diameterMm: 5.8,
    lengthMm: 10.0,
    buccolingualTiltDeg: 18,
    crestMm: generated.groundTruth.implantCrestMm,
    hazardMm: generated.groundTruth.implantCanalMm,
  });
  assert.equal(plan.walls.buccalWarning, true);
  assert.ok(plan.walls.minBuccalWallMm < 1.5);
  assert.ok(plan.warnings.some((w) => /buccal residual bone wall/i.test(w)));
});

test("pointToFrustumDistance matches analytical 3D distances and safety margin classification", () => {
  const platform = [0, 0, 10];
  const apex = [0, 0, 0];
  // Directly below apex at z = -2.5 -> distance = 2.5 mm (apical-cap)
  const below = pointToFrustumDistance([0.5, 0, -2.5], platform, apex, 2.0, 1.5);
  assert.ok(Math.abs(below.clearanceMm - 2.5) < 1e-6);
  assert.equal(below.closestRegion, "apical-cap");
  assert.equal(classifySafetyMargin(below.clearanceMm), "adequate");

  // Laterally outside straight cylinder r=2 at z=5, x=3.5 -> distance = 1.5 mm (caution)
  const lateral = pointToFrustumDistance([3.5, 0, 5], platform, apex, 2.0, 2.0);
  assert.ok(Math.abs(lateral.clearanceMm - 1.5) < 1e-6);
  assert.equal(lateral.closestRegion, "lateral-wall");
  assert.equal(classifySafetyMargin(lateral.clearanceMm), "caution");

  // Inside cylinder -> clearance 0, intersects true (violation)
  const inside = pointToFrustumDistance([0.2, 0, 4], platform, apex, 2.0, 2.0);
  assert.equal(inside.clearanceMm, 0);
  assert.equal(inside.intersects, true);
  assert.equal(classifySafetyMargin(inside.clearanceMm), "violation");
});

test("readSettings validates FDI codes, bounds, and JSON point coordinates", () => {
  const defaults = readSettings({});
  assert.equal(defaults.toothFdi, "46");
  assert.equal(defaults.diameterMm, 4.1);
  assert.equal(defaults.lengthMm, 10.0);

  const parsed = readSettings({
    toothFdi: "16",
    diameterMm: 4.5,
    lengthMm: 12,
    crestMmJson: "[10.5, -2.0, 8.0]",
    hazardMmJson: "[10.5, -2.0, 22.0]",
  });
  assert.deepEqual(parsed.crestOverrideMm, [10.5, -2.0, 8.0]);
  assert.deepEqual(parsed.hazardOverrideMm, [10.5, -2.0, 22.0]);

  assert.throws(() => readSettings({ toothFdi: "99" }), SettingsError);
  assert.throws(() => readSettings({ diameterMm: 8.5 }), SettingsError);
  assert.throws(() => readSettings({ crestMmJson: "[1, 2]" }), SettingsError);
});
