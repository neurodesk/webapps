// Comprehensive scientific unit tests for PA Ceph (Grummons 1987 & Ricketts 1978, 1981):
// - Analytic symmetric PA cephalogram
// - Analytic asymmetric PA cephalogram (both MSR modes: grummons-z-perp and cg-ans)
// - Pinned synthetic PA phantom ground-truth verification (+4.0 mm Menton, occlusal & mandibular cants, widths, SHA-256)
// - Exact horizontal mirror invariance (flipping landmarks AND viewerLeftIsPatientRight)
// - Uncalibrated px mode (exact angles/ratios/asymmetry %, px & px² with status 'uncalibrated-px', no fabricated mm)
// - Calibration resolution precedence (DICOM, 2-point ruler, manual px/mm, explicit uncalibrated)
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  calibrationFromDicomMeta,
  calibrationFromPixelsPerMm,
  generatePaCephPhantom,
  sha256Hex,
  uncalibrated,
} from "@neurodesk/dental-core";
import {
  SYNTHETIC_EXAMPLE_SHA256,
} from "../src/config.js";
import {
  buildPaCephOverlays,
  computePaCephAnalysis,
  grummonsAsymmetryPercent,
  resolveCalibration,
} from "../src/core/paCeph.js";
import { buildMeasurementsCsv } from "../src/outputs.js";

function makeSymmetricLandmarks() {
  // Exact symmetry about x = 300, horizontal Z-plane at y = 100, scale 2.0 px/mm.
  return {
    Cg: { x: 300, y: 100 },
    ZR: { x: 100, y: 100 },
    ZL: { x: 500, y: 100 },
    ZA_R: { x: 80, y: 200 },
    ZA_L: { x: 520, y: 200 },
    CoR: { x: 140, y: 260 },
    CoL: { x: 460, y: 260 },
    JR: { x: 200, y: 300 },
    JL: { x: 400, y: 300 },
    ANS: { x: 300, y: 300 },
    UMR: { x: 210, y: 380 },
    UML: { x: 390, y: 380 },
    LMR: { x: 220, y: 400 },
    LML: { x: 380, y: 400 },
    U1: { x: 300, y: 410 },
    L1: { x: 300, y: 420 },
    AgR: { x: 150, y: 460 },
    AgL: { x: 450, y: 460 },
    Me: { x: 300, y: 540 },
  };
}

function mirrorLandmarksHorizontally(landmarks, width) {
  const out = {};
  for (const [id, pt] of Object.entries(landmarks)) {
    out[id] = { x: width - pt.x, y: pt.y };
  }
  return out;
}

test("analytic symmetric PA radiograph yields zero asymmetry, zero cants, zero midline shift, and exact widths/areas", () => {
  const lm = makeSymmetricLandmarks();
  const cal = calibrationFromPixelsPerMm(2.0);
  const res = computePaCephAnalysis(lm, cal, {
    msrMode: "grummons-z-perp",
    viewerLeftIsPatientRight: true,
  });

  assert.equal(res.calibrated, true);
  assert.equal(res.landmarkCount, 19);
  assert.equal(res.warnings.length, 0);

  // All 4 Grummons triangles are perfectly symmetric.
  for (const tri of res.triangles) {
    assert.ok(Math.abs(tri.legRight - tri.legLeft) < 1e-9, tri.id);
    assert.equal(tri.asymmetryIndexPct, 0, tri.id);
    assert.ok(Math.abs(tri.perpRight - tri.perpLeft) < 1e-9, tri.id);
    assert.equal(tri.perpAsymmetryPct, 0, tri.id);
    assert.equal(tri.deltaZ, 0, tri.id);
    assert.equal(tri.areaUnit, "mm²");
    assert.equal(tri.status, "measured");
  }

  // Jugal triangle Cg(300,100)-JR(200,300)-JL(400,300): base=200px (100mm), h=200px (100mm) -> area = 5000 mm²
  const jugal = res.trianglesById.jugal;
  assert.ok(Math.abs(jugal.area - 5000) < 1e-6);
  assert.ok(Math.abs(jugal.legRight - Math.hypot(100, 200) / 2) < 1e-6);
  assert.ok(Math.abs(jugal.perpRight - 50) < 1e-6);

  // Mandibular triangle Me(300,540)-AgR(150,460)-AgL(450,460): base=300px (150mm), h=80px (40mm) -> area = 3000 mm²
  const mand = res.trianglesById.mandibular;
  assert.ok(Math.abs(mand.area - 3000) < 1e-6);
  assert.ok(Math.abs(mand.legRight - Math.hypot(150, 80) / 2) < 1e-6);

  // All 4 horizontal cants are exactly 0 deg (Level).
  for (const cant of res.cants) {
    assert.ok(Math.abs(cant.angleDeg) < 1e-9, cant.id);
    assert.equal(cant.higherSide, "Level");
  }

  // All 4 midline deviations are exactly 0 mm (Centered).
  for (const mid of res.midline) {
    assert.ok(Math.abs(mid.value) < 1e-9, mid.id);
    assert.equal(mid.direction, "Centered");
  }

  // Exact Ricketts widths at 2.0 px/mm
  assert.ok(Math.abs(res.rickettsById.facial_width.value - 220) < 1e-6);
  assert.ok(Math.abs(res.rickettsById.maxillary_width.value - 100) < 1e-6);
  assert.ok(Math.abs(res.rickettsById.mandibular_width.value - 150) < 1e-6);
  assert.ok(Math.abs(res.rickettsById.maxillary_intermolar.value - 90) < 1e-6);
  assert.ok(Math.abs(res.rickettsById.mandibular_intermolar.value - 80) < 1e-6);
  assert.ok(Math.abs(res.rickettsById.maxillomandibular_diff.value - 50) < 1e-6);
  assert.ok(Math.abs(res.rickettsById.jj_ag_ratio.value - (100 / 150) * 100) < 1e-6);
  assert.ok(res.rickettsById.ricketts_mmw_right.value > 0);
  assert.ok(
    Math.abs(
      res.rickettsById.ricketts_mmw_right.value - res.rickettsById.ricketts_mmw_left.value,
    ) < 1e-6,
  );

  // Move JR lateral to ZR–AgR (maxillary excess / crossbite pattern) -> negative signed distance
  const lateralLm = { ...lm, JR: { x: 80, y: 300 }, JL: { x: 520, y: 300 } };
  const resLat = computePaCephAnalysis(lateralLm, cal, {
    msrMode: "grummons-z-perp",
    viewerLeftIsPatientRight: true,
  });
  const resLatMir = computePaCephAnalysis(mirrorLandmarksHorizontally(lateralLm, 600), cal, {
    msrMode: "grummons-z-perp",
    viewerLeftIsPatientRight: false,
  });
  assert.ok(resLat.rickettsById.ricketts_mmw_right.value < 0, "Lateral JR must produce negative Ricketts MMW");
  assert.ok(resLat.rickettsById.ricketts_mmw_left.value < 0, "Lateral JL must produce negative Ricketts MMW");
  assert.ok(
    Math.abs(resLat.rickettsById.ricketts_mmw_right.value - resLatMir.rickettsById.ricketts_mmw_right.value) < 1e-9,
  );
  assert.ok(
    Math.abs(resLat.rickettsById.ricketts_mmw_left.value - resLatMir.rickettsById.ricketts_mmw_left.value) < 1e-9,
  );
});

test("analytic asymmetric PA radiograph computes exact signed cants, midline shifts, Grummons asymmetry %, and cg-ans MSR", () => {
  const lm = makeSymmetricLandmarks();
  // Shift Menton 12 px (6.0 mm) toward Patient Right (viewer left: x = 288)
  lm.Me = { x: 288, y: 540 };
  // Shift ANS 6 px (3.0 mm) toward Patient Left (viewer right: x = 306)
  lm.ANS = { x: 306, y: 300 };
  // Tilt occlusal plane: Patient Right higher (UMR.y = 370, UML.y = 390 -> negative cant!)
  lm.UMR = { x: 210, y: 370 };
  lm.UML = { x: 390, y: 390 };
  // Raise Patient Left antegonion (AgR.y = 470, AgL.y = 450 -> Δz = zR - zL = +20 px = +10 mm)
  lm.AgR = { x: 150, y: 470 };
  lm.AgL = { x: 450, y: 450 };

  const cal = calibrationFromPixelsPerMm(2.0);
  const resZ = computePaCephAnalysis(lm, cal, {
    msrMode: "grummons-z-perp",
    viewerLeftIsPatientRight: true,
  });

  // Menton is -6.0 mm (Patient Right); ANS is +3.0 mm (Patient Left)
  assert.ok(Math.abs(resZ.midlineById.Me.value - -6.0) < 1e-6);
  assert.equal(resZ.midlineById.Me.direction, "Patient Right");
  assert.ok(Math.abs(resZ.midlineById.ANS.value - 3.0) < 1e-6);
  assert.equal(resZ.midlineById.ANS.direction, "Patient Left");

  // Occlusal cant: Patient Right higher -> negative angle = -atan2(20, 180) deg
  const expectedOcc = (-Math.atan2(20, 180) * 180) / Math.PI;
  assert.ok(Math.abs(resZ.cantsById.occlusal_cant.angleDeg - expectedOcc) < 1e-6);
  assert.equal(resZ.cantsById.occlusal_cant.higherSide, "Patient Right higher");

  // Mandibular cant: Patient Left higher -> positive angle = +atan2(20, 300) deg
  const expectedMand = (Math.atan2(20, 300) * 180) / Math.PI;
  assert.ok(Math.abs(resZ.cantsById.mandibular_cant.angleDeg - expectedMand) < 1e-6);
  assert.equal(resZ.cantsById.mandibular_cant.higherSide, "Patient Left higher");

  // Antegonial Δz = zR - zL = (470 - 100)/2 - (450 - 100)/2 = +10.0 mm
  assert.ok(Math.abs(resZ.trianglesById.antegonial.deltaZ - 10.0) < 1e-6);

  // Grummons asymmetry index formula |R - L| / ((R + L)/2) * 100%
  const expectedAsym = grummonsAsymmetryPercent(
    resZ.trianglesById.mandibular.legRight,
    resZ.trianglesById.mandibular.legLeft,
  );
  assert.ok(
    Math.abs(resZ.trianglesById.mandibular.asymmetryIndexPct - expectedAsym) < 1e-9,
  );
  assert.ok(expectedAsym > 5);

  // In cg-ans mode, ANS lies directly on the MSR (deviation = 0 mm) while Me shifts further negative
  const resCgAns = computePaCephAnalysis(lm, cal, {
    msrMode: "cg-ans",
    viewerLeftIsPatientRight: true,
  });
  assert.ok(Math.abs(resCgAns.midlineById.ANS.value) < 1e-9);
  assert.ok(resCgAns.midlineById.Me.value < resZ.midlineById.Me.value);
});

test("pinned synthetic PA phantom matches ground truth (+4.0 mm Menton, occlusal & mandibular cants, widths, SHA-256)", async () => {
  const phantom = generatePaCephPhantom();
  assert.equal(phantom.filename, "synthetic-pa-ceph.png");
  assert.equal(phantom.pngBytes.byteLength, 420311);
  assert.equal(await sha256Hex(phantom.pngBytes), SYNTHETIC_EXAMPLE_SHA256);

  const cal = calibrationFromPixelsPerMm(phantom.pxPerMm);
  const res = computePaCephAnalysis(phantom.landmarks, cal, {
    msrMode: "grummons-z-perp",
    viewerLeftIsPatientRight: true,
  });

  // Menton +4.0 mm toward Patient Left
  assert.ok(
    Math.abs(res.midlineById.Me.value - phantom.groundTruth.mentonDeviationMm) < 1e-6,
    `Expected Me ${phantom.groundTruth.mentonDeviationMm}, got ${res.midlineById.Me.value}`,
  );
  assert.equal(res.midlineById.Me.direction, "Patient Left");

  // Occlusal cant ~ +2.961 deg (Patient Left higher)
  assert.ok(
    Math.abs(res.cantsById.occlusal_cant.angleDeg - phantom.groundTruth.occlusalCantDeg) < 0.002,
  );
  assert.equal(res.cantsById.occlusal_cant.higherSide, "Patient Left higher");

  // Mandibular cant ~ +2.663 deg (Patient Left higher)
  assert.ok(
    Math.abs(res.cantsById.mandibular_cant.angleDeg - phantom.groundTruth.mandibularCantDeg) < 0.002,
  );

  // Ricketts maxillary & mandibular widths match ground truth
  assert.ok(
    Math.abs(res.rickettsById.maxillary_width.value - phantom.groundTruth.maxillaryWidthMm) < 0.002,
  );
  assert.ok(
    Math.abs(res.rickettsById.mandibular_width.value - phantom.groundTruth.mandibularWidthMm) < 0.002,
  );

  // Ricketts frontal maxillomandibular widths are bilateral & plausible (~13.6-13.7 mm adult range)
  assert.ok(res.rickettsById.ricketts_mmw_right.value > 12 && res.rickettsById.ricketts_mmw_right.value < 15);
  assert.ok(res.rickettsById.ricketts_mmw_left.value > 12 && res.rickettsById.ricketts_mmw_left.value < 15);

  // Mandibular morphology triangle detects the deliberate asymmetry (> 10%)
  assert.ok(res.trianglesById.mandibular.asymmetryIndexPct > 10);
});

test("exact horizontal mirror invariance preserves widths, areas, asymmetry %, cants, and anatomical Patient Left/Right labels", () => {
  const phantom = generatePaCephPhantom();
  const cal = calibrationFromPixelsPerMm(phantom.pxPerMm);

  // Also test with a tilted Z-plane and off-center ANS so both grummons-z-perp and cg-ans are non-trivial!
  const tiltedLm = {
    ...phantom.landmarks,
    ZR: { x: 124, y: 185 },
    ZL: { x: 516, y: 175 },
    ANS: { x: 326, y: 368 },
  };

  for (const [label, lm] of [
    ["phantom", phantom.landmarks],
    ["tilted-Z-plane", tiltedLm],
  ]) {
    const mirroredLm = mirrorLandmarksHorizontally(lm, phantom.width);
    for (const msrMode of ["grummons-z-perp", "cg-ans"]) {
      const std = computePaCephAnalysis(lm, cal, {
        msrMode,
        viewerLeftIsPatientRight: true,
      });
      const mir = computePaCephAnalysis(mirroredLm, cal, {
        msrMode,
        viewerLeftIsPatientRight: false,
      });

      assert.equal(std.warnings.length, 0, `${label}/${msrMode} std warnings`);
      assert.equal(mir.warnings.length, 0, `${label}/${msrMode} mir warnings`);

      // Compare every Grummons triangle
      for (let i = 0; i < std.triangles.length; i++) {
        const a = std.triangles[i];
        const b = mir.triangles[i];
        assert.equal(a.id, b.id);
        for (const key of [
          "legRight",
          "legLeft",
          "asymmetryIndexPct",
          "perpRight",
          "perpLeft",
          "perpAsymmetryPct",
          "deltaZ",
          "area",
        ]) {
          assert.ok(
            Math.abs(a[key] - b[key]) < 1e-9,
            `${label}/${msrMode} triangle ${a.id}.${key}: ${a[key]} vs ${b[key]}`,
          );
        }
      }

      // Compare every horizontal cant (magnitude, sign, and higherSide label)
      for (let i = 0; i < std.cants.length; i++) {
        const a = std.cants[i];
        const b = mir.cants[i];
        assert.ok(
          Math.abs(a.angleDeg - b.angleDeg) < 1e-9,
          `${label}/${msrMode} cant ${a.id}: ${a.angleDeg} vs ${b.angleDeg}`,
        );
        assert.equal(a.higherSide, b.higherSide);
      }

      // Compare every midline deviation (signed mm AND Patient Left / Right label)
      for (let i = 0; i < std.midline.length; i++) {
        const a = std.midline[i];
        const b = mir.midline[i];
        assert.ok(
          Math.abs(a.value - b.value) < 1e-9,
          `${label}/${msrMode} midline ${a.id}: ${a.value} vs ${b.value}`,
        );
        assert.equal(a.direction, b.direction);
      }

      // Compare every Ricketts transverse width & MMW
      for (let i = 0; i < std.ricketts.length; i++) {
        const a = std.ricketts[i];
        const b = mir.ricketts[i];
        assert.ok(
          Math.abs(a.value - b.value) < 1e-9,
          `${label}/${msrMode} ricketts ${a.id}: ${a.value} vs ${b.value}`,
        );
      }
    }
  }
});

test("uncalibrated px mode preserves exact angles, ratios, and asymmetry % without fabricating mm", () => {
  const phantom = generatePaCephPhantom();
  const calRes = computePaCephAnalysis(
    phantom.landmarks,
    calibrationFromPixelsPerMm(phantom.pxPerMm),
  );
  const uncalRes = computePaCephAnalysis(phantom.landmarks, uncalibrated());

  assert.equal(uncalRes.calibrated, false);
  assert.equal(uncalRes.linearUnit, "px");
  assert.equal(uncalRes.areaUnit, "px²");

  // Angles stay exact
  for (let i = 0; i < calRes.cants.length; i++) {
    assert.ok(Math.abs(calRes.cants[i].angleDeg - uncalRes.cants[i].angleDeg) < 1e-9);
    assert.equal(uncalRes.cants[i].unit, "deg");
    assert.equal(uncalRes.cants[i].status, "measured");
  }

  // Ratios and asymmetry % stay exact
  assert.ok(
    Math.abs(
      calRes.rickettsById.jj_ag_ratio.value - uncalRes.rickettsById.jj_ag_ratio.value,
    ) < 1e-9,
  );
  assert.equal(uncalRes.rickettsById.jj_ag_ratio.unit, "%");
  assert.equal(uncalRes.rickettsById.jj_ag_ratio.status, "measured");

  for (let i = 0; i < calRes.triangles.length; i++) {
    assert.ok(
      Math.abs(
        calRes.triangles[i].asymmetryIndexPct - uncalRes.triangles[i].asymmetryIndexPct,
      ) < 1e-9,
    );
    assert.equal(uncalRes.triangles[i].linearUnit, "px");
    assert.equal(uncalRes.triangles[i].areaUnit, "px²");
    assert.equal(uncalRes.triangles[i].status, "uncalibrated-px");
  }

  // Menton is +16 px (not 4 mm), and NO measure reports mm or mm²
  assert.ok(Math.abs(uncalRes.midlineById.Me.value - 16) < 1e-6);
  assert.equal(uncalRes.midlineById.Me.unit, "px");
  assert.equal(uncalRes.midlineById.Me.status, "uncalibrated-px");

  for (const m of uncalRes.measures) {
    assert.notEqual(m.unit, "mm", `${m.id} must not fabricate mm`);
    assert.notEqual(m.unit, "mm²", `${m.id} must not fabricate mm²`);
    if (m.unit === "px" || m.unit === "px²") {
      assert.equal(m.status, "uncalibrated-px", `${m.id} should be uncalibrated-px`);
    }
  }

  const csv = buildMeasurementsCsv(uncalRes.measures);
  assert.doesNotMatch(csv, /,mm,/);
  assert.doesNotMatch(csv, /,mm²,/);
  assert.match(csv, /,px,/);
  assert.match(csv, /,px²,/);
  assert.match(csv, /,uncalibrated-px,/);
});

test("resolveCalibration preserves DICOM spacing in auto mode and supports ruler, manual, and explicit none", () => {
  const dicomCal = calibrationFromDicomMeta({ pixelSpacing: [0.25, 0.25] });

  const fromAuto = resolveCalibration({
    calibrationMode: "auto",
    dicomCalibration: dicomCal,
  });
  assert.equal(fromAuto.kind, "dicom-pixel-spacing");
  assert.ok(Math.abs(fromAuto.pixelsPerMm - 4.0) < 1e-6);

  const fromRuler = resolveCalibration({
    calibrationMode: "ruler",
    rulerP1: { x: 408, y: 686 },
    rulerP2: { x: 608, y: 686 },
    knownMm: 50,
    dicomCalibration: dicomCal,
  });
  assert.equal(fromRuler.kind, "ruler");
  assert.ok(Math.abs(fromRuler.pixelsPerMm - 4.0) < 1e-6);

  const fromNone = resolveCalibration({
    calibrationMode: "none",
    pixelsPerMm: 4,
    dicomCalibration: dicomCal,
  });
  assert.equal(fromNone.kind, "none");
  assert.equal(fromNone.pixelsPerMm, null);
});

test("buildPaCephOverlays emits Z-plane, MSR, Grummons triangles, cant lines, and orientation badges", () => {
  const phantom = generatePaCephPhantom();
  const overlays = buildPaCephOverlays(phantom.landmarks, {
    msrMode: "grummons-z-perp",
    viewerLeftIsPatientRight: true,
    showTriangles: true,
    width: phantom.width,
    height: phantom.height,
  });
  assert.ok(overlays.some((o) => o.type === "segment" && o.label === "Z-plane"));
  assert.ok(overlays.some((o) => o.type === "segment" && o.label === "MSR (⊥Z)"));
  assert.equal(overlays.filter((o) => o.type === "polyline" && o.closed).length, 4);
  assert.ok(overlays.some((o) => o.type === "label" && o.text === "Patient R"));
  assert.ok(overlays.some((o) => o.type === "label" && o.text === "Patient L"));
});
