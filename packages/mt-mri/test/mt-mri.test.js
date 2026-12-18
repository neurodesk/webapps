import assert from "node:assert/strict";
import test from "node:test";
import {
  analyzeMtVolumes,
  computeB1MtsatGain,
  computeMtrVoxel,
  computeMtsatVoxel,
  computeR1AndA,
  effectiveAngle,
  validateParameters,
} from "../src/index.js";

test("effectiveAngle and computeR1AndA match Helms small-angle and Edwards (2026) 2*tan(theta/2) closed forms", () => {
  const faPd = (6 * Math.PI) / 180;
  const faT1 = (20 * Math.PI) / 180;
  const trPd = 0.028;
  const trT1 = 0.018;

  assert.ok(Math.abs(effectiveAngle(faT1, 1.0, "small_angle") - faT1) < 1e-15);
  assert.ok(Math.abs(effectiveAngle(faT1, 1.0, "tangent") - 2 * Math.tan(faT1 / 2)) < 1e-15);

  // Forward-generate noise-free Ernst signals for known R1 = 1.0 s^-1, A = 1000
  const trueR1 = 1.0;
  const trueA = 1000.0;
  const ernst = (fa, tr, b1) => {
    const th = b1 * fa;
    const e1 = Math.exp(-trueR1 * tr);
    return (trueA * Math.sin(th) * (1 - e1)) / (1 - e1 * Math.cos(th));
  };

  for (const b1 of [0.8, 1.0, 1.2]) {
    const sPd = ernst(faPd, trPd, b1);
    const sT1 = ernst(faT1, trT1, b1);

    const tanFit = computeR1AndA(sPd, sT1, faPd, trPd, faT1, trT1, b1, "tangent");
    const smallFit = computeR1AndA(sPd, sT1, faPd, trPd, faT1, trT1, b1, "small_angle");
    assert.ok(tanFit && smallFit);

    // Edwards (2026) 2*tan(theta/2) recovers true R1 within < 0.02% even at b1 = 1.2 (24 deg)!
    assert.ok(Math.abs(tanFit.r1 - trueR1) / trueR1 < 2e-4, `tangent R1 err at b1=${b1}: ${tanFit.r1}`);
    // Small-angle approximation has expected ~1-2% bias at 20-24 deg (always larger error than tangent)
    assert.ok(Math.abs(tanFit.r1 - trueR1) < Math.abs(smallFit.r1 - trueR1));
  }
});

test("computeMtsatVoxel matches qMRLab 3.0.0 at B1=1 and hMRI Helms / Lipp B1+ correction models", () => {
  const base = {
    sMt: 50,
    sPd: 100,
    sT1: 110,
    faMtRad: (6 * Math.PI) / 180,
    trMtSec: 0.028,
    faPdRad: (6 * Math.PI) / 180,
    trPdSec: 0.028,
    faT1Rad: (20 * Math.PI) / 180,
    trT1Sec: 0.028,
  };

  // Verified against live vnmd/qmrlab_3.0.0 MTSAT_exec.m (B1 = 1 -> MTsat = 2.7306 p.u.)
  const nom = computeMtsatVoxel({ ...base, hasB1: false, angleApprox: "small_angle" });
  assert.equal(nom.mtsatValid, true);
  assert.ok(Math.abs(nom.mtsat - 2.7305626) < 1e-4, `nom MTsat=${nom.mtsat}`);

  // Helms (2015/2021) empirical residual correction: delta_nom * (1 - 0.4) / (1 - 0.4 * b1)
  // Verified against Astra/Fable probes: b1=0.8 -> 2.4094, b1=1.2 -> 3.1507 p.u.
  const h08 = computeMtsatVoxel({ ...base, hasB1: true, b1: 0.8, angleApprox: "small_angle", b1CorrectionModel: "helms", b1Factor: 0.4 });
  const h12 = computeMtsatVoxel({ ...base, hasB1: true, b1: 1.2, angleApprox: "small_angle", b1CorrectionModel: "helms", b1Factor: 0.4 });
  assert.ok(Math.abs(h08.mtsat - nom.mtsat * ((1 - 0.4) / (1 - 0.4 * 0.8))) < 1e-12);
  assert.ok(Math.abs(h12.mtsat - nom.mtsat * ((1 - 0.4) / (1 - 0.4 * 1.2))) < 1e-12);
  // Quantitative R1 scales strictly as b1^2 in small_angle mode (matching qMRLab 3.0.0)
  assert.ok(Math.abs(h08.r1 - 0.64 * nom.r1) < 1e-12);
  assert.ok(Math.abs(h12.r1 - 1.44 * nom.r1) < 1e-12);

  // Lipp (2023) model with C = 1.2 uses b1 inside MTsat and multiplies by 1 / (1 + C * (b1 - 1))
  const l11 = computeMtsatVoxel({ ...base, hasB1: true, b1: 1.1, angleApprox: "tangent", b1CorrectionModel: "lipp", b1Factor: 1.2 });
  assert.equal(l11.mtsatValid, true);
  assert.ok(l11.mtsat > 0 && l11.t1 > 0);
});

test("B1+ pole guards, T1/MTsat separation, Float32 overflow guard, MTR edge cases, and swap warning", () => {
  // Helms C=0.4 pole at b1=2.5 (rejected by B1_MAX=2.2); C=0.9 pole at b1=1.12 -> denom = -0.008 -> b1_pole
  assert.equal(computeB1MtsatGain(2.4, "helms", 0.4).gain, null);
  assert.equal(computeB1MtsatGain(1.12, "helms", 0.9).reason, "b1_pole");
  // Lipp C=1.2 pole at b1=0.167 (rejected by B1_MIN=0.3); C=2.0 pole at b1=0.45 -> denom = -0.1 -> b1_pole
  assert.equal(computeB1MtsatGain(0.2, "lipp", 1.2).gain, null);
  assert.equal(computeB1MtsatGain(0.45, "lipp", 2.0).reason, "b1_pole");
  // Lipp at 7T low-B1 (b1=0.55, C=1.2) stays valid (gain = 1/(1 - 0.54) ≈ 2.174)
  const lippLow = computeB1MtsatGain(0.55, "lipp", 1.2);
  assert.ok(lippLow.gain !== null && Math.abs(lippLow.gain - 1 / (1 + 1.2 * (0.55 - 1))) < 1e-12);

  // MTsat B1+ pole does NOT discard valid T1/R1
  const poleVoxel = computeMtsatVoxel({
    sMt: 50,
    sPd: 100,
    sT1: 110,
    faMtRad: (6 * Math.PI) / 180,
    trMtSec: 0.028,
    faPdRad: (6 * Math.PI) / 180,
    trPdSec: 0.028,
    faT1Rad: (20 * Math.PI) / 180,
    trT1Sec: 0.018,
    hasB1: true,
    b1: 1.5,
    angleApprox: "tangent",
    b1CorrectionModel: "helms",
    b1Factor: 0.7, // denom = 1 - 1.05 = -0.05 -> pole for MTsat, valid for T1/R1!
  });
  assert.equal(poleVoxel.t1Valid, true);
  assert.ok(poleVoxel.t1 > 0 && poleVoxel.r1 > 0);
  assert.equal(poleVoxel.mtsatValid, false);
  assert.equal(poleVoxel.reason, "b1_pole");

  // Helms C >= 1 rejected by parameter validation
  assert.throws(
    () =>
      validateParameters({
        mode: "mtsat",
        mtFlipDeg: 6,
        mtTrMs: 28,
        pdFlipDeg: 6,
        pdTrMs: 28,
        t1FlipDeg: 20,
        t1TrMs: 18,
        b1CorrectionModel: "helms",
        b1Factor: 1.0,
      }),
    /Helms B1\+ correction factor/i
  );

  // Float32 overflow voxel (sMt = 1e-40 -> MTsat overflows Float32) is marked invalid, never aborts export
  const overflowVoxel = computeMtsatVoxel({
    sMt: 1e-40,
    sPd: 100,
    sT1: 110,
    faMtRad: (6 * Math.PI) / 180,
    trMtSec: 0.028,
    faPdRad: (6 * Math.PI) / 180,
    trPdSec: 0.028,
    faT1Rad: (20 * Math.PI) / 180,
    trT1Sec: 0.018,
    hasB1: false,
    angleApprox: "tangent",
  });
  assert.equal(overflowVoxel.t1Valid, true);
  assert.equal(overflowVoxel.mtsatValid, false);
  assert.equal(overflowVoxel.reason, "float32_overflow");

  // MTR edge cases matching live vnmd/qmrlab_3.0.0 mt_ratio.m
  assert.equal(computeMtrVoxel(0, 100), 100);
  assert.equal(computeMtrVoxel(120, 100), -20);
  assert.equal(computeMtrVoxel(5, 0), null);

  // Degenerate PDw/T1w contrast rejected
  assert.throws(
    () =>
      validateParameters({
        mode: "mtsat",
        mtFlipDeg: 6,
        mtTrMs: 28,
        pdFlipDeg: 6,
        pdTrMs: 28,
        t1FlipDeg: 6,
        t1TrMs: 28,
      }),
    /distinct flip-angle/i
  );

  // Swapped MTw / PDw (even a 2% inversion) produces an explicit warning and discloses underflow in histogram
  const n = 64;
  const pdwLow = new Float32Array(n).fill(100);
  const mtwSlightlyHigh = new Float32Array(n).fill(102);
  const swappedRes = analyzeMtVolumes({ mtw: mtwSlightlyHigh, pdw: pdwLow, params: { mode: "mtr" } });
  assert.ok(swappedRes.warnings.some((w) => /swapped/i.test(w)));
  assert.match(swappedRes.plot.title, /64 < 0 omitted/);

  // Wrong B1+ units (percent values labelled "relative") rejected clearly
  const pdw = new Float32Array(n).fill(100);
  const mtw = new Float32Array(n).fill(50);
  const t1w = new Float32Array(n).fill(110);
  const b1Pct = new Float32Array(n).fill(95);
  assert.throws(
    () =>
      analyzeMtVolumes({
        mtw,
        pdw,
        t1w,
        b1map: b1Pct,
        params: {
          mode: "mtsat",
          mtFlipDeg: 6,
          mtTrMs: 28,
          pdFlipDeg: 6,
          pdTrMs: 28,
          t1FlipDeg: 20,
          t1TrMs: 18,
          b1Units: "relative",
        },
      }),
    /B1\+ map units/i
  );

  // Separate validity: a voxel with invalid R1 (sT1 = 10 -> negative R1) still produces valid MTR!
  const t1Mixed = new Float32Array(n).fill(110);
  t1Mixed[0] = 10; // yields R1 < 0 at voxel 0
  const mask = new Uint8Array(n).fill(1);
  mask.fill(2, 32, 64);
  const res = analyzeMtVolumes({
    mtw,
    pdw,
    t1w: t1Mixed,
    mask,
    params: {
      mode: "mtsat",
      mtFlipDeg: 6,
      mtTrMs: 28,
      pdFlipDeg: 6,
      pdTrMs: 28,
      t1FlipDeg: 20,
      t1TrMs: 18,
      angleApprox: "tangent",
    },
  });
  assert.equal(res.validMasks.mtsat[0], 0);
  assert.equal(res.maps.mtsat[0], 0);
  assert.equal(res.validMasks.mtr[0], 1);
  assert.equal(res.maps.mtr[0], 50);
  assert.equal(res.exclusions.r1_invalid, 1);
  assert.equal(res.exclusions.t1_excluded, 1);
  assert.equal(res.regions.length, 2);
  assert.equal(res.regions[0].region, "ROI 1");
  assert.equal(res.regions[1].region, "ROI 2");
});
