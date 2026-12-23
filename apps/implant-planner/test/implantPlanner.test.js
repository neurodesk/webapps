// Unit tests for Implant Site Planner pure 3D CBCT planning engine (Node, DOM-free).
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { decodeNiftiVolume, encodeNiftiVolume } from "@neurodesk/dental-core/volume3d";
import { generateMandibleCbctPhantom } from "@neurodesk/dental-core/phantoms3d";
import {
  DEFAULTS,
  EXAMPLE_REFERENCE,
  SettingsError,
  matchesPinnedExample,
  mergeAutomationParameters,
  readSettings,
  resolveLandmarksForToothChange,
} from "../src/config.js";
import {
  CBCT_GREY_VALUE_NOTE,
  CLINICAL_CLEARANCE_NOTE,
  MIN_BUCCAL_WALL_MM,
  MIN_LINGUAL_WALL_MM,
  classifySafetyMargin,
  estimateStarterCrestMm,
  evaluateImplantPlan,
  formatClearanceStatusLabel,
  pointToFrustumDistance,
} from "../src/core/implantPlanner.js";

const phantomPromise = (async () => {
  const generated = await generateMandibleCbctPhantom();
  const volume = await decodeNiftiVolume(generated.niiGz);
  const sha256 = createHash("sha256").update(generated.niiGz).digest("hex");
  return { generated, volume, sha256 };
})();

/**
 * Compute signed volume of a closed binary STL mesh (mm^3).
 * Positive signed volume verifies outward-wound triangles.
 */
function binaryStlSignedVolume(stlBytes) {
  const dv = new DataView(stlBytes.buffer, stlBytes.byteOffset, stlBytes.byteLength);
  const triCount = dv.getUint32(80, true);
  let sum6 = 0;
  for (let t = 0; t < triCount; t++) {
    const off = 84 + t * 50;
    const x0 = dv.getFloat32(off + 12, true);
    const y0 = dv.getFloat32(off + 16, true);
    const z0 = dv.getFloat32(off + 20, true);
    const x1 = dv.getFloat32(off + 24, true);
    const y1 = dv.getFloat32(off + 28, true);
    const z1 = dv.getFloat32(off + 32, true);
    const x2 = dv.getFloat32(off + 36, true);
    const y2 = dv.getFloat32(off + 40, true);
    const z2 = dv.getFloat32(off + 44, true);
    const cx = y1 * z2 - z1 * y2;
    const cy = z1 * x2 - x1 * z2;
    const cz = x1 * y2 - y1 * x2;
    sum6 += x0 * cx + y0 * cy + z0 * cz;
  }
  return sum6 / 6;
}

/**
 * Build an analytic synthetic alveolar ridge NIfTI volume (0.5 mm isotropic):
 * - Ridge width: 10 mm along X (x in [-5, +5]), length 28 mm along Y (y in [-14, +14]),
 *   height 20 mm along Z (z in [-10, +10]), crest at z = +10 mm.
 * - 1.0 mm outer cortical shell (buccal, lingual, crest, basal) at 1200 GV.
 * - Interior cancellous marrow at `marrowGv` (default 150 GV < boneThreshold 250).
 * - Optional horizontal 3 mm dark canal lumen running along Y at `canalZRange` with `canalGv` (-220).
 */
async function buildAnalyticRidgeVolume({
  marrowGv = 150,
  cortexGv = 1200,
  exteriorGv = -1000,
  canalZRange = null,
  canalGv = -220,
} = {}) {
  const sp = 0.5;
  const nx = 64; // x in [-16, +15.5]
  const ny = 72; // y in [-18, +17.5]
  const nz = 64; // z in [-16, +15.5]
  const ox = -16;
  const oy = -18;
  const oz = -16;
  const affine = [
    sp, 0, 0, ox,
    0, sp, 0, oy,
    0, 0, sp, oz,
    0, 0, 0, 1,
  ];
  const data = new Float32Array(nx * ny * nz);
  const xy = nx * ny;
  for (let k = 0; k < nz; k++) {
    const z = oz + k * sp;
    for (let j = 0; j < ny; j++) {
      const y = oy + j * sp;
      for (let i = 0; i < nx; i++) {
        const x = ox + i * sp;
        let v = exteriorGv;
        if (Math.abs(x) <= 5.0 && Math.abs(y) <= 14.0 && z >= -10.0 && z <= 10.0) {
          const isCortex =
            Math.abs(x) >= 4.0 || z >= 9.0 || z <= -9.0;
          v = isCortex ? cortexGv : marrowGv;
          if (
            canalZRange &&
            z >= canalZRange[0] &&
            z <= canalZRange[1] &&
            Math.abs(x) <= 1.5
          ) {
            v = canalGv;
          }
        }
        data[i + j * nx + k * xy] = v;
      }
    }
  }
  const nii = encodeNiftiVolume({
    dims: [nx, ny, nz],
    affine,
    data,
    datatype: "INT16",
    descrip: "Analytic 10x20mm cortical-marrow ridge",
  });
  return decodeNiftiVolume(nii);
}

test("pinned example matches ONLY when both filename and SHA-256 match", async () => {
  const { sha256 } = await phantomPromise;
  assert.equal(sha256, EXAMPLE_REFERENCE.sha256);
  assert.equal(matchesPinnedExample(EXAMPLE_REFERENCE.filename, sha256), true);
  assert.equal(matchesPinnedExample("other-scan.nii.gz", sha256), false);
  assert.equal(matchesPinnedExample(EXAMPLE_REFERENCE.filename, "0".repeat(64)), false);
  assert.equal(matchesPinnedExample("", ""), false);
});

test("analytic ridge (10 mm wide, 1 mm cortices at 1200, marrow at 150, threshold 250) recovers ~10 mm widths, ~3.0 mm walls for 4.0 mm implant, and ~20 mm height", async () => {
  const volume = await buildAnalyticRidgeVolume({
    marrowGv: 150,
    cortexGv: 1200,
    exteriorGv: -1000,
  });

  const plan = evaluateImplantPlan(volume, {
    toothFdi: "46",
    diameterMm: 4.0,
    lengthMm: 10.0,
    taperRatio: 1.0,
    buccolingualTiltDeg: 0,
    mesiodistalTiltDeg: 0,
    subcrestalDepthMm: 0.0,
    boneThreshold: 250,
    crestMm: [0, 0, 10.0],
    hazardMm: null,
  });

  // Outermost buccal-lingual cortical borders span the 150-GV marrow cavity (~10 mm wide)
  assert.ok(Math.abs(plan.ridge.width1Mm - 10.0) <= 0.6, `width1Mm=${plan.ridge.width1Mm}`);
  assert.ok(Math.abs(plan.ridge.width3Mm - 10.0) <= 0.6, `width3Mm=${plan.ridge.width3Mm}`);
  assert.ok(Math.abs(plan.ridge.width5Mm - 10.0) <= 0.6, `width5Mm=${plan.ridge.width5Mm}`);

  // Residual buccal & lingual walls from 4.0 mm cylindrical implant (r = 2.0 mm) to ±5.0 mm outer cortex (~3.0 mm)
  assert.ok(Math.abs(plan.walls.minBuccalWallMm - 3.0) <= 0.4, `minBuccalWallMm=${plan.walls.minBuccalWallMm}`);
  assert.ok(Math.abs(plan.walls.minLingualWallMm - 3.0) <= 0.4, `minLingualWallMm=${plan.walls.minLingualWallMm}`);
  assert.equal(plan.walls.buccalStatus, "adequate");
  assert.equal(plan.walls.lingualStatus, "adequate");

  // Full ridge height from crest cortex (+10) to inferior basal cortex (-10) = ~20 mm
  assert.ok(Math.abs(plan.ridge.ridgeHeightMm - 20.0) <= 0.8, `ridgeHeightMm=${plan.ridge.ridgeHeightMm}`);
  assert.equal(plan.ridge.stoppedAtInteriorLumen, false);
  assert.equal(plan.ridge.heightInsufficient, false);
});

test("ridge height stops at a 3 mm dark canal lumen instead of spanning across it to 20 mm, and flags insufficient height even without a hazard point", async () => {
  // 20 mm tall ridge (z in [-10, +10]) with a 3 mm dark canal lumen at z in [-3, 0] (depth 10..13 mm below crest)
  const volume = await buildAnalyticRidgeVolume({
    marrowGv: 150,
    cortexGv: 1200,
    exteriorGv: -1000,
    canalZRange: [-3.0, 0.0],
    canalGv: -220,
  });

  const plan = evaluateImplantPlan(volume, {
    toothFdi: "46",
    diameterMm: 4.0,
    lengthMm: 12.0,
    taperRatio: 1.0,
    subcrestalDepthMm: 0.5,
    boneThreshold: 250,
    crestMm: [0, 0, 10.0],
    hazardMm: null, // No hazard point placed
  });

  // Available height must stop at the dark canal lumen (~10 mm), NOT span across it to ~20 mm
  assert.ok(plan.ridge.ridgeHeightMm >= 9.0 && plan.ridge.ridgeHeightMm <= 11.2, `ridgeHeightMm=${plan.ridge.ridgeHeightMm}`);
  assert.equal(plan.ridge.stoppedAtInteriorLumen, true);
  // 12.0 + 0.5 = 12.5 mm > ~10 mm available height -> flagged even with hazardMm === null
  assert.equal(plan.ridge.heightInsufficient, true);
  assert.equal(plan.summary.heightInsufficient, true);
  assert.ok(plan.warnings.some((w) => /available bone height/i.test(w)));
});

test("canal-wall clearance on mandible CBCT phantom: 8 mm >= 2.0 mm wall clearance, 10 mm < 1.0 mm violation, 11 mm penetrates wall (0 mm / negative signed)", async () => {
  const { generated, volume } = await phantomPromise;
  // Verify pinned reference hazard sits on the actual superior canal wall (canalCenterZ + 1.6 mm)
  const expectedWallZ = generated.groundTruth.implantCanalMm[2] + EXAMPLE_REFERENCE.canalRadiusMm;
  assert.ok(Math.abs(EXAMPLE_REFERENCE.hazardMm[2] - expectedWallZ) < 1e-9);

  // 8.0 mm default implant -> >= 2.0 mm wall clearance (~2.57 mm)
  const plan8 = evaluateImplantPlan(volume, {
    toothFdi: "46",
    diameterMm: 4.1,
    lengthMm: 8.0,
    taperRatio: 0.85,
    subcrestalDepthMm: 0.5,
    boneThreshold: 250,
    crestMm: EXAMPLE_REFERENCE.crestMm,
    hazardMm: EXAMPLE_REFERENCE.hazardMm,
    hazardRadiusMm: 0,
  });
  assert.ok(plan8.ridge.width1Mm >= 6.0 && plan8.ridge.width1Mm <= 9.0, `width1Mm=${plan8.ridge.width1Mm}`);
  assert.ok(plan8.ridge.width3Mm >= 6.0 && plan8.ridge.width3Mm <= 9.0, `width3Mm=${plan8.ridge.width3Mm}`);
  assert.ok(plan8.ridge.width5Mm >= 6.0 && plan8.ridge.width5Mm <= 9.0, `width5Mm=${plan8.ridge.width5Mm}`);
  // Available height stops at the mandibular canal roof (~11.1 mm), NOT spanning to 20 mm
  assert.ok(plan8.ridge.ridgeHeightMm >= 10.0 && plan8.ridge.ridgeHeightMm <= 12.5, `ridgeHeightMm=${plan8.ridge.ridgeHeightMm}`);
  assert.equal(plan8.ridge.stoppedAtInteriorLumen, true);
  assert.ok(plan8.clearance.heightToHazardMm >= 10.5 && plan8.clearance.heightToHazardMm <= 11.5);
  assert.ok(plan8.clearance.clearanceMm >= 2.0, `8 mm clearance=${plan8.clearance.clearanceMm}`);
  assert.equal(plan8.clearance.status, "adequate");
  assert.equal(plan8.clearance.statusLabel, ">= 2.0 mm wall clearance");
  assert.equal(plan8.clearance.safetyMarginMet, true);
  assert.equal(plan8.clearance.note, CLINICAL_CLEARANCE_NOTE);

  // Canal centerline mode (hazardRadiusMm = 1.6 on centerline) agrees identically with wall mode!
  const plan8Centerline = evaluateImplantPlan(volume, {
    toothFdi: "46",
    diameterMm: 4.1,
    lengthMm: 8.0,
    taperRatio: 0.85,
    subcrestalDepthMm: 0.5,
    boneThreshold: 250,
    crestMm: EXAMPLE_REFERENCE.crestMm,
    hazardMm: generated.groundTruth.implantCanalMm,
    hazardRadiusMm: 1.6,
  });
  assert.ok(
    Math.abs(plan8Centerline.clearance.clearanceMm - plan8.clearance.clearanceMm) < 0.05,
    `centerline=${plan8Centerline.clearance.clearanceMm} vs wall=${plan8.clearance.clearanceMm}`,
  );
  assert.equal(plan8Centerline.clearance.centerlineMode, true);

  // 10.0 mm implant -> < 1.0 mm wall clearance violation (~0.57 mm)
  const plan10 = evaluateImplantPlan(volume, {
    toothFdi: "46",
    diameterMm: 4.1,
    lengthMm: 10.0,
    taperRatio: 0.85,
    subcrestalDepthMm: 0.5,
    boneThreshold: 250,
    crestMm: EXAMPLE_REFERENCE.crestMm,
    hazardMm: EXAMPLE_REFERENCE.hazardMm,
    hazardRadiusMm: 0,
  });
  assert.ok(plan10.clearance.clearanceMm < 1.0, `10 mm clearance=${plan10.clearance.clearanceMm}`);
  assert.equal(plan10.clearance.status, "violation");
  assert.equal(plan10.clearance.statusLabel, "< 1.0 mm wall clearance / contact");
  assert.equal(plan10.clearance.safetyMarginMet, false);

  // 11.0 mm implant -> penetrates/contacts superior canal wall (clearance 0 mm, signed < 0)
  const plan11 = evaluateImplantPlan(volume, {
    toothFdi: "46",
    diameterMm: 4.1,
    lengthMm: 11.0,
    taperRatio: 0.85,
    subcrestalDepthMm: 0.5,
    boneThreshold: 250,
    crestMm: EXAMPLE_REFERENCE.crestMm,
    hazardMm: EXAMPLE_REFERENCE.hazardMm,
    hazardRadiusMm: 0,
  });
  assert.equal(plan11.clearance.clearanceMm, 0);
  assert.ok(plan11.clearance.signedClearanceMm < 0, `11 mm signedClearance=${plan11.clearance.signedClearanceMm}`);
  assert.equal(plan11.clearance.intersects, true);
  assert.equal(plan11.clearance.status, "violation");

  // Per-implant relative CBCT grey-value summary
  assert.ok(plan8.greyValues.sampleCount > 100);
  assert.ok(Number.isFinite(plan8.greyValues.mean));
  assert.ok(Number.isFinite(plan8.greyValues.sd) && plan8.greyValues.sd >= 0);
  assert.ok(plan8.greyValues.p10 <= plan8.greyValues.p50 && plan8.greyValues.p50 <= plan8.greyValues.p90);
  const histSum = plan8.greyValues.histogram.reduce((acc, bin) => acc + bin.count, 0);
  assert.equal(histSum, plan8.greyValues.sampleCount);
  assert.equal(plan8.greyValues.calibratedHu, false);
  assert.equal(plan8.greyValues.note, CBCT_GREY_VALUE_NOTE);

  // Reconciled citations: Greenstein & Tarnow alone for 2.0 mm clearance, Spray et al. 2000 for buccal wall
  const clearanceMeasure = plan8.measures.find((m) => m.id === "hazard_clearance_3d");
  assert.equal(clearanceMeasure.citation, "Greenstein & Tarnow (2006)");
  const buccalMeasure = plan8.measures.find((m) => m.id === "min_buccal_wall");
  assert.match(buccalMeasure.citation, /Spray et al\. \(2000\)/);
  assert.match(buccalMeasure.citation, /10\.1902\/annals\.2000\.5\.1\.119/);
  const widthMeasure = plan8.measures.find((m) => m.id === "ridge_width_3mm");
  assert.doesNotMatch(widthMeasure.citation, /Benavides/i);
});

test("outward-wound virtual implant binary STL has positive signed volume matching frustum geometry", async () => {
  const { volume } = await phantomPromise;
  const diameterMm = 4.1;
  const lengthMm = 8.0;
  const taperRatio = 0.85;
  const plan = evaluateImplantPlan(volume, {
    toothFdi: "46",
    diameterMm,
    lengthMm,
    taperRatio,
    subcrestalDepthMm: 0.5,
    crestMm: EXAMPLE_REFERENCE.crestMm,
    hazardMm: EXAMPLE_REFERENCE.hazardMm,
  });

  const { stlBytes, triangleCount } = plan.stl;
  assert.ok(stlBytes instanceof Uint8Array);
  assert.ok(triangleCount >= 100);
  assert.equal(stlBytes.byteLength, 84 + triangleCount * 50);
  const dv = new DataView(stlBytes.buffer, stlBytes.byteOffset, stlBytes.byteLength);
  assert.equal(dv.getUint32(80, true), triangleCount);

  const signedVol = binaryStlSignedVolume(stlBytes);
  const r0 = diameterMm * 0.5;
  const r1 = r0 * taperRatio;
  const analyticVol = ((Math.PI * lengthMm) / 3) * (r0 * r0 + r0 * r1 + r1 * r1);
  assert.ok(signedVol > 0, `Expected positive outward-wound signed volume, got ${signedVol}`);
  assert.ok(
    Math.abs(signedVol - analyticVol) / analyticVol < 0.05,
    `STL volume ${signedVol.toFixed(2)} mm^3 differs from analytic ${analyticVol.toFixed(2)} mm^3`,
  );
});

test("changing toothFdi from 46 to 36 clears #46 preset landmarks while preserving user-placed landmarks", () => {
  const cleared = resolveLandmarksForToothChange({
    toothFdi: "36",
    crestMm: [...EXAMPLE_REFERENCE.crestMm],
    hazardMm: [...EXAMPLE_REFERENCE.hazardMm],
    crestIsExamplePreset: true,
    hazardIsExamplePreset: true,
  });
  assert.equal(cleared.crestMm, null);
  assert.equal(cleared.hazardMm, null);
  assert.equal(cleared.crestIsExamplePreset, false);
  assert.equal(cleared.hazardIsExamplePreset, false);
  assert.equal(cleared.cleared, true);

  // Staying on #46 keeps preset landmarks
  const kept46 = resolveLandmarksForToothChange({
    toothFdi: "46",
    crestMm: [...EXAMPLE_REFERENCE.crestMm],
    hazardMm: [...EXAMPLE_REFERENCE.hazardMm],
    crestIsExamplePreset: true,
    hazardIsExamplePreset: true,
  });
  assert.deepEqual(kept46.crestMm, [...EXAMPLE_REFERENCE.crestMm]);
  assert.deepEqual(kept46.hazardMm, [...EXAMPLE_REFERENCE.hazardMm]);
  assert.equal(kept46.cleared, false);

  // User-placed landmarks (not example presets) are preserved
  const userCrest = [-20.5, 10.8, 11.0];
  const keptUser = resolveLandmarksForToothChange({
    toothFdi: "36",
    crestMm: userCrest,
    hazardMm: [...EXAMPLE_REFERENCE.hazardMm],
    crestIsExamplePreset: false,
    hazardIsExamplePreset: true,
  });
  assert.deepEqual(keptUser.crestMm, userCrest);
  assert.equal(keptUser.hazardMm, null);
  assert.equal(keptUser.cleared, true);
});

test("mergeAutomationParameters preserves loaded UI values when optional WebMCP parameters are omitted", () => {
  const currentUi = {
    toothFdi: "36",
    diameterMm: "4.8",
    lengthMm: "9.5",
    taperRatio: "0.9",
    buccolingualTiltDeg: "5",
    mesiodistalTiltDeg: "-3",
    subcrestalDepthMm: "1.0",
    boneThreshold: "320",
    hazardRadiusMm: "1.6",
  };
  const merged = mergeAutomationParameters(currentUi, {
    lengthMm: 11,
    buccolingualTiltDeg: 0,
    diameterMm: undefined,
    boneThreshold: null,
    taperRatio: "",
  });
  assert.equal(merged.toothFdi, "36");
  assert.equal(merged.diameterMm, "4.8");
  assert.equal(merged.lengthMm, 11);
  assert.equal(merged.buccolingualTiltDeg, 0);
  assert.equal(merged.boneThreshold, "320");
  assert.equal(merged.taperRatio, "0.9");
  assert.equal(merged.hazardRadiusMm, "1.6");
});

test("rejects evaluation when crest entry landmark is missing on a non-example volume", async () => {
  const { volume } = await phantomPromise;
  assert.throws(
    () =>
      evaluateImplantPlan(volume, {
        toothFdi: "46",
        diameterMm: 4.1,
        lengthMm: 8.0,
        crestMm: null,
      }),
    /crest entry landmark is required/i,
  );
});

test("wide or severely tilted implant triggers buccal residual bone wall warning against Spray et al. 2000 (>= 2.0 mm)", async () => {
  const { volume } = await phantomPromise;
  assert.equal(MIN_BUCCAL_WALL_MM, 2.0);
  assert.equal(MIN_LINGUAL_WALL_MM, 1.0);
  const plan = evaluateImplantPlan(volume, {
    toothFdi: "46",
    diameterMm: 5.8,
    lengthMm: 8.0,
    buccolingualTiltDeg: 18,
    crestMm: EXAMPLE_REFERENCE.crestMm,
    hazardMm: EXAMPLE_REFERENCE.hazardMm,
  });
  assert.equal(plan.walls.buccalWarning, true);
  assert.ok(plan.walls.minBuccalWallMm < MIN_BUCCAL_WALL_MM);
  assert.ok(plan.warnings.some((w) => /buccal residual bone wall/i.test(w)));
});

test("pointToFrustumDistance matches analytical 3D distances and neutral wall clearance labels", () => {
  const platform = [0, 0, 10];
  const apex = [0, 0, 0];
  // Directly below apex at z = -2.5 -> distance = 2.5 mm (apical-cap)
  const below = pointToFrustumDistance([0.5, 0, -2.5], platform, apex, 2.0, 1.5);
  assert.ok(Math.abs(below.clearanceMm - 2.5) < 1e-6);
  assert.equal(below.closestRegion, "apical-cap");
  assert.equal(classifySafetyMargin(below.clearanceMm), "adequate");
  assert.equal(formatClearanceStatusLabel("adequate"), ">= 2.0 mm wall clearance");

  // Laterally outside straight cylinder r=2 at z=5, x=3.5 -> distance = 1.5 mm (caution)
  const lateral = pointToFrustumDistance([3.5, 0, 5], platform, apex, 2.0, 2.0);
  assert.ok(Math.abs(lateral.clearanceMm - 1.5) < 1e-6);
  assert.equal(lateral.closestRegion, "lateral-wall");
  assert.equal(classifySafetyMargin(lateral.clearanceMm), "caution");
  assert.equal(formatClearanceStatusLabel("caution"), "1.0–2.0 mm wall clearance");

  // Inside cylinder -> clearance 0, intersects true (violation)
  const inside = pointToFrustumDistance([0.2, 0, 4], platform, apex, 2.0, 2.0);
  assert.equal(inside.clearanceMm, 0);
  assert.equal(inside.intersects, true);
  assert.equal(classifySafetyMargin(inside.clearanceMm), "violation");
  assert.equal(formatClearanceStatusLabel("violation"), "< 1.0 mm wall clearance / contact");
});

test("readSettings validates FDI codes, bounds, hazardRadiusMm, and JSON point coordinates", () => {
  const defaults = readSettings({});
  assert.equal(defaults.toothFdi, "46");
  assert.equal(defaults.diameterMm, 4.1);
  assert.equal(defaults.lengthMm, DEFAULTS.lengthMm);
  assert.equal(defaults.lengthMm, 8.0);
  assert.equal(defaults.hazardRadiusMm, 0);

  const centerline = readSettings({ canalCenterlineMode: true });
  assert.equal(centerline.hazardRadiusMm, 1.6);

  const parsed = readSettings({
    toothFdi: "16",
    diameterMm: 4.5,
    lengthMm: 12,
    hazardRadiusMm: 1.5,
    crestMmJson: "[10.5, -2.0, 8.0]",
    hazardMmJson: "[10.5, -2.0, 22.0]",
  });
  assert.deepEqual(parsed.crestOverrideMm, [10.5, -2.0, 8.0]);
  assert.deepEqual(parsed.hazardOverrideMm, [10.5, -2.0, 22.0]);
  assert.equal(parsed.hazardRadiusMm, 1.5);

  assert.throws(() => readSettings({ toothFdi: "99" }), SettingsError);
  assert.throws(() => readSettings({ diameterMm: 8.5 }), SettingsError);
  assert.throws(() => readSettings({ hazardRadiusMm: 5.0 }), SettingsError);
  assert.throws(() => readSettings({ crestMmJson: "[1, 2]" }), SettingsError);
});

test("estimateStarterCrestMm locates alveolar bone ridge and resolveLandmarksForToothChange respects custom presetToothFdi", async () => {
  const volume = await buildAnalyticRidgeVolume({
    marrowGv: 400,
    cortexGv: 1200,
    exteriorGv: -1000,
  });
  const crest = estimateStarterCrestMm(volume, 250);
  assert.equal(crest.length, 3);
  assert.ok(Math.abs(crest[0]) <= 5.0, `expected crest X (${crest[0]}) within ridge width [-5, 5]`);
  assert.ok(Math.abs(crest[1]) <= 14.0, `expected crest Y (${crest[1]}) within ridge length [-14, 14]`);

  const plan = evaluateImplantPlan(volume, {
    toothFdi: "36",
    diameterMm: 4.0,
    lengthMm: 8.0,
    crestMm: crest,
    hazardMm: null,
  });
  assert.ok(plan.ridge.width3Mm >= 9.0, `expected valid ridge width from starter crest, got ${plan.ridge.width3Mm}`);
  assert.ok(plan.walls.minBuccalWallMm >= 1.5);

  // Switching away from #36 clinical preset clears starter crest while staying on #36 keeps it
  const kept36 = resolveLandmarksForToothChange({
    toothFdi: "36",
    crestMm: crest,
    hazardMm: null,
    crestIsExamplePreset: true,
    hazardIsExamplePreset: false,
    presetToothFdi: "36",
  });
  assert.equal(kept36.cleared, false);
  assert.deepEqual(kept36.crestMm, crest);

  const cleared36 = resolveLandmarksForToothChange({
    toothFdi: "46",
    crestMm: crest,
    hazardMm: null,
    crestIsExamplePreset: true,
    hazardIsExamplePreset: false,
    presetToothFdi: "36",
  });
  assert.equal(cleared36.cleared, true);
  assert.equal(cleared36.crestMm, null);
});
