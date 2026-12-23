// Comprehensive scientific unit tests for Soft Profile (src/core/softProfile.js):
// analytic verification of Ricketts E-line, Steiner S-line, Holdaway H-angle &
// sulcus depths & soft-tissue facial angle, Merrifield tangent lip switching &
// Z-angle, nasolabial / mentolabial / facial convexity angles, vertical height
// ratios, exact left-right mirror invariance, skeletal-omitted photo mode,
// uncalibrated px mode, and deterministic synthetic phantom verification.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  calibrationFromDicomMeta,
  calibrationFromPixelsPerMm,
  generateSoftProfilePhantom,
  sha256Hex,
  uncalibrated,
} from "@neurodesk/dental-core";
import {
  CLINICAL_AARIZ_LANDMARKS,
  PHANTOM_FILENAME,
  PHANTOM_PX_PER_MM,
  PHANTOM_SHA256,
  SKELETAL_IDS,
} from "../src/config.js";
import {
  anteriorSignedDistancePx,
  buildSoftProfileOverlays,
  computeSoftProfileAnalysis,
  detectFacing,
  resolveCalibration,
  selectMerrifieldTangentLip,
} from "../src/core/softProfile.js";
import { buildMeasurementsCsv } from "../src/outputs.js";

function mirrorLandmarks(landmarks, width = 640) {
  const out = {};
  for (const [id, pt] of Object.entries(landmarks)) {
    if (!pt) continue;
    out[id] = { x: width - pt.x, y: pt.y };
  }
  return out;
}

// Construct an exact analytic vertical-line geometry at 2.0 px/mm (patient facing right)
// so every distance, angle, and ratio has an exact closed-form hand calculation.
function analyticRightFacingLandmarks() {
  // Choose Pn = (300, 200), Pgp = (300, 400) -> E-line is vertical x = 300!
  // Choose Np = (260, 100), Pgp = (300, 400) -> Np-Pgp has dx=+40, dy=+300.
  // Choose Po = (100, 150), Or = (260, 150) -> FH is strictly horizontal y = 150.
  return {
    Po: { x: 100, y: 150 },
    Or: { x: 260, y: 150 },
    N: { x: 250, y: 100 },
    B: { x: 260, y: 360 },
    Gp: { x: 260, y: 100 },
    Np: { x: 260, y: 100 },
    Pn: { x: 300, y: 200 },
    Cm: { x: 290, y: 220 },
    Sn: { x: 260, y: 220 }, // horizontal Cm->Sn (-10, 0)
    Ap: { x: 274, y: 260 },
    Ls: { x: 292, y: 280 }, // 8 px (-4.0 mm at 2 px/mm) posterior to E-line x=300
    Stms: { x: 280, y: 290 },
    Li: { x: 296, y: 310 }, // 4 px (-2.0 mm at 2 px/mm) posterior to E-line x=300
    Bp: { x: 270, y: 350 },
    Pgp: { x: 300, y: 400 },
    Mep: { x: 260, y: 430 },
  };
}

test("analytic verification of Ricketts E-line and Steiner S-line signed distances", () => {
  const lm = analyticRightFacingLandmarks();
  const cal = calibrationFromPixelsPerMm(2.0);
  const res = computeSoftProfileAnalysis(lm, cal);

  assert.equal(res.facing, "right");
  assert.equal(res.facingSign, 1);

  // E-line is exact vertical line x = 300; facing right -> anterior is +x
  // Ls.x = 292 -> -8 px -> -4.0 mm; Li.x = 296 -> -4 px -> -2.0 mm
  assert.ok(Math.abs(res.byId.e_line_ls.value - -4.0) < 1e-6);
  assert.ok(Math.abs(res.byId.e_line_li.value - -2.0) < 1e-6);
  assert.equal(res.byId.e_line_ls.unit, "mm");
  assert.equal(res.byId.e_line_ls.status, "within-1sd");

  // Push Ls anterior to E-line (x = 306 -> +6 px -> +3.0 mm)
  const protrusive = { ...lm, Ls: { x: 306, y: 280 } };
  const resProt = computeSoftProfileAnalysis(protrusive, cal);
  assert.ok(Math.abs(resProt.byId.e_line_ls.value - 3.0) < 1e-6);

  // Steiner S-line: S_mid = midpoint(Sn(260,220), Pn(300,200)) = (280, 210) to Pgp(300, 400)
  // dx = 20, dy = 190, L = hypot(20, 190)
  const sMid = { x: 280, y: 210 };
  const expectedLsSPx = anteriorSignedDistancePx(lm.Ls, sMid, lm.Pgp, 1);
  const expectedLiSPx = anteriorSignedDistancePx(lm.Li, sMid, lm.Pgp, 1);
  assert.ok(Math.abs(res.byId.s_line_ls.value - expectedLsSPx / 2.0) < 1e-6);
  assert.ok(Math.abs(res.byId.s_line_li.value - expectedLiSPx / 2.0) < 1e-6);
});

test("analytic verification of Holdaway H-angle (positive & negative), sulcus depths, and facial angle", () => {
  // Make H-line strictly vertical (Ls = (300, 280), Pgp = (300, 400)) for exact hand math!
  const cal = calibrationFromPixelsPerMm(2.0);
  const lm = {
    Po: { x: 100, y: 150 },
    Or: { x: 250, y: 150 }, // horizontal FH
    Np: { x: 270, y: 100 }, // Np->Pgp: dx=+30, dy=+300 -> atan2(30, 300) = 5.710593 deg anterior tilt
    Pn: { x: 330, y: 220 },
    Cm: { x: 315, y: 240 },
    Sn: { x: 295, y: 245 },
    Ap: { x: 290, y: 260 }, // 10 px posterior to H-line x=300 -> +5.0 mm depth
    Ls: { x: 300, y: 280 }, // H-line is vertical x=300; Ls is anterior to Np-Pgp
    Stms: { x: 292, y: 300 },
    Li: { x: 301, y: 320 }, // +1 px (+0.5 mm) anterior to H-line
    Bp: { x: 288, y: 360 }, // 12 px posterior to H-line x=300 -> +6.0 mm depth
    Pgp: { x: 300, y: 400 },
    Gp: { x: 275, y: 80 },
    Mep: { x: 280, y: 440 },
  };
  const res = computeSoftProfileAnalysis(lm, cal);

  // H-angle: between Pgp->Np (-30, -300) and Pgp->Ls (0, -120) -> atan2(30, 300) = +5.710593 deg
  const expectedHAngle = (Math.atan2(30, 300) * 180) / Math.PI;
  assert.ok(Math.abs(res.byId.h_angle.value - expectedHAngle) < 1e-6);

  // Negative H-angle when Ls is posterior to Np–Pgp
  const retrusiveLs = { ...lm, Ls: { x: 270, y: 280 } };
  const resNegH = computeSoftProfileAnalysis(retrusiveLs, cal);
  assert.ok(resNegH.byId.h_angle.value < 0, "H-angle must be negative when Ls is posterior to N'–Pg'");

  // Li to H-line: +1 px / 2 = +0.5 mm
  assert.ok(Math.abs(res.byId.h_line_li.value - 0.5) < 1e-6);
  // Superior sulcus depth (Ap posterior to FH-perpendicular through Ls): +10 px / 2 = +5.0 mm
  assert.ok(Math.abs(res.byId.superior_sulcus_depth.value - 5.0) < 1e-6);
  assert.equal(res.byId.superior_sulcus_depth.norm, 3.0);
  // Sloping H-line fixture: Pg' shifted posteriorly while FH stays horizontal ->
  // FH-perpendicular superior sulcus depth stays 5.0 mm (must NOT follow the sloping H-line!).
  const slopingH = {
    ...lm,
    Ls: { x: 100, y: 100 },
    Ap: { x: 90, y: 80 },
    Pgp: { x: 60, y: 200 },
  };
  const resSlopingH = computeSoftProfileAnalysis(slopingH, cal);
  assert.ok(
    Math.abs(resSlopingH.byId.superior_sulcus_depth.value - 5.0) < 1e-6,
    `Expected FH-perpendicular superior sulcus depth 5.0 mm on sloping H-line, got ${resSlopingH.byId.superior_sulcus_depth.value}`,
  );
  // Inferior sulcus depth (Bp posterior to H-line): +12 px / 2 = +6.0 mm
  assert.ok(Math.abs(res.byId.inferior_sulcus_depth.value - 6.0) < 1e-6);

  // Soft-tissue facial angle: FH (Or->Po = (-150, 0)) vs Np->Pgp (+30, +300)
  // Angle = 90 + atan2(30, 300) = 95.710593 deg
  const expectedFacialAngle = 90 + expectedHAngle;
  assert.ok(Math.abs(res.byId.soft_tissue_facial_angle.value - expectedFacialAngle) < 1e-6);
});

test("Merrifield tangent lip switches cleanly between Ls and Li and Z-angle updates accordingly", () => {
  const cal = calibrationFromPixelsPerMm(2.0);
  const base = {
    Po: { x: 100, y: 150 },
    Or: { x: 250, y: 150 }, // horizontal FH
    Np: { x: 270, y: 100 },
    Gp: { x: 270, y: 80 },
    Pn: { x: 330, y: 220 },
    Cm: { x: 315, y: 240 },
    Sn: { x: 295, y: 245 },
    Ap: { x: 290, y: 260 },
    Ls: { x: 320, y: 280 }, // Pgp->Ls: dx=+20, dy=-120 -> tilt = atan2(20, 120) = 9.462 deg
    Stms: { x: 300, y: 300 },
    Li: { x: 305, y: 320 }, // Pgp->Li: dx=+5, dy=-80 -> tilt = atan2(5, 80) = 3.576 deg (LESS protrusive than Ls)
    Bp: { x: 288, y: 360 },
    Pgp: { x: 300, y: 400 },
    Mep: { x: 280, y: 440 },
  };

  // Case 1: Ls is more protrusive -> Merrifield selects Ls; Z-angle = 90 - atan2(20, 120) = 80.538 deg
  const resLs = computeSoftProfileAnalysis(base, cal);
  assert.equal(resLs.merrifieldTangentLip, "Ls");
  const expectedZLs = 90 - (Math.atan2(20, 120) * 180) / Math.PI;
  assert.ok(Math.abs(resLs.byId.z_angle.value - expectedZLs) < 1e-6);

  // Case 2: Push Li anteriorly past Ls–Pgp (Li = (320, 320) -> dx=+20, dy=-80 -> tilt = atan2(20, 80) = 14.036 deg)
  const liProtrusive = { ...base, Li: { x: 320, y: 320 } };
  const resLi = computeSoftProfileAnalysis(liProtrusive, cal);
  assert.equal(resLi.merrifieldTangentLip, "Li");
  const expectedZLi = 90 - (Math.atan2(20, 80) * 180) / Math.PI;
  assert.ok(Math.abs(resLi.byId.z_angle.value - expectedZLi) < 1e-6);
  assert.ok(
    resLi.byId.z_angle.value < resLs.byId.z_angle.value,
    "More protrusive lower lip must yield a smaller Merrifield Z-angle",
  );
});

test("analytic verification of nasolabial, mentolabial, facial convexity angles, and vertical ratios", () => {
  // Exact right angles and exact 1.00 / 0.50 ratios
  const lm = {
    Gp: { x: 300, y: 100 }, // Gp->Sn = 100 px
    Np: { x: 300, y: 120 },
    Pn: { x: 340, y: 190 },
    Cm: { x: 320, y: 200 }, // Sn->Cm = (+20, 0)
    Sn: { x: 300, y: 200 },
    Ap: { x: 298, y: 215 },
    Ls: { x: 300, y: 230 }, // Sn->Ls = (0, +30) => Cm-Sn-Ls = exact 90.0 deg
    Stms: { x: 300, y: 250 }, // Sn->Stms = 50 px, Stms->Mep = 100 px => ratio = 0.50
    Li: { x: 300, y: 270 }, // Bp->Li = (+20, -20)
    Bp: { x: 280, y: 290 },
    Pgp: { x: 300, y: 310 }, // Bp->Pgp = (+20, +20) => Li-Bp-Pgp = exact 90.0 deg
    Mep: { x: 300, y: 350 }, // Sn->Mep = 150 px => Gp-Sn / Sn-Mep = 100/150 = 2/3
  };
  const res = computeSoftProfileAnalysis(lm, uncalibrated());

  assert.ok(Math.abs(res.byId.nasolabial_angle.value - 90.0) < 1e-6);
  assert.ok(Math.abs(res.byId.mentolabial_angle.value - 90.0) < 1e-6);
  // Gp(300,100) - Sn(300,200) - Pgp(300,310) are collinear -> inner angle = 180.0 deg
  assert.ok(Math.abs(res.byId.facial_convexity.value - 180.0) < 1e-6);
  assert.ok(Math.abs(res.byId.mid_lower_face_ratio.value - 100 / 150) < 1e-6);
  assert.ok(Math.abs(res.byId.lower_face_thirds_ratio.value - 0.5) < 1e-6);
});

test("exact left-right mirror invariance across all 15 measurements and both Merrifield tangent lips", () => {
  const cal = calibrationFromPixelsPerMm(3.0);
  const phantom = generateSoftProfilePhantom();

  // Case A: phantom landmarks (Li is Merrifield tangent lip)
  const rightA = computeSoftProfileAnalysis(phantom.landmarks, cal);
  const leftA = computeSoftProfileAnalysis(mirrorLandmarks(phantom.landmarks, 640), cal);

  assert.equal(rightA.facing, "right");
  assert.equal(leftA.facing, "left");
  assert.equal(rightA.merrifieldTangentLip, "Li");
  assert.equal(leftA.merrifieldTangentLip, "Li");

  for (const mR of rightA.measures) {
    const mL = leftA.byId[mR.id];
    assert.ok(Number.isFinite(mR.value), `${mR.id} must be finite on right-facing`);
    assert.ok(
      Math.abs(mR.value - mL.value) < 1e-9,
      `Mirror invariance failed for ${mR.id}: right=${mR.value}, left=${mL.value}`,
    );
    assert.equal(mR.unit, mL.unit);
    assert.equal(mR.status, mL.status);
  }

  // Case B: upper lip protrusive (Ls is Merrifield tangent lip)
  const upperProt = { ...phantom.landmarks, Ls: { x: 486, y: 368 } };
  const rightB = computeSoftProfileAnalysis(upperProt, cal);
  const leftB = computeSoftProfileAnalysis(mirrorLandmarks(upperProt, 640), cal);

  assert.equal(rightB.facing, "right");
  assert.equal(leftB.facing, "left");
  assert.equal(rightB.merrifieldTangentLip, "Ls");
  assert.equal(leftB.merrifieldTangentLip, "Ls");
  assert.ok(Math.abs(rightB.byId.z_angle.value - leftB.byId.z_angle.value) < 1e-9);
  assert.ok(Math.abs(rightB.byId.h_angle.value - leftB.byId.h_angle.value) < 1e-9);
  assert.ok(Math.abs(rightB.byId.e_line_ls.value - leftB.byId.e_line_ls.value) < 1e-9);

  // Facing fallback via Or vs Po when Pn/Np omitted
  assert.equal(detectFacing({ Po: { x: 480, y: 230 }, Or: { x: 250, y: 230 } }).facing, "left");
  assert.equal(selectMerrifieldTangentLip({ Pgp: { x: 450, y: 480 }, Ls: { x: 468, y: 368 } }, 1).lipId, "Ls");
});

test("skeletal-omitted pure profile photo mode skips FH-dependent measures gracefully while computing all 12 soft-tissue measures", () => {
  const phantom = generateSoftProfilePhantom();
  const photoOnly = { ...phantom.landmarks };
  for (const id of SKELETAL_IDS) delete photoOnly[id];

  const res = computeSoftProfileAnalysis(photoOnly, calibrationFromPixelsPerMm(3.0));
  assert.equal(res.hasFrankfort, false);
  assert.equal(res.skeletalCount, 0);
  assert.equal(res.softTissueCount, 12);
  assert.equal(res.byId.superior_sulcus_depth.value, null);
  assert.equal(res.byId.superior_sulcus_depth.status, "missing-landmarks");
  assert.equal(res.byId.soft_tissue_facial_angle.value, null);
  assert.equal(res.byId.soft_tissue_facial_angle.status, "missing-landmarks");
  assert.equal(res.byId.z_angle.value, null);
  assert.equal(res.byId.z_angle.status, "missing-landmarks");

  const computedCount = res.measures.filter((m) => Number.isFinite(m.value)).length;
  assert.equal(computedCount, 12);
  assert.ok(Number.isFinite(res.byId.h_angle.value));
  assert.ok(Number.isFinite(res.byId.e_line_ls.value));
  assert.ok(Number.isFinite(res.byId.nasolabial_angle.value));
  assert.ok(res.warnings.some((w) => w.includes("profile photograph mode")));
});

test("uncalibrated mode computes angles & ratios normally and keeps linear measures in px with mm norms suppressed", () => {
  const phantom = generateSoftProfilePhantom();
  const res = computeSoftProfileAnalysis(phantom.landmarks, uncalibrated());

  assert.equal(res.calibrated, false);
  assert.equal(res.summary.linearUnit, "px");

  const linearIds = [
    "e_line_ls",
    "e_line_li",
    "s_line_ls",
    "s_line_li",
    "h_line_li",
    "superior_sulcus_depth",
    "inferior_sulcus_depth",
  ];
  for (const id of linearIds) {
    const m = res.byId[id];
    assert.ok(Number.isFinite(m.value), `${id} should have px value`);
    assert.equal(m.unit, "px");
    assert.equal(m.status, "uncalibrated-px");
    assert.equal(m.norm, null, `${id} mm norm must be suppressed when uncalibrated`);
    assert.equal(m.sd, null, `${id} mm sd must be suppressed when uncalibrated`);
    assert.equal(m.zScore, null, `${id} zScore must be null when uncalibrated`);
  }

  const angleAndRatioIds = [
    "h_angle",
    "soft_tissue_facial_angle",
    "z_angle",
    "nasolabial_angle",
    "mentolabial_angle",
    "facial_convexity",
    "mid_lower_face_ratio",
    "lower_face_thirds_ratio",
  ];
  for (const id of angleAndRatioIds) {
    const m = res.byId[id];
    assert.ok(Number.isFinite(m.value), `${id} should be computed when uncalibrated`);
    assert.notEqual(m.status, "uncalibrated-px");
    assert.ok(Number.isFinite(m.norm), `${id} norm should remain active`);
    assert.ok(Number.isFinite(m.zScore), `${id} zScore should remain active`);
  }

  const csv = buildMeasurementsCsv(res.measures);
  assert.match(csv, /e_line_ls,.*,px,.*,uncalibrated-px,/);
  assert.doesNotMatch(csv, /,mm,/);
});

test("synthetic soft-profile phantom matches pinned hash and yields textbook clinical values", async () => {
  const phantom = generateSoftProfilePhantom();
  assert.equal(phantom.filename, PHANTOM_FILENAME);
  assert.equal(phantom.pngBytes.length, 358113);
  assert.equal(await sha256Hex(phantom.pngBytes), PHANTOM_SHA256);
  assert.equal(phantom.pxPerMm, PHANTOM_PX_PER_MM);

  const cal = resolveCalibration({ pixelsPerMm: phantom.pxPerMm });
  const res = computeSoftProfileAnalysis(phantom.landmarks, cal);

  assert.equal(res.facing, "right");
  assert.equal(res.landmarkCount, 16);
  assert.ok(res.byId.e_line_ls.value > -6.5 && res.byId.e_line_ls.value < -2.0);
  assert.ok(res.byId.e_line_li.value > -5.0 && res.byId.e_line_li.value < 0.0);
  assert.ok(res.byId.h_angle.value > 7 && res.byId.h_angle.value < 15);
  assert.ok(res.byId.z_angle.value > 75 && res.byId.z_angle.value < 85);
  assert.ok(res.byId.nasolabial_angle.value > 85 && res.byId.nasolabial_angle.value < 115);
  assert.ok(res.byId.facial_convexity.value > 162 && res.byId.facial_convexity.value < 176);

  // Verify overlays honor plane toggles
  const allOverlays = buildSoftProfileOverlays(phantom.landmarks);
  assert.ok(allOverlays.some((o) => o.type === "polyline"));
  assert.ok(allOverlays.some((o) => o.label === "E-line"));
  assert.ok(allOverlays.some((o) => o.label === "S-line"));
  assert.ok(allOverlays.some((o) => o.label === "H-line"));
  assert.ok(allOverlays.some((o) => o.label === "FH"));
  assert.ok(allOverlays.some((o) => o.label?.startsWith("Z-line")));

  const onlyELine = buildSoftProfileOverlays(phantom.landmarks, {
    showContour: false,
    showELine: true,
    showSLine: false,
    showHLine: false,
    showZLine: false,
  });
  assert.equal(onlyELine.length, 1);
  assert.equal(onlyELine[0].label, "E-line");
});

test("resolveCalibration precedence: 2-point ruler > manual px/mm > DICOM > uncalibrated", () => {
  const dicomCal = calibrationFromDicomMeta({ pixelSpacing: [0.25, 0.25] });

  const fromRuler = resolveCalibration({
    rulerP1: { x: 0, y: 0 },
    rulerP2: { x: 150, y: 0 },
    knownMm: 50,
    pixelsPerMm: 2.0,
    dicomCalibration: dicomCal,
  });
  assert.equal(fromRuler.kind, "ruler");
  assert.ok(Math.abs(fromRuler.pixelsPerMm - 3.0) < 1e-6);

  const fromManual = resolveCalibration({
    pixelsPerMm: 2.5,
    dicomCalibration: dicomCal,
  });
  assert.equal(fromManual.kind, "manual-px-per-mm");
  assert.equal(fromManual.pixelsPerMm, 2.5);

  const fromDicom = resolveCalibration({
    pixelsPerMm: 0,
    dicomCalibration: dicomCal,
  });
  assert.equal(fromDicom.kind, "dicom-pixel-spacing");
  assert.equal(fromDicom.pixelsPerMm, 4.0);

  const none = resolveCalibration({});
  assert.equal(none.kind, "none");
});

test("calibrated Aariz clinical soft-profile landmarks sit anterior to bone and produce valid profile metrics", () => {
  const lm = CLINICAL_AARIZ_LANDMARKS;
  assert.ok(lm.Np.x > lm.N.x && lm.Bp.x > lm.B.x && lm.Pn.x > lm.Sn.x && lm.Ls.x > lm.Stms.x);

  const cal = resolveCalibration({ pixelsPerMm: 10.0 });
  const res = computeSoftProfileAnalysis(lm, cal);
  assert.equal(res.facing, "right");
  assert.equal(res.landmarkCount, 16);
  assert.ok(res.byId.e_line_ls.value < 0 && res.byId.e_line_ls.value > -12);
  assert.ok(res.byId.nasolabial_angle.value > 90 && res.byId.nasolabial_angle.value < 140);
  assert.ok(res.byId.facial_convexity.value > 145 && res.byId.facial_convexity.value < 175);
  assert.ok(Number.isFinite(res.byId.z_angle.value));
});
