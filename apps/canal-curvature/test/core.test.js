// Pure Node unit tests for Canal Curvature scientific math and calibration oracles.
import { test } from "node:test";
import assert from "node:assert/strict";
import { calibrationFromDicomMeta } from "@neurodesk/dental-core/calibration";
import { generateCurvedCanalPhantom } from "@neurodesk/dental-core/phantoms";
import { analyzeCanalCurvature, classifySchneider } from "../src/core/curvature.js";
import { formatCanalLength, renderCurvatureReport } from "../src/display.js";
import { buildMetricsCsvText, buildProvenanceObject } from "../src/outputs.js";
import {
  CLINICAL_PERIAPICAL_101,
  DEFAULTS,
  isVerifiedPeriapical101,
  settingsForLoadedImage,
} from "../src/config.js";

test("straight vertical canal yields 0° Schneider, 0° Weine, infinite Pruett radius, and tortuosity 1.0", () => {
  const result = analyzeCanalCurvature({
    landmarks: {
      orifice: { x: 200, y: 100 },
      curveStart: { x: 200, y: 200 },
      midCurve: { x: 200, y: 250 },
      apex: { x: 200, y: 300 },
      fileStart: { x: 350, y: 100 },
      fileEnd: { x: 350, y: 310 },
    },
    settings: { knownFileLengthMm: 21.0, pixelsPerMm: 0 },
    imageWidth: 512,
    imageHeight: 512,
  });

  assert.ok(Math.abs(result.schneider.angleDeg) < 1e-9);
  assert.equal(result.schneider.category.id, "straight");
  assert.ok(Math.abs(result.weine.angleDeg) < 1e-9);
  assert.equal(result.pruett.isInfinite, true);
  assert.equal(result.pruett.radiusPx, null);
  assert.equal(result.pruett.radiusMm, null);
  assert.equal(result.pruett.center, null);
  assert.equal(result.pruett.sweepAngleDeg, 0);
  assert.ok(Math.abs(result.lengths.workingLengthPx - 200) < 1e-6);
  assert.ok(Math.abs(result.lengths.workingLengthMm - 20.0) < 1e-6);
  assert.ok(Math.abs(result.lengths.chordPx - 200) < 1e-6);
  assert.ok(Math.abs(result.lengths.tortuosityRatio - 1.0) < 1e-6);
  assert.ok(result.warnings.some((w) => w.includes("infinite")));
});

test("curved canal phantom matches exact 30.0° Schneider, 45.0° Weine, 8.0 mm Pruett radius, and 21 mm file calibration", () => {
  const phantom = generateCurvedCanalPhantom();
  const { points, fileRef, expected } = phantom.truth;

  const result = analyzeCanalCurvature({
    landmarks: {
      orifice: points.orifice,
      curveStart: points.curveStart,
      midCurve: points.midCurve,
      apex: points.apex,
      fileStart: fileRef.p1,
      fileEnd: fileRef.p2,
    },
    settings: { knownFileLengthMm: fileRef.knownMm, pixelsPerMm: 0 },
    imageWidth: phantom.width,
    imageHeight: phantom.height,
  });

  assert.equal(result.calibration.calibrated, true);
  assert.equal(result.calibration.kind, "known-object");
  assert.ok(Math.abs(result.calibration.pixelsPerMm - 10.0) < 1e-9);

  // Exact analytic Schneider angle = 30.0°
  assert.ok(
    Math.abs(result.schneider.angleDeg - expected.schneiderAngleDeg) < 1e-6,
    `expected ${expected.schneiderAngleDeg}, got ${result.schneider.angleDeg}`,
  );
  assert.equal(result.schneider.category.id, "severe");

  // Exact Weine angle = 45.0° (tangent at midpoint of 60° arc chord M->C)
  assert.ok(Math.abs(result.weine.angleDeg - 45.0) < 1e-6);

  // Exact Pruett radius = 8.0 mm (80.0 px) centered at (300, 260) with 60° arc sweep
  assert.equal(result.pruett.isInfinite, false);
  assert.ok(Math.abs(result.pruett.radiusPx - 80.0) < 1e-6);
  assert.ok(
    Math.abs(result.pruett.radiusMm - expected.pruettRadiusMm) < 1e-6,
    `expected ${expected.pruettRadiusMm}, got ${result.pruett.radiusMm}`,
  );
  assert.ok(Math.abs(result.pruett.center.x - 300) < 1e-6);
  assert.ok(Math.abs(result.pruett.center.y - 260) < 1e-6);
  assert.ok(Math.abs(result.pruett.sweepAngleDeg - 60.0) < 1e-6);
  assert.ok(result.pruett.leastSquares !== null);
  assert.ok(result.pruett.leastSquares.radiusMm > 7.0 && result.pruett.leastSquares.radiusMm < 8.5);

  // Working length: 12 mm coronal + ~8.32 mm Catmull-Rom curve > 19.35 mm straight chord
  assert.ok(Math.abs(result.lengths.coronalMm - 12.0) < 1e-6);
  assert.ok(result.lengths.curvedMm > 8.2 && result.lengths.curvedMm < 8.5);
  assert.ok(result.lengths.workingLengthMm > result.lengths.chordMm);
  assert.ok(result.lengths.tortuosityRatio > 1.04 && result.lengths.tortuosityRatio < 1.07);
});

test("file-length calibration scales millimetres proportionally and manual px/mm overrides when set", () => {
  const phantom = generateCurvedCanalPhantom();
  const { points, fileRef } = phantom.truth;
  const baseLandmarks = {
    orifice: points.orifice,
    curveStart: points.curveStart,
    midCurve: points.midCurve,
    apex: points.apex,
    fileStart: fileRef.p1,
    fileEnd: fileRef.p2,
  };

  // Same 210 px reference file declared as 25.0 mm -> 8.4 px/mm
  const cal25 = analyzeCanalCurvature({
    landmarks: baseLandmarks,
    settings: { knownFileLengthMm: 25.0, pixelsPerMm: 0 },
  });
  assert.ok(Math.abs(cal25.calibration.pixelsPerMm - 210 / 25) < 1e-9);
  assert.ok(Math.abs(cal25.pruett.radiusMm - (80 / (210 / 25))) < 1e-6);

  // Manual pixelsPerMm = 5.0 overrides F1-F2 file calibration
  const manual = analyzeCanalCurvature({
    landmarks: baseLandmarks,
    settings: { knownFileLengthMm: 21.0, pixelsPerMm: 5.0 },
  });
  assert.equal(manual.calibration.kind, "manual-px-per-mm");
  assert.ok(Math.abs(manual.pruett.radiusMm - 16.0) < 1e-6);
});

test("uncalibrated radiograph never synthesizes millimetres and DICOM calibration is honored when present", () => {
  const phantom = generateCurvedCanalPhantom();
  const { points } = phantom.truth;

  const uncal = analyzeCanalCurvature({
    landmarks: {
      orifice: points.orifice,
      curveStart: points.curveStart,
      midCurve: points.midCurve,
      apex: points.apex,
    },
    settings: { knownFileLengthMm: 21.0, pixelsPerMm: 0 },
  });
  assert.equal(uncal.calibration.calibrated, false);
  assert.equal(uncal.calibration.kind, "none");
  assert.equal(uncal.pruett.radiusMm, null);
  assert.equal(uncal.lengths.workingLengthMm, null);
  assert.ok(uncal.warnings.some((w) => w.includes("uncalibrated")));

  const csvUncal = buildMetricsCsvText(uncal);
  assert.match(csvUncal, /pruett_radius,.*,80,px,80/);
  assert.doesNotMatch(csvUncal, /working_length,.*,mm,/);

  const dicomCal = calibrationFromDicomMeta({ pixelSpacing: [0.1, 0.1] });
  const fromDicom = analyzeCanalCurvature({
    landmarks: {
      orifice: points.orifice,
      curveStart: points.curveStart,
      midCurve: points.midCurve,
      apex: points.apex,
    },
    settings: { knownFileLengthMm: 21.0, pixelsPerMm: 0 },
    imageCalibration: dicomCal,
  });
  assert.equal(fromDicom.calibration.calibrated, true);
  assert.equal(fromDicom.calibration.kind, "dicom-pixel-spacing");
  assert.ok(Math.abs(fromDicom.pruett.radiusMm - 8.0) < 1e-6);
});

test("classifySchneider follows Schneider 1971 reference bands without gaps", () => {
  assert.equal(classifySchneider(0).id, "straight");
  assert.equal(classifySchneider(5).id, "straight");
  assert.equal(classifySchneider(5.1).id, "moderate");
  assert.equal(classifySchneider(20).id, "moderate");
  assert.equal(classifySchneider(20.1).id, "severe");
  assert.equal(classifySchneider(30).id, "severe");
  assert.match(classifySchneider(15).label, /continuous extension/i);
  assert.match(classifySchneider(25).label, /continuous extension/i);
});

test("S-shaped / double-curvature canal emits Schneider underestimation warning recommending Weine and Pruett", () => {
  const result = analyzeCanalCurvature({
    landmarks: {
      orifice: { x: 0, y: 0 },
      curveStart: { x: 0, y: 100 },
      midCurve: { x: 20, y: 140 },
      apex: { x: 0, y: 180 },
    },
    settings: { knownFileLengthMm: 21.0, pixelsPerMm: 10.0 },
    imageWidth: 512,
    imageHeight: 512,
  });

  // Exact S-shaped oracle: Schneider 0°, Weine atan2(20, 40) = 26.565°, midOffset = 20 px (> 0.15 * 80 = 12 px)
  assert.ok(Math.abs(result.schneider.angleDeg) < 1e-9);
  assert.ok(Math.abs(result.weine.angleDeg - 26.565051177) < 1e-4);
  assert.ok(Math.abs(result.schneider.midOffsetPx - 20) < 1e-9);
  assert.equal(result.schneider.sShapedCurveSuspected, true);
  assert.equal(result.pruett.isInfinite, false);
  assert.ok(Math.abs(result.pruett.radiusPx - 50) < 1e-6);

  const sWarning = result.warnings.find((w) => /S-shaped/i.test(w));
  assert.ok(sWarning, "expected an S-shaped / double-curvature warning");
  assert.match(sWarning, /Weine/i);
  assert.match(sWarning, /Pruett/i);
  assert.match(sWarning, /underestimates/i);

  // Small midOffset <= 0.15 * chordBC does NOT emit the S-shaped warning
  const mild = analyzeCanalCurvature({
    landmarks: {
      orifice: { x: 0, y: 0 },
      curveStart: { x: 0, y: 100 },
      midCurve: { x: 10, y: 140 },
      apex: { x: 0, y: 180 },
    },
    settings: { knownFileLengthMm: 21.0, pixelsPerMm: 10.0 },
  });
  assert.equal(mild.schneider.sShapedCurveSuspected, false);
  assert.equal(mild.warnings.some((w) => /S-shaped/i.test(w)), false);
});

test("CSV and provenance serializers emit expected schema and reject degenerate landmarks", () => {
  const phantom = generateCurvedCanalPhantom();
  const { points, fileRef } = phantom.truth;
  const analysis = analyzeCanalCurvature({
    landmarks: {
      orifice: points.orifice,
      curveStart: points.curveStart,
      midCurve: points.midCurve,
      apex: points.apex,
      fileStart: fileRef.p1,
      fileEnd: fileRef.p2,
    },
    settings: { knownFileLengthMm: 21.0, pixelsPerMm: 0 },
    imageWidth: phantom.width,
    imageHeight: phantom.height,
  });

  const csv = buildMetricsCsvText(analysis);
  assert.match(csv, /^id,label,group,value,unit,value_px,norm,sd,z_score,status,citation\n/);
  assert.match(csv, /schneider_angle,Schneider curvature angle,Curvature,30,deg/);
  assert.match(csv, /pruett_radius,.*,8,mm,80/);

  const prov = buildProvenanceObject(analysis, {
    inputName: phantom.name,
    settings: { ...DEFAULTS, toothFdi: 46, toothId: "46" },
  });
  assert.equal(prov.schema, "neurodesk-dental-report-v1");
  assert.equal(prov.app, "canal-curvature");
  assert.equal(prov.results.schneider.angleDeg, analysis.schneider.angleDeg);
  assert.equal(prov.parameters.toothFdi, 46);

  assert.throws(
    () =>
      analyzeCanalCurvature({
        landmarks: {
          orifice: { x: 100, y: 100 },
          curveStart: { x: 100, y: 100 },
          midCurve: { x: 110, y: 140 },
          apex: { x: 130, y: 180 },
        },
      }),
    /distinct points/,
  );
});

test("clinical periapical-101 starter landmarks follow maxillary incisor orientation and yield straight canal", () => {
  assert.equal(
    isVerifiedPeriapical101(CLINICAL_PERIAPICAL_101.filename, CLINICAL_PERIAPICAL_101.sha256),
    true,
  );
  assert.equal(isVerifiedPeriapical101("other.png", CLINICAL_PERIAPICAL_101.sha256), false);

  const lm = CLINICAL_PERIAPICAL_101.landmarks;
  assert.ok(lm.apex.y < lm.midCurve.y && lm.midCurve.y < lm.curveStart.y && lm.curveStart.y < lm.orifice.y);

  const res = analyzeCanalCurvature({
    landmarks: lm,
    settings: { knownFileLengthMm: 21.0, pixelsPerMm: 0 },
    imageWidth: 1145,
    imageHeight: 1400,
  });
  assert.equal(res.schneider.category.id, "straight");
  assert.ok(res.schneider.angleDeg <= 5.0);
});

test("loading a new radiograph resets manual px/mm and toothId so DICOM PixelSpacing is honored", () => {
  // User entered 12.5 px/mm and tooth 11 on film A, then loads a new DICOM film B (50 px/mm)
  const resetSettings = settingsForLoadedImage({ currentNotation: "universal" });
  assert.equal(resetSettings.pixelsPerMm, 0);
  assert.equal(resetSettings.toothId, "");
  assert.equal(resetSettings.knownFileLengthMm, DEFAULTS.knownFileLengthMm);
  assert.equal(resetSettings.notation, "universal");

  const dicomCal = calibrationFromDicomMeta({ pixelSpacing: [0.02, 0.02] });
  const phantom = generateCurvedCanalPhantom();
  const { points } = phantom.truth;
  const res = analyzeCanalCurvature({
    landmarks: {
      orifice: points.orifice,
      curveStart: points.curveStart,
      midCurve: points.midCurve,
      apex: points.apex,
    },
    settings: resetSettings,
    imageCalibration: dicomCal,
  });
  assert.equal(res.calibration.kind, "dicom-pixel-spacing");
  assert.equal(res.calibration.pixelsPerMm, 50);

  const csvWithReview = buildMetricsCsvText(res, {
    status: "template-unreviewed",
    hasUntouched: true,
    warning: "Template positions, not reviewed: orifice, curveStart, midCurve, apex",
  });
  assert.match(csvWithReview, /landmark_review.*template-unreviewed/);
});

test("anisotropic DICOM spacing recovers exact isotropic Schneider angle and working length with warning", () => {
  const phantom = generateCurvedCanalPhantom();
  const { points } = phantom.truth;
  const isoLandmarks = {
    orifice: points.orifice,
    curveStart: points.curveStart,
    midCurve: points.midCurve,
    apex: points.apex,
  };
  const isoRes = analyzeCanalCurvature({
    landmarks: isoLandmarks,
    settings: { notation: "fdi", toothId: "", pixelsPerMm: 0, knownFileLengthMm: 0 },
    imageCalibration: calibrationFromDicomMeta({ pixelSpacing: [0.1, 0.1] }),
  });

  // Compress y by 2x with 0.2 mm/row x 0.1 mm/col DICOM spacing
  const squashed = Object.fromEntries(
    Object.entries(isoLandmarks).map(([k, p]) => [k, { x: p.x, y: p.y / 2 }]),
  );
  const anisoRes = analyzeCanalCurvature({
    landmarks: squashed,
    settings: { notation: "fdi", toothId: "", pixelsPerMm: 0, knownFileLengthMm: 0 },
    imageCalibration: calibrationFromDicomMeta({ pixelSpacing: [0.2, 0.1] }),
  });

  assert.ok(Math.abs(anisoRes.schneider.angleDeg - isoRes.schneider.angleDeg) < 1e-6);
  assert.ok(Math.abs(anisoRes.weine.angleDeg - isoRes.weine.angleDeg) < 1e-6);
  assert.ok(Math.abs(anisoRes.lengths.workingLengthMm - isoRes.lengths.workingLengthMm) < 1e-4);
  assert.equal(anisoRes.calibration.anisotropic, true);
  assert.ok(anisoRes.warnings.some((w) => /anisotropic/i.test(w)));
  assert.equal(isoRes.warnings.some((w) => /anisotropic/i.test(w)), false);
});

test("anisotropic [0.2, 0.1] DICOM renders report without crashing and keeps preview, status, report, JSON, and CSV working length identical", () => {
  const phantom = generateCurvedCanalPhantom();
  const { points } = phantom.truth;
  const isoLandmarks = {
    orifice: points.orifice,
    curveStart: points.curveStart,
    midCurve: points.midCurve,
    apex: points.apex,
  };
  const squashed = Object.fromEntries(
    Object.entries(isoLandmarks).map(([k, p]) => [k, { x: p.x, y: p.y / 2 }]),
  );
  const anisoCal = calibrationFromDicomMeta({ pixelSpacing: [0.2, 0.1] });

  function makeFakeDoc() {
    const createElement = (tag) => ({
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
    });
    const collectText = (node) =>
      [node.textContent || "", ...(node.children || []).map(collectText)].join(" ");
    const container = createElement("div");
    container.ownerDocument = { createElement };
    return { container, collectText };
  }

  // Test both DICOM-only [0.2, 0.1] and manual 10 px/mm + [0.2, 0.1]
  for (const pixelsPerMm of [0, 10]) {
    const res = analyzeCanalCurvature({
      landmarks: squashed,
      settings: { notation: "fdi", toothId: "", pixelsPerMm, knownFileLengthMm: 0 },
      imageCalibration: anisoCal,
      imageWidth: 512,
      imageHeight: 512,
    });
    assert.equal(res.pruett.radiusPx, null);
    assert.ok(Number.isFinite(res.pruett.radiusMm) && res.pruett.radiusMm > 0);

    const wlMmStr2 = `${res.lengths.workingLengthMm.toFixed(2)} mm`;
    const wlMmStr1 = `${res.lengths.workingLengthMm.toFixed(1)} mm`;
    const rMmStr2 = `${res.pruett.radiusMm.toFixed(2)} mm`;
    const rMmStr1 = `${res.pruett.radiusMm.toFixed(1)} mm`;

    // Preview & status formatter matches core mm values (not raw px / 10)
    assert.equal(
      formatCanalLength(res.lengths.workingLengthMm, res.lengths.workingLengthPx, res.calibration, 1),
      wlMmStr1,
    );
    assert.equal(
      formatCanalLength(res.pruett.radiusMm, res.pruett.radiusPx, res.calibration, 1),
      rMmStr1,
    );

    // Report renders cleanly without null.toFixed crash and shows identical mm values
    const doc = makeFakeDoc();
    renderCurvatureReport(doc.container, { analysis: res, settings: { notation: "fdi", toothFdi: null } }, "aniso.dcm");
    const reportText = doc.collectText(doc.container);
    assert.ok(reportText.includes(wlMmStr2), `report should show ${wlMmStr2}`);
    assert.ok(reportText.includes(rMmStr2), `report should show ${rMmStr2}`);
    assert.match(reportText, /0\.2000×0\.1000 mm\/px/);

    // CSV and JSON provenance agree on working length and radius
    const csv = buildMetricsCsvText(res);
    const prov = buildProvenanceObject(res, {
      inputName: "aniso.dcm",
      settings: { notation: "fdi", toothId: "", toothFdi: null, pixelsPerMm, knownFileLengthMm: 0 },
    });
    assert.ok(csv.includes(res.lengths.workingLengthMm.toFixed(3)));
    assert.ok(Math.abs(prov.results.lengths.workingLengthMm - res.lengths.workingLengthMm) < 1e-9);
    assert.ok(Math.abs(prov.results.pruett.radiusMm - res.pruett.radiusMm) < 1e-9);
  }
});
