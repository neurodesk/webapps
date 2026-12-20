import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { deflateSync } from "node:zlib";
import { fileURLToPath } from "node:url";
import path from "node:path";

import {
  angularFrequencyRadPerNs,
  phasorFromLifetime,
  phasorFromSignal1D,
  phasorFromTcspcStack,
  sumReferenceDecay,
  parseReferenceDecayCsv,
  parseSimfcsRef,
  parseSimfcsR64,
  computeCalibrationFactor,
  applyCalibration,
  medianFilterPhasor,
  phasorToNormalLifetime,
  computeLifetimeMaps,
  computeFretTrajectory,
  mapFretEfficiency,
  evaluateCursors,
  analyzeFlimPhasor,
  recomputeCursors,
} from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const fixture = JSON.parse(
  readFileSync(path.join(__dirname, "fixtures/flim-phasor-oracle-reference.json"), "utf8"),
);

test("Discrete finite-bin exponentials satisfy exact geometric-series phasor identity and calibration recovers band-limited lifetimes", () => {
  const freq = 80;
  const bins = 64;
  const dt = (1000 / freq) / bins;

  for (const tau of [0.5, 2.0, 4.0]) {
    const sig = new Float64Array(bins);
    for (let k = 0; k < bins; k++) sig[k] = Math.exp((-k * dt) / tau);
    const q = Math.exp(-dt / tau);
    for (const h of [1, 2]) {
      const p = phasorFromSignal1D(sig, h);
      const theta = (2 * Math.PI * h) / bins;
      const denomRe = 1 - q * Math.cos(theta);
      const denomIm = -q * Math.sin(theta);
      const denomSq = denomRe * denomRe + denomIm * denomIm;
      const zRe = ((1 - q) * denomRe) / denomSq;
      const zIm = (-(1 - q) * denomIm) / denomSq;
      assert.ok(Math.abs(p.g - zRe) < 1e-13, `h=${h} tau=${tau} g mismatch`);
      assert.ok(Math.abs(p.s - zIm) < 1e-13, `h=${h} tau=${tau} s mismatch`);
    }
  }

  // Shifted positive band-limited signal with known exact Fourier coefficients recovers exact continuous lifetimes
  const shiftRad1 = (2 * Math.PI * 13) / bins;
  const shiftRad2 = (4 * Math.PI * 13) / bins;
  const makeBandLimited = (tau) => {
    const p1 = phasorFromLifetime(tau, freq, 1);
    const p2 = phasorFromLifetime(tau, freq, 2);
    const y = new Float64Array(bins);
    for (let k = 0; k < bins; k++) {
      const t1 = (2 * Math.PI * k) / bins - shiftRad1;
      const t2 = (4 * Math.PI * k) / bins - shiftRad2;
      y[k] = 1000 * (1 + 0.7 * (p1.g * Math.cos(t1) + p1.s * Math.sin(t1)) + 0.28 * (p2.g * Math.cos(t2) + p2.s * Math.sin(t2)));
    }
    return y;
  };
  const refDecay = makeBandLimited(4.0);
  for (const tau of [0.5, 2.0, 4.0]) {
    const sample = makeBandLimited(tau);
    for (const h of [1, 2]) {
      const res = analyzeFlimPhasor(
        { kind: "tcspc", bins, height: 1, width: 1, data: sample, referenceDecay: refDecay },
        { frequencyMhz: freq, harmonic: h, referenceLifetimeNs: 4.0, intensityMin: 0, medianSize: 1, medianRepeat: 0 },
      );
      assert.ok(Math.abs(res.tauPhi[0] - tau) < 1e-12);
      assert.ok(Math.abs(res.tauMod[0] - tau) < 1e-12);
      assert.ok(Math.abs(res.tauNorm[0] - tau) < 1e-12);
      assert.ok(Math.abs(res.deltaTau[0]) < 1e-12);
    }
  }
});

test("NaN-aware nearest-edge median filter handles border clamping and NaN neighbors exactly", () => {
  // Exact counterexample where phasorpy 0.6 Cython quickselect returned 5.5 instead of 3.5
  const g = Float64Array.from([4, 5, 2, Number.NaN, 3, 8, 7, 0, 1]);
  const s = new Float64Array(g);
  const res = medianFilterPhasor(g, s, 3, 3, { size: 3, repeat: 1 });
  assert.equal(Number.isNaN(res.g[3]), true, "intrinsically NaN pixel stays NaN");
  assert.equal(res.g[4], 3.5, "center median of 8 finite values [0,1,2,3,4,5,7,8] is 3.5");
  assert.equal(res.g[0], 4, "top-left corner clamps edge indices cleanly");

  assert.throws(() => medianFilterPhasor(g, s, 3, 3, { size: 2, repeat: 1 }), /odd integer/i);
  assert.throws(() => medianFilterPhasor(g, s, 3, 3, { size: 3, repeat: -1 }), /repeat/i);
});

test("FRET quenching trajectory handles E=1 zero-weight limit, explicit donorLifetimeNs, background, and nearest-neighbor mapping", () => {
  // Exact E=1 limit when f_fret = 1, f_bg = 0 must return (1, 0) instead of NaN
  const pure = computeFretTrajectory({
    frequencyMhz: 80,
    harmonic: 1,
    donorLifetimeNs: 2.5,
    donorFretting: 1.0,
    donorBackground: 0.0,
    steps: 101,
  });
  assert.equal(pure.g[100], 1);
  assert.equal(pure.s[100], 0);
  const zD = phasorFromLifetime(2.5, 80, 1);
  assert.ok(Math.abs(pure.g[0] - zD.g) < 1e-15);
  assert.ok(Math.abs(pure.s[0] - zD.s) < 1e-15);

  // Derived donor lifetime from (0.72, 0.45) @ 80 MHz matches normal lifetime projection
  const cfpTraj = computeFretTrajectory({
    frequencyMhz: 80,
    harmonic: 1,
    donorG: 0.72,
    donorS: 0.45,
    donorFretting: 1.0,
    donorBackground: 0.1,
    backgroundG: 0.60,
    backgroundS: 0.41,
    steps: 1001,
  });
  assert.ok(Math.abs(cfpTraj.donorLifetimeNs - phasorToNormalLifetime(0.72, 0.45, 80, 1)) < 1e-15);
  assert.ok(Math.abs(cfpTraj.donorLifetimeNs - 1.241847078626017) < 1e-12);

  // Nearest-neighbor recovers exact E on trajectory points and masks far points with NaN
  const testG = Float64Array.from([cfpTraj.g[0], cfpTraj.g[250], cfpTraj.g[600], 0.05]);
  const testS = Float64Array.from([cfpTraj.s[0], cfpTraj.s[250], cfpTraj.s[600], 0.05]);
  const mapped = mapFretEfficiency(testG, testS, Uint8Array.from([1, 1, 1, 1]), cfpTraj, { maxDist: 0.05 });
  assert.equal(mapped.mappedCount, 3);
  assert.equal(mapped.efficiencyMap[0], 0);
  assert.equal(mapped.efficiencyMap[1], 0.25);
  assert.equal(mapped.efficiencyMap[2], 0.6);
  assert.equal(Number.isNaN(mapped.efficiencyMap[3]), true);

  // Partial fretting without background warns about endpoint degeneracy
  const degen = computeFretTrajectory({
    frequencyMhz: 80,
    donorLifetimeNs: 2.5,
    donorFretting: 0.7,
    donorBackground: 0.0,
    steps: 51,
  });
  assert.ok(degen.warnings.some((w) => /uniquely identifiable/i.test(w)));
});

test("SimFCS .ref and zlib .r64 parsers round-trip identically and detect absent second harmonic", async () => {
  const dim = 4;
  const nPix = dim * dim;
  const raw = new Float32Array(5 * nPix);
  for (let p = 0; p < nPix; p++) {
    raw[p] = 1000 + p * 50; // intensity
    raw[nPix + p] = 28 + p; // phi1 deg
    raw[2 * nPix + p] = 0.82 - p * 0.005; // mod1
    raw[3 * nPix + p] = 0; // phi2 deg
    raw[4 * nPix + p] = 0; // mod2 empty
  }
  const refBytes = new Uint8Array(raw.buffer.slice(0));
  const parsedRef = parseSimfcsRef(refBytes);
  assert.equal(parsedRef.width, dim);
  assert.equal(parsedRef.height, dim);
  assert.equal(parsedRef.hasHarmonic1, true);
  assert.equal(parsedRef.hasHarmonic2, false);
  assert.equal(parsedRef.nonStandardDimension, true);

  // Build valid .r64: int32(dim) + raw float32 planes inside a single zlib stream
  const payload = new Uint8Array(4 + refBytes.byteLength);
  new DataView(payload.buffer).setInt32(0, dim, true);
  payload.set(refBytes, 4);
  const r64Bytes = new Uint8Array(deflateSync(payload));
  const parsedR64 = await parseSimfcsR64(r64Bytes);
  for (let p = 0; p < nPix; p++) {
    assert.equal(parsedR64.intensity[p], parsedRef.intensity[p]);
    assert.equal(parsedR64.harmonics[1].g[p], parsedRef.harmonics[1].g[p]);
    assert.equal(parsedR64.harmonics[1].s[p], parsedRef.harmonics[1].s[p]);
  }

  // Selecting absent harmonic 2 throws cleanly
  assert.throws(
    () => analyzeFlimPhasor({ kind: "simfcs", ...parsedRef }, { frequencyMhz: 80, harmonic: 2, intensityMin: 0 }),
    /Harmonic 2 modulation plane is empty/i,
  );
  // Truncated .ref throws cleanly
  assert.throws(() => parseSimfcsRef(new Uint8Array(100)), /Invalid SimFCS \.ref/i);
});

test("Physical QC separates outside-semicircle from outside-unit-disk and cursor recomputation updates masks and CSV atomically", () => {
  const g = Float64Array.from([0.70, 0.72, 0.90, -0.10, 0.50]);
  const s = Float64Array.from([0.30, 0.47, 0.50, 0.20, 0.50]); // idx 1 outside semicircle but inside unit disk; idx 2 outside unit disk; idx 3 negative g
  const intensity = Float64Array.from([200, 200, 200, 200, 20]); // idx 4 below threshold 50
  const maps = computeLifetimeMaps(g, s, intensity, { frequencyMhz: 80, harmonic: 1, intensityMin: 50 });

  assert.equal(maps.validCount, 4);
  assert.equal(maps.qc.outsideSemicircleCount, 3); // idx 1, 2, 3
  assert.equal(maps.qc.outsideUnitDiskCount, 1); // idx 2 only
  assert.equal(maps.qc.nonPositivePhaseCount, 1); // idx 3 only
  assert.equal(Number.isFinite(maps.tauMod[1]), true, "inside unit disk has real tau_mod");
  assert.equal(Number.isNaN(maps.tauMod[2]), true, "outside unit disk sets tau_mod to NaN");
  assert.equal(Number.isNaN(maps.tauPhi[3]), true, "negative g sets tau_phi to NaN");

  // Full analysis + recomputeCursors bitmask overlap
  const cur = evaluateCursors(g, s, maps.validMask, maps, null, [
    { id: "c1", label: "C1", g: 0.71, s: 0.31, radius: 0.05 },
    { id: "c2", label: "C2", g: 0.70, s: 0.30, radius: 0.05 },
  ]);
  assert.equal(cur.mask[0], 3, "overlapping cursor sets bitmask 3");
  assert.equal(cur.overlapCount, 1);

  // Reference decay CSV parser and TCSPC stack + recomputeCursors
  const csvDecay = parseReferenceDecayCsv("# header\nbin,counts\n0,10\n1,50\n2,30\n3,10\n4,5\n5,2\n");
  assert.equal(csvDecay.length, 6);
  const stack = new Float64Array(6 * 4);
  for (let k = 0; k < 6; k++) {
    for (let p = 0; p < 4; p++) stack[k * 4 + p] = csvDecay[k] * (p + 1);
  }
  const res = analyzeFlimPhasor(
    { kind: "tcspc", bins: 6, height: 2, width: 2, data: stack, referenceDecay: sumReferenceDecay(stack, 6, 2, 2) },
    { frequencyMhz: 80, harmonic: 1, referenceLifetimeNs: 4.0, intensityMin: 10, medianSize: 1, medianRepeat: 0 },
  );
  const z4 = phasorFromLifetime(4.0, 80, 1);
  const moved = recomputeCursors(res, [
    { id: "cursor_1", label: "Moved 1", g: z4.g, s: z4.s, radius: 0.05 },
    { id: "cursor_2", label: "Moved 2", g: 0.9, s: 0.1, radius: 0.02 },
  ]);
  assert.equal(moved.summary.cursors[0].pixelCount, 4);
  assert.equal(moved.summary.cursors[1].pixelCount, 0);
  assert.match(moved.metricsCsv, /Moved 1,4,/);
});

test("Validation guards reject invalid frequencies, negative counts, zero references, and bin mismatches", () => {
  assert.throws(() => angularFrequencyRadPerNs(0, 1), /positive/i);
  assert.throws(() => phasorFromSignal1D([10, -1, 5, 2], 1), /non-negative/i);
  assert.throws(() => phasorFromTcspcStack(new Float64Array(12), 3, 2, 2), /at least 4/i);
  assert.throws(
    () => computeCalibrationFactor(new Float64Array(8), { frequencyMhz: 80, referenceLifetimeNs: 4.0, harmonic: 1 }),
    /zero total photons/i,
  );
  const cal = applyCalibration(Float64Array.from([0.5, Number.NaN]), Float64Array.from([0.2, Number.NaN]), {
    factorRe: 1,
    factorIm: 0,
  });
  assert.equal(cal.g[0], 0.5);
  assert.equal(Number.isNaN(cal.g[1]), true);
});

test("Regression guards: blank/NaN/hex CSV counts, prompt tau=0 IRF, invalid cursor/FRET fields, and corrupt .r64 message", async () => {
  // Blank CSV count, first-row NaN, and hex literals must throw
  assert.throws(() => parseReferenceDecayCsv("bin,counts\n0,10\n1,\n2,20\n3,5\n4,2\n"), /missing or invalid count/i);
  assert.throws(() => parseReferenceDecayCsv("0,NaN\n1,10\n2,20\n3,5\n4,2\n"), /missing or invalid count/i);
  assert.throws(() => parseReferenceDecayCsv("bin,counts\n0,0x10\n1,10\n2,20\n3,5\n4,2\n"), /missing or invalid count/i);

  // Prompt scatter IRF standard (referenceLifetimeNs = 0) yields theoretical phasor (1, 0)
  const promptCal = computeCalibrationFactor(Float64Array.from([0, 100, 0, 0, 0, 0, 0, 0]), {
    frequencyMhz: 80,
    referenceLifetimeNs: 0,
    harmonic: 1,
  });
  assert.equal(promptCal.theoryG, 1);
  assert.equal(promptCal.theoryS, 0);

  // Explicit "NaN" donor lifetime and out-of-range backgroundG must throw (never silently fall back)
  assert.throws(() => computeFretTrajectory({ frequencyMhz: 80, donorLifetimeNs: "NaN" }), /finite positive/i);
  assert.throws(() => computeFretTrajectory({ frequencyMhz: 80, donorG: 0.72, donorS: 0.45, backgroundG: 999 }), /Background phasor g/i);

  // Blank cursor coordinate string must throw (never coerce to 0)
  assert.throws(
    () =>
      evaluateCursors(
        Float64Array.from([0.5]),
        Float64Array.from([0.3]),
        Uint8Array.from([1]),
        { tauPhi: Float64Array.from([1]), tauMod: Float64Array.from([1]), tauNorm: Float64Array.from([1]), deltaTau: Float64Array.from([0]) },
        null,
        [{ id: "c1", label: "C1", g: "", s: 0.3, radius: 0.05 }],
      ),
    /required/i,
  );

  // Corrupt .r64 produces a descriptive zlib error message
  await assert.rejects(() => parseSimfcsR64(new Uint8Array([0, 1, 2, 3, 4, 5, 6, 7, 8, 9])), /valid zlib-compressed SimFCS \.r64/i);
});

test("Committed container oracle fixture records pinned PhasorPy 0.6 verification parity for both examples", () => {
  assert.equal(fixture.schemaVersion, 1);
  assert.equal(fixture.referenceVersions.phasorpy, "0.6");
  assert.ok(fixture.gate1MaxErrors.maxNormErr < 1e-14);
  assert.ok(fixture.gate1MaxErrors.maxFretErr < 1e-14);
  assert.ok(fixture.gate1MaxErrors.maxDiscreteErr < 1e-14);
  assert.ok(fixture.gate1MaxErrors.maxBandlimitedErr < 1e-13);
  assert.equal(fixture.example1.validPixels, 53219);
  assert.equal(fixture.example1.cursors[0].pixelCount, 26367);
  assert.equal(fixture.example1.cursors[1].pixelCount, 15203);
  assert.equal(fixture.example2.validPixels, 4094);
  assert.equal(fixture.example2.outsideSemicircleCount, 731);
  assert.equal(fixture.example2.fretMappedPixels, 4087);
  assert.ok(Math.abs(fixture.example2.cursors[0].fretEfficiencyMedian - 0.029) < 1e-6);
  assert.ok(Math.abs(fixture.example2.cursors[1].fretEfficiencyMedian - 0.233) < 1e-6);
  assert.equal(fixture.gate3.r64ExactMaxDiff, 0);
  assert.equal(fixture.gate3.r64LfdMaxDiff, 0);
});
