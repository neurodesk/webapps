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
import { CLINICAL_AARIZ_LANDMARKS, readSettings } from "../src/config.js";

const phantom = generateLateralCephPhantom();
const truthLandmarks = phantom.truth.landmarks;

function mapById(measures) {
  return Object.fromEntries(measures.map((m) => [m.id, m]));
}

test("computes all 24 cephalometric measures accurately on calibrated synthetic phantom", () => {
  const cal = resolveCalibration({ pixelsPerMm: phantom.truth.pixelsPerMm });
  assert.equal(cal.kind, "manual-px-per-mm");
  assert.equal(cal.pixelsPerMm, 2.0);

  const analysis = computeCephalometricAnalysis(truthLandmarks, cal, { preset: "all" });
  assert.equal(analysis.calibrated, true);
  assert.equal(analysis.landmarkCount, 21);
  assert.equal(analysis.measures.length, CEPH_MEASURE_SPECS.length);
  assert.equal(analysis.measures.length, 24);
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

  // McNamara: true Co-A, Co-Gn, and Maxillomandibular Differential (Co-Gn - Co-A)
  assert.equal(byId.co_a.unit, "mm");
  assert.equal(byId.co_a.norm, 94.0);
  assert.equal(byId.co_a.sd, 5.0);
  assert.ok(Math.abs(byId.co_a.value - 87.73) < 0.05);
  assert.equal(byId.co_gn.unit, "mm");
  assert.equal(byId.co_gn.norm, 122.0);
  assert.equal(byId.co_gn.sd, 6.0);
  assert.ok(Math.abs(byId.co_gn.value - 120.60) < 0.05);
  assert.equal(byId.mm_diff.unit, "mm");
  assert.equal(byId.mm_diff.norm, 28.0);
  assert.equal(byId.mm_diff.sd, 4.0);
  assert.ok(Math.abs(byId.mm_diff.value - (byId.co_gn.value - byId.co_a.value)) < 1e-9);
  assert.ok(Math.abs(byId.mm_diff.value - 32.88) < 0.05);
  assert.equal(byId.n_perp_a.unit, "mm");
  assert.ok(Math.abs(byId.n_perp_a.value - 1.5) < 0.05);
  assert.equal(byId.n_perp_pg.unit, "mm");
  assert.ok(Math.abs(byId.n_perp_pg.value - (-1.5)) < 0.05);
  assert.equal(byId.lafh.unit, "mm");
  assert.ok(Math.abs(byId.lafh.value - 75.19) < 0.1);

  // Jarabak: true Saddle Angle (N-S-Ar, 123 ± 5°) and separate Cranial Base Angle (N-S-Ba, no Jarabak norm)
  assert.equal(byId.saddle_angle.label, "Saddle Angle (N–S–Ar)");
  assert.equal(byId.saddle_angle.norm, 123.0);
  assert.equal(byId.saddle_angle.sd, 5.0);
  assert.ok(Math.abs(byId.saddle_angle.value - 119.54) < 0.05);
  assert.ok(Number.isFinite(byId.saddle_angle.zScore));

  assert.equal(byId.cranial_base_angle.label, "Cranial Base Angle (N–S–Ba)");
  assert.equal(byId.cranial_base_angle.norm, null);
  assert.equal(byId.cranial_base_angle.sd, null);
  assert.equal(byId.cranial_base_angle.zScore, null);
  assert.equal(byId.cranial_base_angle.status, "measured");
  assert.ok(Math.abs(byId.cranial_base_angle.value - 136.75) < 0.05);

  assert.equal(byId.pfh_afh_ratio.unit, "%");
  assert.ok(byId.pfh_afh_ratio.value > 60 && byId.pfh_afh_ratio.value < 85);

  // Jacobson Wits appraisal
  assert.equal(byId.wits.unit, "mm");
  assert.ok(byId.wits.value > 3.5 && byId.wits.value < 4.5);

  // Medium-face composite & pooled adult norms transparency in labels/citations
  for (const compositeId of ["co_a", "co_gn", "mm_diff"]) {
    assert.match(byId[compositeId].label, /medium-face composite/i);
    assert.match(byId[compositeId].citation, /medium-face composite/i);
  }
  for (const pooledId of ["n_perp_pg", "lafh", "wits"]) {
    assert.match(byId[pooledId].label, /pooled adult/i, `${pooledId} label should note pooled adult`);
    assert.match(byId[pooledId].citation, /pooled adult/i, `${pooledId} citation should note pooled adult`);
  }

  // Every calibrated measure that declares a norm has a finite Z-score
  for (const m of analysis.measures) {
    if (m.norm !== null && m.sd !== null) {
      assert.ok(Number.isFinite(m.zScore), `expected finite zScore for ${m.id}`);
    } else {
      assert.equal(m.zScore, null, `expected null zScore when norm is absent for ${m.id}`);
    }
  }
});

test("uncalibrated mode (pixelsPerMm = 0) keeps linear measures in px and never fabricates mm", () => {
  const cal = resolveCalibration({ pixelsPerMm: 0 });
  assert.equal(cal.kind, "none");
  assert.equal(cal.pixelsPerMm, null);

  const analysis = computeCephalometricAnalysis(truthLandmarks, cal, { preset: "all" });
  assert.equal(analysis.calibrated, false);
  const byId = mapById(analysis.measures);

  for (const linearId of ["u1_na_mm", "l1_nb_mm", "co_a", "co_gn", "mm_diff", "n_perp_a", "n_perp_pg", "lafh", "wits"]) {
    assert.equal(byId[linearId].unit, "px", `${linearId} must remain in px`);
    assert.equal(byId[linearId].zScore, null, `${linearId} must not fabricate mm Z-score`);
    assert.equal(byId[linearId].status, "uncalibrated-px");
  }
  // Angular and ratio measures remain calibrated-independent and still report Z-scores
  assert.equal(byId.sna.unit, "deg");
  assert.ok(Number.isFinite(byId.sna.zScore));
  assert.equal(byId.saddle_angle.unit, "deg");
  assert.ok(Number.isFinite(byId.saddle_angle.zScore));
  assert.equal(byId.cranial_base_angle.unit, "deg");
  assert.equal(byId.cranial_base_angle.zScore, null);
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

test("swapping OP1 and OP2 leaves Wits appraisal (AO–BO) identical for right- and left-facing cephalograms", () => {
  const cal = resolveCalibration({ pixelsPerMm: 2.0 });
  const baseRight = computeCephalometricAnalysis(truthLandmarks, cal, { preset: "all" });
  const swappedRight = computeCephalometricAnalysis(
    {
      ...truthLandmarks,
      OP1: truthLandmarks.OP2,
      OP2: truthLandmarks.OP1,
    },
    cal,
    { preset: "all" },
  );
  assert.ok(
    Math.abs(baseRight.summary.wits - swappedRight.summary.wits) < 1e-9,
    `right-facing Wits changed on OP1/OP2 swap: ${baseRight.summary.wits} vs ${swappedRight.summary.wits}`,
  );

  const mirrored = {};
  for (const [id, pt] of Object.entries(truthLandmarks)) {
    mirrored[id] = { x: phantom.width - pt.x, y: pt.y };
  }
  const baseLeft = computeCephalometricAnalysis(mirrored, cal, { preset: "all" });
  const swappedLeft = computeCephalometricAnalysis(
    {
      ...mirrored,
      OP1: mirrored.OP2,
      OP2: mirrored.OP1,
    },
    cal,
    { preset: "all" },
  );
  assert.ok(
    Math.abs(baseLeft.summary.wits - swappedLeft.summary.wits) < 1e-9,
    `left-facing Wits changed on OP1/OP2 swap: ${baseLeft.summary.wits} vs ${swappedLeft.summary.wits}`,
  );
  assert.ok(Math.abs(baseRight.summary.wits - swappedLeft.summary.wits) < 1e-6);
});

test("all analysis presets return their expected measurement subsets", () => {
  const cal = resolveCalibration({ pixelsPerMm: 2.0 });
  const expectIds = {
    steiner: ["sna", "snb", "anb", "sn_gogn", "u1_na_deg", "u1_na_mm", "l1_nb_deg", "l1_nb_mm", "interincisal", "wits"],
    tweed: ["fma", "impa", "fmia"],
    downs: ["interincisal", "facial_angle", "y_axis", "fma"],
    mcnamara: ["co_a", "co_gn", "mm_diff", "n_perp_a", "n_perp_pg", "lafh"],
    jarabak: ["saddle_angle", "cranial_base_angle", "pfh_afh_ratio"],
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
  assert.ok(overlays.length >= 17);
  const lmList = viewerLandmarksList(truthLandmarks, {
    rulerP1: phantom.truth.ruler.p1,
    rulerP2: phantom.truth.ruler.p2,
  });
  assert.equal(lmList.length, 23); // 21 anatomical + R1 + R2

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

test("anisotropic DICOM pixel spacing preserves exact physical angles, distances, and anisotropy warning", () => {
  const isoCal = calibrationFromDicomMeta({ pixelSpacing: [0.5, 0.5] });
  const isoRes = computeCephalometricAnalysis(truthLandmarks, isoCal, { preset: "all" });

  // Halve y coordinates to simulate 2:1 row anisotropy (row=1.0 mm/px, col=0.5 mm/px)
  const squashed = {};
  for (const [id, pt] of Object.entries(truthLandmarks)) {
    squashed[id] = { x: pt.x, y: pt.y * 0.5 };
  }
  const anisoMetaCal = calibrationFromDicomMeta({ pixelSpacing: [1.0, 0.5] });
  const resolved = resolveCalibration({ pixelsPerMm: 0, dicomCalibration: anisoMetaCal });
  assert.equal(resolved.anisotropic, true);
  assert.match(resolved.note, /anisotropic/i);

  const anisoRes = computeCephalometricAnalysis(squashed, resolved, { preset: "all" });
  assert.equal(anisoRes.calibrated, true);
  assert.equal(anisoRes.anisotropic, true);
  assert.ok(anisoRes.warnings.some((w) => /anisotropic/i.test(w)));

  const isoMap = mapById(isoRes.measures);
  const anisoMap = mapById(anisoRes.measures);
  for (const spec of CEPH_MEASURE_SPECS) {
    assert.ok(
      Math.abs(isoMap[spec.id].value - anisoMap[spec.id].value) < 1e-6,
      `anisotropic mismatch for ${spec.id}: iso=${isoMap[spec.id].value}, aniso=${anisoMap[spec.id].value}`,
    );
  }
  assert.equal(anisoRes.summary.skeletalClass, isoRes.summary.skeletalClass);

  const { landmarksPayload, csvText, record } = buildOutputFiles(anisoRes, {
    inputName: "ceph_aniso.dcm",
    width: phantom.width,
    height: Math.round(phantom.height / 2),
    format: "dicom",
    landmarks: squashed,
    landmarkReview: {
      status: "template-unreviewed",
      placedCount: 0,
      totalCount: 21,
      untouchedLandmarks: ["S", "N"],
      hasUntouched: true,
      warning: "Template positions, not reviewed: S, N",
    },
    settings: readSettings({ preset: "all", pixelsPerMm: 0 }),
    annotatedPngBytes: phantom.png,
  });
  assert.ok(Math.abs(landmarksPayload.landmarks.S.yMm - truthLandmarks.S.y * 0.5) < 1e-2);
  assert.equal(landmarksPayload.landmarkReview.status, "template-unreviewed");
  assert.equal(record.results.landmarkReview.status, "template-unreviewed");
  assert.match(csvText, /landmark_review.*template-unreviewed/);
});

test("anisotropic DICOM preserves row/col aspect ratio when manual scale or 2-point ruler is given, while isotropic DICOM stays unwarned", () => {
  const isoCal = calibrationFromDicomMeta({ pixelSpacing: [0.1, 0.1] });
  const isoRes = computeCephalometricAnalysis(truthLandmarks, isoCal, { preset: "all" });
  const isoMap = mapById(isoRes.measures);

  // Simulate row=0.2 mm/px, col=0.1 mm/px (y compressed 2x relative to x)
  const squashed = {};
  for (const [id, pt] of Object.entries(truthLandmarks)) {
    squashed[id] = { x: pt.x, y: pt.y * 0.5 };
  }
  const anisoDicom = calibrationFromDicomMeta({ pixelSpacing: [0.2, 0.1] });

  // 1. Typed manual scale (10 px/mm along columns) keeps 2:1 row/col ratio and matches all 24 measures
  const manualCal = resolveCalibration({ pixelsPerMm: 10, dicomCalibration: anisoDicom });
  assert.equal(manualCal.anisotropic, true);
  assert.ok(Math.abs(manualCal.rowMmPerPx - 0.2) < 1e-9);
  assert.ok(Math.abs(manualCal.colMmPerPx - 0.1) < 1e-9);
  const manualRes = computeCephalometricAnalysis(squashed, manualCal, { preset: "all" });
  assert.ok(manualRes.warnings.some((w) => /anisotropic/i.test(w)));
  const manualMap = mapById(manualRes.measures);
  for (const spec of CEPH_MEASURE_SPECS) {
    assert.ok(
      Math.abs(manualMap[spec.id].value - isoMap[spec.id].value) < 1e-6,
      `manual anisotropic mismatch for ${spec.id}`,
    );
  }

  // 2. 2-point ruler (vertical 30 mm = 150 row px at 0.2 mm/row) preserves aspect ratio and matches all 24 measures
  const rulerCal = resolveCalibration({
    rulerP1: { x: 10, y: 10 },
    rulerP2: { x: 10, y: 160 },
    knownMm: 30,
    dicomCalibration: anisoDicom,
  });
  assert.equal(rulerCal.anisotropic, true);
  assert.ok(Math.abs(rulerCal.rowMmPerPx - 0.2) < 1e-9);
  assert.ok(Math.abs(rulerCal.colMmPerPx - 0.1) < 1e-9);
  const rulerRes = computeCephalometricAnalysis(squashed, rulerCal, { preset: "all" });
  assert.ok(rulerRes.warnings.some((w) => /anisotropic/i.test(w)));
  const rulerMap = mapById(rulerRes.measures);
  for (const spec of CEPH_MEASURE_SPECS) {
    assert.ok(
      Math.abs(rulerMap[spec.id].value - isoMap[spec.id].value) < 1e-6,
      `ruler anisotropic mismatch for ${spec.id}`,
    );
  }

  // 3. Control: isotropic DICOM with manual scale or ruler stays isotropic with no anisotropy warning
  const isoManual = resolveCalibration({ pixelsPerMm: 10, dicomCalibration: isoCal });
  assert.equal(Boolean(isoManual.anisotropic), false);
  const isoManualRes = computeCephalometricAnalysis(truthLandmarks, isoManual, { preset: "all" });
  assert.equal(isoManualRes.warnings.some((w) => /anisotropic/i.test(w)), false);
});

test("calibrated Aariz clinical starter landmarks reproduce skeletal Class II cephalometry at 10 px/mm", () => {
  const cal = resolveCalibration({ pixelsPerMm: 10.0 });
  const res = computeCephalometricAnalysis(CLINICAL_AARIZ_LANDMARKS, cal, { preset: "all" });
  const byId = mapById(res.measures);

  assert.equal(res.facing, "right");
  assert.equal(res.summary.skeletalClass, "Class II");
  assert.ok(byId.sna.value >= 86 && byId.sna.value <= 93, `SNA=${byId.sna.value}`);
  assert.ok(byId.snb.value >= 80 && byId.snb.value <= 87, `SNB=${byId.snb.value}`);
  assert.ok(byId.anb.value >= 4 && byId.anb.value <= 9, `ANB=${byId.anb.value}`);
  assert.ok(byId.fma.value >= 12 && byId.fma.value <= 25, `FMA=${byId.fma.value}`);
});
