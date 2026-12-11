// Pure Node unit tests for Ceph Tracer's cephalometric geometry, calibration provenance,
// multi-school analyses, orientation invariance, and output serializers.
import { test } from "node:test";
import assert from "node:assert/strict";
import { generateLateralCephPhantom } from "@neurodesk/dental-core/phantoms";
import { calibrationFromDicomMeta } from "@neurodesk/dental-core/calibration";
import {
  CEPH_MEASURE_SPECS,
  buildCephalometricOverlays,
  classifySkeletalAnb,
  computeCephalometricAnalysis,
  detectFacingSign,
  resolveCalibration,
  viewerLandmarksList,
} from "../src/core/cephalometry.js";
import { buildOutputFiles } from "../src/outputs.js";
import { readSettings } from "../src/config.js";

const phantom = generateLateralCephPhantom();
const truthLandmarks = phantom.truth.landmarks;

function mapById(measures) {
  return Object.fromEntries(measures.map((m) => [m.id, m]));
}

test("computes all 21 cephalometric measures accurately on calibrated synthetic phantom", () => {
  const cal = resolveCalibration({ pixelsPerMm: phantom.truth.pixelsPerMm });
  assert.equal(cal.kind, "manual-px-per-mm");
  assert.equal(cal.pixelsPerMm, 2.0);

  const analysis = computeCephalometricAnalysis(truthLandmarks, cal, { preset: "all" });
  assert.equal(analysis.calibrated, true);
  assert.equal(analysis.landmarkCount, 19);
  assert.equal(analysis.measures.length, CEPH_MEASURE_SPECS.length);
  assert.equal(analysis.facing, "right");

  const byId = mapById(analysis.measures);

  // Steiner: SNA, SNB, ANB = SNA - SNB
  assert.ok(byId.sna.value > 80 && byId.sna.value < 90);
  assert.ok(byId.snb.value > 78 && byId.snb.value < 88);
  assert.ok(Math.abs(byId.anb.value - (byId.sna.value - byId.snb.value)) < 1e-9);
  assert.ok(byId.sn_gogn.value > 15 && byId.sn_gogn.value < 35);
  assert.ok(byId.u1_na_deg.value > 0);
  assert.equal(byId.u1_na_mm.unit, "mm");
  assert.ok(byId.u1_na_mm.value > 0);
  assert.ok(byId.l1_nb_deg.value > 0);
  assert.equal(byId.l1_nb_mm.unit, "mm");
  assert.ok(byId.l1_nb_mm.value > 0);
  assert.ok(byId.interincisal.value > 100 && byId.interincisal.value < 150);

  // Downs: Facial angle, Y-axis, MP-FH
  assert.ok(byId.facial_angle.value > 80 && byId.facial_angle.value < 95);
  assert.ok(byId.y_axis.value > 50 && byId.y_axis.value < 70);

  // Tweed diagnostic triangle closure: FMA + IMPA + FMIA === 180°
  const tweedSum = byId.fma.value + byId.impa.value + byId.fmia.value;
  assert.ok(Math.abs(tweedSum - 180) < 1e-9, `Tweed sum was ${tweedSum}`);

  // McNamara: calibrated mm values
  assert.equal(byId.ba_a.unit, "mm");
  assert.ok(Math.abs(byId.ba_a.value - 99.81) < 0.1);
  assert.equal(byId.n_perp_a.unit, "mm");
  assert.ok(Math.abs(byId.n_perp_a.value - 1.5) < 0.05);
  assert.equal(byId.n_perp_pg.unit, "mm");
  assert.ok(Math.abs(byId.n_perp_pg.value - (-1.5)) < 0.05);
  assert.equal(byId.lafh.unit, "mm");
  assert.ok(Math.abs(byId.lafh.value - 75.19) < 0.1);

  // Jarabak
  assert.ok(byId.saddle_angle.value > 120 && byId.saddle_angle.value < 150);
  assert.equal(byId.pfh_afh_ratio.unit, "%");
  assert.ok(byId.pfh_afh_ratio.value > 60 && byId.pfh_afh_ratio.value < 85);

  // Jacobson Wits appraisal
  assert.equal(byId.wits.unit, "mm");
  assert.ok(byId.wits.value > 3.5 && byId.wits.value < 4.5);

  // Every calibrated measure has a finite Z-score
  for (const m of analysis.measures) {
    assert.ok(Number.isFinite(m.zScore), `expected finite zScore for ${m.id}`);
  }
});

test("uncalibrated mode (pixelsPerMm = 0) keeps linear measures in px and never fabricates mm", () => {
  const cal = resolveCalibration({ pixelsPerMm: 0 });
  assert.equal(cal.kind, "none");
  assert.equal(cal.pixelsPerMm, null);

  const analysis = computeCephalometricAnalysis(truthLandmarks, cal, { preset: "all" });
  assert.equal(analysis.calibrated, false);
  const byId = mapById(analysis.measures);

  for (const linearId of ["u1_na_mm", "l1_nb_mm", "ba_a", "n_perp_a", "n_perp_pg", "lafh", "wits"]) {
    assert.equal(byId[linearId].unit, "px", `${linearId} must remain in px`);
    assert.equal(byId[linearId].zScore, null, `${linearId} must not fabricate mm Z-score`);
    assert.equal(byId[linearId].status, "uncalibrated-px");
  }
  // Angular and ratio measures remain calibrated-independent and still report Z-scores
  assert.equal(byId.sna.unit, "deg");
  assert.ok(Number.isFinite(byId.sna.zScore));
  assert.equal(byId.pfh_afh_ratio.unit, "%");
  assert.ok(Number.isFinite(byId.pfh_afh_ratio.zScore));
});

test("2-point ruler calibration and DICOM PixelSpacing calibration resolve accurately", () => {
  const rulerCal = resolveCalibration({
    rulerP1: phantom.truth.ruler.p1,
    rulerP2: phantom.truth.ruler.p2,
    knownMm: phantom.truth.ruler.knownMm,
  });
  assert.equal(rulerCal.kind, "ruler");
  assert.ok(Math.abs(rulerCal.pixelsPerMm - 2.0) < 1e-9);

  const dicomCal = calibrationFromDicomMeta({ pixelSpacing: [0.25, 0.25] });
  const resolvedDicom = resolveCalibration({ pixelsPerMm: 0, dicomCalibration: dicomCal });
  assert.equal(resolvedDicom.kind, "dicom-pixel-spacing");
  assert.ok(Math.abs(resolvedDicom.pixelsPerMm - 4.0) < 1e-9);
});

test("moving Point B posteriorly lowers SNB, increases ANB and Wits, and shifts skeletal class", () => {
  const cal = resolveCalibration({ pixelsPerMm: 2.0 });
  const base = computeCephalometricAnalysis(truthLandmarks, cal);

  // Move B posteriorly by 24 px (12 mm)
  const retroB = {
    ...truthLandmarks,
    B: { x: truthLandmarks.B.x - 24, y: truthLandmarks.B.y },
  };
  const retro = computeCephalometricAnalysis(retroB, cal);

  assert.ok(retro.summary.snb < base.summary.snb - 5);
  assert.ok(retro.summary.anb > base.summary.anb + 5);
  assert.ok(retro.summary.wits > base.summary.wits + 10);
  assert.equal(retro.summary.skeletalClass, "Class II");

  // Move B anteriorly by 26 px (13 mm) -> skeletal Class III reference range (ANB < 0)
  const progB = {
    ...truthLandmarks,
    B: { x: truthLandmarks.B.x + 26, y: truthLandmarks.B.y },
  };
  const prog = computeCephalometricAnalysis(progB, cal);
  assert.ok(prog.summary.anb < 0);
  assert.equal(prog.summary.skeletalClass, "Class III");
  assert.match(classifySkeletalAnb(-2.0).note, /not a clinical diagnosis/i);
});

test("horizontally mirrored (left-facing) cephalogram produces identical signed measures", () => {
  const cal = resolveCalibration({ pixelsPerMm: 2.0 });
  const rightFacing = computeCephalometricAnalysis(truthLandmarks, cal, { preset: "all" });

  const mirrored = {};
  for (const [id, pt] of Object.entries(truthLandmarks)) {
    mirrored[id] = { x: phantom.width - pt.x, y: pt.y };
  }
  assert.equal(detectFacingSign(mirrored), -1);
  const leftFacing = computeCephalometricAnalysis(mirrored, cal, { preset: "all" });
  assert.equal(leftFacing.facing, "left");

  const rMap = mapById(rightFacing.measures);
  const lMap = mapById(leftFacing.measures);
  for (const spec of CEPH_MEASURE_SPECS) {
    assert.ok(
      Math.abs(rMap[spec.id].value - lMap[spec.id].value) < 1e-6,
      `mismatch for ${spec.id}: right=${rMap[spec.id].value}, left=${lMap[spec.id].value}`,
    );
  }
});

test("all analysis presets return their expected measurement subsets", () => {
  const cal = resolveCalibration({ pixelsPerMm: 2.0 });
  const expectIds = {
    steiner: ["sna", "snb", "anb", "sn_gogn", "u1_na_deg", "u1_na_mm", "l1_nb_deg", "l1_nb_mm", "interincisal", "wits"],
    tweed: ["fma", "impa", "fmia"],
    downs: ["interincisal", "facial_angle", "y_axis", "fma"],
    mcnamara: ["ba_a", "n_perp_a", "n_perp_pg", "lafh"],
    jarabak: ["saddle_angle", "pfh_afh_ratio"],
  };
  for (const [preset, ids] of Object.entries(expectIds)) {
    const res = computeCephalometricAnalysis(truthLandmarks, cal, { preset });
    assert.deepEqual(res.measures.map((m) => m.id), ids, `preset ${preset}`);
  }
});

test("overlays, landmark list, and output file builders produce complete artifacts", async () => {
  const cal = resolveCalibration({ pixelsPerMm: 2.0 });
  const analysis = computeCephalometricAnalysis(truthLandmarks, cal, { preset: "all" });
  const overlays = buildCephalometricOverlays(truthLandmarks, {
    rulerP1: phantom.truth.ruler.p1,
    rulerP2: phantom.truth.ruler.p2,
    knownMm: 50,
  });
  assert.ok(overlays.length >= 14);
  const lmList = viewerLandmarksList(truthLandmarks, {
    rulerP1: phantom.truth.ruler.p1,
    rulerP2: phantom.truth.ruler.p2,
  });
  assert.equal(lmList.length, 21); // 19 anatomical + R1 + R2

  const { files, record, csvText } = buildOutputFiles(analysis, {
    inputName: phantom.name,
    width: phantom.width,
    height: phantom.height,
    format: "png",
    landmarks: truthLandmarks,
    settings: readSettings({ preset: "all", pixelsPerMm: 2 }),
    annotatedPngBytes: phantom.png,
  });

  assert.equal(files.metrics.file.name, "synthetic-lateral-ceph-t1_ceph_metrics.csv");
  assert.equal(files.landmarks.file.name, "synthetic-lateral-ceph-t1_landmarks.json");
  assert.equal(files.annotated.file.name, "synthetic-lateral-ceph-t1_annotated.png");
  assert.equal(files.provenance.file.name, "synthetic-lateral-ceph-t1_provenance.json");
  assert.match(csvText, /sna,/);
  assert.match(csvText, /wits,/);
  assert.equal(record.app, "ceph-tracer");
  assert.equal(record.results.calibrated, true);
});
