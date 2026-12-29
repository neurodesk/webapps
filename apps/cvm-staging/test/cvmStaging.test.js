// Comprehensive analytical unit tests for CVM Staging core engine:
//   - All 6 canonical Baccetti (2005) stages CS1–CS6
//   - Ambiguous / non-canonical morphology detection + provisional stage
//   - Synthetic CVM phantom verification (CS3 + exact concavity depths)
//   - Exact Mito, Sato & Mitani (2002) female CVBA formula + sex warnings
//   - Left-right mirror invariance & arbitrary head-tilt rotation invariance
//   - Uncalibrated pixel mode (% chord concavity + dimensionless CVBA)
//   - Clinician confirmed stage override & calibration precedence
//   - Output artifact serialization
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  calibrationFromDicomMeta,
  calibrationFromPixelsPerMm,
  generateCvmCephPhantom,
  sha256Hex,
  uncalibrated,
} from "@neurodesk/dental-core";
import { CLINICAL_AARIZ_LANDMARKS, PINNED_EXAMPLE } from "../src/config.js";
import {
  MITO_FORMULA_LABEL,
  evaluateCvmStaging,
  resolveCalibration,
} from "../src/core/cvmStaging.js";
import { renderCvmReport } from "../src/display.js";
import { buildOutputFiles } from "../src/outputs.js";

/**
 * Analytical fixture builder for C2–C4 landmarks at 5.0 px/mm (100 px = 20 mm width).
 * Patient faces right (+x = anterior, +y = inferior).
 */
function buildFixture({
  c2DepthMm = 0,
  c3DepthMm = 0,
  c4DepthMm = 0,
  c3AhMm = 10,
  c3PhMm = 14,
  c3ApMm = 20,
  c4AhMm = 10,
  c4PhMm = 14,
  c4ApMm = 20,
  pxPerMm = 5.0,
}) {
  const s = pxPerMm;
  const x0 = 150;
  const c2Y = 140;
  const c3InfY = 280;
  const c4InfY = 440;
  return {
    C2p: { x: x0, y: c2Y },
    C2m: { x: x0 + 0.5 * 20 * s, y: c2Y - c2DepthMm * s },
    C2a: { x: x0 + 20 * s, y: c2Y },

    C3up: { x: x0, y: c3InfY - c3PhMm * s },
    C3ua: { x: x0 + c3ApMm * s, y: c3InfY - c3AhMm * s },
    C3lp: { x: x0, y: c3InfY },
    C3m: { x: x0 + 0.5 * c3ApMm * s, y: c3InfY - c3DepthMm * s },
    C3la: { x: x0 + c3ApMm * s, y: c3InfY },

    C4up: { x: x0, y: c4InfY - c4PhMm * s },
    C4ua: { x: x0 + c4ApMm * s, y: c4InfY - c4AhMm * s },
    C4lp: { x: x0, y: c4InfY },
    C4m: { x: x0 + 0.5 * c4ApMm * s, y: c4InfY - c4DepthMm * s },
    C4la: { x: x0 + c4ApMm * s, y: c4InfY },
  };
}

function mirrorLandmarksX(landmarks, width = 512) {
  const out = {};
  for (const [id, pt] of Object.entries(landmarks)) {
    out[id] = { x: width - pt.x, y: pt.y };
  }
  return out;
}

function rotateTranslateLandmarks(landmarks, angleDeg, tx = 0, ty = 0, cx = 256, cy = 256) {
  const rad = (angleDeg * Math.PI) / 180;
  const c = Math.cos(rad);
  const s = Math.sin(rad);
  const out = {};
  for (const [id, pt] of Object.entries(landmarks)) {
    const dx = pt.x - cx;
    const dy = pt.y - cy;
    out[id] = {
      x: cx + dx * c - dy * s + tx,
      y: cy + dx * s + dy * c + ty,
    };
  }
  return out;
}

test("all 6 canonical Baccetti (2005) stages CS1–CS6 classify cleanly with ambiguous=false", () => {
  const cal = calibrationFromPixelsPerMm(5.0);

  // CS1: C2, C3, C4 flat; C3 & C4 trapezoidal (AH/PH = 10/14 = 0.714 < 0.85, H/AP = 12/20 = 0.60 < 0.90)
  const cs1 = evaluateCvmStaging(
    buildFixture({ c2DepthMm: 0.2, c3DepthMm: 0.1, c4DepthMm: 0.0 }),
    cal,
  );
  assert.equal(cs1.staging.ruleStage, "CS1");
  assert.equal(cs1.staging.canonicalMatch, true);
  assert.equal(cs1.staging.ambiguous, false);
  assert.equal(cs1.vertebrae.C2.concavity.concave, false);
  assert.equal(cs1.vertebrae.C3.shape, "trapezoidal");
  assert.equal(cs1.vertebrae.C4.shape, "trapezoidal");

  // CS2: C2 concave, C3 & C4 flat; C3 & C4 trapezoidal
  const cs2 = evaluateCvmStaging(
    buildFixture({ c2DepthMm: 1.8, c3DepthMm: 0.3, c4DepthMm: 0.1 }),
    cal,
  );
  assert.equal(cs2.staging.ruleStage, "CS2");
  assert.equal(cs2.staging.canonicalMatch, true);
  assert.equal(cs2.staging.ambiguous, false);
  assert.equal(cs2.vertebrae.C2.concavity.concave, true);
  assert.equal(cs2.vertebrae.C3.concavity.concave, false);
  assert.equal(cs2.vertebrae.C4.concavity.concave, false);

  // CS3: C2 & C3 concave, C4 flat; C3 & C4 trapezoidal or horizontal-rectangular
  const cs3 = evaluateCvmStaging(
    buildFixture({
      c2DepthMm: 2.0,
      c3DepthMm: 1.5,
      c4DepthMm: 0.2,
      c3AhMm: 13,
      c3PhMm: 14,
      c4AhMm: 10.5,
      c4PhMm: 14,
    }),
    cal,
  );
  assert.equal(cs3.staging.ruleStage, "CS3");
  assert.equal(cs3.staging.canonicalMatch, true);
  assert.equal(cs3.staging.ambiguous, false);
  assert.equal(cs3.vertebrae.C3.shape, "horizontal-rectangular");
  assert.equal(cs3.vertebrae.C4.shape, "trapezoidal");

  // CS4: C2, C3, C4 all concave; C3 & C4 both horizontal-rectangular
  const cs4 = evaluateCvmStaging(
    buildFixture({
      c2DepthMm: 2.2,
      c3DepthMm: 1.8,
      c4DepthMm: 1.4,
      c3AhMm: 14,
      c3PhMm: 14.5,
      c3ApMm: 20,
      c4AhMm: 14,
      c4PhMm: 14.5,
      c4ApMm: 20,
    }),
    cal,
  );
  assert.equal(cs4.staging.ruleStage, "CS4");
  assert.equal(cs4.staging.canonicalMatch, true);
  assert.equal(cs4.staging.ambiguous, false);
  assert.equal(cs4.vertebrae.C3.shape, "horizontal-rectangular");
  assert.equal(cs4.vertebrae.C4.shape, "horizontal-rectangular");

  // CS5: C2, C3, C4 all concave; at least one square, other horizontal-rectangular or square
  const cs5 = evaluateCvmStaging(
    buildFixture({
      c2DepthMm: 2.4,
      c3DepthMm: 2.0,
      c4DepthMm: 1.7,
      c3AhMm: 18,
      c3PhMm: 18.5,
      c3ApMm: 18.5, // aspect ~ 0.99 -> square
      c4AhMm: 15,
      c4PhMm: 15.5,
      c4ApMm: 20, // aspect ~ 0.76 -> horizontal-rectangular
    }),
    cal,
  );
  assert.equal(cs5.staging.ruleStage, "CS5");
  assert.equal(cs5.staging.canonicalMatch, true);
  assert.equal(cs5.staging.ambiguous, false);
  assert.equal(cs5.vertebrae.C3.shape, "square");
  assert.equal(cs5.vertebrae.C4.shape, "horizontal-rectangular");

  // CS6: C2, C3, C4 all concave; at least one vertical-rectangular, other square or vertical-rectangular
  const cs6 = evaluateCvmStaging(
    buildFixture({
      c2DepthMm: 2.6,
      c3DepthMm: 2.2,
      c4DepthMm: 2.0,
      c3AhMm: 23,
      c3PhMm: 23.5,
      c3ApMm: 18, // aspect ~ 1.29 -> vertical-rectangular
      c4AhMm: 19,
      c4PhMm: 19,
      c4ApMm: 19, // aspect = 1.0 -> square
    }),
    cal,
  );
  assert.equal(cs6.staging.ruleStage, "CS6");
  assert.equal(cs6.staging.canonicalMatch, true);
  assert.equal(cs6.staging.ambiguous, false);
  assert.equal(cs6.vertebrae.C3.shape, "vertical-rectangular");
  assert.equal(cs6.vertebrae.C4.shape, "square");
});

test("ambiguous / non-canonical morphology sets ambiguous=true and explains exact mismatch", () => {
  const cal = calibrationFromPixelsPerMm(5.0);

  // Case 1: C2 flat, C3 concave (non-canonical concavity order)
  const skippedC2 = evaluateCvmStaging(
    buildFixture({ c2DepthMm: 0.2, c3DepthMm: 2.0, c4DepthMm: 0.2 }),
    cal,
  );
  assert.equal(skippedC2.staging.ambiguous, true);
  assert.equal(skippedC2.staging.canonicalMatch, false);
  assert.equal(skippedC2.staging.stageSource, "rule-based-provisional");
  assert.ok(skippedC2.warnings.some((w) => /Non-canonical concavity sequence/i.test(w)));

  // Case 2: C2 & C3 concave, C4 flat, but vertical-rectangular bodies
  const shapeMismatch = evaluateCvmStaging(
    buildFixture({
      c2DepthMm: 2.0,
      c3DepthMm: 1.8,
      c4DepthMm: 0.2,
      c3AhMm: 23,
      c3PhMm: 23,
      c3ApMm: 18,
      c4AhMm: 23,
      c4PhMm: 23,
      c4ApMm: 18,
    }),
    cal,
  );
  assert.equal(shapeMismatch.staging.ambiguous, true);
  assert.equal(shapeMismatch.staging.canonicalMatch, false);
  assert.ok(shapeMismatch.warnings.some((w) => /Body shape mismatch/i.test(w)));
  assert.ok(shapeMismatch.warnings.some((w) => /clinician visual confirmation/i.test(w)));

  // Case 3: C2–C4 all concave, but trapezoidal bodies
  const allConcaveTrap = evaluateCvmStaging(
    buildFixture({
      c2DepthMm: 2.0,
      c3DepthMm: 1.8,
      c4DepthMm: 1.5,
      c3AhMm: 9,
      c3PhMm: 14,
      c4AhMm: 9,
      c4PhMm: 14,
    }),
    cal,
  );
  assert.equal(allConcaveTrap.staging.ambiguous, true);
  assert.ok(allConcaveTrap.staging.mismatchReasons.length > 0);
});

test("synthetic CVM phantom evaluates to unambiguous CS3 with exact reference concavities and SHA-256", async () => {
  const phantom = generateCvmCephPhantom();
  assert.equal(phantom.filename, PINNED_EXAMPLE.filename);
  assert.equal(phantom.pngBytes.byteLength, PINNED_EXAMPLE.bytes);
  assert.equal(await sha256Hex(phantom.pngBytes), PINNED_EXAMPLE.sha256);

  const cal = calibrationFromPixelsPerMm(phantom.pxPerMm);
  const res = evaluateCvmStaging(phantom.landmarks, cal, { patientSex: "female" });
  assert.equal(res.staging.ruleStage, "CS3");
  assert.equal(res.staging.finalStage, "CS3");
  assert.equal(res.staging.canonicalMatch, true);
  assert.equal(res.staging.ambiguous, false);
  assert.ok(Math.abs(res.vertebrae.C2.concavity.depthMm - phantom.groundTruth.c2ConcavityMm) < 0.01);
  assert.ok(Math.abs(res.vertebrae.C3.concavity.depthMm - phantom.groundTruth.c3ConcavityMm) < 0.01);
  assert.ok(Math.abs(res.vertebrae.C4.concavity.depthMm - phantom.groundTruth.c4ConcavityMm) < 0.01);
  assert.equal(res.vertebrae.C2.concavity.concave, true);
  assert.equal(res.vertebrae.C3.concavity.concave, true);
  assert.equal(res.vertebrae.C4.concavity.concave, false);
});

test("Mito, Sato & Mitani (2002) CVBA matches exact published regression and enforces sex disclaimers", () => {
  const cal = calibrationFromPixelsPerMm(5.0);
  // Rectangular C3 and C4 with exact known dimensions:
  // AH3 = 12, PH3 = 12, AP3 = 20 -> AH3/AP3 = 0.60
  // AH4 = 12, PH4 = 15, AP4 = 20 (horizontal superior/inferior? Wait: if AH4 != PH4, AP_sup = sqrt(20^2 + 3^2))
  // Use equal AH=PH on C4 first for exact closed-form check:
  // AH3 = 12, PH3 = 12, AP3 = 20 -> AH3/AP3 = 0.60
  // AH4 = 15, PH4 = 15, AP4 = 20 -> AH4/AP4 = 0.75, AH4/PH4 = 1.00
  const lm = buildFixture({
    c2DepthMm: 2.0,
    c3DepthMm: 1.5,
    c4DepthMm: 0.2,
    c3AhMm: 12,
    c3PhMm: 12,
    c3ApMm: 20,
    c4AhMm: 15,
    c4PhMm: 15,
    c4ApMm: 20,
  });
  const expected = -0.20 + 6.20 * (12 / 20) + 5.90 * (15 / 20) + 4.74 * (15 / 15);

  const femaleRes = evaluateCvmStaging(lm, cal, { patientSex: "female" });
  assert.ok(Math.abs(femaleRes.mitoCvba.cvbaYears - expected) < 1e-9);
  assert.equal(femaleRes.mitoCvba.formulaLabel, MITO_FORMULA_LABEL);
  assert.equal(femaleRes.mitoCvba.applicableToSex, true);
  assert.equal(femaleRes.mitoCvba.sexWarning, null);

  const maleRes = evaluateCvmStaging(lm, cal, { patientSex: "male" });
  assert.ok(Math.abs(maleRes.mitoCvba.cvbaYears - expected) < 1e-9);
  assert.equal(maleRes.mitoCvba.applicableToSex, false);
  assert.match(maleRes.mitoCvba.sexWarning, /Japanese girls.*not calibrated for males/i);
  assert.ok(maleRes.warnings.some((w) => /not calibrated for males/i.test(w)));

  const unspecRes = evaluateCvmStaging(lm, cal, { patientSex: "unspecified" });
  assert.equal(unspecRes.mitoCvba.applicableToSex, false);
  assert.ok(unspecRes.mitoCvba.sexWarning);
});

test("left-right mirroring and head-tilt rotation leave concavity, ratios, CVBA, and stage invariant", () => {
  const phantom = generateCvmCephPhantom();
  const cal = calibrationFromPixelsPerMm(phantom.pxPerMm);
  const base = evaluateCvmStaging(phantom.landmarks, cal, { patientSex: "female" });
  assert.equal(base.facing, "right");

  // Left-facing mirror
  const mirrored = evaluateCvmStaging(mirrorLandmarksX(phantom.landmarks, phantom.width), cal, {
    patientSex: "female",
  });
  assert.equal(mirrored.facing, "left");
  assert.equal(mirrored.staging.ruleStage, base.staging.ruleStage);
  assert.ok(Math.abs(mirrored.vertebrae.C2.concavity.depthMm - base.vertebrae.C2.concavity.depthMm) < 1e-9);
  assert.ok(Math.abs(mirrored.vertebrae.C3.concavity.depthMm - base.vertebrae.C3.concavity.depthMm) < 1e-9);
  assert.ok(Math.abs(mirrored.vertebrae.C4.concavity.depthMm - base.vertebrae.C4.concavity.depthMm) < 1e-9);
  assert.ok(Math.abs(mirrored.vertebrae.C3.taperRatio - base.vertebrae.C3.taperRatio) < 1e-9);
  assert.ok(Math.abs(mirrored.vertebrae.C3.aspectRatio - base.vertebrae.C3.aspectRatio) < 1e-9);
  assert.ok(Math.abs(mirrored.mitoCvba.cvbaYears - base.mitoCvba.cvbaYears) < 1e-9);

  // Head-tilt rotations (+24 deg and -19 deg) + mirror + translation
  for (const [deg, mir] of [
    [24, false],
    [-19, false],
    [27, true],
  ]) {
    let transformed = rotateTranslateLandmarks(phantom.landmarks, deg, 31, -17);
    if (mir) transformed = mirrorLandmarksX(transformed, 600);
    const res = evaluateCvmStaging(transformed, cal, { patientSex: "female" });
    assert.equal(res.staging.ruleStage, base.staging.ruleStage);
    assert.ok(Math.abs(res.vertebrae.C2.concavity.depthMm - base.vertebrae.C2.concavity.depthMm) < 1e-9);
    assert.ok(Math.abs(res.vertebrae.C3.concavity.depthMm - base.vertebrae.C3.concavity.depthMm) < 1e-9);
    assert.ok(Math.abs(res.vertebrae.C4.concavity.depthMm - base.vertebrae.C4.concavity.depthMm) < 1e-9);
    assert.ok(Math.abs(res.mitoCvba.cvbaYears - base.mitoCvba.cvbaYears) < 1e-9);
  }
});

test("uncalibrated pixel mode never fabricates mm, uses % chord threshold, and preserves exact CVBA", () => {
  const phantom = generateCvmCephPhantom();
  const cal = calibrationFromPixelsPerMm(phantom.pxPerMm);
  const calRes = evaluateCvmStaging(phantom.landmarks, cal, { patientSex: "female" });
  const uncalRes = evaluateCvmStaging(phantom.landmarks, uncalibrated(), { patientSex: "female" });

  assert.equal(uncalRes.calibrated, false);
  assert.equal(uncalRes.vertebrae.C2.concavity.depthMm, null);
  assert.equal(uncalRes.vertebrae.C3.concavity.depthMm, null);
  assert.equal(uncalRes.vertebrae.C4.concavity.depthMm, null);
  assert.equal(uncalRes.vertebrae.C2.concavity.criterionUsed, "percent");
  assert.equal(uncalRes.staging.ruleStage, "CS3");
  assert.ok(Math.abs(uncalRes.mitoCvba.cvbaYears - calRes.mitoCvba.cvbaYears) < 1e-9);
  assert.ok(uncalRes.measures.some((m) => m.unit === "px"));
  assert.ok(!uncalRes.measures.some((m) => m.unit === "mm"));
});

test("clinician confirmed stage override is recorded transparently alongside ruleStage", () => {
  const phantom = generateCvmCephPhantom();
  const cal = calibrationFromPixelsPerMm(phantom.pxPerMm);
  const res = evaluateCvmStaging(phantom.landmarks, cal, {
    patientSex: "female",
    clinicianStage: "CS4",
  });
  assert.equal(res.staging.ruleStage, "CS3");
  assert.equal(res.staging.clinicianConfirmedStage, "CS4");
  assert.equal(res.staging.finalStage, "CS4");
  assert.equal(res.staging.stageSource, "clinician-override");
});

test("calibration precedence resolves 2-point ruler > manual px/mm > DICOM > uncalibrated", () => {
  const dicomCal = calibrationFromDicomMeta({ pixelSpacing: [0.25, 0.25] }); // 4 px/mm
  const ruler = resolveCalibration({
    rulerP1: { x: 0, y: 0 },
    rulerP2: { x: 100, y: 0 },
    knownMm: 20,
    pixelsPerMm: 2,
    dicomCalibration: dicomCal,
  });
  assert.equal(ruler.kind, "ruler");
  assert.equal(ruler.pixelsPerMm, 5);

  const manual = resolveCalibration({ pixelsPerMm: 3, dicomCalibration: dicomCal });
  assert.equal(manual.kind, "manual-px-per-mm");
  assert.equal(manual.pixelsPerMm, 3);

  const dicom = resolveCalibration({ pixelsPerMm: 0, dicomCalibration: dicomCal });
  assert.equal(dicom.kind, "dicom-pixel-spacing");
  assert.equal(dicom.pixelsPerMm, 4);

  const none = resolveCalibration({});
  assert.equal(none.kind, "none");
});

test("buildOutputFiles produces exact artifact filenames with frozen provenance report and CSV", () => {
  const phantom = generateCvmCephPhantom();
  const cal = calibrationFromPixelsPerMm(phantom.pxPerMm);
  const analysis = evaluateCvmStaging(phantom.landmarks, cal, { patientSex: "male" });
  const out = buildOutputFiles(analysis, {
    inputName: phantom.filename,
    width: phantom.width,
    height: phantom.height,
    format: "png",
    landmarks: phantom.landmarks,
    settings: {
      patientSex: "male",
      clinicianStage: "auto",
      concavityThresholdMm: 1.0,
      concavityThresholdPct: 8.0,
      pixelsPerMm: 5,
      knownMm: 20,
      rulerP1: null,
      rulerP2: null,
    },
    tracingPngBytes: new Uint8Array([137, 80, 78, 71]),
  });

  assert.equal(out.files.tracing.file.name, "cvm-staging-tracing.png");
  assert.equal(out.files.provenance.file.name, "cvm-staging-report.json");
  assert.equal(out.files.metrics.file.name, "cvm-staging-metrics.csv");
  assert.equal(out.record.app, "cvm-staging");
  assert.equal(out.record.results.staging.ruleStage, "CS3");
  assert.match(out.csvText, /c2_concavity_depth,/);
  assert.match(out.csvText, /mito_cvba,/);
});

test("calibrated Aariz clinical C2–C4 starter landmarks sit on lower-left spine and reproduce canonical CS5", () => {
  for (const [id, pt] of Object.entries(CLINICAL_AARIZ_LANDMARKS)) {
    assert.ok(pt.x >= 350 && pt.x <= 560, `${id}.x=${pt.x} should sit on lower-left spine`);
    assert.ok(pt.y >= 1580 && pt.y <= 2100, `${id}.y=${pt.y} should sit on lower-left spine`);
  }

  const cal = calibrationFromPixelsPerMm(10.0);
  const res = evaluateCvmStaging(CLINICAL_AARIZ_LANDMARKS, cal, { patientSex: "unspecified" });
  assert.equal(res.staging.ruleStage, "CS5");
  assert.equal(res.staging.finalStage, "CS5");
  assert.equal(res.staging.ambiguous, false);
  assert.equal(res.vertebrae.C2.concavity.concave, true);
  assert.equal(res.vertebrae.C3.concavity.concave, true);
  assert.equal(res.vertebrae.C4.concavity.concave, true);
});

test("renderCvmReport displays unreviewed template warning in page report and omits it when reviewed", () => {
  const phantom = generateCvmCephPhantom();
  const cal = calibrationFromPixelsPerMm(phantom.pxPerMm);
  const analysis = evaluateCvmStaging(phantom.landmarks, cal, { patientSex: "female" });

  function makeFakeDoc() {
    const createElement = (tag) => {
      const el = {
        tag,
        className: "",
        textContent: "",
        dataset: {},
        children: [],
        append(...items) {
          this.children.push(...items);
        },
        replaceChildren(...items) {
          this.children = [...items];
        },
      };
      return el;
    };
    const collectText = (node) =>
      [node.textContent || "", ...(node.children || []).map(collectText)].join(" ");
    const container = createElement("div");
    container.ownerDocument = { createElement };
    return { container, collectText };
  }

  const unreviewed = makeFakeDoc();
  renderCvmReport(
    unreviewed.container,
    {
      analysis,
      landmarks: phantom.landmarks,
      landmarkReview: {
        status: "template-unreviewed",
        hasUntouched: true,
        warning: "Template positions, not reviewed: all 13 landmarks remain at default template positions.",
      },
    },
    "ceph.png",
  );
  assert.match(unreviewed.collectText(unreviewed.container), /Template positions, not reviewed/i);

  const reviewed = makeFakeDoc();
  renderCvmReport(
    reviewed.container,
    {
      analysis,
      landmarks: phantom.landmarks,
      landmarkReview: {
        status: "reviewed",
        hasUntouched: false,
        warning: null,
      },
    },
    "ceph.png",
  );
  assert.doesNotMatch(reviewed.collectText(reviewed.container), /Template positions, not reviewed/i);
});
