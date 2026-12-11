// DOM-independent scientific unit tests for Third Molar Risk 3D CBCT metrics,
// Winter angulation, Pell & Gregory class/level, Ganss ratio, 3D mandibular canal
// clearance, Rood & Shehab checklist, oblique slicing, and missing-landmark rejection.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { generateThirdMolarCbctPhantom } from "@neurodesk/dental-core/phantoms3d";
import { decodeNiftiVolume } from "@neurodesk/dental-core/volume3d";
import {
  SYNTHETIC_EXAMPLE_FILENAME,
  SYNTHETIC_EXAMPLE_LANDMARKS,
  SYNTHETIC_EXAMPLE_SHA256,
  cloneLandmarks,
  createEmptyLandmarks,
  isPinnedSyntheticExample,
} from "../src/config.js";
import {
  computeThirdMolarAnalysis,
  extractThirdMolarObliqueSlices,
  validateLandmarks,
} from "../src/core/thirdMolar.js";
import { buildOutputFiles, buildRiskCsv } from "../src/outputs.js";

function makeBaseLandmarks(overrides = {}) {
  return {
    ...cloneLandmarks(SYNTHETIC_EXAMPLE_LANDMARKS),
    ...overrides,
  };
}

test("generateThirdMolarCbctPhantom matches pinned hash and yields exact expected 3D metrics and oblique slices", async () => {
  const phantom = await generateThirdMolarCbctPhantom();
  const sha = createHash("sha256").update(phantom.niiGz).digest("hex");
  assert.equal(phantom.niiGz.byteLength, 445211);
  assert.equal(sha, SYNTHETIC_EXAMPLE_SHA256);
  assert.equal(isPinnedSyntheticExample(SYNTHETIC_EXAMPLE_FILENAME, sha), true);

  const vol = await decodeNiftiVolume(phantom.niiGz);
  assert.deepEqual(vol.dims, [80, 80, 64]);

  const analysis = computeThirdMolarAnalysis({
    landmarks: phantom.groundTruth,
    toothFdi: "48",
    canalRadiusMm: 1.5,
    roodSignIds: ["darkening_of_root", "interruption_white_line"],
  });

  // Winter's Angulation: +45.0 deg -> Mesioangular
  assert.ok(Math.abs(analysis.winter.angleDeg - 45.0) < 0.1, `got ${analysis.winter.angleDeg}`);
  assert.equal(analysis.winter.classification, "Mesioangular");

  // Pell & Gregory Level B, Class II, Ganss ratio ~0.85 (between 0.5 and 0.9)
  assert.equal(analysis.pellGregory.level, "B");
  assert.equal(analysis.pellGregory.ramusClass, "II");
  assert.equal(analysis.pellGregory.code, "IIB");
  assert.ok(
    analysis.pellGregory.ganssRatio >= 0.5 && analysis.pellGregory.ganssRatio <= 0.9,
    `expected Ganss ratio in [0.5, 0.9], got ${analysis.pellGregory.ganssRatio}`,
  );
  assert.ok(Math.abs(analysis.pellGregory.ganssRatio - 7.2 / Math.hypot(6, 6)) < 1e-4);

  // 3D Root-to-Canal Clearance: centerline ~3.7 mm, wall clearance ~2.2 mm, lingual-inferior
  assert.ok(
    Math.abs(analysis.canal.centerlineDistanceMm - 3.7) < 0.05,
    `got centerline ${analysis.canal.centerlineDistanceMm}`,
  );
  assert.ok(
    Math.abs(analysis.canal.wallClearanceMm - 2.2) < 0.05,
    `got wallClearance ${analysis.canal.wallClearanceMm}`,
  );
  assert.equal(analysis.canal.canalPosition, "lingual-inferior");

  // Rood & Shehab checklist
  assert.equal(analysis.roodShehab.positiveCount, 2);
  assert.equal(analysis.roodShehab.totalCount, 7);
  assert.deepEqual(analysis.roodShehab.positiveIds, [
    "darkening_of_root",
    "interruption_white_line",
  ]);

  // Oblique sagittal, cross-sectional, and axial slices via extractObliqueSlice
  const oblique = extractThirdMolarObliqueSlices(vol, analysis.landmarks, analysis);
  assert.equal(oblique.sagittal.width, 160);
  assert.equal(oblique.sagittal.height, 128);
  assert.equal(oblique.crossSection.width, 128);
  assert.equal(oblique.crossSection.height, 128);
  assert.equal(oblique.axial.width, 144);
  assert.equal(oblique.axial.height, 144);
  assert.ok(oblique.sagittal.data.some((v) => v > 1500), "sagittal slice should sample enamel");
  assert.ok(oblique.crossSection.data.some((v) => v < -150), "cross-section should sample canal lumen");
  assert.ok(Number.isFinite(oblique.crossSection.projections.points.m3ApexMm.col));
  assert.ok(Number.isFinite(oblique.crossSection.projections.closestCanal.row));

  // Verify CSV and JSON serializers include all metrics and Rood & Shehab signs
  const csv = buildRiskCsv(analysis);
  assert.ok(csv.includes("winter_angulation"));
  assert.ok(csv.includes("ganss_ratio"));
  assert.ok(csv.includes("canal_wall_clearance"));
  assert.ok(csv.includes("rood_shehab,darkening_of_root,Darkening of root,present"));
  assert.ok(csv.includes("rood_shehab,narrowing_of_canal,Narrowing of canal,absent"));

  const out = buildOutputFiles(analysis, {
    inputName: SYNTHETIC_EXAMPLE_FILENAME,
    dims: vol.dims,
    spacing: vol.spacing,
    affineSource: vol.affineSource,
    windowWidth: 2200,
    windowCenter: 400,
    annotatedPngBytes: new Uint8Array([137, 80, 78, 71]),
  });
  assert.equal(out.files.annotated.file.name, "third-molar-risk.png");
  assert.equal(out.files.metrics.file.name, "third-molar-risk.csv");
  assert.equal(out.files.provenance.file.name, "third-molar-risk.json");
  assert.equal(out.record.results.winter.classification, "Mesioangular");
  assert.equal(out.record.results.roodShehab.positiveCount, 2);
});

test("Winter angulation classifies Vertical (0°), Horizontal (+90°), Distoangular (-30°), and Inverted (+150°)", () => {
  // Vertical: M3 axis purely superior (+z) -> 0 deg
  const vert = computeThirdMolarAnalysis({
    landmarks: makeBaseLandmarks({
      m3ApexMm: [0, -2, -2],
      m3CrownCenterMm: [0, -2, 8],
    }),
  });
  assert.ok(Math.abs(vert.winter.angleDeg - 0) < 1e-6);
  assert.equal(vert.winter.classification, "Vertical");

  // Horizontal: M3 axis purely mesial (+y) -> +90 deg
  const horiz = computeThirdMolarAnalysis({
    landmarks: makeBaseLandmarks({
      m3ApexMm: [0, -8, 4],
      m3CrownCenterMm: [0, 2, 4],
    }),
  });
  assert.ok(Math.abs(horiz.winter.angleDeg - 90) < 1e-6);
  assert.equal(horiz.winter.classification, "Horizontal");

  // Distoangular: tilted -30 deg away from M2 (toward ramus, -y)
  const rad30 = (30 * Math.PI) / 180;
  const disto = computeThirdMolarAnalysis({
    landmarks: makeBaseLandmarks({
      m3ApexMm: [0, 0, 0],
      m3CrownCenterMm: [0, -10 * Math.sin(rad30), 10 * Math.cos(rad30)],
    }),
  });
  assert.ok(Math.abs(disto.winter.angleDeg - -30) < 1e-4);
  assert.equal(disto.winter.classification, "Distoangular");

  // Inverted: +150 deg (pointing inferiorly toward mandible base)
  const rad150 = (150 * Math.PI) / 180;
  const inv = computeThirdMolarAnalysis({
    landmarks: makeBaseLandmarks({
      m3ApexMm: [0, 0, 5],
      m3CrownCenterMm: [0, 10 * Math.sin(rad150), 5 + 10 * Math.cos(rad150)],
    }),
  });
  assert.ok(Math.abs(inv.winter.angleDeg - 150) < 1e-4);
  assert.equal(inv.winter.classification, "Inverted/Other");
});

test("Pell & Gregory Level A / C and Class I / III (Ganss ratio thresholds)", () => {
  // Level A: highest M3 crown point at or above M2 occlusal plane (z = 11.0)
  // Class I: retromolar space = 12 mm, M3 crown width = 10 mm -> Ganss = 1.2 >= 1.0
  const levelAClassI = computeThirdMolarAnalysis({
    landmarks: makeBaseLandmarks({
      m2DistalMm: [0, 6.0, 7.0],
      ramusAnteriorMm: [0, -6.0, 7.0],
      m3CrownMesialMm: [0, 4.0, 11.5],
      m3CrownDistalMm: [0, -6.0, 11.5],
      m3CrownCenterMm: [0, -1.0, 11.2],
    }),
  });
  assert.equal(levelAClassI.pellGregory.level, "A");
  assert.equal(levelAClassI.pellGregory.ramusClass, "I");
  assert.ok(Math.abs(levelAClassI.pellGregory.ganssRatio - 1.2) < 1e-6);
  assert.match(levelAClassI.pellGregory.ganssPrognosis, /Favorable/);

  // Level C: highest M3 crown point below M2 CEJ (z = 5.0)
  // Class III: retromolar space = 3 mm, M3 crown width = 10 mm -> Ganss = 0.3 < 0.5
  const levelCClassIII = computeThirdMolarAnalysis({
    landmarks: makeBaseLandmarks({
      m2DistalMm: [0, 3.0, 7.0],
      ramusAnteriorMm: [0, 0.0, 7.0],
      m3CrownMesialMm: [0, 3.0, 3.5],
      m3CrownDistalMm: [0, -7.0, 3.5],
      m3CrownCenterMm: [0, -2.0, 3.0],
    }),
  });
  assert.equal(levelCClassIII.pellGregory.level, "C");
  assert.equal(levelCClassIII.pellGregory.ramusClass, "III");
  assert.ok(Math.abs(levelCClassIII.pellGregory.ganssRatio - 0.3) < 1e-6);
  assert.match(levelCClassIII.pellGregory.ganssPrognosis, /Unfavorable/);
});

test("Direct canal contact (0 mm wall clearance) and buccal/lingual orientation for FDI #48 vs #38", () => {
  // Direct contact: apex sits 1.2 mm from canal centerline with radius 1.5 mm -> wallClearance = 0
  const contact = computeThirdMolarAnalysis({
    landmarks: makeBaseLandmarks({
      m3ApexMm: [-1.4, -6.5, -4.325],
    }),
    canalRadiusMm: 1.5,
  });
  assert.equal(contact.canal.wallClearanceMm, 0);
  assert.equal(contact.canal.canalPosition, "interradicular/contact");
  assert.equal(contact.canal.tantanapornkulClass, "interradicular/contact");

  // Same coordinates on FDI #38 (mirrored mandible side) flips -x from lingual to buccal
  const leftSide = computeThirdMolarAnalysis({
    landmarks: makeBaseLandmarks(),
    toothFdi: "38",
    canalRadiusMm: 1.5,
  });
  assert.equal(leftSide.canal.canalPosition, "buccal-inferior");
  assert.ok(leftSide.canal.buccalOffsetMm > 1.0);
});

test("Rejects missing or incomplete landmarks on non-example volumes (never fabricates landmarks)", () => {
  assert.throws(() => validateLandmarks(null), /Missing 3D landmarks/);
  assert.throws(() => validateLandmarks(createEmptyLandmarks()), /Incomplete 3D landmarks/);

  const missingApex = makeBaseLandmarks({ m3ApexMm: null });
  assert.throws(
    () => computeThirdMolarAnalysis({ landmarks: missingApex }),
    /M3-Apex/,
  );

  const singleCanalPoint = makeBaseLandmarks({ canalPointsMm: [[0, 0, -5]] });
  assert.throws(
    () => computeThirdMolarAnalysis({ landmarks: singleCanalPoint }),
    /Canal \(≥ 2 pts\)/,
  );
});
