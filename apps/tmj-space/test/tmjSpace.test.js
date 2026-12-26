// Unit tests for CBCT TMJ Joint Space core engine (Node, no browser).
import { test } from "node:test";
import assert from "node:assert/strict";
import { decodeNiftiVolume, encodeNiftiVolume } from "@neurodesk/dental-core/volume3d";
import { generateTmjCbctPhantom } from "@neurodesk/dental-core/phantoms3d";
import {
  analyzeTmjSpace,
  computeCondylarFrame,
  computePullingerConcentricity,
  obliqueSlicePxToWorld,
  worldToObliqueSlicePx,
} from "../src/core/tmjSpace.js";
import {
  DEFAULT_LEFT_ANGLE_DEG,
  DEFAULT_RIGHT_ANGLE_DEG,
  IKEDA_NORMS,
  PINNED_EXAMPLE,
  matchesPinnedExample,
  readSettings,
} from "../src/config.js";
import { formatNormStatus } from "../src/display.js";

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

test("pinned example matcher requires BOTH exact filename (no path prefix) and exact SHA-256", () => {
  assert.equal(
    matchesPinnedExample(PINNED_EXAMPLE.filename, PINNED_EXAMPLE.sha256),
    true,
  );
  assert.equal(
    matchesPinnedExample(`backup\\${PINNED_EXAMPLE.filename}`, PINNED_EXAMPLE.sha256),
    false,
  );
  assert.equal(
    matchesPinnedExample(`nested/${PINNED_EXAMPLE.filename}`, PINNED_EXAMPLE.sha256),
    false,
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

test("limited-FOV single-joint right TMJ crop (x in [28, 50] mm) keeps medial toward -X and does not swap MJS/LJS", async () => {
  // Volume x spans [28, 50] mm (midX = 39 mm > right condyle x = 35 mm):
  // previously, volume-midline logic flipped medial to +X on this single-joint crop.
  const nx = 45;
  const ny = 48;
  const nz = 48;
  const sp = 0.5;
  const ox = 28.0;
  const oy = -12.0;
  const oz = -12.0;
  const affine = [
    sp, 0, 0, ox,
    0, sp, 0, oy,
    0, 0, sp, oz,
    0, 0, 0, 1,
  ];
  const data = new Float32Array(nx * ny * nz);
  const cx = 35.0;
  const cy = 0.0;
  const cz = -1.5;
  const rxC = 5.0;
  const ryC = 4.0;
  const rzC = 5.0;
  // Shift fossa medially (-X, fu = u + 1.0) so medial joint space (-X) is clearly wider than lateral (+X).
  const fossaShiftX = -1.0;

  const xy = nx * ny;
  for (let k = 0; k < nz; k++) {
    const z = oz + k * sp;
    const dz = z - cz;
    for (let j = 0; j < ny; j++) {
      const y = oy + j * sp;
      const dy = y - cy;
      for (let i = 0; i < nx; i++) {
        const x = ox + i * sp;
        const dx = x - cx;
        let hu = 35;

        const rCond = Math.hypot(dx / rxC, dy / ryC, dz / rzC);
        if (rCond <= 1.0) {
          hu = rCond >= 0.78 ? 1150 : 380;
        }
        const fx = dx - fossaShiftX;
        const rInner = Math.hypot(fx / (rxC + 2.4), dy / (ryC + 2.2), dz / (rzC + 2.4));
        const rOuter = Math.hypot(fx / (rxC + 4.4), dy / (ryC + 4.2), dz / (rzC + 4.4));
        if (dz >= -1.5 && rInner >= 1.0 && rOuter <= 1.0) {
          hu = 1220;
        }
        data[i + j * nx + k * xy] = hu;
      }
    }
  }

  const nii = encodeNiftiVolume({ dims: [nx, ny, nz], affine, data, datatype: "INT16" });
  const volume = await decodeNiftiVolume(nii);

  const frame = computeCondylarFrame([cx, cy, cz], 20, "right");
  assert.ok(frame.medialAxis[0] < 0, `expected right medialAxis x (${frame.medialAxis[0]}) < 0 (-X)`);
  assert.ok(frame.lateralAxis[0] > 0, `expected right lateralAxis x (${frame.lateralAxis[0]}) > 0 (+X)`);

  const leftFrame = computeCondylarFrame([-35, 0, -1.5], -20, "left");
  assert.ok(leftFrame.medialAxis[0] > 0, `expected left medialAxis x (${leftFrame.medialAxis[0]}) > 0 (+X)`);
  assert.ok(leftFrame.lateralAxis[0] < 0, `expected left lateralAxis x (${leftFrame.lateralAxis[0]}) < 0 (-X)`);

  const result = analyzeTmjSpace(
    volume,
    readSettings({
      side: "right",
      boneThreshold: 450,
      rightCenterMm: [cx, cy, cz],
      rightAngleDeg: 0,
    }),
  );

  const { mjs, cjs, ljs } = result.right.spaces;
  assert.ok(result.right.frame.medialAxis[0] < 0, "right medialAxis points toward -X in RAS");
  assert.ok(
    mjs.fossaPointMm[0] < cjs.fossaPointMm[0] && cjs.fossaPointMm[0] < ljs.fossaPointMm[0],
    `expected MJS x (${mjs.fossaPointMm[0].toFixed(2)}) < CJS x (${cjs.fossaPointMm[0].toFixed(2)}) < LJS x (${ljs.fossaPointMm[0].toFixed(2)})`,
  );
  assert.ok(
    mjs.distanceMm > ljs.distanceMm + 0.5,
    `expected wider medial space MJS (${mjs.distanceMm.toFixed(2)} mm) > LJS (${ljs.distanceMm.toFixed(2)} mm) without M/L swap`,
  );
});

test("shifting condyle click vertically by ±1.5 mm keeps AJS, SJS, and PJS stable within < 0.25 mm", async () => {
  const phantom = await generateTmjCbctPhantom();
  const volume = await decodeNiftiVolume(phantom.niiGz);

  const measureAtShift = (dz) =>
    analyzeTmjSpace(
      volume,
      readSettings({
        side: "bilateral",
        boneThreshold: 450,
        rightCenterMm: [
          phantom.groundTruth.rightCenterMm[0],
          phantom.groundTruth.rightCenterMm[1],
          phantom.groundTruth.rightCenterMm[2] + dz,
        ],
        rightAngleDeg: phantom.groundTruth.rightAngleDeg,
        leftCenterMm: [
          phantom.groundTruth.leftCenterMm[0],
          phantom.groundTruth.leftCenterMm[1],
          phantom.groundTruth.leftCenterMm[2] + dz,
        ],
        leftAngleDeg: phantom.groundTruth.leftAngleDeg,
      }),
    );

  const base = measureAtShift(0);
  const up = measureAtShift(1.5);
  const down = measureAtShift(-1.5);

  for (const side of ["right", "left"]) {
    assert.equal(base[side].centerRefined, true);
    assert.equal(up[side].centerRefined, true);
    assert.equal(down[side].centerRefined, true);
    for (const key of ["ajs", "sjs", "pjs"]) {
      const v0 = base[side].spaces[key].distanceMm;
      const vUp = up[side].spaces[key].distanceMm;
      const vDown = down[side].spaces[key].distanceMm;
      assert.ok(
        Math.abs(vUp - v0) < 0.25,
        `expected ${side} ${key.toUpperCase()} +1.5 mm shift delta (${Math.abs(vUp - v0).toFixed(3)} mm) < 0.25 mm`,
      );
      assert.ok(
        Math.abs(vDown - v0) < 0.25,
        `expected ${side} ${key.toUpperCase()} -1.5 mm shift delta (${Math.abs(vDown - v0).toFixed(3)} mm) < 0.25 mm`,
      );
    }
  }
});

test("default condylar angles follow anatomical posteromedial convergence in RAS and coronal norms credit all three authors", () => {
  const defaults = readSettings({});
  assert.equal(defaults.rightAngleDeg, DEFAULT_RIGHT_ANGLE_DEG);
  assert.equal(defaults.leftAngleDeg, DEFAULT_LEFT_ANGLE_DEG);
  assert.equal(defaults.rightAngleDeg, 20);
  assert.equal(defaults.leftAngleDeg, -20);

  for (const key of ["mjs", "cjs", "ljs"]) {
    assert.equal(IKEDA_NORMS[key].citation, "Ikeda, Kawamura & Ikeda (2011)");
  }
});

test("formatNormStatus distinguishes Bite undocumented on measured spaces from Not detected on missing spaces", () => {
  assert.equal(formatNormStatus("within-1sd", 1.8), "Within ±1 SD");
  assert.equal(formatNormStatus("above-2sd", 4.1), "Above +2 SD");
  assert.equal(formatNormStatus("unavailable", 1.25), "Bite undocumented");
  assert.equal(formatNormStatus("unavailable", null), "Not detected");
  assert.equal(formatNormStatus("missing", null), "Not detected");
});

test("swapped bilateral right/left condyle centers emit a laterality warning while normal placement does not", async () => {
  const phantom = await generateTmjCbctPhantom();
  const volume = await decodeNiftiVolume(phantom.niiGz);

  const normal = analyzeTmjSpace(
    volume,
    readSettings({
      side: "bilateral",
      boneThreshold: 450,
      rightCenterMm: phantom.groundTruth.rightCenterMm,
      rightAngleDeg: phantom.groundTruth.rightAngleDeg,
      leftCenterMm: phantom.groundTruth.leftCenterMm,
      leftAngleDeg: phantom.groundTruth.leftAngleDeg,
    }),
  );
  assert.equal(normal.warnings.some((w) => /Laterality warning/i.test(w)), false);

  const swapped = analyzeTmjSpace(
    volume,
    readSettings({
      side: "bilateral",
      boneThreshold: 450,
      rightCenterMm: phantom.groundTruth.leftCenterMm,
      rightAngleDeg: phantom.groundTruth.rightAngleDeg,
      leftCenterMm: phantom.groundTruth.rightCenterMm,
      leftAngleDeg: phantom.groundTruth.leftAngleDeg,
    }),
  );
  assert.equal(swapped.warnings.some((w) => /Laterality warning/i.test(w)), true);
});
