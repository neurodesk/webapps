// Comprehensive unit tests for Ceph Superimpose scientific core:
// - 2D proper rigid Kabsch/Procrustes fit (det(R) = +1, exact -5.0 deg recovery, < 0.05 mm RMS)
// - Steiner S-N at Sella, Maxillary regional, Mandibular regional registrations
// - Pancherz (1982) SO analysis (+1.5 mm A, +4.5 mm Pg, -3.0 mm overjet, exact skeletal+dental sum)
// - Independent cross-scale T1/T2 calibration invariance (isotropic scaleRatio, no shear)
// - Left-right mirror invariance across Pancherz, angular deltas, and 2D landmark vectors
// - Uncalibrated px mode preservation (never fabricates mm)
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  calibrationFromDicomMeta,
  calibrationFromPixelsPerMm,
  generateSerialCephPairPhantom,
  uncalibrated,
} from "@neurodesk/dental-core";
import {
  computeSuperimposition,
  fitRigid2dKabsch,
  resolveTimepointCalibration,
} from "../src/core/superimpose.js";
import { defaultLandmarksForSize, resolveSlotLandmarksState } from "../src/config.js";
import { renderSuperimposeReport } from "../src/display.js";
import { buildOutputFiles, buildPancherzCsv } from "../src/outputs.js";

function mirrorLandmarks(landmarks, width) {
  const out = {};
  for (const [id, pt] of Object.entries(landmarks)) {
    out[id] = { x: width - pt.x, y: pt.y };
  }
  return out;
}

function scaleLandmarks(landmarks, factor) {
  const out = {};
  for (const [id, pt] of Object.entries(landmarks)) {
    out[id] = { x: pt.x * factor, y: pt.y * factor };
  }
  return out;
}

test("Kabsch anterior cranial-base fit recovers exact -5.0° pose shift and < 0.05 mm RMS on synthetic pair", () => {
  const phantom = generateSerialCephPairPhantom();
  const cal1 = calibrationFromPixelsPerMm(phantom.t1.pxPerMm);
  const cal2 = calibrationFromPixelsPerMm(phantom.t2.pxPerMm);

  const res = computeSuperimposition({
    landmarksT1: phantom.t1.landmarks,
    landmarksT2: phantom.t2.landmarks,
    method: "cranial-base-kabsch",
    calibrationT1: cal1,
    calibrationT2: cal2,
  });

  assert.equal(res.calibrated, true);
  assert.equal(res.unit, "mm");
  assert.equal(res.status, "calibrated-mm");
  assert.equal(res.facing, "right");
  assert.deepEqual(res.registration.landmarksUsed, ["S", "N", "Se", "AW"]);
  assert.ok(Math.abs(res.registration.det - 1) < 1e-12, "det(R) must be +1");
  assert.ok(
    Math.abs(res.registration.rotationDeg - -5.0) < 0.01,
    `Expected rotation -5.0°, got ${res.registration.rotationDeg}`,
  );
  assert.ok(
    res.registration.rms < 0.05,
    `Expected RMS < 0.05 mm, got ${res.registration.rms}`,
  );

  // Per-landmark 2D displacement vectors in T1 cranial-base frame recover ground-truth growth
  const byId = Object.fromEntries(res.landmarkDisplacements.map((d) => [d.id, d]));
  assert.ok(Math.abs(byId.A.deltaAnterior - 1.5) < 0.02);
  assert.ok(Math.abs(byId.A.deltaInferior - 1.0) < 0.02);
  assert.ok(Math.abs(byId.Pg.deltaAnterior - 4.5) < 0.02);
  assert.ok(Math.abs(byId.Pg.deltaInferior - 2.0) < 0.02);
  assert.ok(Math.abs(byId.U1.deltaAnterior - -1.5) < 0.02);
  assert.ok(Math.abs(byId.L1.deltaAnterior - 1.5) < 0.02);
});

test("Kabsch strictly disallows reflections (det(R) = +1 even on mirrored point clouds)", () => {
  const src = [
    { x: 0, y: 0 },
    { x: 10, y: 0 },
    { x: 0, y: 5 },
  ];
  // Mirrored across x-axis
  const dst = [
    { x: 0, y: 0 },
    { x: 10, y: 0 },
    { x: 0, y: -5 },
  ];
  const fit = fitRigid2dKabsch(src, dst);
  assert.ok(Math.abs(fit.det - 1) < 1e-12, `det(R) must remain +1, got ${fit.det}`);
  assert.ok(fit.rmsPx > 0, "Mirrored asymmetric triangle cannot be fit with zero residual without reflection");
});

test("Pancherz (1982) SO analysis recovers +1.5 mm A, +4.5 mm Pg, -3.0 mm overjet and exact skeletal+dental sum", () => {
  const phantom = generateSerialCephPairPhantom();
  const cal = calibrationFromPixelsPerMm(phantom.t1.pxPerMm);
  const res = computeSuperimposition({
    landmarksT1: phantom.t1.landmarks,
    landmarksT2: phantom.t2.landmarks,
    method: "cranial-base-kabsch",
    calibrationT1: cal,
    calibrationT2: cal,
  });

  const { pancherz } = res;
  assert.equal(pancherz.available, true);
  assert.equal(pancherz.unit, "mm");
  assert.equal(pancherz.status, "calibrated-mm");

  // Along slightly tilted OL (U6->U1 has 1.7 deg slope), projections match ground truth closely
  assert.ok(
    Math.abs(pancherz.byId.a_olp.delta - 1.5) < 0.05,
    `Expected ΔA/OLp ≈ +1.5 mm, got ${pancherz.byId.a_olp.delta}`,
  );
  assert.ok(
    Math.abs(pancherz.byId.pg_olp.delta - 4.5) < 0.08,
    `Expected ΔPg/OLp ≈ +4.5 mm, got ${pancherz.byId.pg_olp.delta}`,
  );
  assert.ok(
    Math.abs(pancherz.byId.overjet.delta - -3.0) < 0.02,
    `Expected ΔOverjet ≈ -3.0 mm, got ${pancherz.byId.overjet.delta}`,
  );
  assert.ok(
    Math.abs(pancherz.byId.molar_relation.delta - -3.0) < 0.02,
    `Expected ΔMolar ≈ -3.0 mm, got ${pancherz.byId.molar_relation.delta}`,
  );

  // Exact algebraic identity: ΔOverjet === ΔSkeletal + ΔDental
  const oj = pancherz.overjetDecomposition;
  assert.ok(oj);
  assert.ok(
    Math.abs((oj.skeletalDelta + oj.dentalDelta) - oj.totalDelta) < 1e-9,
    "Overjet skeletal + dental must equal total overjet delta exactly",
  );
  assert.ok(Math.abs(oj.identityResidual) < 1e-9);

  // Exact algebraic identity: ΔMolar === ΔSkeletal + ΔDental
  const mol = pancherz.molarDecomposition;
  assert.ok(mol);
  assert.ok(
    Math.abs((mol.skeletalDelta + mol.dentalDelta) - mol.totalDelta) < 1e-9,
    "Molar skeletal + dental must equal total molar delta exactly",
  );
  assert.ok(Math.abs(mol.identityResidual) < 1e-9);

  // Check standard angular deltas reflect Class II correction (SNB increases more than SNA -> ΔANB < 0, U1 retracts -> ΔU1-SN < 0)
  const ang = Object.fromEntries(res.angularDeltas.map((a) => [a.id, a]));
  assert.equal(res.angularDeltas.length, 6);
  assert.ok(ang.snb.deltaDeg > ang.sna.deltaDeg);
  assert.ok(ang.anb.deltaDeg < 0);
  assert.ok(ang.u1_sn.deltaDeg < 0);
});

test("Steiner S-N at Sella, Maxillary regional, and Mandibular regional registrations all preserve det(R) = +1", () => {
  const phantom = generateSerialCephPairPhantom();
  const cal = calibrationFromPixelsPerMm(phantom.t1.pxPerMm);

  const sn = computeSuperimposition({
    landmarksT1: phantom.t1.landmarks,
    landmarksT2: phantom.t2.landmarks,
    method: "sn-at-sella",
    calibrationT1: cal,
    calibrationT2: cal,
  });
  assert.ok(Math.abs(sn.registration.rotationDeg - -5.0) < 0.01);
  assert.ok(sn.registration.perLandmarkResiduals.S.px < 1e-6);
  assert.ok(sn.registration.rms < 0.05);

  const maxReg = computeSuperimposition({
    landmarksT1: phantom.t1.landmarks,
    landmarksT2: phantom.t2.landmarks,
    method: "maxillary-regional",
    calibrationT1: cal,
    calibrationT2: cal,
  });
  assert.deepEqual(maxReg.registration.landmarksUsed, ["ANS", "PNS"]);
  assert.ok(Math.abs(maxReg.registration.det - 1) < 1e-12);
  // Pancherz still transfers OL/OLp via cranial-base registration
  assert.equal(maxReg.pancherz.transferMethod, "cranial-base-kabsch");
  assert.ok(Math.abs(maxReg.pancherz.byId.overjet.delta - -3.0) < 0.02);

  const mandReg = computeSuperimposition({
    landmarksT1: phantom.t1.landmarks,
    landmarksT2: phantom.t2.landmarks,
    method: "mandibular-regional",
    calibrationT1: cal,
    calibrationT2: cal,
  });
  assert.deepEqual(mandReg.registration.landmarksUsed, ["Pg", "Me", "Go"]);
  assert.ok(Math.abs(mandReg.registration.det - 1) < 1e-12);
  assert.equal(mandReg.pancherz.transferMethod, "cranial-base-kabsch");
});

test("independent T1/T2 cross-scale calibration invariance (3.0 px/mm T1 vs 4.5 px/mm T2)", () => {
  const phantom = generateSerialCephPairPhantom();
  const base = computeSuperimposition({
    landmarksT1: phantom.t1.landmarks,
    landmarksT2: phantom.t2.landmarks,
    method: "cranial-base-kabsch",
    calibrationT1: calibrationFromPixelsPerMm(3.0),
    calibrationT2: calibrationFromPixelsPerMm(3.0),
  });

  // Simulate T2 acquired on a different cephalostat with 1.5x magnification (4.5 px/mm)
  const scaledT2Landmarks = scaleLandmarks(phantom.t2.landmarks, 1.5);
  const crossScale = computeSuperimposition({
    landmarksT1: phantom.t1.landmarks,
    landmarksT2: scaledT2Landmarks,
    method: "cranial-base-kabsch",
    calibrationT1: calibrationFromPixelsPerMm(3.0),
    calibrationT2: calibrationFromPixelsPerMm(4.5),
  });

  assert.ok(Math.abs(crossScale.registration.scaleRatio - 3.0 / 4.5) < 1e-9);
  assert.ok(Math.abs(crossScale.registration.rotationDeg - base.registration.rotationDeg) < 1e-6);
  assert.ok(Math.abs(crossScale.registration.rms - base.registration.rms) < 1e-6);

  for (const m of base.pancherz.measures) {
    const other = crossScale.pancherz.byId[m.id];
    assert.ok(Math.abs(other.t1 - m.t1) < 1e-6, `Pancherz T1 ${m.id} drifted across scales`);
    assert.ok(Math.abs(other.t2 - m.t2) < 1e-6, `Pancherz T2 ${m.id} drifted across scales`);
    assert.ok(Math.abs(other.delta - m.delta) < 1e-6, `Pancherz Δ ${m.id} drifted across scales`);
  }

  for (let i = 0; i < base.angularDeltas.length; i++) {
    assert.ok(
      Math.abs(crossScale.angularDeltas[i].deltaDeg - base.angularDeltas[i].deltaDeg) < 1e-6,
    );
  }

  for (let i = 0; i < base.landmarkDisplacements.length; i++) {
    const a = base.landmarkDisplacements[i];
    const b = crossScale.landmarkDisplacements[i];
    assert.ok(Math.abs(b.deltaAnterior - a.deltaAnterior) < 1e-6);
    assert.ok(Math.abs(b.deltaInferior - a.deltaInferior) < 1e-6);
    assert.ok(Math.abs(b.magnitude - a.magnitude) < 1e-6);
  }
});

test("left-right mirror invariance preserves Pancherz SO, angular deltas, and displacement vectors", () => {
  const phantom = generateSerialCephPairPhantom();
  const cal = calibrationFromPixelsPerMm(phantom.t1.pxPerMm);

  const rightFacing = computeSuperimposition({
    landmarksT1: phantom.t1.landmarks,
    landmarksT2: phantom.t2.landmarks,
    method: "cranial-base-kabsch",
    calibrationT1: cal,
    calibrationT2: cal,
  });

  const leftFacing = computeSuperimposition({
    landmarksT1: mirrorLandmarks(phantom.t1.landmarks, phantom.t1.width),
    landmarksT2: mirrorLandmarks(phantom.t2.landmarks, phantom.t2.width),
    method: "cranial-base-kabsch",
    calibrationT1: cal,
    calibrationT2: cal,
  });

  assert.equal(rightFacing.facing, "right");
  assert.equal(leftFacing.facing, "left");
  assert.ok(Math.abs(leftFacing.registration.rotationDeg - -rightFacing.registration.rotationDeg) < 1e-6);
  assert.ok(Math.abs(leftFacing.registration.rms - rightFacing.registration.rms) < 1e-6);

  // All Pancherz SO values (T1, T2, Δ) must be positive anteriorly and identical under mirror
  for (const m of rightFacing.pancherz.measures) {
    const ml = leftFacing.pancherz.byId[m.id];
    assert.ok(Math.abs(ml.t1 - m.t1) < 1e-6, `Mirror Pancherz T1 mismatch on ${m.id}`);
    assert.ok(Math.abs(ml.t2 - m.t2) < 1e-6, `Mirror Pancherz T2 mismatch on ${m.id}`);
    assert.ok(Math.abs(ml.delta - m.delta) < 1e-6, `Mirror Pancherz Δ mismatch on ${m.id}`);
  }
  assert.ok(rightFacing.pancherz.byId.a_olp.t1 > 0);
  assert.ok(leftFacing.pancherz.byId.a_olp.t1 > 0);

  // All 6 angular deltas must be invariant to left-right mirroring
  for (let i = 0; i < rightFacing.angularDeltas.length; i++) {
    const a = rightFacing.angularDeltas[i];
    const b = leftFacing.angularDeltas[i];
    assert.ok(Math.abs(b.t1Deg - a.t1Deg) < 1e-6, `Mirror T1 angle mismatch on ${a.id}`);
    assert.ok(Math.abs(b.t2Deg - a.t2Deg) < 1e-6, `Mirror T2 angle mismatch on ${a.id}`);
    assert.ok(Math.abs(b.deltaDeg - a.deltaDeg) < 1e-6, `Mirror Δ angle mismatch on ${a.id}`);
  }

  // All 19 landmark 2D displacement vectors (Δanterior, Δinferior, magnitude) must be mirror invariant
  for (let i = 0; i < rightFacing.landmarkDisplacements.length; i++) {
    const a = rightFacing.landmarkDisplacements[i];
    const b = leftFacing.landmarkDisplacements[i];
    assert.ok(Math.abs(b.deltaAnterior - a.deltaAnterior) < 1e-6, `Mirror Δanterior mismatch on ${a.id}`);
    assert.ok(Math.abs(b.deltaInferior - a.deltaInferior) < 1e-6, `Mirror Δinferior mismatch on ${a.id}`);
    assert.ok(Math.abs(b.magnitude - a.magnitude) < 1e-6, `Mirror magnitude mismatch on ${a.id}`);
  }
});

test("uncalibrated mode preserves px units with status 'uncalibrated-px' and never fabricates mm", () => {
  const phantom = generateSerialCephPairPhantom();
  const res = computeSuperimposition({
    landmarksT1: phantom.t1.landmarks,
    landmarksT2: phantom.t2.landmarks,
    method: "cranial-base-kabsch",
    calibrationT1: uncalibrated(),
    calibrationT2: uncalibrated(),
  });

  assert.equal(res.calibrated, false);
  assert.equal(res.unit, "px");
  assert.equal(res.status, "uncalibrated-px");
  assert.equal(res.registration.unit, "px");
  assert.equal(res.registration.status, "uncalibrated-px");
  assert.equal(res.pancherz.unit, "px");
  assert.equal(res.pancherz.status, "uncalibrated-px");
  assert.ok(Math.abs(res.pancherz.byId.overjet.delta - -9.0) < 0.06); // -3.0 mm * 3 px/mm = -9 px

  for (const lm of res.landmarkDisplacements) {
    assert.equal(lm.unit, "px");
    assert.equal(lm.status, "uncalibrated-px");
  }

  const csv = buildPancherzCsv(res);
  assert.match(csv, /,px,uncalibrated-px,/);
  assert.doesNotMatch(csv, /,mm,/);

  // Partial calibration (only T1 calibrated) also stays in uncalibrated px with a warning
  const partial = computeSuperimposition({
    landmarksT1: phantom.t1.landmarks,
    landmarksT2: phantom.t2.landmarks,
    method: "cranial-base-kabsch",
    calibrationT1: calibrationFromPixelsPerMm(3.0),
    calibrationT2: uncalibrated(),
  });
  assert.equal(partial.calibrated, false);
  assert.equal(partial.unit, "px");
  assert.equal(partial.status, "uncalibrated-px");
  assert.ok(partial.warnings.length >= 1);
});

test("uncalibrated scale warning prefers S-N, avoids crop false alarms, and warns neutrally at 8% scale difference", () => {
  const phantom = generateSerialCephPairPhantom();
  const sz = { width: phantom.t1.width, height: phantom.t1.height };

  // 1. Real 8% scale difference (0.92x) warns neutrally ("may differ in scale")
  const scaled92 = scaleLandmarks(phantom.t2.landmarks, 0.92);
  const diff8 = computeSuperimposition({
    landmarksT1: phantom.t1.landmarks,
    landmarksT2: scaled92,
    method: "cranial-base-kabsch",
    calibrationT1: uncalibrated(),
    calibrationT2: uncalibrated(),
    imageSizeT1: sz,
    imageSizeT2: { width: Math.round(sz.width * 0.92), height: Math.round(sz.height * 0.92) },
  });
  assert.ok(
    diff8.warnings.some((w) => /may differ in scale/i.test(w) && /S–N/i.test(w)),
    `expected neutral scale warning, got ${JSON.stringify(diff8.warnings)}`,
  );

  // 2. Control: same physical scale with T2 cropped to 85% width produces NO scale warning
  const croppedT2 = Object.fromEntries(
    Object.entries(phantom.t2.landmarks).map(([k, p]) => [k, { x: p.x - 40, y: p.y }]),
  );
  const cropped = computeSuperimposition({
    landmarksT1: phantom.t1.landmarks,
    landmarksT2: croppedT2,
    method: "cranial-base-kabsch",
    calibrationT1: uncalibrated(),
    calibrationT2: uncalibrated(),
    imageSizeT1: sz,
    imageSizeT2: { width: Math.round(sz.width * 0.85), height: sz.height },
  });
  assert.equal(cropped.warnings.some((w) => /differ in scale/i.test(w)), false);

  // 3. Control: uncalibrated pair with matching sizes and S-N length gets no scale warning
  const matched = computeSuperimposition({
    landmarksT1: phantom.t1.landmarks,
    landmarksT2: phantom.t2.landmarks,
    method: "cranial-base-kabsch",
    calibrationT1: uncalibrated(),
    calibrationT2: uncalibrated(),
    imageSizeT1: sz,
    imageSizeT2: sz,
  });
  assert.equal(matched.warnings.some((w) => /differ in scale/i.test(w)), false);
});

test("rotation-invariant turning sense allows 180-deg and sideways films, refuses mirrors, and warns on 2-point ambiguity", () => {
  const phantom = generateSerialCephPairPhantom();
  const cal = calibrationFromPixelsPerMm(phantom.t1.pxPerMm);
  const rotLandmarks = (L, deg) => {
    const a = (deg * Math.PI) / 180;
    const cx = phantom.t1.width / 2;
    const cy = phantom.t1.height / 2;
    return Object.fromEntries(
      Object.entries(L).map(([k, p]) => [
        k,
        {
          x: cx + (p.x - cx) * Math.cos(a) - (p.y - cy) * Math.sin(a),
          y: cy + (p.x - cx) * Math.sin(a) + (p.y - cy) * Math.cos(a),
        },
      ]),
    );
  };

  // 1. Same-facing T2 scanned upside down (180 deg) registers cleanly
  const upsideDown = computeSuperimposition({
    landmarksT1: phantom.t1.landmarks,
    landmarksT2: rotLandmarks(phantom.t2.landmarks, 180),
    method: "cranial-base-kabsch",
    calibrationT1: cal,
    calibrationT2: cal,
  });
  assert.ok(upsideDown.registration.rms < 0.05);
  assert.ok(Math.abs(Math.abs(upsideDown.registration.rotationDeg) - 175) < 0.5);

  // 2. Same-facing sideways films straddling -90 deg (-88 deg vs -92 deg) register cleanly
  const snBase = (Math.atan2(
    phantom.t1.landmarks.N.y - phantom.t1.landmarks.S.y,
    phantom.t1.landmarks.N.x - phantom.t1.landmarks.S.x,
  ) * 180) / Math.PI;
  const sideways = computeSuperimposition({
    landmarksT1: rotLandmarks(phantom.t1.landmarks, -88 - snBase),
    landmarksT2: rotLandmarks(phantom.t1.landmarks, -92 - snBase),
    method: "cranial-base-kabsch",
    calibrationT1: cal,
    calibrationT2: cal,
  });
  assert.ok(sideways.registration.rms < 1e-6);
  assert.ok(Math.abs(sideways.registration.rotationDeg - 4) < 0.05);

  // 3. Control: mirrored T2 is refused (with all landmarks AND when S, N, Po, Or are absent)
  const leftFacingT2 = mirrorLandmarks(phantom.t2.landmarks, phantom.t2.width);
  assert.throws(
    () =>
      computeSuperimposition({
        landmarksT1: phantom.t1.landmarks,
        landmarksT2: leftFacingT2,
        method: "cranial-base-kabsch",
        calibrationT1: cal,
        calibrationT2: cal,
      }),
    /Baseline T1 faces right while Follow-up T2 faces left.*Flip Follow-up T2 horizontally/i,
  );
  const noCranialT2 = { ...leftFacingT2 };
  delete noCranialT2.S;
  delete noCranialT2.N;
  delete noCranialT2.Po;
  delete noCranialT2.Or;
  assert.throws(
    () =>
      computeSuperimposition({
        landmarksT1: phantom.t1.landmarks,
        landmarksT2: noCranialT2,
        method: "cranial-base-kabsch",
        calibrationT1: cal,
        calibrationT2: cal,
      }),
    /opposite facing handedness.*Flip Follow-up T2 horizontally/i,
  );

  // 4. Only 2 landmarks (S and N, no third point off axis): warns instead of refusing
  const twoPtT1 = { S: phantom.t1.landmarks.S, N: phantom.t1.landmarks.N };
  const twoPtT2 = { S: leftFacingT2.S, N: leftFacingT2.N };
  const twoPtRes = computeSuperimposition({
    landmarksT1: twoPtT1,
    landmarksT2: twoPtT2,
    method: "sn-at-sella",
    calibrationT1: cal,
    calibrationT2: cal,
  });
  assert.ok(
    twoPtRes.warnings.some((w) => /handedness/i.test(w)),
    `expected handedness warning on 2-point pair, got ${JSON.stringify(twoPtRes.warnings)}`,
  );
});

test("parallel S–N axes need a third point to verify handedness, even at zero residual", () => {
  const pair = { S: { x: 10, y: 20 }, N: { x: 60, y: 20 } };
  const shifted = { S: { x: 20, y: 20 }, N: { x: 70, y: 20 } };
  for (const method of ["sn-at-sella", "cranial-base-kabsch"]) {
    for (const landmarksT2 of [pair, shifted]) {
      const result = computeSuperimposition({ landmarksT1: pair, landmarksT2, method });
      assert.equal(result.registration.rmsPx, 0);
      assert.equal(result.registration.txPx, pair.S.x - landmarksT2.S.x);
      assert.ok(result.warnings.some((w) => /handedness.*third.*landmark/i.test(w)));
    }
    const collapsed = { ...pair, N: pair.S };
    for (const [landmarksT1, landmarksT2] of [[pair, collapsed], [collapsed, pair]]) {
      assert.throws(() => computeSuperimposition({ landmarksT1, landmarksT2, method }), /distinct/i);
    }
    const triple = { ...pair, Me: { x: 50, y: 90 } };
    const control = computeSuperimposition({ landmarksT1: triple, landmarksT2: triple, method });
    assert.equal(control.warnings.some((w) => /handedness/i.test(w)), false);
  }
});

test("anisotropic DICOM spacing on T2 recovers exact zero rotation in mm and records flip provenance in outputs", () => {
  const phantom = generateSerialCephPairPhantom();
  const c1 = calibrationFromDicomMeta({ pixelSpacing: [0.1, 0.1] });
  const c2 = resolveTimepointCalibration({
    dicomCalibration: calibrationFromDicomMeta({ pixelSpacing: [0.2, 0.1] }),
    label: "T2",
  });
  const squashedT2 = Object.fromEntries(
    Object.entries(phantom.t1.landmarks).map(([k, p]) => [k, { x: p.x, y: p.y / 2 }]),
  );

  const res = computeSuperimposition({
    landmarksT1: phantom.t1.landmarks,
    landmarksT2: squashedT2,
    method: "cranial-base-kabsch",
    calibrationT1: c1,
    calibrationT2: c2,
  });
  assert.equal(res.unit, "mm");
  assert.ok(Math.abs(res.registration.rotationDeg) < 1e-6);
  assert.ok(res.registration.rms < 1e-6);
  assert.ok(res.warnings.some((w) => /anisotropic/i.test(w)));

  // Flip provenance recorded in JSON and CSV when flippedHorizontal is true, omitted when false
  const baseInfo = { name: "t1.png", sha256: "a", width: 640, height: 600, format: "png", flippedHorizontal: false };
  const flippedOut = buildOutputFiles(res, {
    t1Info: baseInfo,
    t2Info: { ...baseInfo, name: "t2.png", flippedHorizontal: true },
    landmarksT1: phantom.t1.landmarks,
    landmarksT2: squashedT2,
    settings: { method: "cranial-base-kabsch", pxPerMmT1: 0, pxPerMmT2: 0 },
    overlayPngBytes: new Uint8Array(),
  });
  assert.equal(flippedOut.record.parameters.t2FlippedHorizontal, true);
  assert.equal(flippedOut.record.results.followup.flippedHorizontal, true);
  assert.match(flippedOut.csvText, /t2_orientation.*flipped-horizontal/);

  const unflippedOut = buildOutputFiles(res, {
    t1Info: baseInfo,
    t2Info: { ...baseInfo, name: "t2.png", flippedHorizontal: false },
    landmarksT1: phantom.t1.landmarks,
    landmarksT2: squashedT2,
    settings: { method: "cranial-base-kabsch", pxPerMmT1: 0, pxPerMmT2: 0 },
    overlayPngBytes: new Uint8Array(),
  });
  assert.equal(unflippedOut.record.parameters.t2FlippedHorizontal, false);
  assert.equal(unflippedOut.record.results.followup.flippedHorizontal, false);
  assert.doesNotMatch(unflippedOut.csvText, /t2_orientation/);
});

test("handedness check uses only placed landmarks so partial 180-deg T2 placement is not falsely refused", () => {
  const phantom = generateSerialCephPairPhantom();
  const cal = calibrationFromPixelsPerMm(phantom.t1.pxPerMm);
  const T1 = phantom.t1.landmarks;
  const rot180 = (p) => ({ x: phantom.t1.width - p.x, y: phantom.t1.height - p.y });

  // User rotated T2 by 180° and placed only S and N, leaving Me at its default upright template
  const T2partial = {
    ...defaultLandmarksForSize(phantom.t1.width, phantom.t1.height),
    S: rot180(T1.S),
    N: rot180(T1.N),
  };
  const partialRes = computeSuperimposition({
    landmarksT1: T1,
    landmarksT2: T2partial,
    method: "sn-at-sella",
    calibrationT1: cal,
    calibrationT2: cal,
    placedT1: new Set(Object.keys(T1)),
    placedT2: new Set(["S", "N"]),
  });
  assert.ok(partialRes.registration.rms < 1e-6);
  assert.ok(partialRes.warnings.some((w) => /handedness/i.test(w)));

  // Control: once a mirrored Me IS placed on T2, opposite handedness IS refused
  const mirroredT2 = mirrorLandmarks(T1, phantom.t1.width);
  assert.throws(
    () =>
      computeSuperimposition({
        landmarksT1: T1,
        landmarksT2: mirroredT2,
        method: "sn-at-sella",
        calibrationT1: cal,
        calibrationT2: cal,
        placedT1: new Set(["S", "N", "Me"]),
        placedT2: new Set(["S", "N", "Me"]),
      }),
    /Flip Follow-up T2 horizontally/i,
  );
});

test("anisotropic [0.2, 0.1] DICOM preserves raw image pixel coordinates in landmarkDisplacements and labels axis scale ratios", () => {
  const phantom = generateSerialCephPairPhantom();
  const cAniso = calibrationFromDicomMeta({ pixelSpacing: [0.2, 0.1] });
  const T1 = phantom.t1.landmarks;
  // Shift Me downward by 10 image rows (10 * 0.2 mm/row = 2.0 mm) while keeping cranial base identical
  const T2 = { ...T1, Me: { x: T1.Me.x, y: T1.Me.y + 10 } };

  const res = computeSuperimposition({
    landmarksT1: T1,
    landmarksT2: T2,
    method: "cranial-base-kabsch",
    calibrationT1: cAniso,
    calibrationT2: cAniso,
  });
  const meDisp = res.landmarkDisplacements.find((d) => d.id === "Me");
  assert.ok(Math.abs(meDisp.t1Px.x - T1.Me.x) < 1e-9);
  assert.ok(Math.abs(meDisp.t1Px.y - T1.Me.y) < 1e-9, `t1Px.y must stay raw image px (${T1.Me.y}), got ${meDisp.t1Px.y}`);
  assert.ok(Math.abs(meDisp.t2RegPx.y - (T1.Me.y + 10)) < 1e-9);
  assert.ok(Math.abs(meDisp.deltaInferiorPx - 10) < 1e-9);
  assert.ok(Math.abs(meDisp.deltaInferior - 2.0) < 1e-6);

  // Report shows axis scale ratios for anisotropic pairs
  const mkEl = (tag) => ({
    tag,
    className: "",
    textContent: "",
    children: [],
    append(...items) {
      this.children.push(...items);
    },
    replaceChildren(...items) {
      this.children = [...items];
    },
  });
  const collectText = (n) => [n.textContent || "", ...(n.children || []).map(collectText)].join(" ");
  const container = mkEl("div");
  container.ownerDocument = { createElement: mkEl };
  renderSuperimposeReport(container, {
    analysis: res,
    t1Info: { name: "t1.dcm", flippedHorizontal: false },
    t2Info: { name: "t2.dcm", flippedHorizontal: false },
  });
  const report = collectText(container);
  assert.match(report, /Axis scale ratios \(X \/ Y\).*1\.0000× \/ 2\.0000×/);
  assert.match(report, /T2 column and row spacing divided by T1 column spacing/);
  assert.doesNotMatch(report, /Scale T2→T1 1\.000×/);
});

test("resetting preset landmarks after Flip T2 mirrors preset coordinates and marks them unplaced", () => {
  const phantom = generateSerialCephPairPhantom();
  const width = phantom.t2.width;
  const height = phantom.t2.height;

  const afterResetFlipped = resolveSlotLandmarksState({
    presetLandmarks: phantom.t2.landmarks,
    width,
    height,
    flippedHorizontal: true,
    fromReset: true,
  });
  assert.equal(afterResetFlipped.placedIds.size, 0);
  assert.ok(Math.abs(afterResetFlipped.landmarks.S.x - (width - 1 - phantom.t2.landmarks.S.x)) < 1e-9);
  assert.equal(afterResetFlipped.landmarks.S.y, phantom.t2.landmarks.S.y);

  // Control: initial load of unflipped preset keeps original coordinates and marks them placed
  const initialUnflipped = resolveSlotLandmarksState({
    presetLandmarks: phantom.t2.landmarks,
    width,
    height,
    flippedHorizontal: false,
    fromReset: false,
  });
  assert.equal(initialUnflipped.placedIds.size, Object.keys(phantom.t2.landmarks).length);
  assert.equal(initialUnflipped.landmarks.S.x, phantom.t2.landmarks.S.x);
});
