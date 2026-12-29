// DOM-independent scientific unit tests for Dental Film Ruler:
// exact 3-4-5 right triangle oracle, zero-length reference rejection,
// uncalibrated px-only default, no double-magnification on DICOM PixelSpacing
// or object-plane ruler, detector-plane/ImagerPixelSpacing magnification,
// magnificationFactor < 1.0 rejection, extra polyline segments, overlays, and artifacts.
import { test } from "node:test";
import assert from "node:assert/strict";
import { generateFilmRulerPhantom, pxToMm, summarizeLandmarkReview } from "@neurodesk/dental-core";
import {
  activeReviewPointIds,
  buildAngleArcPoints,
  buildOutputArtifacts,
  buildOverlays,
  defaultLandmarksForImage,
  isSyntheticCalibrationFilm,
  measureFilmRuler,
  resolveCalibration,
} from "../src/core.js";
import { SettingsError, readSettings } from "../src/config.js";

test("exact 3-4-5 triangle oracle on synthetic calibration film phantom (10 mm sphere = 50 px)", () => {
  const phantom = generateFilmRulerPhantom();
  assert.equal(isSyntheticCalibrationFilm(phantom.name, phantom.width, phantom.height), true);

  const landmarks = defaultLandmarksForImage(phantom.width, phantom.height, { synthetic: true });
  const calibration = resolveCalibration({
    mode: "ruler",
    referenceMm: 10.0,
    referencePlane: "object",
    magnificationFactor: 1.0,
    ref1: landmarks.REF_1,
    ref2: landmarks.REF_2,
  });

  assert.equal(calibration.kind, "ruler");
  assert.equal(calibration.pixelsPerMm, 5.0);
  assert.equal(calibration.mmPerPixel, 0.2);
  assert.equal(calibration.magnificationFactor, 1.0);

  const result = measureFilmRuler({ landmarks, calibration, magnificationFactor: 1.0 });
  assert.equal(result.calibrated, true);
  assert.equal(result.segments.p1p2.px, 150);
  assert.equal(result.segments.p2p3.px, 200);
  assert.equal(result.segments.p1p3.px, 250);

  assert.ok(Math.abs(result.segments.p1p2.mm - 30.0) < 1e-9);
  assert.ok(Math.abs(result.segments.p2p3.mm - 40.0) < 1e-9);
  assert.ok(Math.abs(result.segments.p1p3.mm - 50.0) < 1e-9);
  assert.ok(Math.abs(result.polyline.mm - 70.0) < 1e-9);
  assert.ok(Math.abs(result.perimeter.mm - 120.0) < 1e-9);

  assert.ok(Math.abs(result.angles.p1p2p3.deg - 90.0) < 1e-9);
  assert.ok(Math.abs(result.angles.p2p1p3.deg - 53.130102354) < 1e-6);
  assert.ok(Math.abs(result.angles.p1p3p2.deg - 36.869897646) < 1e-6);
  assert.ok(Math.abs(result.angles.sumDeg - 180.0) < 1e-9);
  assert.deepEqual(result.warnings, []);
});

test("ordinary non-synthetic image defaults to uncalibrated none mode with no invented ruler handles", () => {
  const landmarks = defaultLandmarksForImage(640, 480, { synthetic: false });
  assert.equal(landmarks.REF_1, null);
  assert.equal(landmarks.REF_2, null);
  assert.ok(landmarks.P1 && landmarks.P2 && landmarks.P3);

  const calibration = resolveCalibration();
  assert.equal(calibration.kind, "none");
  assert.equal(calibration.pixelsPerMm, null);

  assert.throws(
    () =>
      resolveCalibration({
        mode: "ruler",
        referenceMm: 10.0,
        ref1: landmarks.REF_1,
        ref2: landmarks.REF_2,
      }),
    /Place both REF_1 and REF_2/i,
  );
});

test("zero-length reference segment is rejected cleanly in ruler calibration mode", () => {
  assert.throws(
    () =>
      resolveCalibration({
        mode: "ruler",
        referenceMm: 10.0,
        magnificationFactor: 1.0,
        ref1: { x: 100, y: 120 },
        ref2: { x: 100, y: 120 },
      }),
    /distinct \(non-zero pixel length\)/i,
  );
  assert.throws(
    () =>
      resolveCalibration({
        mode: "ruler",
        referenceMm: 10.0,
        magnificationFactor: 1.0,
        ref1: { x: 100, y: 120 },
        ref2: { x: 100 + 1e-9, y: 120 },
      }),
    /distinct \(non-zero pixel length\)/i,
  );
});

test("uncalibrated (none) mode reports px only and never synthesizes millimetres", () => {
  const landmarks = defaultLandmarksForImage(512, 512, { synthetic: true });
  const calibration = resolveCalibration({
    mode: "none",
    magnificationFactor: 1.0,
    ref1: landmarks.REF_1,
    ref2: landmarks.REF_2,
  });

  assert.equal(calibration.kind, "none");
  assert.equal(calibration.pixelsPerMm, null);
  assert.equal(calibration.mmPerPixel, null);

  const result = measureFilmRuler({ landmarks, calibration });
  assert.equal(result.calibrated, false);
  assert.equal(result.segments.p1p2.mm, null);
  assert.equal(result.segments.p1p2.px, 150);
  assert.equal(result.segments.p1p2.unit, "px");
  assert.equal(result.segments.p1p2.value, 150);
  assert.equal(result.polyline.mm, null);
  assert.equal(result.polyline.px, 350);
  assert.equal(result.perimeter.mm, null);
  assert.equal(result.perimeter.px, 600);
  assert.ok(Math.abs(result.angles.p1p2p3.deg - 90.0) < 1e-9);
  assert.ok(result.warnings.some((w) => /uncalibrated/i.test(w)));
});

test("DICOM PixelSpacing ignores magnificationFactor and never double-magnifies (100 px -> 10.00 mm)", () => {
  const cal = resolveCalibration({
    mode: "dicom",
    dicomMeta: { pixelSpacing: [0.1, 0.1], magnificationFactor: 1.1 },
    magnificationFactor: 1.1,
  });

  assert.equal(cal.kind, "dicom-pixel-spacing");
  assert.equal(cal.magnificationFactor, 1);
  assert.ok(Math.abs(cal.pixelsPerMm - 10.0) < 1e-9);
  assert.ok(Math.abs(pxToMm(100, cal) - 10.0) < 1e-9);
});

test("ruler calibration on object plane ignores magnificationFactor (100 px -> 10.00 mm)", () => {
  const cal = resolveCalibration({
    mode: "ruler",
    referenceMm: 10,
    referencePlane: "object",
    magnificationFactor: 1.1,
    ref1: { x: 0, y: 0 },
    ref2: { x: 100, y: 0 },
  });

  assert.equal(cal.kind, "ruler");
  assert.equal(cal.magnificationFactor, 1);
  assert.ok(Math.abs(cal.pixelsPerMm - 10.0) < 1e-9);
  assert.ok(Math.abs(pxToMm(100, cal) - 10.0) < 1e-9);
});

test("DICOM ImagerPixelSpacing without PixelSpacing DOES apply magnification (100 px -> 9.09 mm)", () => {
  const cal = resolveCalibration({
    mode: "dicom",
    dicomMeta: { imagerPixelSpacing: [0.1, 0.1] },
    magnificationFactor: 1.1,
  });

  assert.equal(cal.kind, "dicom-imager-spacing");
  assert.equal(cal.magnificationFactor, 1.1);
  assert.ok(Math.abs(cal.pixelsPerMm - 11.0) < 1e-9);
  assert.ok(Math.abs(pxToMm(100, cal) - 100 / 11) < 1e-9);
  assert.equal(pxToMm(100, cal).toFixed(2), "9.09");
});

test("detector-plane ruler applies radiographic magnification factor and records it in provenance", () => {
  const landmarks = defaultLandmarksForImage(512, 512, { synthetic: true });
  const calibration = resolveCalibration({
    mode: "ruler",
    referenceMm: 10.0,
    referencePlane: "detector",
    magnificationFactor: 1.25,
    ref1: landmarks.REF_1,
    ref2: landmarks.REF_2,
  });

  // Raw scale 5.0 px/mm * magnification 1.25 = effective 6.25 px/mm
  // So 150 px / 6.25 px/mm = 24.0 mm (i.e. 30.0 / 1.25)
  assert.equal(calibration.rawPixelsPerMm, 5.0);
  assert.equal(calibration.pixelsPerMm, 6.25);
  assert.equal(calibration.magnificationFactor, 1.25);
  assert.match(calibration.note, /magnification ×1\.25/);

  const result = measureFilmRuler({ landmarks, calibration, magnificationFactor: 1.25 });
  assert.ok(Math.abs(result.segments.p1p2.mm - 24.0) < 1e-9);
  assert.ok(Math.abs(result.segments.p2p3.mm - 32.0) < 1e-9);
  assert.ok(Math.abs(result.segments.p1p3.mm - 40.0) < 1e-9);
  assert.ok(Math.abs(result.angles.p1p2p3.deg - 90.0) < 1e-9);
  assert.ok(result.warnings.some((w) => /magnification factor applied/i.test(w)));
});

test("magnificationFactor < 1.0 throws SettingsError in resolveCalibration", () => {
  assert.throws(
    () =>
      resolveCalibration({
        mode: "manual",
        manualPixelsPerMm: 4.0,
        magnificationFactor: 0.9,
      }),
    (err) => err instanceof SettingsError && err.field === "magnificationFactor",
  );
  assert.throws(
    () =>
      resolveCalibration({
        mode: "dicom",
        dicomMeta: { imagerPixelSpacing: [0.1, 0.1] },
        magnificationFactor: 0.5,
      }),
    (err) => err instanceof SettingsError && err.field === "magnificationFactor",
  );
});

test("DICOM and manual calibration modes validate inputs and apply valid magnification", () => {
  assert.throws(
    () => resolveCalibration({ mode: "dicom", dicomMeta: { format: "png" } }),
    (err) => err instanceof SettingsError && err.field === "calibrationMode",
  );

  const dicomImager = resolveCalibration({
    mode: "dicom",
    magnificationFactor: 1.2,
    dicomMeta: { imagerPixelSpacing: [0.1, 0.1] },
  });
  assert.equal(dicomImager.kind, "dicom-imager-spacing");
  assert.ok(Math.abs(dicomImager.pixelsPerMm - 12.0) < 1e-9);
  assert.equal(dicomImager.magnificationFactor, 1.2);

  const manual = resolveCalibration({
    mode: "manual",
    manualPixelsPerMm: 4.0,
    magnificationFactor: 1.25,
  });
  assert.equal(manual.kind, "manual-px-per-mm");
  assert.ok(Math.abs(manual.pixelsPerMm - 5.0) < 1e-9);
  assert.equal(manual.magnificationFactor, 1.25);
});

test("extra polyline points, angle arc, overlays, and output artifacts serialize cleanly", () => {
  const landmarks = defaultLandmarksForImage(512, 512, { synthetic: true });
  const extraPoints = [{ id: "P4", x: 350, y: 370 }]; // +50 px = +10.0 mm
  const settings = readSettings({
    calibrationMode: "ruler",
    referenceMm: 10.0,
    referencePlane: "object",
    magnificationFactor: 1.0,
  });
  const calibration = resolveCalibration({
    mode: settings.calibrationMode,
    referenceMm: settings.referenceMm,
    referencePlane: settings.referencePlane,
    magnificationFactor: settings.magnificationFactor,
    ref1: landmarks.REF_1,
    ref2: landmarks.REF_2,
  });

  const measurement = measureFilmRuler({ landmarks, extraPoints, calibration, magnificationFactor: 1.0 });
  assert.equal(measurement.segments.extra.length, 1);
  assert.ok(Math.abs(measurement.segments.extra[0].mm - 10.0) < 1e-9);
  assert.ok(Math.abs(measurement.totalPolyline.mm - 80.0) < 1e-9);

  const arc = buildAngleArcPoints(landmarks.P1, landmarks.P2, landmarks.P3, 28, 16);
  assert.ok(arc && arc.points.length === 17);

  const overlays = buildOverlays({ landmarks, extraPoints, calibration });
  assert.ok(overlays.some((o) => o.type === "segment" && /REF 10\.0 mm/.test(o.label)));
  assert.ok(overlays.some((o) => o.type === "segment" && /30\.00 mm/.test(o.label)));
  assert.ok(overlays.some((o) => o.type === "label" && /90\.0°/.test(o.text)));

  const artifacts = buildOutputArtifacts({
    measurement,
    calibration,
    settings,
    landmarks,
    extraPoints,
    inputMeta: { name: "synthetic-calibration-film.png", width: 512, height: 512 },
    annotatedPngBytes: new Uint8Array([137, 80, 78, 71]),
  });

  assert.equal(artifacts.files.metrics.file.name, "synthetic-calibration-film_film_ruler_metrics.csv");
  assert.equal(artifacts.files.annotated.file.name, "synthetic-calibration-film_annotated.png");
  assert.equal(artifacts.files.provenance.file.name, "synthetic-calibration-film_provenance.json");
  assert.match(artifacts.csvText, /seg_p1_p2,Segment \|P1-P2\|,Segments,30,mm,150/);
  assert.match(artifacts.csvText, /seg_p2_p3,Segment \|P2-P3\|,Segments,40,mm,200/);
  assert.match(artifacts.csvText, /seg_p1_p3,Chord \|P1-P3\|,Segments,50,mm,250/);
  assert.match(artifacts.csvText, /angle_p1_p2_p3,Interior angle ∠P1-P2-P3,Angles,90,deg/);
  assert.equal(artifacts.record.app, "dental-film-ruler");
  assert.equal(artifacts.record.results.anglesDeg.p1p2p3, 90);
  assert.equal(artifacts.record.parameters.referencePlane, "object");
});

test("auto-generated extra polyline points are included in review tracking and flagged until placed", () => {
  const activeIds = activeReviewPointIds({
    calibrationMode: "none",
    extraPoints: [{ id: "P4", x: 320, y: 210 }],
  });
  assert.deepEqual(activeIds, ["P1", "P2", "P3", "P4"]);

  const beforePlace = summarizeLandmarkReview(activeIds, new Set(["P1", "P2", "P3"]), {
    itemLabel: "point",
    itemPlural: "points",
  });
  assert.equal(beforePlace.hasUntouched, true);
  assert.deepEqual(beforePlace.untouchedLandmarks, ["P4"]);

  const afterPlace = summarizeLandmarkReview(activeIds, new Set(["P1", "P2", "P3", "P4"]), {
    itemLabel: "point",
    itemPlural: "points",
  });
  assert.equal(afterPlace.hasUntouched, false);
  assert.equal(afterPlace.warning, null);
});
