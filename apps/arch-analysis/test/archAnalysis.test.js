import test from "node:test";
import assert from "node:assert/strict";
import { generateDentalArchPairPhantom, sha256Hex } from "@neurodesk/dental-core";
import {
  buildArchAnalysisCsv,
  computeArchAnalysis,
  computeBoltonAnalysis,
  computeLittlesIrregularityIndex,
} from "../src/core/archAnalysis.js";
import { DEFAULT_TOOTH_WIDTHS_MM, PHANTOM_GUARDS } from "../src/config.js";

test("Bolton (1958) computes exact anterior and overall ratios and excess in mm", () => {
  const b = computeBoltonAnalysis(DEFAULT_TOOTH_WIDTHS_MM);
  assert.ok(Math.abs(b.anteriorRatioPct - 77.23) < 0.05);
  assert.ok(Math.abs(b.overallRatioPct - 91.3) < 0.05);
  assert.ok(b.anteriorExcessMm < 0.1);

  // Add 3.0 mm mandibular anterior excess
  const excess = computeBoltonAnalysis({
    ...DEFAULT_TOOTH_WIDTHS_MM,
    31: DEFAULT_TOOTH_WIDTHS_MM["31"] + 1.5,
    41: DEFAULT_TOOTH_WIDTHS_MM["41"] + 1.5,
  });
  assert.equal(excess.anteriorExcessArch, "mandibular");
  assert.ok(Math.abs(excess.anteriorExcessMm - 3.01) < 0.1);
});

test("Little's Irregularity Index projects displacements onto occlusal plane (excludes vertical step)", () => {
  // Exact 1.0 mm horizontal step on each of the 5 anterior contacts + 5.0 mm vertical extrusion that must be ignored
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

test("Pinned synthetic dental arch phantom matches exact SHA-256 and yields full CSV/JSON report", async () => {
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
  assert.ok(res.upper.intermolarWidthMm > 35 && res.upper.intermolarWidthMm < 65);
  assert.ok(res.lower.speeMeanMm > 0.5 && res.lower.speeMeanMm < 3.5);
  assert.ok(res.little.indexMm >= 0);

  const csv = buildArchAnalysisCsv(res);
  assert.match(csv, /bolton_anterior_ratio/);
  assert.match(csv, /littles_irregularity/);
  assert.match(csv, /curve_of_spee_mean/);
});
