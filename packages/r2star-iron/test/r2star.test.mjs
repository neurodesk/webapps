import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import {
  analyzeR2Star,
  buildVarProGrid,
  computeLicMgPerG,
  computeSignalSpaceR2,
  fitTruncationCurve,
  fitVarProCurve,
  fitWlsLogLinCurve,
  licMgToUmol,
  MG_TO_UMOL_FE,
  parseEchoTimesMs,
  validateEchoTimes,
} from "../src/index.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const fixture = JSON.parse(
  readFileSync(join(__dirname, "fixtures", "r2star-oracle-reference.json"), "utf8")
);

test("offline SciPy oracle parity: mono_exp, sqexp, offset, and phantom vials", () => {
  const grid = buildVarProGrid(fixture.r2MaxS1);

  for (const [key, mode] of [
    ["gate1_mono_exp_curves", "mono_exp"],
    ["gate2_sqexp_curves", "sqexp"],
    ["gate3_offset_curves", "offset"],
  ]) {
    const curves = fixture[key];
    assert.ok(curves.length >= 6, `${key} must contain reference curves`);
    for (const row of curves) {
      const t = Float64Array.from(row.te_ms, (x) => x / 1000);
      const y = Float64Array.from(row.signal);
      const fit = fitVarProCurve(t, y, t.length, mode, fixture.r2MaxS1, grid);
      const r2 = computeSignalSpaceR2(t, y, t.length, fit, mode);
      assert.ok(
        Math.abs(fit.r2star - row.scipy_r2star) < 2e-3,
        `${mode} voxel ${row.voxel}: |${fit.r2star} - ${row.scipy_r2star}|`
      );
      assert.ok(
        Math.abs(r2 - row.scipy_r2) < 1e-8,
        `${mode} voxel ${row.voxel} R^2: |${r2} - ${row.scipy_r2}|`
      );
    }
  }

  const phT = Float64Array.from([4, 6, 8, 10, 12, 14, 16, 18, 20, 22, 24], (x) => x / 1000);
  for (const [name, vial] of Object.entries(fixture.vials)) {
    const y = Float64Array.from(vial.curve);
    const fm = fitVarProCurve(phT, y, phT.length, "mono_exp", fixture.r2MaxS1, grid);
    const fsq = fitVarProCurve(phT, y, phT.length, "sqexp", fixture.r2MaxS1, grid);
    const foff = fitVarProCurve(phT, y, phT.length, "offset", fixture.r2MaxS1, grid);
    const ftr = fitTruncationCurve(phT, y, phT.length, fixture.r2MaxS1, grid, 0.995, 3);
    assert.ok(Math.abs(fm.r2star - vial.scipy_mono) < 1e-3, `${name} mono`);
    assert.ok(Math.abs(fsq.r2star - vial.scipy_sqexp) < 1e-3, `${name} sqexp`);
    assert.ok(Math.abs(foff.r2star - vial.scipy_offset) < 1e-3, `${name} offset`);
    assert.equal(ftr.echoesUsed, vial.trunc_echoes, `${name} trunc echoes`);
    assert.ok(Math.abs(ftr.r2star - vial.scipy_trunc) < 1e-3, `${name} trunc`);
  }
});

test("offline oracle edge regressions: non-monotonic sqexp signal-space R^2 and WLS upper clamp", () => {
  const grid = buildVarProGrid(fixture.r2MaxS1);
  const nm = fixture.edge_references.nonmonotonic_sqexp;
  const tNm = Float64Array.from(nm.te_ms, (x) => x / 1000);
  const yNm = Float64Array.from(nm.signal);
  const fitNm = fitVarProCurve(tNm, yNm, tNm.length, "sqexp", fixture.r2MaxS1, grid);
  const r2Nm = computeSignalSpaceR2(tNm, yNm, tNm.length, fitNm, "sqexp");
  assert.ok(Math.abs(fitNm.r2star - nm.r2star) < 1e-3);
  assert.ok(Math.abs(r2Nm - nm.signal_space_r2) < 1e-8);

  const cl = fixture.edge_references.wls_upper_clamp;
  const tCl = Float64Array.from(cl.te_ms, (x) => x / 1000);
  const yCl = Float64Array.from(cl.signal);
  const fitCl = fitWlsLogLinCurve(tCl, yCl, tCl.length, fixture.r2MaxS1);
  assert.equal(fitCl.r2star, cl.r2star);
  assert.ok(Math.abs(fitCl.s0 - cl.s0) / cl.s0 < 1e-11);
});

test("all 6 LIC calibrations and IUPAC Fe molar conversion match oracle to 1e-13", () => {
  assert.ok(Math.abs(MG_TO_UMOL_FE - 1000 / 55.845) < 1e-14);
  for (const row of fixture.lic_reference_points) {
    const mg = computeLicMgPerG(row.r2star, row.cal);
    const umol = licMgToUmol(mg);
    assert.ok(Math.abs(mg - row.mg) < 1e-13, `${row.cal} @ ${row.r2star}: ${mg} vs ${row.mg}`);
    assert.ok(Math.abs(umol - row.umol) < 1e-11, `${row.cal} umol @ ${row.r2star}`);
  }
  assert.ok(Number.isNaN(computeLicMgPerG(0, "wood_2005_15t")));
  assert.ok(Number.isNaN(computeLicMgPerG(100, "none")));
  assert.equal(computeLicMgPerG(5, "hankins_2009_15t"), 0);
  assert.equal(computeLicMgPerG(2, "hernando_2023_15t"), 0);
});

test("scale invariance: noiseless R2*=100 s^-1 recovers identically at S0=1e-5 and S0=1e6", () => {
  const tesMs = [4, 8, 12, 16, 20, 24];
  const t = Float64Array.from(tesMs, (x) => x / 1000);
  const grid = buildVarProGrid(2000);
  for (const s0True of [1e-5, 1e6]) {
    const y = Float64Array.from(t, (tk) => s0True * Math.exp(-100 * tk));
    for (const mode of ["mono_exp", "sqexp", "offset"]) {
      const fit = fitVarProCurve(t, y, t.length, mode, 2000, grid);
      assert.ok(
        Math.abs(fit.r2star - 100) < 1e-5,
        `${mode} at S0=${s0True}: got R2*=${fit.r2star}`
      );
      assert.ok(Math.abs(fit.s0 - s0True) / s0True < 1e-5);
    }
    const wls = fitWlsLogLinCurve(t, y, t.length, 2000);
    assert.ok(Math.abs(wls.r2star - 100) < 1e-10);
  }
});

test("truncation slow-decay safeguard and full-echo fallback prevent collapse to 3 echoes", () => {
  const tesMs = [4, 6, 8, 10, 12, 14, 16, 18, 20, 22, 24];
  const t = Float64Array.from(tesMs, (x) => x / 1000);
  const grid = buildVarProGrid(2000);
  // Slow water decay (~5 s^-1) with slight thermal jitter
  const jitter = [3, -4, 5, -2, 1, -5, 4, -3, 2, -4, 3];
  const ySlow = Float64Array.from(t, (tk, k) => 1000 * Math.exp(-5 * tk) + jitter[k]);
  const slowFit = fitTruncationCurve(t, ySlow, t.length, 2000, grid, 0.995, 3);
  assert.equal(slowFit.echoesUsed, 11);
  assert.equal(slowFit.truncated, false);
  assert.ok(Math.abs(slowFit.r2star - 5) < 1.5);

  // Fast decay hitting a flat floor at late echoes should truncate cleanly
  const yFast = Float64Array.from(t, (tk, k) => (k < 5 ? 1200 * Math.exp(-320 * tk) : 45));
  const fastFit = fitTruncationCurve(t, yFast, t.length, 2000, grid, 0.995, 3);
  assert.equal(fastFit.truncated, true);
  assert.ok(fastFit.echoesUsed >= 4 && fastFit.echoesUsed <= 6);
  assert.ok(Math.abs(fastFit.r2star - 320) < 5);
});

test("QC flags catch first-echo-dominated rapid decay, bound saturation, flat voxels, and emit LIC warnings", () => {
  const tesMs = [4, 8, 12, 16, 20, 24];
  const frames = tesMs.length;
  // 4x1x1 volume:
  // v0: normal 80 s^-1 decay
  // v1: first-echo-dominated [1000, 5, 5, 5, 5, 5] -> validityMask = 2
  // v2: flat constant [500, 500, 500, 500, 500, 500] -> valid R2*=0, T2*=NaN, LIC excluded
  // v3: negative echo [500, -1, 400, 300, 200, 100] -> validityMask = 0
  const curves = [
    tesMs.map((te) => 1000 * Math.exp(-80 * (te / 1000))),
    [1000, 5, 5, 5, 5, 5],
    [500, 500, 500, 500, 500, 500],
    [500, -1, 400, 300, 200, 100],
  ];
  const data = new Float64Array(4 * frames);
  for (let v = 0; v < 4; v += 1) {
    for (let e = 0; e < frames; e += 1) {
      data[e * 4 + v] = curves[v][e];
    }
  }
  const res = analyzeR2Star({
    data,
    dims: [4, 1, 1],
    frames,
    voxelVolumeMm3: 8,
    echoTimesMs: tesMs,
    model: "mono_exp",
    licCalibration: "hernando_2023_15t",
    maskThresholdPct: 0,
    r2MaxS1: 2000,
  });

  assert.equal(res.maps.validityMask[0], 1);
  assert.equal(res.maps.validityMask[1], 2);
  assert.equal(res.maps.validityMask[2], 1);
  assert.equal(res.maps.validityMask[3], 0);
  assert.equal(res.counts.firstEchoDominatedVoxels, 1);
  assert.equal(res.counts.zeroRateVoxels, 1);
  assert.equal(res.counts.licValidVoxels, 1);
  assert.equal(res.maps.r2star[1], 0); // zero-filled outside validityMask===1
  assert.equal(res.maps.lic[2], 0);    // flat zero-rate voxel excluded from LIC
  assert.ok(Number.isNaN(res.exact.t2star[2]));
  assert.ok(Number.isNaN(res.exact.lic[2]));
  assert.ok(Math.abs(res.exact.r2star[0] - 80) < 1e-5);
  assert.ok(res.warnings.some((w) => w.includes("hepatic parenchyma")));
  assert.ok(res.warnings.some((w) => w.includes("signal-floor bias")));
  assert.ok(res.warnings.some((w) => w.includes("exceeds 1.5 ms")));
});

test("echo time validation rejects unsorted, non-positive, hex, empty-entry, mismatched, and underdetermined inputs", () => {
  assert.throws(() => parseEchoTimesMs(""), /required/i);
  assert.throws(() => parseEchoTimesMs("4, 0, 8"), /strictly positive/i);
  assert.throws(() => parseEchoTimesMs("4, 8, 8"), /strictly increasing/i);
  assert.throws(() => parseEchoTimesMs("8, 4, 12"), /strictly increasing/i);
  assert.throws(() => parseEchoTimesMs("0x1, 2, 3"), /invalid echo time/i);
  assert.throws(() => parseEchoTimesMs("1,,2,3"), /empty entry/i);
  assert.throws(() => validateEchoTimes([4, 8, 12], "sqexp", 3), /at least 4 echoes/i);
  assert.throws(() => validateEchoTimes([4, 8, 12], "mono_exp", 4), /does not match/i);
});

test("truncation supports >255 echoes without uint8 clamping and zero-fills QC-flagged voxels", () => {
  const frames = 300;
  const tesMs = Array.from({ length: frames }, (_, k) => Number(((k + 1) * 0.1).toFixed(4)));
  // 2 voxels: v0 exact exponential (retains all 300 echoes), v1 saturated spike (validityMask=2 -> echoesUsed=0)
  const data = new Float64Array(2 * frames);
  for (let e = 0; e < frames; e += 1) {
    data[e * 2 + 0] = 1000 * Math.exp(-50 * (tesMs[e] / 1000));
    data[e * 2 + 1] = e === 0 ? 1000 : 1e-6;
  }
  const res = analyzeR2Star({
    data,
    dims: [2, 1, 1],
    frames,
    voxelVolumeMm3: 1,
    echoTimesMs: tesMs,
    model: "truncation",
    maskThresholdPct: 0,
    r2MaxS1: 2000,
  });
  assert.equal(res.maps.validityMask[0], 1);
  assert.equal(res.maps.echoesUsed[0], 300);
  assert.equal(res.wholeSummary.echoesUsed.median, 300);
  assert.equal(res.maps.validityMask[1], 2);
  assert.equal(res.maps.echoesUsed[1], 0);
});

test("float32 overflow (S0=1e40) is flagged as validityMask=2 rather than exported as valid S0=0", () => {
  const tesMs = [2, 4, 6, 8];
  const data = new Float64Array(4);
  for (let e = 0; e < 4; e += 1) data[e] = 1e40 * Math.exp(-50 * (tesMs[e] / 1000));
  const res = analyzeR2Star({
    data,
    dims: [1, 1, 1],
    frames: 4,
    voxelVolumeMm3: 1,
    echoTimesMs: tesMs,
    model: "mono_exp",
    maskThresholdPct: 0,
  });
  assert.equal(res.maps.validityMask[0], 2);
  assert.equal(res.maps.usableMask[0], 0);
  assert.equal(res.counts.validVoxels, 0);
});

test("multi-label ROI mask overrides automatic threshold and produces per-label summaries", () => {
  const tesMs = [2, 4, 6, 8, 10, 12];
  const frames = tesMs.length;
  const volSize = 4;
  const data = new Float64Array(volSize * frames);
  const rates = [40, 60, 200, 240];
  for (let v = 0; v < volSize; v += 1) {
    for (let e = 0; e < frames; e += 1) {
      data[e * volSize + v] = 800 * Math.exp(-rates[v] * (tesMs[e] / 1000));
    }
  }
  const labels = new Uint8Array([1, 1, 2, 2]);
  const res = analyzeR2Star({
    data,
    dims: [2, 2, 1],
    frames,
    voxelVolumeMm3: 10,
    echoTimesMs: tesMs,
    model: "sqexp",
    licCalibration: "hernando_2023_30t",
    labels,
    maskThresholdPct: 95, // must be ignored when ROI mask supplied
  });
  assert.equal(res.maskSource, "roi_mask");
  assert.equal(res.roiSummaries.length, 2);
  assert.equal(res.roiSummaries[0].label, 1);
  assert.ok(Math.abs(res.roiSummaries[0].r2starS1.median - 50) < 1e-4);
  assert.equal(res.roiSummaries[1].label, 2);
  assert.ok(Math.abs(res.roiSummaries[1].r2starS1.median - 220) < 1e-4);
});

test("refuses echo times in seconds (< 0.1 ms max TE), accepts bone UTE, and withholds LIC per region while omitting empty LIC maps", () => {
  assert.throws(
    () =>
      analyzeR2Star({
        data: new Float64Array(5).fill(100),
        dims: [1, 1, 1],
        frames: 5,
        voxelVolumeMm3: 1,
        echoTimesMs: "0.00525, 0.01108, 0.01691, 0.02274, 0.02857",
        model: "mono_exp",
        licCalibration: "hernando_2023_30t",
      }),
    /seconds rather than milliseconds/i
  );

  // Bone UTE (0.03 to 0.45 ms) must be accepted
  const uteTes = [0.03, 0.15, 0.3, 0.45];
  const uteData = new Float64Array(4);
  for (let e = 0; e < 4; e += 1) {
    uteData[e] = 500 * Math.exp(-800 * (uteTes[e] / 1000));
  }
  const uteRes = analyzeR2Star({
    data: uteData,
    dims: [1, 1, 1],
    frames: 4,
    voxelVolumeMm3: 1,
    echoTimesMs: uteTes,
    model: "mono_exp",
    r2MaxS1: 5000,
    licCalibration: "none",
    maskThresholdPct: 0,
  });
  assert.equal(uteRes.wholeSummary.validVoxels, 1);

  // Per-region LIC withholding: ROI 1 (3 saturated voxels) withheld, ROI 2 (1 valid voxel) keeps its LIC value,
  // whole_mask (3/4 saturated) withheld, and lic map keeps valid voxel while saturated voxels are NaN.
  const tesMs = [5, 10, 15, 20];
  const data = new Float64Array(4 * 4);
  const rates = [300, 300, 300, 80];
  for (let v = 0; v < 4; v += 1) {
    for (let e = 0; e < 4; e += 1) {
      data[e * 4 + v] = 800 * Math.exp(-rates[v] * (tesMs[e] / 1000));
    }
  }
  const labels = new Uint8Array([1, 1, 1, 2]);
  const satRes = analyzeR2Star({
    data,
    dims: [2, 2, 1],
    frames: 4,
    voxelVolumeMm3: 1,
    echoTimesMs: tesMs,
    model: "mono_exp",
    r2MaxS1: 100,
    licCalibration: "hernando_2023_30t",
    labels,
    maskThresholdPct: 0,
  });
  assert.equal(satRes.wholeSummary.licMgG, null);
  assert.equal(satRes.wholeSummary.licWithheld, true);
  assert.equal(satRes.wholeSummary.licValidVoxels, 1);
  assert.equal(satRes.roiSummaries[0].licMgG, null);
  assert.equal(satRes.roiSummaries[0].licWithheld, true);
  assert.equal(satRes.roiSummaries[0].licValidVoxels, 0);
  assert.ok(satRes.roiSummaries[1].licMgG !== null && satRes.roiSummaries[1].licMgG.median > 0);
  assert.equal(satRes.roiSummaries[1].licWithheld, false);
  assert.equal(satRes.roiSummaries[1].licValidVoxels, 1);
  assert.ok(Number.isNaN(satRes.maps.lic[0]));
  assert.ok(Number.isFinite(satRes.maps.lic[3]) && satRes.maps.lic[3] > 0);
  assert.ok(satRes.warnings.some((w) => /whole_mask/i.test(w) && /withheld/i.test(w)));
  assert.ok(satRes.warnings.some((w) => /roi_1/i.test(w) && /withheld/i.test(w)));

  // When no valid LIC voxels remain at all, omit the LIC map completely
  const allSatData = new Float64Array(4 * 4);
  for (let v = 0; v < 4; v += 1) {
    for (let e = 0; e < 4; e += 1) {
      allSatData[e * 4 + v] = 800 * Math.exp(-300 * (tesMs[e] / 1000));
    }
  }
  const allSatRes = analyzeR2Star({
    data: allSatData,
    dims: [2, 2, 1],
    frames: 4,
    voxelVolumeMm3: 1,
    echoTimesMs: tesMs,
    model: "mono_exp",
    r2MaxS1: 100,
    licCalibration: "hernando_2023_30t",
    maskThresholdPct: 0,
  });
  assert.equal(allSatRes.maps.lic, null);
  assert.equal(allSatRes.exact.lic, null);
  assert.equal(allSatRes.wholeSummary.licMgG, null);
  assert.ok(allSatRes.warnings.some((w) => /omitted/i.test(w)));
});
