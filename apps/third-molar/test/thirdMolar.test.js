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
  mergeParameters,
  resolveLandmarksForToothFdi,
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
  assert.ok(csv.includes("rood_shehab,darkening_of_root,Darkening of root,Present"));
  assert.ok(csv.includes("rood_shehab,narrowing_of_canal,Narrowing of canal,Not marked"));
  assert.ok(!csv.toLowerCase().includes(",absent,"));
  assert.equal(analysis.roodShehab.signs.find((s) => s.id === "narrowing_of_canal")?.status, "Not marked");
  assert.deepEqual(analysis.warnings, []);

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

test("Pell & Gregory Level A / C and anatomical Class I / II / III with Ganss (1993) threshold", () => {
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
  assert.match(levelAClassI.pellGregory.ganssPrognosis, /Favorable eruption space/);

  // Level C + Class II (partial ramus overlap: 0 < ratio < 1.0, even when ratio = 0.3)
  const levelCClassII = computeThirdMolarAnalysis({
    landmarks: makeBaseLandmarks({
      m2DistalMm: [0, 3.0, 7.0],
      ramusAnteriorMm: [0, 0.0, 7.0],
      m3CrownMesialMm: [0, 3.0, 3.5],
      m3CrownDistalMm: [0, -7.0, 3.5],
      m3CrownCenterMm: [0, -2.0, 3.0],
    }),
  });
  assert.equal(levelCClassII.pellGregory.level, "C");
  assert.equal(levelCClassII.pellGregory.ramusClass, "II");
  assert.ok(Math.abs(levelCClassII.pellGregory.ganssRatio - 0.3) < 1e-6);
  assert.match(levelCClassII.pellGregory.ganssPrognosis, /Reduced eruption space/);
  assert.ok(!/borderline/i.test(levelCClassII.pellGregory.ganssPrognosis));

  // Class III (a): zero / negative retromolar space (ramusAnteriorMm at or anterior to m2DistalMm)
  const classIIIZeroSpace = computeThirdMolarAnalysis({
    landmarks: makeBaseLandmarks({
      m2DistalMm: [0, 3.0, 7.0],
      ramusAnteriorMm: [0, 3.0, 7.0],
      m3CrownMesialMm: [0, 2.5, 3.5],
      m3CrownDistalMm: [0, -7.5, 3.5],
      m3CrownCenterMm: [0, -2.5, 3.0],
    }),
  });
  assert.equal(classIIIZeroSpace.pellGregory.ramusClass, "III");
  assert.ok(classIIIZeroSpace.pellGregory.ganssRatio <= 0);
  assert.match(classIIIZeroSpace.pellGregory.ganssPrognosis, /Reduced eruption space/);

  // Class III (b): M3 crown lies entirely posterior to (within) the anterior ramus border
  const classIIIWithinRamus = computeThirdMolarAnalysis({
    landmarks: makeBaseLandmarks({
      m2DistalMm: [0, 5.2, 7.0],
      ramusAnteriorMm: [0, 2.0, 7.0],
      m3CrownMesialMm: [0, 1.5, 3.5],
      m3CrownDistalMm: [0, -6.5, 3.5],
      m3CrownCenterMm: [0, -2.5, 3.0],
    }),
  });
  assert.equal(classIIIWithinRamus.pellGregory.ramusClass, "III");
});

test("Shifting ramusAnteriorMm 4 mm superiorly and 2.5 mm buccally leaves retromolarSpaceMm, Ganss ratio, and Pell & Gregory Class unchanged", () => {
  const baseline = computeThirdMolarAnalysis({
    landmarks: makeBaseLandmarks(),
    toothFdi: "48",
  });
  const shiftedRamus = makeBaseLandmarks({
    ramusAnteriorMm: [
      SYNTHETIC_EXAMPLE_LANDMARKS.ramusAnteriorMm[0] + 2.5,
      SYNTHETIC_EXAMPLE_LANDMARKS.ramusAnteriorMm[1],
      SYNTHETIC_EXAMPLE_LANDMARKS.ramusAnteriorMm[2] + 4.0,
    ],
  });
  const shifted = computeThirdMolarAnalysis({
    landmarks: shiftedRamus,
    toothFdi: "48",
  });

  assert.ok(
    Math.abs(shifted.pellGregory.retromolarSpaceMm - baseline.pellGregory.retromolarSpaceMm) < 1e-9,
    `expected ${baseline.pellGregory.retromolarSpaceMm}, got ${shifted.pellGregory.retromolarSpaceMm}`,
  );
  assert.ok(
    Math.abs(shifted.pellGregory.ganssRatio - baseline.pellGregory.ganssRatio) < 1e-9,
    `expected ${baseline.pellGregory.ganssRatio}, got ${shifted.pellGregory.ganssRatio}`,
  );
  assert.equal(shifted.pellGregory.ramusClass, baseline.pellGregory.ramusClass);
});

test("Canal 3.6 mm above M3 root apex classifies as superior (never inferior) and handles level/buccal-superior", () => {
  // Canal directly 3.6 mm superior to M3 apex (x = 0, z = -2.1 + 3.6 = +1.5)
  const superiorCanal = computeThirdMolarAnalysis({
    landmarks: makeBaseLandmarks({
      m3ApexMm: [0.0, -6.5, -2.1],
      canalPointsMm: [
        [0.0, -14.0, 1.5],
        [0.0, -6.5, 1.5],
        [0.0, 2.0, 1.5],
      ],
    }),
    toothFdi: "48",
    canalRadiusMm: 1.5,
  });
  assert.ok(Math.abs(superiorCanal.canal.superiorOffsetMm - 3.6) < 1e-6);
  assert.equal(superiorCanal.canal.canalPosition, "superior");
  assert.equal(superiorCanal.canal.tantanapornkulClass, "superior");
  assert.notEqual(superiorCanal.canal.canalPosition, "inferior");

  // Canal 3.6 mm superior and 1.5 mm buccal -> buccal-superior
  const buccalSuperior = computeThirdMolarAnalysis({
    landmarks: makeBaseLandmarks({
      m3ApexMm: [0.0, -6.5, -2.1],
      canalPointsMm: [
        [1.5, -14.0, 1.5],
        [1.5, -6.5, 1.5],
        [1.5, 2.0, 1.5],
      ],
    }),
    toothFdi: "48",
    canalRadiusMm: 1.5,
  });
  assert.equal(buccalSuperior.canal.canalPosition, "buccal-superior");
  assert.equal(buccalSuperior.canal.tantanapornkulClass, "buccal");

  // Canal level with apex (same z = -2.1), 2.5 mm lingual -> lingual-level
  const lingualLevel = computeThirdMolarAnalysis({
    landmarks: makeBaseLandmarks({
      m3ApexMm: [0.0, -6.5, -2.1],
      canalPointsMm: [
        [-2.5, -14.0, -2.1],
        [-2.5, -6.5, -2.1],
        [-2.5, 2.0, -2.1],
      ],
    }),
    toothFdi: "48",
    canalRadiusMm: 1.5,
  });
  assert.equal(lingualLevel.canal.canalPosition, "lingual-level");
  assert.equal(lingualLevel.canal.tantanapornkulClass, "lingual");
});

test("wallClearanceMm <= 0.2 reports contact / intimate proximity (not interradicular or cortical loss) and mirrors FDI #48 vs #38", () => {
  // Direct contact: apex sits 1.2 mm from canal centerline with radius 1.5 mm -> wallClearance = 0
  const contact = computeThirdMolarAnalysis({
    landmarks: makeBaseLandmarks({
      m3ApexMm: [-1.4, -6.5, -4.325],
    }),
    canalRadiusMm: 1.5,
  });
  assert.equal(contact.canal.wallClearanceMm, 0);
  assert.equal(contact.canal.canalPosition, "contact / intimate proximity");
  assert.equal(contact.canal.tantanapornkulClass, "contact / intimate proximity");
  assert.match(contact.canal.proximityTier, /Contact \/ intimate proximity/i);
  assert.ok(!/interradicular/i.test(contact.canal.canalPosition));
  assert.ok(!/interradicular/i.test(contact.canal.tantanapornkulClass));
  assert.ok(!/cortical loss/i.test(contact.canal.proximityTier));

  // Same coordinates on FDI #38 (mirrored mandible side) flips -x from lingual to buccal
  const leftSide = computeThirdMolarAnalysis({
    landmarks: makeBaseLandmarks(),
    toothFdi: "38",
    canalRadiusMm: 1.5,
  });
  assert.equal(leftSide.canal.canalPosition, "buccal-inferior");
  assert.ok(leftSide.canal.buccalOffsetMm > 1.0);
});

test("Switching toothFdi from 48 to 38 clears #48 preset landmarks", () => {
  const switched = resolveLandmarksForToothFdi({
    landmarks: SYNTHETIC_EXAMPLE_LANDMARKS,
    toothFdi: "38",
    fromPinnedPreset: true,
  });
  assert.equal(switched.clearedPinnedPreset, true);
  assert.equal(switched.fromPinnedPreset, false);
  assert.equal(switched.landmarks.m3ApexMm, null);
  assert.equal(switched.landmarks.m2OcclusalMm, null);
  assert.deepEqual(switched.landmarks.canalPointsMm, []);
  assert.throws(
    () => computeThirdMolarAnalysis({ landmarks: switched.landmarks, toothFdi: "38" }),
    /Incomplete 3D landmarks/,
  );

  // Even partial WebMCP landmark overrides on #38 never inherit remaining #48 preset landmarks
  const switchedPartial = resolveLandmarksForToothFdi({
    landmarks: SYNTHETIC_EXAMPLE_LANDMARKS,
    toothFdi: "38",
    fromPinnedPreset: true,
    landmarkOverrides: { m3ApexMm: [-20, -6.5, -2.1] },
  });
  assert.equal(switchedPartial.clearedPinnedPreset, true);
  assert.deepEqual(switchedPartial.landmarks.m3ApexMm, [-20, -6.5, -2.1]);
  assert.equal(switchedPartial.landmarks.m2OcclusalMm, null);
  assert.deepEqual(switchedPartial.landmarks.canalPointsMm, []);

  // Staying on #48 keeps preset landmarks; non-preset user landmarks are preserved across FDI changes
  const stay48 = resolveLandmarksForToothFdi({
    landmarks: SYNTHETIC_EXAMPLE_LANDMARKS,
    toothFdi: "48",
    fromPinnedPreset: true,
  });
  assert.equal(stay48.clearedPinnedPreset, false);
  assert.deepEqual(stay48.landmarks.m3ApexMm, [...SYNTHETIC_EXAMPLE_LANDMARKS.m3ApexMm]);

  const userLandmarks = resolveLandmarksForToothFdi({
    landmarks: SYNTHETIC_EXAMPLE_LANDMARKS,
    toothFdi: "38",
    fromPinnedPreset: false,
  });
  assert.equal(userLandmarks.clearedPinnedPreset, false);
  assert.deepEqual(userLandmarks.landmarks.m3ApexMm, [...SYNTHETIC_EXAMPLE_LANDMARKS.m3ApexMm]);
});

test("Unticked Rood & Shehab signs serialize as 'Not marked' in analysis and CSV", () => {
  const analysis = computeThirdMolarAnalysis({
    landmarks: makeBaseLandmarks(),
    toothFdi: "48",
    roodSignIds: ["darkening_of_root"],
  });
  const marked = analysis.roodShehab.signs.find((s) => s.id === "darkening_of_root");
  const unticked = analysis.roodShehab.signs.filter((s) => s.id !== "darkening_of_root");
  assert.equal(marked.status, "Present");
  assert.equal(unticked.length, 6);
  for (const s of unticked) {
    assert.equal(s.present, false);
    assert.equal(s.status, "Not marked");
  }
  const csv = buildRiskCsv(analysis);
  assert.ok(csv.includes("rood_shehab,darkening_of_root,Darkening of root,Present"));
  assert.ok(csv.includes("rood_shehab,deflection_of_root,Deflection of root,Not marked"));
  assert.ok(csv.includes("rood_shehab,narrowing_of_canal,Narrowing of canal,Not marked"));
  assert.ok(!/\babsent\b/i.test(csv));
});

test("Tooth-side X-coordinate consistency warns when landmarks sit on opposite side of patient midline", () => {
  const shiftX = (dx) => {
    const base = makeBaseLandmarks();
    const out = { canalPointsMm: base.canalPointsMm.map(([x, y, z]) => [x + dx, y, z]) };
    for (const [k, v] of Object.entries(base)) {
      if (k !== "canalPointsMm") out[k] = [v[0] + dx, v[1], v[2]];
    }
    return out;
  };

  // Left-side landmarks (x = -20) with FDI #48 (right) -> warning
  const wrong48 = computeThirdMolarAnalysis({ landmarks: shiftX(-20), toothFdi: "48" });
  assert.equal(wrong48.warnings.length, 1);
  assert.match(wrong48.warnings[0], /inverted/i);

  // Right-side landmarks (x = +20) with FDI #38 (left) -> warning
  const wrong38 = computeThirdMolarAnalysis({ landmarks: shiftX(+20), toothFdi: "38" });
  assert.equal(wrong38.warnings.length, 1);
  assert.match(wrong38.warnings[0], /inverted/i);

  // Matching sides -> no warning
  const right48 = computeThirdMolarAnalysis({ landmarks: shiftX(+20), toothFdi: "48" });
  assert.deepEqual(right48.warnings, []);
  const left38 = computeThirdMolarAnalysis({ landmarks: shiftX(-20), toothFdi: "38" });
  assert.deepEqual(left38.warnings, []);
});

test("mergeParameters preserves loaded UI values when optional WebMCP fields are omitted or empty", () => {
  const ui = {
    toothFdi: "38",
    canalRadiusMm: "2.2",
    roodSignIds: ["darkening_of_root"],
  };
  const merged = mergeParameters(ui, {
    toothFdi: undefined,
    canalRadiusMm: "",
    roodSignsJson: "",
    landmarksJson: JSON.stringify({ m3ApexMm: [-20, -6.5, -2.1] }),
  });
  assert.equal(merged.toothFdi, "38");
  assert.equal(merged.canalRadiusMm, "2.2");
  assert.deepEqual(merged.roodSignIds, ["darkening_of_root"]);
  assert.equal(merged.roodSignsJson, undefined);
  assert.ok(merged.landmarksJson);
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
