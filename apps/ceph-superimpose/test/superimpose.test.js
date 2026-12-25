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
  calibrationFromPixelsPerMm,
  generateSerialCephPairPhantom,
  uncalibrated,
} from "@neurodesk/dental-core";
import {
  computeSuperimposition,
  fitRigid2dKabsch,
} from "../src/core/superimpose.js";
import { buildPancherzCsv } from "../src/outputs.js";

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

test("uncalibrated T1/T2 with unequal pixel scales emit scale-mismatch warning while matching scales stay clean", () => {
  const phantom = generateSerialCephPairPhantom();
  const halfT2 = scaleLandmarks(phantom.t2.landmarks, 0.5);

  const mismatch = computeSuperimposition({
    landmarksT1: phantom.t1.landmarks,
    landmarksT2: halfT2,
    method: "cranial-base-kabsch",
    calibrationT1: uncalibrated(),
    calibrationT2: uncalibrated(),
    imageSizeT1: { width: phantom.t1.width, height: phantom.t1.height },
    imageSizeT2: { width: Math.round(phantom.t2.width / 2), height: Math.round(phantom.t2.height / 2) },
  });
  assert.ok(
    mismatch.warnings.some((w) => /different pixel scales/i.test(w) && /S–N/i.test(w)),
    `expected scale-mismatch warning, got ${JSON.stringify(mismatch.warnings)}`,
  );

  // Ordinary control: uncalibrated pair with same image size and same S-N length gets no scale-mismatch warning
  const matched = computeSuperimposition({
    landmarksT1: phantom.t1.landmarks,
    landmarksT2: phantom.t2.landmarks,
    method: "cranial-base-kabsch",
    calibrationT1: uncalibrated(),
    calibrationT2: uncalibrated(),
    imageSizeT1: { width: phantom.t1.width, height: phantom.t1.height },
    imageSizeT2: { width: phantom.t2.width, height: phantom.t2.height },
  });
  assert.equal(matched.warnings.some((w) => /different pixel scales/i.test(w)), false);
});

test("opposite-facing cephalograms (right-facing T1 vs left-facing T2) are refused with an actionable error", () => {
  const phantom = generateSerialCephPairPhantom();
  const cal = calibrationFromPixelsPerMm(phantom.t1.pxPerMm);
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
});
