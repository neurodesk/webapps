import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  b1ValueToAlphaDeg,
  buildEpgBasis,
  epgDecayCurve,
  erfc,
  fitVoxelMwi,
  logspaceT2Grid,
  lsqnonnegChi2,
  lsqnonnegLcurve,
  nnlsSolve,
  partitionT2Spectrum,
  runMyelinWaterAnalysis,
  sigmoidWeights,
  validateMyelinWaterParams,
} from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const fixture = JSON.parse(
  fs.readFileSync(path.join(__dirname, "fixtures", "decaes-v0.7.1.json"), "utf8"),
);

test("EPG decay curves match frozen DECAES v0.7.1 oracle to < 1e-13 across alpha (incl. >180 deg) and beta", () => {
  let maxErr = 0;
  for (const c of fixture.epg_cases) {
    const got = epgDecayCurve(c.etl, c.alpha, c.te, c.t2, c.t1, c.beta);
    assert.equal(got.length, c.etl);
    for (let i = 0; i < c.etl; i += 1) {
      const err = Math.abs(got[i] - c.curve[i]);
      if (err > maxErr) maxErr = err;
    }
  }
  assert.ok(maxErr < 1e-13, `Expected max EPG error < 1e-13, got ${maxErr}`);
});

test("EPG first echo, T1 sensitivity at beta != 180, and un-clamped B1 > 1 physics", () => {
  const te = 6.0;
  const t2 = 50.0;
  const alpha = 137.5;
  const curve = epgDecayCurve(32, alpha, te, t2, 1000.0, 180.0);
  const halfRad = (0.5 * alpha * Math.PI) / 180;
  const expectedFirst = Math.exp(-te / t2) * Math.abs(Math.pow(Math.sin(halfRad), 3));
  assert.ok(Math.abs(curve[0] - expectedFirst) < 1e-15);

  // T1 must remain active when beta != 180 even at alpha = 180
  const shortT1 = epgDecayCurve(32, 180.0, 10.0, 80.0, 500.0, 120.0);
  const longT1 = epgDecayCurve(32, 180.0, 10.0, 80.0, 5000.0, 120.0);
  let maxT1Diff = 0;
  for (let i = 0; i < 32; i += 1) {
    maxT1Diff = Math.max(maxT1Diff, Math.abs(shortT1[i] - longT1[i]));
  }
  assert.ok(maxT1Diff > 1e-3, `Expected T1 to affect EPG echoes at beta=120, got ${maxT1Diff}`);

  // B1 = 1.1 -> alpha = 198 deg: equals 162 deg at beta = 180, differs at beta = 120 (never clamped to 180)
  const c198Sym = epgDecayCurve(32, 198.0, 10.0, 80.0, 1000.0, 180.0);
  const c162Sym = epgDecayCurve(32, 162.0, 10.0, 80.0, 1000.0, 180.0);
  const c180Sym = epgDecayCurve(32, 180.0, 10.0, 80.0, 1000.0, 180.0);
  let symDiff = 0;
  let clampDiff = 0;
  for (let i = 0; i < 32; i += 1) {
    symDiff = Math.max(symDiff, Math.abs(c198Sym[i] - c162Sym[i]));
    clampDiff = Math.max(clampDiff, Math.abs(c198Sym[i] - c180Sym[i]));
  }
  assert.ok(symDiff < 1e-14, `Expected A(198)=A(162) at beta=180, got ${symDiff}`);
  assert.ok(clampDiff > 0.02, `Expected A(198) != A(180), got ${clampDiff}`);

  const c198Asym = epgDecayCurve(32, 198.0, 10.0, 80.0, 1000.0, 120.0);
  const c162Asym = epgDecayCurve(32, 162.0, 10.0, 80.0, 1000.0, 120.0);
  let asymDiff = 0;
  for (let i = 0; i < 32; i += 1) {
    asymDiff = Math.max(asymDiff, Math.abs(c198Asym[i] - c162Asym[i]));
  }
  assert.ok(asymDiff > 0.02, `Expected A(198) != A(162) at beta=120, got ${asymDiff}`);
});

test("Single-voxel fits match frozen DECAES v0.7.1 fixtures across chi2, lcurve, none, sigmoid, beta=120, and 180-deg boundary", () => {
  for (const c of fixture.single_cases) {
    const got = fitVoxelMwi(Float64Array.from(c.signal), {
      model: "epg",
      flipAngleMode: c.fixed_alpha_deg !== null ? "fixed" : "optimize",
      fixedFlipAngleDeg: c.fixed_alpha_deg ?? 180,
      echoSpacingMs: c.te_ms,
      t1Ms: c.t1_ms,
      refConAngleDeg: c.beta_deg,
      regularization: c.reg,
      chi2Factor: 1.02,
      sigmoidWidthMs: c.sigmoid_ms,
    });
    assert.equal(got.valid, true, `${c.name}: expected valid fit`);
    assert.ok(
      Math.abs(got.mwfPct - c.mwf_pct) < 0.02,
      `${c.name}: MWF ${got.mwfPct} vs ref ${c.mwf_pct}`,
    );
    assert.ok(
      Math.abs(got.ieFractionPct - c.ie_fraction_pct) < 0.02,
      `${c.name}: IE frac ${got.ieFractionPct} vs ref ${c.ie_fraction_pct}`,
    );
    assert.ok(
      Math.abs(got.alphaDeg - c.alpha_deg) < 0.02,
      `${c.name}: alpha ${got.alphaDeg} vs ref ${c.alpha_deg}`,
    );
    if (c.mw_gmt2_ms === null) {
      assert.ok(Number.isNaN(got.mwGmT2Ms), `${c.name}: expected NaN mwGmT2Ms for empty small pool`);
    } else {
      assert.ok(
        Math.abs(got.mwGmT2Ms - c.mw_gmt2_ms) < 0.1,
        `${c.name}: mwGmT2Ms ${got.mwGmT2Ms} vs ref ${c.mw_gmt2_ms}`,
      );
    }
    if (c.ie_gmt2_ms === null) {
      assert.ok(Number.isNaN(got.ieGmT2Ms), `${c.name}: expected NaN ieGmT2Ms for empty medium pool`);
    } else {
      assert.ok(
        Math.abs(got.ieGmT2Ms - c.ie_gmt2_ms) < 0.05,
        `${c.name}: ieGmT2Ms ${got.ieGmT2Ms} vs ref ${c.ie_gmt2_ms}`,
      );
    }
    if (c.mu === 0) {
      assert.equal(got.mu, 0);
    } else {
      assert.ok(
        Math.abs(got.mu - c.mu) / c.mu < 0.01,
        `${c.name}: mu ${got.mu} vs ref ${c.mu}`,
      );
    }
  }
});

test("Exact noise-free fit yields SNR = Infinity while keeping valid_mask = 1 and accurate MWF", () => {
  const t2Grid = logspaceT2Grid(10, 2000, 40);
  // Pick exact basis columns inside myelin and IE windows so unregularized fit is exact
  const basis = buildEpgBasis(32, 160, 10, t2Grid, 1000, 180);
  const sig = new Float64Array(32);
  const mwCol = 5; // ~19.7 ms
  const ieCol = 15; // ~74.4 ms
  for (let i = 0; i < 32; i += 1) {
    sig[i] = 150 * basis[mwCol * 32 + i] + 850 * basis[ieCol * 32 + i];
  }

  const volumes = Array.from({ length: 32 }, (_, t) => Float32Array.from([sig[t]]));
  const res = runMyelinWaterAnalysis({
    volumes,
    nVoxels: 1,
    params: {
      model: "epg",
      flipAngleMode: "fixed",
      fixedFlipAngleDeg: 160,
      regularization: "chi2",
      chi2Factor: 1.02,
      echoSpacingMs: 10,
    },
  });

  // Exact fit MUST remain valid in valid_mask (never invalidated by SNR = Inf)
  assert.equal(res.maps.valid_mask[0], 1);
  assert.equal(res.counts.validVoxels, 1);
  assert.ok(Math.abs(res.maps.mwf_pct[0] - 15.0) < 0.05, `Expected ~15% MWF, got ${res.maps.mwf_pct[0]}`);
  // Double-precision exact test directly via fitVoxelMwi (Float32 quantization adds ~1e-7 noise)
  const exact = fitVoxelMwi(sig, {
    model: "epg",
    flipAngleMode: "fixed",
    fixedFlipAngleDeg: 160,
    regularization: "chi2",
    chi2Factor: 1.02,
    echoSpacingMs: 10,
  });
  assert.equal(exact.valid, true);
  assert.equal(exact.mu, 0);
  assert.ok(Math.abs(exact.mwfPct - 15.0) < 1e-9);

  // Also verify via runMyelinWaterAnalysis with Float64Array echo volumes that SNR=Inf stays valid
  const f64Vols = Array.from({ length: 32 }, (_, t) => Float64Array.from([sig[t]]));
  const exactVol = runMyelinWaterAnalysis({
    volumes: f64Vols,
    nVoxels: 1,
    params: {
      model: "epg",
      flipAngleMode: "fixed",
      fixedFlipAngleDeg: 160,
      regularization: "chi2",
      chi2Factor: 1.02,
      echoSpacingMs: 10,
    },
  });
  assert.equal(exactVol.maps.valid_mask[0], 1);
  assert.equal(exactVol.counts.validVoxels, 1);
  // Either truly Inf (exactFitCount=1, finiteSnrCount=0) or ultra-high finite SNR (>1e12) from FP roundoff
  assert.ok(
    exactVol.counts.exactFitCount === 1 || exactVol.maps.snr[0] > 1e12,
    `Expected exact fit or >1e12 SNR, got exactFitCount=${exactVol.counts.exactFitCount}, snr=${exactVol.maps.snr[0]}`,
  );
});

test("B1+ map units (relative, degrees, percent), B1 > 1 pass-through, round-trip at beta=120, and out-of-range rejection", () => {
  assert.equal(b1ValueToAlphaDeg(1.0, "relative"), 180);
  assert.ok(Math.abs(b1ValueToAlphaDeg(1.1, "relative") - 198) < 1e-12);
  assert.ok(Number.isNaN(b1ValueToAlphaDeg(0, "relative")));
  assert.ok(Number.isNaN(b1ValueToAlphaDeg(2.0, "relative")));
  assert.equal(b1ValueToAlphaDeg(198, "degrees"), 198);
  assert.ok(Number.isNaN(b1ValueToAlphaDeg(360, "degrees")));
  assert.equal(b1ValueToAlphaDeg(110, "percent"), 198);

  const c = fixture.single_cases.find((x) => x.name === "beta120_opt_chi2");
  const sig = Float64Array.from(c.signal);
  const opt = fitVoxelMwi(sig, {
    model: "epg",
    flipAngleMode: "optimize",
    echoSpacingMs: c.te_ms,
    t1Ms: c.t1_ms,
    refConAngleDeg: 120,
    regularization: "chi2",
    chi2Factor: 1.02,
  });

  // Feed fitted alpha_deg back as a B1 map in degrees at beta = 120: must match identically
  const volumes = Array.from({ length: sig.length }, (_, t) =>
    Float64Array.from([sig[t], sig[t], sig[t]]),
  );
  const b1Map = Float64Array.from([opt.alphaDeg, 0.0, 400.0]);
  const rt = runMyelinWaterAnalysis({
    volumes,
    nVoxels: 3,
    b1Map,
    params: {
      model: "epg",
      flipAngleMode: "b1map",
      b1Units: "degrees",
      echoSpacingMs: c.te_ms,
      t1Ms: c.t1_ms,
      refConAngleDeg: 120,
      regularization: "chi2",
      chi2Factor: 1.02,
      maskThresholdPct: 0,
    },
  });

  assert.equal(rt.counts.validVoxels, 1);
  assert.equal(rt.counts.outOfRangeB1Count, 2);
  assert.equal(rt.maps.valid_mask[0], 1);
  assert.equal(rt.maps.valid_mask[1], 0);
  assert.equal(rt.maps.valid_mask[2], 0);
  assert.ok(Math.abs(rt.maps.mwf_pct[0] - opt.mwfPct) < 1e-4);
  assert.ok(Math.abs(rt.maps.alpha_deg[0] - opt.alphaDeg) < 1e-4);
});

test("NNLS handles dense regularized passive sets, duplicate columns, zero data, unbracketed chi2, and lcurve no-corner fallback", () => {
  // 1. Dense passive set up to p = n with Tikhonov regularization
  const m = 8;
  const n = 12;
  const A = new Float64Array(m * n);
  const b = new Float64Array(m);
  for (let j = 0; j < n; j += 1) {
    for (let i = 0; i < m; i += 1) {
      A[j * m + i] = Math.exp(-((i + 1) * 0.1) * (j + 1) * 0.15);
    }
  }
  for (let i = 0; i < m; i += 1) {
    let s = 0;
    for (let j = 0; j < n; j += 1) s += A[j * m + i];
    b[i] = s;
  }
  const dense = nnlsSolve(A, m, n, b, 0.5);
  assert.equal(dense.converged, true);
  assert.equal(dense.nPassive, n, `Expected full regularized passive set n=${n} (> m=${m}), got ${dense.nPassive}`);
  for (let j = 0; j < n; j += 1) assert.ok(dense.x[j] >= 0);

  // 2. Duplicate / rank-deficient columns
  const Adup = new Float64Array(m * 4);
  for (let i = 0; i < m; i += 1) {
    const v1 = Math.exp(-0.1 * (i + 1));
    const v2 = Math.exp(-0.5 * (i + 1));
    Adup[0 * m + i] = v1;
    Adup[1 * m + i] = v1; // exact duplicate
    Adup[2 * m + i] = v2;
    Adup[3 * m + i] = v2; // exact duplicate
  }
  const bDup = Float64Array.from({ length: m }, (_, i) => 2 * Adup[i] + 3 * Adup[2 * m + i]);
  const dupRes = nnlsSolve(Adup, m, 4, bDup, 0);
  assert.ok(dupRes.resNormSq < 1e-24);
  assert.ok(Math.abs(dupRes.x[0] + dupRes.x[1] - 2) < 1e-10);
  assert.ok(Math.abs(dupRes.x[2] + dupRes.x[3] - 3) < 1e-10);

  // 3. Zero right-hand side
  const zeroRes = nnlsSolve(A, m, n, new Float64Array(m), 0);
  assert.equal(zeroRes.nPassive, 0);
  assert.equal(zeroRes.seminormSq, 0);

  // 4. Unbracketed chi2 target (>= ||b||^2) terminates cleanly without hanging
  const bNoisy = Float64Array.from([1, -0.8, 0.9, -0.7, 0.6, -0.5, 0.4, -0.3]);
  const unbr = lsqnonnegChi2(A, m, n, bNoisy, 100.0);
  assert.equal(unbr.unbracketed, true);
  assert.equal(unbr.mu, 0);

  // 5. L-curve early exit / no-corner fallback returns mu = 0 when residual dominates ||b||^2
  const lcNoCorner = lsqnonnegLcurve(A, m, n, bNoisy);
  assert.equal(lcNoCorner.mu, 0);
  assert.equal(lcNoCorner.chi2, 1);
});

test("T2 partitioning handles inclusive shared edge bins, empty pools, and full-grid sigmoid weights", () => {
  // nT2 = 41 on [10, 160] AND nT2 = 11 on [20, 80] both place their exact geometric midpoint at 40.0 ms
  const grid = logspaceT2Grid(10, 160, 41);
  assert.equal(grid[20], 40.0);
  const gridSym = logspaceT2Grid(20, 80, 11);
  assert.equal(gridSym[5], 40.0);
  const pure40 = Float64Array.from({ length: 16 }, (_, i) => 500 * Math.exp(-((i + 1) * 10) / 40));
  const resSym = runMyelinWaterAnalysis({
    volumes: Array.from({ length: 16 }, (_, t) => Float64Array.from([pure40[t]])),
    nVoxels: 1,
    params: {
      model: "exponential",
      regularization: "none",
      echoSpacingMs: 10,
      t2MinMs: 20,
      t2MaxMs: 80,
      nT2: 11,
      spMinMs: 20,
      spMaxMs: 40,
      mpMinMs: 40,
      mpMaxMs: 80,
    },
  });
  assert.ok(Math.abs(resSym.maps.mwf_pct[0] - 100) < 1e-3);
  assert.ok(Math.abs(resSym.maps.ie_fraction_pct[0] - 100) < 1e-3);
  const logGrid = Float64Array.from(grid, (v) => Math.log(v));
  const dist = new Float64Array(41);
  dist[20] = 1.0;

  const spRange = { start: 0, end: 20 };
  const mpRange = { start: 20, end: 40 };
  const parts = partitionT2Spectrum(dist, grid, logGrid, spRange, mpRange, null);
  assert.equal(parts.sfr, 1.0);
  assert.equal(parts.mfr, 1.0);
  assert.ok(Math.abs(parts.sgm - 40.0) < 1e-12);
  assert.ok(Math.abs(parts.mgm - 40.0) < 1e-12);

  // Sigmoid weights cover entire grid (including bins below spMinMs) and equal 0.5 at spMaxMs
  const sw = sigmoidWeights(grid, 40.0, 5.0);
  assert.ok(Math.abs(sw[20] - 0.5) < 1e-12);
  assert.ok(sw[0] > 0.999999);
  assert.ok(sw[40] < 1e-10);
  // Check erfc accuracy at key points
  assert.ok(Math.abs(erfc(0) - 1.0) < 1e-15);
  assert.ok(Math.abs(erfc(1) - 0.15729920705028513) < 1e-15);
  assert.ok(Math.abs(erfc(-1) - 1.842700792949715) < 1e-15);

  // Empty small pool: valid_mask stays 1, mwPool mask is 0, mw_gmt2_ms excluded from summary
  const sigPureIe = Float64Array.from({ length: 32 }, (_, i) => 500 * Math.exp(-((i + 1) * 10) / 85));
  const res = runMyelinWaterAnalysis({
    volumes: Array.from({ length: 32 }, (_, t) => Float64Array.from([sigPureIe[t]])),
    nVoxels: 1,
    params: { model: "exponential", regularization: "none", echoSpacingMs: 10 },
  });
  assert.equal(res.maps.valid_mask[0], 1);
  assert.equal(res.masks.mwPool[0], 0);
  assert.equal(res.counts.mwPoolPresentCount, 0);
  assert.equal(res.counts.iePoolPresentCount, 1);
  assert.equal(res.summary.mw_gmt2_ms.count, 0);
  assert.ok(Math.abs(res.summary.ie_gmt2_ms.median - 85) < 2.0);
});

test("Parameter validation rejects invalid timing, chi2 <= 1, missing B1 map, and supports cancellation", () => {
  assert.throws(() => validateMyelinWaterParams({}, 3), /at least 4 echoes/);
  assert.throws(() => validateMyelinWaterParams({ chi2Factor: 1.0 }, 32), /strictly > 1\.0/);
  assert.throws(
    () => validateMyelinWaterParams({ model: "epg", flipAngleMode: "b1map" }, 32, { hasB1Map: false }),
    /requires a B1\+ map/,
  );
  assert.throws(
    () => validateMyelinWaterParams({ model: "exponential", echoTimesMs: [10, 20, 20, 40] }, 4),
    /strictly increasing/,
  );
  assert.throws(
    () => validateMyelinWaterParams({ t2MinMs: 50, t2MaxMs: 2000, spMinMs: 10, spMaxMs: 40 }, 16),
    /contains no points of the T2 grid/,
  );
  assert.throws(
    () => validateMyelinWaterParams({ t2MinMs: 10, t2MaxMs: 35, mpMinMs: 40, mpMaxMs: 200 }, 16),
    /contains no points of the T2 grid/,
  );

  // Cancellation aborts cleanly with AbortError
  const vols = Array.from({ length: 8 }, (_, t) => new Float32Array(200).fill(Math.exp(-t * 0.1) * 100));
  assert.throws(
    () =>
      runMyelinWaterAnalysis({
        volumes: vols,
        nVoxels: 200,
        params: { model: "exponential", regularization: "none", echoSpacingMs: 10 },
        isCancelled: () => true,
      }),
    (err) => err.name === "AbortError",
  );
});

test("CLI reports assumed 6 ms echo spacing warning when neither --echo-spacing nor sidecar is supplied", () => {
  const nTE = 8;
  const buf = Buffer.alloc(352 + nTE * 4);
  buf.writeInt32LE(348, 0);
  buf.writeInt16LE(4, 40);
  buf.writeInt16LE(1, 42);
  buf.writeInt16LE(1, 44);
  buf.writeInt16LE(1, 46);
  buf.writeInt16LE(nTE, 48);
  buf.writeInt16LE(16, 70);
  buf.writeInt16LE(32, 72);
  buf.writeFloatLE(1, 76);
  buf.writeFloatLE(1, 80);
  buf.writeFloatLE(1, 84);
  buf.writeFloatLE(1, 88);
  buf.writeFloatLE(352, 108);
  buf.writeFloatLE(1, 112);
  buf[123] = 2;
  buf.writeInt16LE(1, 254);
  buf.writeFloatLE(1, 280);
  buf.writeFloatLE(1, 300);
  buf.writeFloatLE(1, 320);
  buf.write("n+1\0", 344, "latin1");
  for (let e = 0; e < nTE; e += 1) {
    buf.writeFloatLE(1000 * Math.exp(-((e + 1) * 10) / 80), 352 + e * 4);
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mwi-cli-"));
  try {
    const imgPath = path.join(dir, "scan.nii");
    fs.writeFileSync(imgPath, buf);
    const cli = fileURLToPath(new URL("../bin/myelin-water.js", import.meta.url));
    const report = JSON.parse(
      execFileSync(process.execPath, [cli, imgPath, path.join(dir, "out"), "--model", "exponential"], {
        encoding: "utf8",
      }),
    );
    assert.equal(report.ok, true);
    assert.ok(report.provenance.warnings?.some((w) => /assumed default 6 ms/i.test(w)));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
