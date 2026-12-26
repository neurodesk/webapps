// Comprehensive DOM-independent unit tests for Dental Age scientific models:
// Demirjian (1973), Willems (2001), Cameriere (2006), Mincer (1993),
// pediatric OPG phantom truth, chronological residuals, and output serializers.
import { test } from "node:test";
import assert from "node:assert/strict";
import { generatePediatricOpgPhantom, sha256Hex } from "@neurodesk/dental-core";
import {
  CLINICAL_STS2D_OPG_SPEC,
  PHANTOM_SPEC,
  TOOTH_FDIS,
  clinicalSts2dTeeth,
  isVerifiedClinicalSts2dOpg,
  isVerifiedPediatricPhantom,
  makeToothRecord,
  recordTeethJsonReviews,
  summarizeDentalAgeReview,
} from "../src/config.js";
import {
  DEMIRJIAN_CRITERIA,
  MINCER_APPROXIMATION_LABEL,
  MINCER_STAGE_H_CAVEAT,
  MINCER_TABLE_2,
  WILLEMS_TABLES,
  estimateDentalAge,
  evaluateCameriere,
  evaluateMincer,
  evaluateWillems,
  normalCdf,
} from "../src/core/dentalAge.js";
import { OUTPUT_FILENAMES, buildDentalAgeReportPayload, buildTeethCsv } from "../src/outputs.js";

function allStageTeeth(stage, { lengthPx = 80, openApexPx = 0, closed = true } = {}) {
  return Object.fromEntries(
    TOOTH_FDIS.map((fdi) => [
      fdi,
      makeToothRecord(fdi, { stage, lengthPx, openApexPx, closed }),
    ]),
  );
}

test("Demirjian (1973) defines all eight stages A–H", () => {
  assert.deepEqual(Object.keys(DEMIRJIAN_CRITERIA), ["A", "B", "C", "D", "E", "F", "G", "H"]);
  for (const desc of Object.values(DEMIRJIAN_CRITERIA)) {
    assert.ok(typeof desc === "string" && desc.length > 20);
  }
});

test("Willems (2001) Stage H sums equal exact maturity ceilings: 16.03 y (male) and 15.79 y (female)", () => {
  const maleH = evaluateWillems({ sex: "male", teeth: allStageTeeth("H") });
  assert.equal(maleH.ageYears, 16.03);
  assert.equal(maleH.atMaturityCeiling, true);
  assert.equal(maleH.maturityCeilingYears, 16.03);
  assert.equal(maleH.outOfTableCount, 0);
  assert.ok(maleH.warnings.some((w) => w.includes("16.03") && w.includes("ceiling")));

  const femaleH = evaluateWillems({ sex: "female", teeth: allStageTeeth("H") });
  assert.equal(femaleH.ageYears, 15.79);
  assert.equal(femaleH.atMaturityCeiling, true);
  assert.equal(femaleH.maturityCeilingYears, 15.79);
  assert.equal(femaleH.outOfTableCount, 0);
  assert.ok(femaleH.warnings.some((w) => w.includes("15.79") && w.includes("ceiling")));
});

test("Willems (2001) handles early out-of-table stages as 0.0 with explicit warning (never NaN)", () => {
  // For male, 31/32 start at C, 33/36 start at D. Stage A on all 7 teeth tests out-of-table handling.
  const maleA = evaluateWillems({ sex: "male", teeth: allStageTeeth("A") });
  assert.equal(Number.isFinite(maleA.ageYears), true);
  assert.equal(maleA.ageYears, 0.41); // 0 + 0 + 0 + 0.15 + 0.08 + 0 + 0.18
  assert.equal(maleA.outOfTableCount, 4);
  assert.equal(maleA.warnings.length, 4);
  assert.ok(maleA.warnings.some((w) => w.includes("Tooth 31") && w.includes("0.00 y")));

  // For female, 32 starts at D (C is out of table), and 34/35 have negative published scores at A.
  const femaleEarly = evaluateWillems({
    sex: "female",
    teeth: {
      "31": makeToothRecord("31", { stage: "B" }), // out-of-table -> 0
      "32": makeToothRecord("32", { stage: "C" }), // out-of-table -> 0
      "33": makeToothRecord("33", { stage: "C" }), // 0.60
      "34": makeToothRecord("34", { stage: "A" }), // -0.95
      "35": makeToothRecord("35", { stage: "A" }), // -0.19
      "36": makeToothRecord("36", { stage: "D" }), // 0.62
      "37": makeToothRecord("37", { stage: "A" }), // 0.14
    },
  });
  assert.equal(Number.isFinite(femaleEarly.ageYears), true);
  assert.equal(femaleEarly.ageYears, 0.22); // 0 + 0 + 0.60 - 0.95 - 0.19 + 0.62 + 0.14
  assert.equal(femaleEarly.outOfTableCount, 2);
  assert.ok(femaleEarly.warnings.some((w) => w.includes("Tooth 31")));
  assert.ok(femaleEarly.warnings.some((w) => w.includes("Tooth 32")));
});

test("Willems (2001) published table entries match exact verified values", () => {
  assert.equal(WILLEMS_TABLES.male["31"].D, 1.49);
  assert.equal(WILLEMS_TABLES.male["33"].D, 0.04);
  assert.equal(WILLEMS_TABLES.male["35"].G, 0.40);
  assert.equal(WILLEMS_TABLES.male["37"].H, 4.17);
  assert.equal(WILLEMS_TABLES.female["31"].G, 3.19);
  assert.equal(WILLEMS_TABLES.female["31"].H, 3.14);
  assert.equal(WILLEMS_TABLES.female["34"].A, -0.95);
  assert.equal(WILLEMS_TABLES.female["35"].A, -0.19);
  assert.equal(WILLEMS_TABLES.female["37"].H, 4.04);
});

test("Cameriere (2006) exact algebraic formula, saturation ceiling, and 2.5x scale invariance", () => {
  const baseTeeth = {
    "31": makeToothRecord("31", { stage: "H", lengthPx: 84, openApexPx: 0, closed: true }),
    "32": makeToothRecord("32", { stage: "H", lengthPx: 88, openApexPx: 0, closed: true }),
    "33": makeToothRecord("33", { stage: "F", lengthPx: 86, openApexPx: 9, closed: false }),
    "34": makeToothRecord("34", { stage: "E", lengthPx: 78, openApexPx: 14, closed: false }),
    "35": makeToothRecord("35", { stage: "E", lengthPx: 72, openApexPx: 18, closed: false }),
    "36": makeToothRecord("36", { stage: "H", lengthPx: 82, openApexPx: 0, closed: true }),
    "37": makeToothRecord("37", { stage: "D", lengthPx: 64, openApexPx: 22, closed: false }),
  };

  const sExpected = 9 / 86 + 14 / 78 + 18 / 72 + 22 / 64;
  const x5Expected = 18 / 72;
  const n0Expected = 3;
  const expectedMale =
    8.971 + 0.375 * 1 + 1.631 * x5Expected + 0.674 * n0Expected - 1.034 * sExpected - 0.176 * sExpected * n0Expected;
  const expectedFemale =
    8.971 + 0.375 * 0 + 1.631 * x5Expected + 0.674 * n0Expected - 1.034 * sExpected - 0.176 * sExpected * n0Expected;

  const maleRes = evaluateCameriere({ sex: "male", teeth: baseTeeth });
  const femaleRes = evaluateCameriere({ sex: "female", teeth: baseTeeth });

  assert.equal(maleRes.variables.g, 1);
  assert.equal(maleRes.variables.N0, 3);
  assert.ok(Math.abs(maleRes.variables.s - sExpected) < 1e-6);
  assert.ok(Math.abs(maleRes.variables.x5 - x5Expected) < 1e-6);
  assert.ok(Math.abs(maleRes.ageYears - expectedMale) < 1e-4);
  assert.ok(Math.abs(femaleRes.ageYears - expectedFemale) < 1e-4);
  assert.ok(Math.abs(maleRes.ageYears - femaleRes.ageYears - 0.375) < 1e-4);

  // Strict scale invariance: multiplying every L_i and A_i by 2.5x gives IDENTICAL age & ratios
  const scaledTeeth = Object.fromEntries(
    TOOTH_FDIS.map((fdi) => {
      const t = baseTeeth[fdi];
      return [
        fdi,
        makeToothRecord(fdi, {
          stage: t.stage,
          lengthPx: t.lengthPx * 2.5,
          openApexPx: t.openApexPx * 2.5,
          closed: t.closed,
        }),
      ];
    }),
  );
  const scaledMale = evaluateCameriere({ sex: "male", teeth: scaledTeeth });
  assert.equal(scaledMale.ageYears, maleRes.ageYears);
  assert.equal(scaledMale.variables.s, maleRes.variables.s);
  assert.equal(scaledMale.variables.x5, maleRes.variables.x5);
  assert.equal(scaledMale.variables.N0, maleRes.variables.N0);

  // N0 === 7 saturation check
  const allClosedMale = evaluateCameriere({ sex: "male", teeth: allStageTeeth("H") });
  const allClosedFemale = evaluateCameriere({ sex: "female", teeth: allStageTeeth("H") });
  assert.equal(allClosedMale.variables.N0, 7);
  assert.equal(allClosedMale.atMaturityCeiling, true);
  assert.ok(Math.abs(allClosedMale.ageYears - (8.971 + 0.375 + 0.674 * 7)) < 1e-4); // 14.064
  assert.ok(Math.abs(allClosedFemale.ageYears - (8.971 + 0.674 * 7)) < 1e-4); // 13.689
  assert.ok(allClosedMale.warnings.some((w) => w.includes("N0 = 7") && w.includes("Mincer")));
});

test("Mincer (1993) Table 2 lookup, Gaussian P(age >= 18), null SD handling, and Stage H caveat", () => {
  // Normal CDF sanity checks
  assert.ok(Math.abs(normalCdf(0) - 0.5) < 1e-6);
  assert.ok(Math.abs(normalCdf(1.959964) - 0.975) < 1e-5);

  // None -> not evaluated
  const noneRes = evaluateMincer({ sex: "male", stage: "none", jaw: "mandible" });
  assert.equal(noneRes.evaluated, false);
  assert.equal(noneRes.probAtLeast18, null);

  // Male mandible Stage G: mean 18.3, sd 1.93 -> P(age >= 18) > 0.5
  const maleMandG = evaluateMincer({ sex: "male", stage: "G", jaw: "mandible" });
  assert.equal(maleMandG.evaluated, true);
  assert.equal(maleMandG.meanYears, 18.3);
  assert.equal(maleMandG.sdYears, 1.93);
  assert.equal(maleMandG.approximationLabel, MINCER_APPROXIMATION_LABEL);
  const expectedProb = 1 - normalCdf((18 - 18.3) / 1.93);
  assert.ok(Math.abs(maleMandG.probAtLeast18 - expectedProb) < 1e-4);
  assert.ok(maleMandG.probAtLeast18 > 0.55 && maleMandG.probAtLeast18 < 0.57);
  assert.equal(maleMandG.isTerminalStageH, false);

  // Male maxilla Stage D: mean 16.0, sd 1.97 -> finite P(age >= 18) ≈ 15.5%
  const maleMaxD = evaluateMincer({ sex: "male", stage: "D", jaw: "maxilla" });
  assert.equal(maleMaxD.meanYears, 16.0);
  assert.equal(maleMaxD.sdYears, 1.97);
  const expectedMaleMaxD = 1 - normalCdf((18 - 16.0) / 1.97);
  assert.ok(Math.abs(maleMaxD.probAtLeast18 - expectedMaleMaxD) < 1e-4);
  assert.ok(maleMaxD.probAtLeast18 > 0.15 && maleMaxD.probAtLeast18 < 0.16);

  // Male maxilla Stage E: mean 16.6, sd 2.38 -> finite P(age >= 18) ≈ 27.8%
  const maleMaxE = evaluateMincer({ sex: "male", stage: "E", jaw: "maxilla" });
  assert.equal(maleMaxE.meanYears, 16.6);
  assert.equal(maleMaxE.sdYears, 2.38);
  const expectedMaleMaxE = 1 - normalCdf((18 - 16.6) / 2.38);
  assert.ok(Math.abs(maleMaxE.probAtLeast18 - expectedMaleMaxE) < 1e-4);
  assert.ok(maleMaxE.probAtLeast18 > 0.27 && maleMaxE.probAtLeast18 < 0.29);

  // Female mandible Stage H: mean 20.9, sd 2.01 AND open-ended terminal stage H caveat
  const femaleMandH = evaluateMincer({ sex: "female", stage: "H", jaw: "mandible" });
  assert.equal(femaleMandH.meanYears, 20.9);
  assert.equal(femaleMandH.sdYears, 2.01);
  const expectedFemaleMandH = 1 - normalCdf((18 - 20.9) / 2.01);
  assert.ok(Math.abs(femaleMandH.probAtLeast18 - expectedFemaleMandH) < 1e-4);
  assert.ok(femaleMandH.probAtLeast18 > 0.92 && femaleMandH.probAtLeast18 < 0.93);
  assert.equal(femaleMandH.isTerminalStageH, true);
  assert.equal(femaleMandH.terminalStageCaveat, MINCER_STAGE_H_CAVEAT);
  assert.ok(femaleMandH.warnings.includes(MINCER_STAGE_H_CAVEAT));

  // Male mandible Stage H: has SD (1.97) AND terminal Stage H caveat
  const maleMandH = evaluateMincer({ sex: "male", stage: "H", jaw: "mandible" });
  assert.equal(maleMandH.meanYears, 20.5);
  assert.equal(maleMandH.sdYears, 1.97);
  assert.ok(maleMandH.probAtLeast18 > 0.89);
  assert.equal(maleMandH.isTerminalStageH, true);
  assert.ok(maleMandH.warnings.includes(MINCER_STAGE_H_CAVEAT));

  // Verify exact counts and finite positive means/SDs across all 20 cells of Table 2
  for (const sex of ["male", "female"]) {
    for (const jaw of ["maxilla", "mandible"]) {
      assert.deepEqual(Object.keys(MINCER_TABLE_2[sex][jaw]), ["D", "E", "F", "G", "H"]);
      for (const stage of ["D", "E", "F", "G", "H"]) {
        const entry = MINCER_TABLE_2[sex][jaw][stage];
        assert.ok(Number.isFinite(entry.mean) && entry.mean > 14, `${sex} ${jaw} ${stage} mean`);
        assert.ok(Number.isFinite(entry.sd) && entry.sd > 1, `${sex} ${jaw} ${stage} sd`);
      }
    }
  }
});

test("Pediatric OPG phantom verification, chronological residuals, and CSV/JSON output serializers", async () => {
  const phantom = generatePediatricOpgPhantom();
  const digest = await sha256Hex(phantom.pngBytes);

  assert.equal(phantom.filename, PHANTOM_SPEC.filename);
  assert.equal(phantom.pngBytes.byteLength, PHANTOM_SPEC.bytes);
  assert.equal(digest, PHANTOM_SPEC.sha256);
  assert.equal(isVerifiedPediatricPhantom(phantom.filename, digest), true);

  const teeth = Object.fromEntries(
    TOOTH_FDIS.map((fdi) => [fdi, makeToothRecord(fdi, phantom.toothMeasurements[fdi])]),
  );

  const est = estimateDentalAge({
    sex: phantom.sex,
    teeth,
    chronologicalAgeYears: phantom.chronologicalAgeYears,
    thirdMolarStage: phantom.thirdMolarStage,
    thirdMolarJaw: "mandible",
  });

  // Willems male for H, H, F, E, E, H, D = 2.19+1.64+0.47+1.48+0.33+2.15+0.80 = 9.06
  assert.equal(est.willems.ageYears, 9.06);
  // Cameriere male ≈ 10.4045 y
  assert.ok(Math.abs(est.cameriere.ageYears - 10.4045) < 0.001);
  // Chronological residuals = Dental Age - Chronological Age (9.5 y)
  assert.equal(est.residuals.chronologicalAgeYears, 9.5);
  assert.equal(est.residuals.willemsMinusChronologicalYears, -0.44);
  assert.ok(Math.abs(est.residuals.cameriereMinusChronologicalYears - 0.9) < 0.015);
  // Mincer male mandible stage D: mean 15.5, sd 1.59
  assert.equal(est.mincer.evaluated, true);
  assert.equal(est.mincer.meanYears, 15.5);
  assert.equal(est.mincer.sdYears, 1.59);

  // Check output filenames & serializers
  assert.deepEqual(OUTPUT_FILENAMES, {
    annotated: "dental-age-annotated.png",
    report: "dental-age-report.json",
    teeth: "dental-age-teeth.csv",
  });

  const csv = buildTeethCsv(est);
  const lines = csv.trim().split("\n");
  assert.equal(lines.length, 8); // header + 7 teeth
  assert.match(lines[0], /^fdi,universal,palmer,anatomy,roots,demirjian_stage,willems_contribution_years/);
  assert.match(lines[1], /^31,24,LL1,Central incisor,1,H,2\.19,false,84,0,0,true$/);
  assert.match(lines[5], /^35,20,LL5,Second premolar,1,E,0\.33,false,72,18,0\.25,false$/);

  const report = buildDentalAgeReportPayload({
    estimate: est,
    teethSnapshot: teeth,
    settings: {
      sex: phantom.sex,
      chronologicalAgeYears: phantom.chronologicalAgeYears,
      thirdMolarStage: phantom.thirdMolarStage,
      thirdMolarJaw: "mandible",
    },
    inputMeta: {
      name: phantom.filename,
      size: phantom.pngBytes.byteLength,
      width: phantom.width,
      height: phantom.height,
      format: "png",
      sha256: digest,
      isVerifiedPhantom: true,
    },
    calibration: { kind: "none", pixelsPerMm: null },
  });

  assert.equal(report.app, "dental-age");
  assert.equal(report.results.willems.ageYears, 9.06);
  assert.equal(report.results.cameriere.variables.N0, 3);
  assert.equal(report.results.mincer.stage, "D");
  assert.equal(report.inputMeta.verifiedSyntheticPhantom, true);
  assert.equal(report.references.length, 4);
});

test("clinical STS-2D-Tooth pediatric OPG starter calipers align inside mandibular arch with realistic mixed-dentition age", () => {
  assert.equal(
    isVerifiedClinicalSts2dOpg(CLINICAL_STS2D_OPG_SPEC.filename, CLINICAL_STS2D_OPG_SPEC.sha256),
    true,
  );
  assert.equal(isVerifiedClinicalSts2dOpg("other.png", CLINICAL_STS2D_OPG_SPEC.sha256), false);

  const teeth = clinicalSts2dTeeth();
  const lengths = new Set();
  for (const fdi of TOOTH_FDIS) {
    const t = teeth[fdi];
    assert.ok(t.crownTip.x > 320 && t.crownTip.x <= 510, `tooth ${fdi} x=${t.crownTip.x} outside arch`);
    assert.ok(t.apexCenter.y > t.crownTip.y, `tooth ${fdi} should point downward`);
    lengths.add(Math.round(t.lengthPx));
  }
  assert.ok(lengths.size >= 4, "tooth lengths should vary realistically across incisors, canine, premolars, molars");

  const est = estimateDentalAge({ sex: "male", teeth });
  assert.ok(est.willems.ageYears >= 5.5 && est.willems.ageYears <= 8.5, `Willems=${est.willems.ageYears}`);
  assert.ok(est.cameriere.ageYears >= 5.5 && est.cameriere.ageYears <= 8.5, `Cameriere=${est.cameriere.ageYears}`);
});

test("staging all 7 teeth does not mark untouched Cameriere calipers as reviewed", () => {
  const reviewedStages = new Set(TOOTH_FDIS);
  const reviewedCalipers = new Set();

  const stagesOnly = summarizeDentalAgeReview({ reviewedStages, reviewedCalipers });
  assert.equal(stagesOnly.hasUntouched, true);
  assert.equal(stagesOnly.status, "partially-reviewed");
  assert.equal(stagesOnly.untouchedLandmarks.length, 7);
  assert.ok(stagesOnly.untouchedLandmarks.every((id) => id.endsWith(":caliper")));
  assert.match(stagesOnly.warning, /Template positions, not reviewed/);

  // Partial teethJson override with stage only does not mark caliper reviewed
  const partialStages = new Set();
  const partialCalipers = new Set();
  recordTeethJsonReviews(JSON.stringify({ 31: { stage: "G" }, 32: { stage: "G", lengthPx: 110 } }), {
    reviewedStages: partialStages,
    reviewedCalipers: partialCalipers,
  });
  assert.equal(partialStages.has("31"), true);
  assert.equal(partialCalipers.has("31"), false);
  assert.equal(partialStages.has("32"), true);
  assert.equal(partialCalipers.has("32"), true);

  // Control: once both stages and calipers are reviewed for all 7 teeth, no warning is emitted
  const allReviewed = summarizeDentalAgeReview({
    reviewedStages: new Set(TOOTH_FDIS),
    reviewedCalipers: new Set(TOOTH_FDIS),
  });
  assert.equal(allReviewed.hasUntouched, false);
  assert.equal(allReviewed.status, "reviewed");
  assert.equal(allReviewed.warning, null);
});
