import test from "node:test";
import assert from "node:assert/strict";
import { buildEulerRotation3, generateDentalArchPairPhantom, sha256Hex } from "@neurodesk/dental-core";
import {
  buildArchAnalysisCsv,
  computeArchAnalysis,
  computeArchMorphometry,
  computeBoltonAnalysis,
  computeLittlesIrregularityIndex,
} from "../src/core/archAnalysis.js";
import { DEFAULT_TOOTH_WIDTHS_MM, PHANTOM_GUARDS } from "../src/config.js";

function rotatePt(R, p) {
  return [
    R[0] * p[0] + R[1] * p[1] + R[2] * p[2],
    R[3] * p[0] + R[4] * p[1] + R[5] * p[2],
    R[6] * p[0] + R[7] * p[1] + R[8] * p[2],
  ];
}

test("Bolton (1958) computes exact anterior and overall ratios and excess in mm", () => {
  const b = computeBoltonAnalysis(DEFAULT_TOOTH_WIDTHS_MM);
  assert.ok(Math.abs(b.anteriorRatioPct - 77.23) < 0.05);
  assert.ok(Math.abs(b.overallRatioPct - 91.3) < 0.05);
  assert.ok(b.anteriorExcessMm < 0.1);

  const excess = computeBoltonAnalysis({
    ...DEFAULT_TOOTH_WIDTHS_MM,
    31: DEFAULT_TOOTH_WIDTHS_MM["31"] + 1.5,
    41: DEFAULT_TOOTH_WIDTHS_MM["41"] + 1.5,
  });
  assert.equal(excess.anteriorExcessArch, "mandibular");
  assert.ok(Math.abs(excess.anteriorExcessMm - 3.01) < 0.1);
});

test("Little's Irregularity Index projects displacements onto occlusal plane (excludes vertical step)", () => {
  const lm = {
    43: { mesial: [0, 0, 0] },
    42: { distal: [0, 1, 5], mesial: [5, 0, 0] },
    41: { distal: [5, 1, 5], mesial: [10, 0, 0] },
    31: { mesial: [10, 1, 5], distal: [15, 0, 0] },
    32: { mesial: [15, 1, 5], distal: [20, 0, 0] },
    33: { mesial: [20, 1, 5] },
  };
  const little = computeLittlesIrregularityIndex(lm, [0, 0, 1]);
  assert.equal(little.indexMm, 5.0);
  assert.match(little.category, /Moderate/);
});

test("Curve of Spee is strictly invariant under arbitrary 3D rigid rotation (90 deg pitch/roll)", () => {
  const phantom = generateDentalArchPairPhantom();
  const baseMorph = computeArchMorphometry(phantom.landmarks.lower, DEFAULT_TOOTH_WIDTHS_MM, "lower");
  assert.ok(baseMorph.speeMeanMm > 0.8 && baseMorph.speeMeanMm < 2.5);
  assert.equal(baseMorph.speeMeanMm, phantom.groundTruth.speeDepthMm);

  // Rotate all lower landmarks by 90 degrees about X and 35 degrees about Y
  const R = buildEulerRotation3(25, 90, 35);
  const rotatedLandmarks = {};
  for (const [fdi, entry] of Object.entries(phantom.landmarks.lower)) {
    rotatedLandmarks[fdi] = {
      ...entry,
      cusp: rotatePt(R, entry.cusp),
      mesial: rotatePt(R, entry.mesial),
      distal: rotatePt(R, entry.distal),
    };
  }
  const rotMorph = computeArchMorphometry(rotatedLandmarks, DEFAULT_TOOTH_WIDTHS_MM, "lower");
  assert.ok(
    Math.abs(rotMorph.speeMeanMm - baseMorph.speeMeanMm) < 1e-6,
    `Curve of Spee changed under 3D rigid rotation: ${baseMorph.speeMeanMm} vs ${rotMorph.speeMeanMm}`,
  );
});

test("Unplaced arbitrary user scans report null ('not measured') instead of fabricated numbers", () => {
  const phantom = generateDentalArchPairPhantom();
  const unplaced = computeArchAnalysis({
    upperMesh: phantom.upperMesh,
    lowerMesh: phantom.lowerMesh,
    upperLandmarks: {},
    lowerLandmarks: {},
    toothWidths: {},
    isVerifiedPhantom: false,
  });
  assert.equal(unplaced.bolton.anteriorRatioPct, null);
  assert.equal(unplaced.bolton.overallRatioPct, null);
  assert.equal(unplaced.little.indexMm, null);
  assert.equal(unplaced.lower.intercanineWidthMm, null);
  assert.equal(unplaced.lower.intermolarWidthMm, null);
  assert.equal(unplaced.lower.archLengthDiscrepancyMm, null);
  assert.equal(unplaced.lower.speeMeanMm, null);
  assert.ok(unplaced.warnings.length >= 1);
});

test("Verified dental arch phantom matches exact SHA-256 and ground truth and exports CSV", async () => {
  const phantom = generateDentalArchPairPhantom();
  assert.equal(await sha256Hex(phantom.upperStlBytes), PHANTOM_GUARDS.upper.sha256);
  assert.equal(await sha256Hex(phantom.lowerStlBytes), PHANTOM_GUARDS.lower.sha256);
  const res = computeArchAnalysis({
    upperMesh: phantom.upperMesh,
    lowerMesh: phantom.lowerMesh,
    upperLandmarks: phantom.landmarks.upper,
    lowerLandmarks: phantom.landmarks.lower,
    toothWidths: DEFAULT_TOOTH_WIDTHS_MM,
    isVerifiedPhantom: true,
  });
  assert.equal(res.lower.speeMeanMm, phantom.groundTruth.speeDepthMm);
  assert.equal(res.little.indexMm, phantom.groundTruth.littlesIndexMm);
  assert.ok(Math.abs(res.lower.archLengthDiscrepancyMm) < 5, `realistic lower ALD expected, got ${res.lower.archLengthDiscrepancyMm}`);

  const csv = buildArchAnalysisCsv(res);
  assert.match(csv, /bolton_anterior_ratio/);
  assert.match(csv, /littles_irregularity/);
  assert.match(csv, /curve_of_spee_mean/);
});
