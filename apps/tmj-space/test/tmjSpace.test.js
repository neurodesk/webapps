// Unit tests for CBCT TMJ Joint Space core engine (Node, no browser).
import { test } from "node:test";
import assert from "node:assert/strict";
import { decodeNiftiVolume } from "@neurodesk/dental-core/volume3d";
import { generateTmjCbctPhantom } from "@neurodesk/dental-core/phantoms3d";
import {
  analyzeTmjSpace,
  computePullingerConcentricity,
  obliqueSlicePxToWorld,
  worldToObliqueSlicePx,
} from "../src/core/tmjSpace.js";
import { PINNED_EXAMPLE, matchesPinnedExample, readSettings } from "../src/config.js";

test("Pullinger & Hollender (1986) linear ratio and ln(PJS/AJS) match exact analytic formulas", () => {
  // Concentric: PJS == AJS -> 0%, ln(1) = 0
  const conc = computePullingerConcentricity(2.0, 2.0);
  assert.equal(conc.linearRatioPct, 0);
  assert.equal(conc.logRatio, 0);
  assert.equal(conc.category, "concentric");
  assert.match(conc.bandLabel, /Pullinger & Hollender 1986 reference band/i);

  // Anterior shift: PJS = 2.6, AJS = 1.4 -> ((2.6 - 1.4) / 4.0) * 100 = +30%
  const ant = computePullingerConcentricity(1.4, 2.6);
  assert.ok(Math.abs(ant.linearRatioPct - 30.0) < 1e-9);
  assert.ok(Math.abs(ant.logRatio - Math.log(2.6 / 1.4)) < 1e-12);
  assert.equal(ant.category, "anterior");
  assert.match(ant.bandLabel, /Anterior position/i);

  // Posterior shift: PJS = 1.3, AJS = 2.1 -> ((1.3 - 2.1) / 3.4) * 100 = -23.5294...%
  const post = computePullingerConcentricity(2.1, 1.3);
  const expectedPost = ((1.3 - 2.1) / (1.3 + 2.1)) * 100;
  assert.ok(Math.abs(post.linearRatioPct - expectedPost) < 1e-9);
  assert.ok(Math.abs(post.logRatio - Math.log(1.3 / 2.1)) < 1e-12);
  assert.equal(post.category, "posterior");
  assert.match(post.bandLabel, /Posterior position/i);

  // Boundary values at exactly +12% and -12% remain in concentric band
  const bPos = computePullingerConcentricity(44, 56); // (12/100)*100 = 12%
  assert.equal(bPos.linearRatioPct, 12);
  assert.equal(bPos.category, "concentric");

  const bNeg = computePullingerConcentricity(56, 44); // -12%
  assert.equal(bNeg.linearRatioPct, -12);
  assert.equal(bNeg.category, "concentric");
});

test("bilateral TMJ phantom recovers anterior Right shift, concentric Left condyle, SJS ≈ 2.4 mm, and condylar dimensions", async () => {
  const phantom = await generateTmjCbctPhantom();
  const volume = await decodeNiftiVolume(phantom.niiGz);

  const settings = readSettings({
    side: "bilateral",
    boneThreshold: 450,
    rightCenterMm: phantom.groundTruth.rightCenterMm,
    rightAngleDeg: phantom.groundTruth.rightAngleDeg,
    leftCenterMm: phantom.groundTruth.leftCenterMm,
    leftAngleDeg: phantom.groundTruth.leftAngleDeg,
  });

  const result = analyzeTmjSpace(volume, settings);
  assert.ok(result.right, "right TMJ result present");
  assert.ok(result.left, "left TMJ result present");
  assert.ok(result.asymmetry, "bilateral asymmetry computed");

  // Right TMJ: AJS < PJS (anterior shift, Pullinger > 0%) and SJS ≈ 2.4 mm (±0.8 mm)
  const rAjs = result.right.spaces.ajs.distanceMm;
  const rSjs = result.right.spaces.sjs.distanceMm;
  const rPjs = result.right.spaces.pjs.distanceMm;
  assert.ok(rAjs < rPjs, `expected Right AJS (${rAjs.toFixed(2)}) < PJS (${rPjs.toFixed(2)})`);
  assert.ok(
    result.right.pullinger.linearRatioPct > 0,
    `expected Right Pullinger (${result.right.pullinger.linearRatioPct.toFixed(1)}%) > 0%`,
  );
  assert.ok(
    result.right.pullinger.logRatio > 0,
    `expected Right ln(PJS/AJS) (${result.right.pullinger.logRatio.toFixed(3)}) > 0`,
  );
  assert.ok(
    Math.abs(rSjs - 2.4) <= 0.8,
    `expected Right SJS (${rSjs.toFixed(2)} mm) within 2.4 ± 0.8 mm`,
  );

  // Left TMJ: AJS ≈ PJS (concentric, |Pullinger| < 12%) and SJS ≈ 2.4 mm (±0.8 mm)
  const lAjs = result.left.spaces.ajs.distanceMm;
  const lSjs = result.left.spaces.sjs.distanceMm;
  const lPjs = result.left.spaces.pjs.distanceMm;
  assert.ok(
    Math.abs(result.left.pullinger.linearRatioPct) < 12,
    `expected Left |Pullinger| (${result.left.pullinger.linearRatioPct.toFixed(1)}%) < 12%`,
  );
  assert.equal(result.left.pullinger.category, "concentric");
  assert.ok(
    Math.abs(lSjs - 2.4) <= 0.8,
    `expected Left SJS (${lSjs.toFixed(2)} mm) within 2.4 ± 0.8 mm`,
  );
  assert.ok(
    Math.abs(lAjs - lPjs) < 0.4,
    `expected Left AJS (${lAjs.toFixed(2)}) ≈ PJS (${lPjs.toFixed(2)})`,
  );

  // Coronal joint spaces (MJS, CJS, LJS) all recovered around ~2.2-2.6 mm
  for (const sideRes of [result.right, result.left]) {
    for (const key of ["mjs", "cjs", "ljs"]) {
      const d = sideRes.spaces[key].distanceMm;
      assert.ok(
        d > 1.5 && d < 3.4,
        `expected ${sideRes.side} ${key.toUpperCase()} (${d?.toFixed(2)} mm) in [1.5, 3.4] mm`,
      );
    }
    // Condylar ML width ≈ 18 mm and AP depth ≈ 9 mm
    assert.ok(
      Math.abs(sideRes.condyle.mediolateralWidthMm - 18.0) < 1.5,
      `expected ${sideRes.side} ML width (${sideRes.condyle.mediolateralWidthMm?.toFixed(2)}) ≈ 18 mm`,
    );
    assert.ok(
      Math.abs(sideRes.condyle.anteroposteriorDepthMm - 9.0) < 1.5,
      `expected ${sideRes.side} AP depth (${sideRes.condyle.anteroposteriorDepthMm?.toFixed(2)}) ≈ 9 mm`,
    );
  }

  // Oblique slice projection round-trip check
  const sampleWorld = result.right.spaces.sjs.fossaPointMm;
  const px = worldToObliqueSlicePx(result.right.sagittal, sampleWorld);
  const backWorld = obliqueSlicePxToWorld(result.right.sagittal, px.col, px.row);
  for (let i = 0; i < 3; i++) {
    assert.ok(Math.abs(backWorld[i] - sampleWorld[i]) < 1e-4);
  }
});

test("missing condyle center is rejected on a non-example volume (never fabricated)", async () => {
  const phantom = await generateTmjCbctPhantom();
  const volume = await decodeNiftiVolume(phantom.niiGz);

  assert.throws(
    () => analyzeTmjSpace(volume, readSettings({ side: "bilateral", boneThreshold: 450 })),
    /Right condyle center is not set/i,
  );
  assert.throws(
    () =>
      analyzeTmjSpace(
        volume,
        readSettings({
          side: "bilateral",
          boneThreshold: 450,
          rightCenterMm: [34, 0, -1.5],
        }),
      ),
    /Left condyle center is not set/i,
  );
  assert.throws(
    () => analyzeTmjSpace(volume, readSettings({ side: "left", boneThreshold: 450 })),
    /Left condyle center is not set/i,
  );
});

test("pinned example matcher requires BOTH exact filename and exact SHA-256", () => {
  assert.equal(
    matchesPinnedExample(PINNED_EXAMPLE.filename, PINNED_EXAMPLE.sha256),
    true,
  );
  assert.equal(
    matchesPinnedExample("other-cbct.nii.gz", PINNED_EXAMPLE.sha256),
    false,
  );
  assert.equal(
    matchesPinnedExample(PINNED_EXAMPLE.filename, "0".repeat(64)),
    false,
  );
});
