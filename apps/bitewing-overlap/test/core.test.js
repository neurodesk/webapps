// Pure Node unit tests for bitewing interproximal overlap geometry, QC grading,
// mm calibration provenance, radiopacity boost confirmation, and synthetic phantom oracle.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  calibrationFromDicomMeta,
  calibrationFromPixelsPerMm,
  decodePngRadiograph,
  generateBitewingPhantom,
  uncalibrated,
} from "@neurodesk/dental-core";
import { buildPhantomPreset } from "../src/config.js";
import {
  analyzeBitewingOverlap,
  analyzeContact,
  gradeOverlap,
  resolveCalibration,
} from "../src/core/overlap.js";
import { buildViewerOverlays } from "../src/display.js";
import { buildOverlapCsv, buildProvenanceRecord } from "../src/outputs.js";

test("bitewing live and exported ruler labels require active ruler calibration", () => {
  const ruler = { p1: { x: 10, y: 30 }, p2: { x: 70, y: 30 }, knownMm: 10 };
  const options = { showRuler: true, ruler, rulerPlaced: true };
  const active = resolveCalibration({ calibrationMode: "ruler", ruler, knownMm: 12 });
  for (const result of [null, { contacts: [] }]) {
    for (const calibration of [uncalibrated(), calibrationFromPixelsPerMm(4)]) {
      const [bar] = buildViewerOverlays([], result, { ...options, calibration });
      assert.match(bar.label, /60\.0 px/);
      assert.doesNotMatch(bar.label, /mm/);
    }
    const [bar] = buildViewerOverlays([], result, { ...options, calibration: active });
    assert.equal(bar.label, "12 mm (60.0 px)");
  }
});

test("disjoint, touching, and overlapping intervals compute exact spans, overlap, gap, and normalized percentages", () => {
  const cal = calibrationFromPixelsPerMm(10); // 10 px/mm

  // 1. Disjoint (open contact with 4 px = 0.4 mm gap)
  const disjoint = analyzeContact(
    {
      id: "c1",
      toothAFdi: 46,
      toothBFdi: 45,
      arch: "lower",
      aLeft: { x: 100, y: 200 },
      aRight: { x: 200, y: 200 },
      bLeft: { x: 204, y: 200 },
      bRight: { x: 294, y: 200 },
    },
    { calibration: cal, axisMode: "horizontal", notation: "fdi" },
  );
  assert.equal(disjoint.spanAPx, 100);
  assert.equal(disjoint.spanBPx, 90);
  assert.equal(disjoint.overlapPx, 0);
  assert.equal(disjoint.overlapMm, 0);
  assert.equal(disjoint.gapPx, 4);
  assert.ok(Math.abs(disjoint.gapMm - 0.4) < 1e-9);
  assert.equal(disjoint.normalizedByMinPct, 0);
  assert.equal(disjoint.normalizedByMeanPct, 0);
  assert.equal(disjoint.grade, "open");

  // 2. Touching (exact boundary contact: 0 overlap, 0 gap -> open)
  const touching = analyzeContact(
    {
      id: "c2",
      toothAFdi: 45,
      toothBFdi: 44,
      arch: "lower",
      aLeft: { x: 100, y: 200 },
      aRight: { x: 200, y: 200 },
      bLeft: { x: 200, y: 200 },
      bRight: { x: 300, y: 200 },
    },
    { calibration: cal, axisMode: "horizontal", notation: "fdi" },
  );
  assert.equal(touching.spanAPx, 100);
  assert.equal(touching.spanBPx, 100);
  assert.equal(touching.overlapPx, 0);
  assert.equal(touching.gapPx, 0);
  assert.equal(touching.normalizedByMinPct, 0);
  assert.equal(touching.grade, "open");

  // 3. Minimal overlap (3 px = 0.3 mm, 3% of min span -> minimal)
  const minimal = analyzeContact(
    {
      id: "c3",
      toothAFdi: 16,
      toothBFdi: 15,
      arch: "upper",
      aLeft: { x: 100, y: 120 },
      aRight: { x: 200, y: 120 },
      bLeft: { x: 197, y: 120 },
      bRight: { x: 297, y: 120 },
    },
    { calibration: cal, axisMode: "local", notation: "fdi" },
  );
  assert.equal(minimal.overlapPx, 3);
  assert.ok(Math.abs(minimal.overlapMm - 0.3) < 1e-9);
  assert.equal(minimal.gapPx, 0);
  assert.ok(Math.abs(minimal.normalizedByMinPct - 3) < 1e-9);
  assert.equal(minimal.grade, "minimal");

  // 4. Moderate overlap (12 px = 1.2 mm, 12% -> moderate)
  const moderate = analyzeContact(
    {
      id: "c4",
      toothAFdi: 45,
      toothBFdi: 44,
      arch: "lower",
      aLeft: { x: 320, y: 310 },
      aRight: { x: 420, y: 310 },
      bLeft: { x: 408, y: 310 },
      bRight: { x: 508, y: 310 },
    },
    { calibration: cal, axisMode: "local", notation: "fdi" },
  );
  assert.equal(moderate.overlapPx, 12);
  assert.ok(Math.abs(moderate.overlapMm - 1.2) < 1e-9);
  assert.ok(Math.abs(moderate.normalizedByMinPct - 12) < 1e-9);
  assert.equal(moderate.grade, "moderate");

  // 5. Severe overlap (24 px = 2.4 mm on 110 px crowns -> 21.82% -> severe)
  const severe = analyzeContact(
    {
      id: "c5",
      toothAFdi: 16,
      toothBFdi: 15,
      arch: "upper",
      aLeft: { x: 140, y: 155 },
      aRight: { x: 250, y: 155 },
      bLeft: { x: 226, y: 155 },
      bRight: { x: 336, y: 155 },
    },
    { calibration: cal, axisMode: "local", notation: "fdi" },
  );
  assert.equal(severe.overlapPx, 24);
  assert.ok(Math.abs(severe.overlapMm - 2.4) < 1e-9);
  assert.ok(Math.abs(severe.normalizedByMinPct - (24 / 110) * 100) < 1e-9);
  assert.equal(severe.grade, "severe");
  assert.match(severe.qcNote, /heuristic QC band/i);
  assert.doesNotMatch(severe.qcNote, /retake/i);
});

test("collapsed zero-width or sub-2px crown spans are graded invalid and excluded from openCount", () => {
  const cal = calibrationFromPixelsPerMm(10);

  // Coincident endpoints on Tooth A (0 px span)
  const collapsedA = {
    id: "collapsed-a",
    toothAFdi: 46,
    toothBFdi: 45,
    arch: "lower",
    aLeft: { x: 150, y: 200 },
    aRight: { x: 150, y: 200 },
    bLeft: { x: 200, y: 200 },
    bRight: { x: 300, y: 200 },
  };
  const single = analyzeContact(collapsedA, { calibration: cal, axisMode: "horizontal" });
  assert.equal(single.spanAPx, 0);
  assert.equal(single.spanBPx, 100);
  assert.equal(single.grade, "invalid");
  assert.notEqual(single.grade, "open");
  assert.match(single.qcNote, /collapsed crown span/i);
  assert.equal(single.overlapPx, 0);
  assert.equal(single.overlapMm, null);
  assert.equal(single.gapMm, null);

  // Sub-2px span on Tooth B (1.5 px)
  const narrowB = {
    id: "narrow-b",
    toothAFdi: 45,
    toothBFdi: 44,
    arch: "lower",
    aLeft: { x: 100, y: 200 },
    aRight: { x: 200, y: 200 },
    bLeft: { x: 210, y: 200 },
    bRight: { x: 211.5, y: 200 },
  };
  const openValid = {
    id: "valid-open",
    toothAFdi: 16,
    toothBFdi: 15,
    arch: "upper",
    aLeft: { x: 100, y: 120 },
    aRight: { x: 200, y: 120 },
    bLeft: { x: 205, y: 120 },
    bRight: { x: 305, y: 120 },
  };

  const batch = analyzeBitewingOverlap({
    gray: new Float32Array(640 * 480),
    width: 640,
    height: 480,
    contacts: [collapsedA, narrowB, openValid],
    calibration: cal,
    settings: { axisMode: "horizontal", notation: "fdi", bandHalfPx: 12 },
  });
  assert.equal(batch.summary.contactCount, 3);
  assert.equal(batch.summary.openCount, 1);
  assert.equal(batch.summary.invalidCount, 2);
  assert.equal(batch.summary.severeOverlapFlag, false);
  assert.equal(batch.summary.overallGrade, "invalid");

  const csv = buildOverlapCsv(batch);
  assert.match(csv, /collapsed-a,46–45,46–45,lower,horizontal,0,100,0,10,,,,,,,invalid,,,,n\/a,/);

  const prov = buildProvenanceRecord(batch, { name: "test.png", format: "png" }, { contacts: [collapsedA, narrowB, openValid] });
  assert.ok(prov.warnings.some((w) => /collapsed projected crown span/i.test(w)));
});

test("local occlusal axis preserves true overlap on rotated bitewing crowns", () => {
  const theta = (30 * Math.PI) / 180;
  const ux = Math.cos(theta);
  const uy = Math.sin(theta);
  const pt = (t) => ({ x: 100 + t * ux, y: 100 + t * uy });

  const contact = {
    id: "rot",
    toothAFdi: 46,
    toothBFdi: 45,
    arch: "lower",
    aLeft: pt(0),
    aRight: pt(100),
    bLeft: pt(85),
    bRight: pt(185),
  };

  const localRes = analyzeContact(contact, {
    calibration: calibrationFromPixelsPerMm(10),
    axisMode: "local",
  });
  const horizRes = analyzeContact(contact, {
    calibration: calibrationFromPixelsPerMm(10),
    axisMode: "horizontal",
  });

  // Along the rotated local occlusal axis, exact span = 100 px and exact overlap = 15 px (1.5 mm).
  assert.ok(Math.abs(localRes.spanAPx - 100) < 1e-6);
  assert.ok(Math.abs(localRes.spanBPx - 100) < 1e-6);
  assert.ok(Math.abs(localRes.overlapPx - 15) < 1e-6);
  assert.ok(Math.abs(localRes.overlapMm - 1.5) < 1e-6);
  assert.ok(Math.abs(localRes.axisAngleDeg - 30) < 1e-6);

  // Horizontal projection foreshortens by cos(30°).
  assert.ok(Math.abs(horizRes.overlapPx - 15 * Math.cos(theta)) < 1e-6);
});

test("calibration resolution handles manual px/mm, two-point ruler, DICOM metadata, and uncalibrated", () => {
  const manual = resolveCalibration({ calibrationMode: "auto", pixelsPerMm: 8 });
  assert.equal(manual.kind, "manual-px-per-mm");
  assert.equal(manual.pixelsPerMm, 8);

  const ruler = resolveCalibration({
    calibrationMode: "ruler",
    knownMm: 10,
    ruler: { p1: { x: 500, y: 36 }, p2: { x: 600, y: 36 } },
    rulerPlaced: true,
  });
  assert.equal(ruler.kind, "ruler");
  assert.equal(ruler.pixelsPerMm, 10);

  // Untouched default ruler does not count as spatial calibration and omits physical mm overlay label
  const untouchedRuler = resolveCalibration({
    calibrationMode: "ruler",
    knownMm: 10,
    ruler: { p1: { x: 500, y: 36 }, p2: { x: 600, y: 36 } },
    rulerPlaced: false,
  });
  assert.equal(untouchedRuler.kind, "none");
  assert.equal(untouchedRuler.pixelsPerMm, null);
  assert.match(untouchedRuler.note, /default template positions/i);

  const rulerArg = { p1: { x: 500, y: 36 }, p2: { x: 600, y: 36 }, knownMm: 10 };
  const unplacedOverlay = buildViewerOverlays([], null, { showRuler: true, ruler: rulerArg, rulerPlaced: false });
  assert.equal(unplacedOverlay.length, 1);
  assert.doesNotMatch(unplacedOverlay[0].label, /10 mm/);
  assert.match(unplacedOverlay[0].label, /not placed/i);

  const placedOverlay = buildViewerOverlays([], null, {
    showRuler: true, ruler: rulerArg, rulerPlaced: true, calibration: ruler,
  });
  assert.match(placedOverlay[0].label, /10 mm/);

  const uncalCsv = buildOverlapCsv({
    contacts: [],
    calibrated: false,
    calibration: untouchedRuler,
  });
  assert.match(uncalCsv, /calibration_provenance.*default template positions/i);

  const dicomCal = calibrationFromDicomMeta({ pixelSpacing: [0.05, 0.05] }); // 20 px/mm
  const autoDicom = resolveCalibration({
    calibrationMode: "auto",
    pixelsPerMm: 0,
    dicomCalibration: dicomCal,
  });
  assert.equal(autoDicom.kind, "dicom-pixel-spacing");
  assert.equal(autoDicom.pixelsPerMm, 20);

  const none = resolveCalibration({
    calibrationMode: "none",
    pixelsPerMm: 10,
    dicomCalibration: dicomCal,
  });
  assert.equal(none.kind, "none");
  assert.equal(none.pixelsPerMm, null);

  // Uncalibrated contact reports null mm values (never synthesized).
  const uncalContact = analyzeContact(
    {
      id: "u1",
      toothAFdi: 46,
      toothBFdi: 45,
      aLeft: { x: 0, y: 100 },
      aRight: { x: 100, y: 100 },
      bLeft: { x: 90, y: 100 },
      bRight: { x: 190, y: 100 },
    },
    { calibration: uncalibrated() },
  );
  assert.equal(uncalContact.overlapPx, 10);
  assert.equal(uncalContact.overlapMm, null);
  assert.equal(uncalContact.spanAMm, null);
});

test("gradeOverlap obeys mm and percentage thresholds", () => {
  assert.equal(gradeOverlap({ overlapPx: 0, overlapMm: 0, normalizedByMinPct: 0 }).grade, "open");
  assert.equal(gradeOverlap({ overlapPx: 4, overlapMm: 0.4, normalizedByMinPct: 4 }).grade, "minimal");
  assert.equal(gradeOverlap({ overlapPx: 4, overlapMm: 0.4, normalizedByMinPct: 6 }).grade, "minimal");
  assert.equal(gradeOverlap({ overlapPx: 12, overlapMm: 1.2, normalizedByMinPct: 12 }).grade, "moderate");
  assert.equal(gradeOverlap({ overlapPx: 24, overlapMm: 2.4, normalizedByMinPct: 21.8 }).grade, "severe");
});

test("synthetic bitewing phantom matches exact ground truth and radiopacity boost confirmation", async () => {
  const phantom = generateBitewingPhantom();
  const decoded = await decodePngRadiograph(phantom.png);
  const preset = buildPhantomPreset();
  const calibration = resolveCalibration({
    calibrationMode: "auto",
    pixelsPerMm: preset.pixelsPerMm,
  });

  const result = analyzeBitewingOverlap({
    gray: decoded.gray,
    width: decoded.width,
    height: decoded.height,
    contacts: preset.contacts,
    calibration,
    settings: { axisMode: "local", notation: "fdi", bandHalfPx: 12 },
  });

  assert.equal(result.calibrated, true);
  assert.equal(result.contacts.length, 3);

  // c1 (46-45): 0 px overlap, 4 px (0.4 mm) gap, open
  const [c1, c2, c3] = result.contacts;
  assert.equal(c1.pairLabelFdi, "46–45");
  assert.equal(c1.overlapPx, 0);
  assert.equal(c1.gapPx, 4);
  assert.ok(Math.abs(c1.gapMm - 0.4) < 1e-9);
  assert.equal(c1.grade, "open");
  assert.equal(c1.intensityBoostRatio, null);
  assert.equal(c1.radiopacityConfirmed, false);

  // c2 (45-44): 12 px (1.2 mm) moderate overlap + bright radiopacity summation boost
  assert.equal(c2.pairLabelFdi, "45–44");
  assert.equal(c2.overlapPx, 12);
  assert.ok(Math.abs(c2.overlapMm - 1.2) < 1e-9);
  assert.equal(c2.grade, "moderate");
  assert.ok(c2.intensityBoostRatio > 1.5, `Expected strong overlap boost, got ${c2.intensityBoostRatio}`);
  assert.equal(c2.radiopacityConfirmed, true);

  // c3 (16-15): 24 px (2.4 mm) severe overlap + bright radiopacity summation boost
  assert.equal(c3.pairLabelFdi, "16–15");
  assert.equal(c3.overlapPx, 24);
  assert.ok(Math.abs(c3.overlapMm - 2.4) < 1e-9);
  assert.equal(c3.grade, "severe");
  assert.ok(c3.intensityBoostRatio > 1.5, `Expected strong overlap boost, got ${c3.intensityBoostRatio}`);
  assert.equal(c3.radiopacityConfirmed, true);

  assert.equal(result.summary.openCount, 1);
  assert.equal(result.summary.moderateCount, 1);
  assert.equal(result.summary.severeCount, 1);
  assert.equal(result.summary.invalidCount, 0);
  assert.equal(result.summary.severeOverlapFlag, true);
  assert.equal("retakeRecommended" in result.summary, false);
  assert.equal(result.summary.overallGrade, "severe");

  // CSV and JSON provenance serialization
  const csv = buildOverlapCsv(result);
  assert.match(csv, /^contact_id,pair_fdi,pair_display,/);
  assert.match(csv, /c1,46–45,46–45,lower,local,100,90,10,9,0,0,4,0\.4,0,0,open,/);
  assert.match(csv, /c2,45–44,45–44,lower,local,100,100,10,10,12,1\.2,0,0,12,12,moderate,/);
  assert.match(csv, /c3,16–15,16–15,upper,local,110,110,11,11,24,2\.4,0,0,21\.82,21\.82,severe,/);

  const prov = buildProvenanceRecord(
    result,
    { name: phantom.name, format: "png" },
    { contacts: preset.contacts, ruler: preset.ruler },
  );
  assert.equal(prov.app, "bitewing-overlap");
  assert.equal(prov.calibration.pixelsPerMm, 10);
  assert.equal(prov.results.contacts.length, 3);
  assert.equal(prov.results.summary.severeOverlapFlag, true);
  assert.equal("retakeRecommended" in prov.results.summary, false);
  assert.ok(prov.warnings.every((w) => !/retake/i.test(w)));
});
