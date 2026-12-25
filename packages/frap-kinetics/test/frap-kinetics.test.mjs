import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import {
  SOUMPASIS_D_COEFF,
  SOUMPASIS_T_HALF_OVER_TAU_D,
  SOUMPASIS_Z_HALF,
  analyzeFrapCurve,
  analyzeFrapMovie,
  analyzeFrapTable,
  besselI0e,
  besselI1e,
  computeOtsu256,
  detectBleachFrame,
  erode3x3,
  formatCurvesCsv,
  formatMetricsCsv,
  normalizeFrapTrace,
  parseFrapTable,
  soumpasisDPhiDTauD,
  soumpasisPhi,
} from "../src/index.js";

const FIXTURE = JSON.parse(
  fs.readFileSync(new URL("./fixtures/frap-kinetics-oracle-reference.json", import.meta.url), "utf8"),
);

test("Cephes Bessel I0e/I1e and Soumpasis basis + analytic derivative satisfy exact identities", () => {
  assert.ok(Math.abs(besselI0e(0) - 1) < 1e-15);
  assert.equal(besselI1e(0), 0);
  // Large-z asymptotic: I0e(z) ~ 1/sqrt(2*pi*z), I1e(z) ~ 1/sqrt(2*pi*z)
  const zBig = 1e6;
  const asym = 1 / Math.sqrt(2 * Math.PI * zBig);
  assert.ok(Math.abs(besselI0e(zBig) - asym) / asym < 1e-6);
  assert.ok(Math.abs(besselI1e(zBig) - asym) / asym < 1e-5);
  // Continuity across the Cephes split at z = 8
  const eps = 1e-7;
  assert.ok(Math.abs(besselI0e(8 - eps) - besselI0e(8 + eps)) < 1e-7);
  assert.ok(Math.abs(besselI1e(8 - eps) - besselI1e(8 + eps)) < 1e-7);

  // Exact Soumpasis half-time identity phi_S(t_half; tauD) = 0.5
  const tauD = 3.7;
  const tHalf = SOUMPASIS_T_HALF_OVER_TAU_D * tauD;
  assert.ok(Math.abs(soumpasisPhi(tHalf, tauD) - 0.5) < 1e-13);
  assert.ok(Math.abs(SOUMPASIS_Z_HALF - 2.235658152648222) < 1e-12);
  assert.ok(Math.abs(SOUMPASIS_D_COEFF - 0.2236477877477516) < 1e-12);
  assert.equal(soumpasisPhi(0, tauD), 0);
  assert.equal(soumpasisDPhiDTauD(0, tauD), 0);

  // Analytic derivative matches central finite differences
  for (const tau of [0.25, 1.5, 10.0]) {
    const h = tauD * 1e-6;
    const fd = (soumpasisPhi(tau, tauD + h) - soumpasisPhi(tau, tauD - h)) / (2 * h);
    assert.ok(Math.abs(fd - soumpasisDPhiDTauD(tau, tauD)) < 1e-8);
  }
});

test("Synthetic 1-exp, 2-exp, Soumpasis, and immobile flat recovery curves fit accurately and select the true model", () => {
  const n = 140;
  const dt = 0.5;
  const timeSec = Float64Array.from({ length: n }, (_, i) => i * dt);
  const pre = 10;

  const makeCurve = (fn, refDecay = 0.002) => {
    const bleach = new Float64Array(n);
    const reference = new Float64Array(n);
    const background = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      const bg = 45;
      const decay = Math.exp(-refDecay * timeSec[i]);
      background[i] = bg;
      reference[i] = bg + 2000 * decay;
      const frac = i < pre ? 1.0 : fn(timeSec[i] - timeSec[pre]);
      bleach[i] = bg + 1500 * frac * decay;
    }
    return { timeSec, bleach, reference, background };
  };

  // 1-exp
  const r1 = analyzeFrapCurve(makeCurve((t) => 0.25 + 0.65 * (1 - Math.exp(-0.22 * t))), { normalization: "double" });
  assert.equal(r1.selectedModel, "single_exp");
  assert.ok(Math.abs(r1.models.single_exp.params.k - 0.22) / 0.22 < 1e-6);
  assert.ok(Math.abs(r1.models.single_exp.mobileFraction - 0.65 / 0.75) < 1e-6);
  assert.ok(Math.abs(r1.models.single_exp.immobileFraction - (1 - 0.65 / 0.75)) < 1e-6);

  // 2-exp (with overall t1/2 & implicit SE check)
  const r2 = analyzeFrapCurve(
    makeCurve((t) => 0.15 + 0.35 * (1 - Math.exp(-0.6 * t)) + 0.4 * (1 - Math.exp(-0.04 * t))),
    { normalization: "double" },
  );
  assert.equal(r2.selectedModel, "double_exp");
  assert.ok(Math.abs(r2.models.double_exp.params.k1 - 0.6) / 0.6 < 1e-5);
  assert.ok(Math.abs(r2.models.double_exp.params.k2 - 0.04) / 0.04 < 1e-5);
  assert.ok(Math.abs(r2.models.double_exp.mobileFraction - 0.75 / 0.85) < 1e-5);

  // Soumpasis with confirmed circular radius w = 2.0 um, tauD = 4.0 s => D = 0.25 um^2/s
  const rS = analyzeFrapCurve(makeCurve((t) => 0.2 + 0.72 * soumpasisPhi(t, 4.0)), {
    normalization: "double",
    bleachRadiusUm: 2.0,
    geometryConfirmed: true,
  });
  assert.equal(rS.selectedModel, "soumpasis");
  assert.ok(Math.abs(rS.models.soumpasis.params.tauD - 4.0) / 4.0 < 1e-6);
  assert.ok(Math.abs(rS.models.soumpasis.diffusionUm2PerSec - 0.25) / 0.25 < 1e-6);

  // Affine invariance between double and full-scale normalization
  const rSFull = analyzeFrapCurve(makeCurve((t) => 0.2 + 0.72 * soumpasisPhi(t, 4.0)), {
    normalization: "fullscale",
    bleachRadiusUm: 2.0,
    geometryConfirmed: true,
  });
  assert.ok(Math.abs(rSFull.models.soumpasis.params.tauD - rS.models.soumpasis.params.tauD) < 1e-6);
  assert.ok(Math.abs(rSFull.models.soumpasis.mobileFraction - rS.models.soumpasis.mobileFraction) < 1e-6);

  // Flat immobile post-bleach curve -> explicit "none" outcome (no bogus kinetic estimate)
  const rFlat = analyzeFrapCurve(makeCurve(() => 0.35), { normalization: "double" });
  assert.equal(rFlat.selectedModel, "none");
  assert.equal(rFlat.models.single_exp.identifiable, false);
});

test("CSV/TSV parser handles UTF-16 LE BOM, time unit scaling, Zenodo 8143173 schema, and collinear/NA guards", () => {
  // 1. UTF-16 LE BOM with generic ROI headers + ms time scaling
  const lines = ["Axis [ms]\tROI.03 []\tROI.04 []\tROI.05 []"];
  for (let i = 0; i < 40; i++) {
    const tMs = i * 500;
    const bg = 50;
    const ref = 2000 * Math.exp(-0.001 * (tMs / 1000)) + bg;
    const frac = i < 5 ? 1.0 : 0.2 + 0.7 * (1 - Math.exp(-0.25 * ((tMs - 2500) / 1000)));
    const bl = 1800 * frac * Math.exp(-0.001 * (tMs / 1000)) + bg;
    lines.push(`${tMs}\t${bl.toFixed(6)}\t${ref.toFixed(6)}\t${bg.toFixed(6)}`);
  }
  const str = lines.join("\r\n");
  const utf16 = new Uint8Array(2 + str.length * 2);
  utf16[0] = 0xff;
  utf16[1] = 0xfe;
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    utf16[2 + 2 * i] = code & 0xff;
    utf16[2 + 2 * i + 1] = code >> 8;
  }
  const parsed = parseFrapTable(utf16);
  assert.equal(parsed.timeUnit, "ms");
  assert.equal(parsed.columns.bleach.name, "ROI.03 []");
  assert.equal(parsed.columns.reference.name, "ROI.04 []");
  assert.equal(parsed.columns.background.name, "ROI.05 []");
  assert.ok(Math.abs(parsed.timeSec[10] - 5.0) < 1e-12);

  // 2. Zenodo 8143173 schema: Time,Time [s],Intensity,Normalized,location,filename
  const zRows = ["Time,Time [s],Intensity,Normalized,location,filename"];
  for (let i = 0; i < 40; i++) {
    const t = i * 0.2;
    const frac = i < 10 ? 1.0 : 0.3 + 0.5 * (1 - Math.exp(-0.4 * (t - 2.0)));
    const raw = 10000 * frac;
    zRows.push(`${i + 1},${t.toFixed(4)},${raw.toFixed(3)},${frac.toFixed(6)},focus,001 FRAP.txt`);
  }
  const p814 = parseFrapTable(zRows.join("\n"));
  assert.equal(p814.columns.time.name, "Time [s]");
  assert.equal(p814.columns.bleach.name, "Intensity");
  assert.equal(p814.columns.reference, null);
  assert.equal(p814.columns.background, null);

  // 3. Rejects all-NA intensity file (like 48_nucleoplasm.csv)
  const naCsv = "Time,Time [s],Intensity,Normalized,location,filename\n" +
    Array.from({ length: 12 }, (_, i) => `${i + 1},${i * 0.2},NA,NA,nucleoplasm,f.txt`).join("\n");
  assert.throws(() => parseFrapTable(naCsv), /no numeric intensity|missing or non-numeric/i);
});

test("Synthetic 2D+T circular-bleach movie exercises Otsu, erosion, bitmask overlap, drift correction, and D gating", () => {
  const W = 48;
  const H = 48;
  const T = 36;
  const pxUm = 0.2;
  const cx0 = 24;
  const cy0 = 24;
  const rPx = 5;
  const wUm = rPx * pxUm; // 1.0 um
  const tauDTrue = 2.5; // D = 1 / 10 = 0.1 um^2/s
  const timeSec = Float64Array.from({ length: T }, (_, i) => i * 0.5);
  const data = new Float64Array(T * H * W);

  // Synthetic circular cell (radius 17 px) + dark border background (val = 10) + circular bleach at t >= 5.
  // Maintain exact mass conservation inside the whole cell (Phair 2004): outer ring shifts slightly so
  // whole-cell mean tracks pure acquisition photobleaching exp(-0.005 * t).
  let nBleach = 0;
  let nOuter = 0;
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const d = Math.hypot(x - cx0, y - cy0);
      if (d <= rPx) nBleach++;
      else if (d <= 17) nOuter++;
    }
  }
  for (let t = 0; t < T; t++) {
    const decay = Math.exp(-0.005 * timeSec[t]);
    const rec = t < 5 ? 1.0 : 0.25 + 0.75 * soumpasisPhi(timeSec[t] - timeSec[5], tauDTrue);
    const outerFrac = t < 5 ? 1.0 : 1.0 + (nBleach / nOuter) * (1.0 - rec);
    const off = t * H * W;
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const dCell = Math.hypot(x - cx0, y - cy0);
        let val = 10;
        if (dCell <= 17) {
          val = 10 + 180 * decay * (dCell <= rPx ? rec : outerFrac);
        }
        data[off + y * W + x] = val;
      }
    }
  }

  // Confirmed circle ROI -> recovers D accurately AND exports lossless bitmask (3 = Bleach ∩ Reference)
  const resCircle = analyzeFrapMovie(
    { data, width: W, height: H, frames: T, timeSec, pixelSizeUm: pxUm },
    { roiMode: "circle", bleachX: cx0, bleachY: cy0, bleachRadiusPx: rPx, referenceMode: "whole_cell", backgroundMode: "auto", normalization: "double" },
  );
  assert.equal(resCircle.bleachFrame, 5);
  assert.equal(resCircle.roiSummary.geometryValidForSoumpasis, true);
  assert.ok(resCircle.bitmask.includes(3), "bitmask encodes Bleach∩Reference overlap as 3");
  assert.ok(resCircle.bitmask.includes(4), "bitmask encodes Background as 4");
  assert.ok(Math.abs(resCircle.models.soumpasis.diffusionUm2PerSec - 0.1) / 0.1 < 0.05);

  // Auto ROI mode -> suppresses physical D with explicit warning
  const resAuto = analyzeFrapMovie(
    { data, width: W, height: H, frames: T, timeSec, pixelSizeUm: pxUm },
    { roiMode: "auto", referenceMode: "whole_cell", backgroundMode: "auto", normalization: "double" },
  );
  assert.equal(resAuto.models.soumpasis.diffusionUm2PerSec, null);

  // Clipped circle ROI on an edge-bleached stack -> suppresses physical D
  const edgeData = new Float64Array(T * 24 * 24);
  for (let t = 0; t < T; t++) {
    const rec = t < 5 ? 1.0 : 0.25 + 0.75 * soumpasisPhi(timeSec[t] - timeSec[5], tauDTrue);
    const off = t * 24 * 24;
    for (let y = 0; y < 24; y++) {
      for (let x = 0; x < 24; x++) {
        edgeData[off + y * 24 + x] = 10 + 180 * (Math.hypot(x - 2, y - 12) <= 5 ? rec : 1.0);
      }
    }
  }
  const resClipped = analyzeFrapMovie(
    { data: edgeData, width: 24, height: 24, frames: T, timeSec, pixelSizeUm: pxUm },
    { roiMode: "circle", bleachX: 2, bleachY: 12, bleachRadiusPx: 5, referenceMode: "none", backgroundMode: "constant", backgroundConstant: 10, normalization: "single" },
  );
  assert.equal(resClipped.roiSummary.bleachClipped, true);
  assert.equal(resClipped.models.soumpasis.diffusionUm2PerSec, null);

  // CSV formatters produce valid non-empty CSVs
  const metricsCsv = formatMetricsCsv(resCircle);
  const curvesCsv = formatCurvesCsv(resCircle);
  assert.equal(metricsCsv.trim().split("\n").length, 4);
  assert.equal(curvesCsv.trim().split("\n").length, T + 1);
});

test("Otsu, 3x3 erosion, bleach-frame step detector, and normalization guards enforce edge contracts", () => {
  const img = new Float64Array(64);
  img.fill(10, 0, 32);
  img.fill(200, 32, 64);
  const thr = computeOtsu256(img);
  assert.ok(thr > 10 && thr < 200);

  const sq = new Uint8Array(100);
  for (let y = 2; y < 8; y++) for (let x = 2; x < 8; x++) sq[y * 10 + x] = 1;
  const er = erode3x3(sq, 10, 10, 1);
  assert.equal(er.reduce((a, b) => a + b, 0), 16);

  // Flat noisy post-bleach trace does not drift bleach frame into late noise
  const trace = Float64Array.from([100, 101, 99, 100, 100, 52, 53, 51, 52, 50, 49, 51, 52, 50, 51]);
  assert.equal(detectBleachFrame(trace).bleachFrame, 5);

  // Shallow bleach (<5%) is rejected by normalizer
  const t = Float64Array.from({ length: 12 }, (_, i) => i);
  const shallow = Float64Array.from([100, 100, 100, 98, 98.5, 99, 99.2, 99.5, 99.7, 99.8, 99.9, 100]);
  assert.throws(() => normalizeFrapTrace({ timeSec: t, bleach: shallow, bleachFrame: 3, normalization: "single" }), /bleach depth/i);
});

test("Committed container oracle fixture records pinned verification metrics for both examples", () => {
  assert.equal(FIXTURE.example1.modes.double.selectedModel, "soumpasis");
  assert.equal(FIXTURE.example2.modes.double.selectedModel, "double_exp");
  assert.equal(FIXTURE.example2.modes.single.selectedModel, "soumpasis");
  assert.equal(FIXTURE.gate1.histoneSelected, "single_exp");
  assert.ok(FIXTURE.gate1.maxErrI0e < 1e-13);
  assert.ok(FIXTURE.gate1.maxErrI1e < 1e-13);
});

test("Regression guards: exclusive 1/2/3 masks, square-mask D suppression, blank bleach cell, # header, time rescaling, and mode validation", () => {
  // 1. Exclusive 1/2/3 mask: label 3 = background only (never contaminates bleach or reference)
  const W = 24;
  const H = 24;
  const T = 20;
  const t = Float64Array.from({ length: T }, (_, i) => i * 0.5);
  const data = new Float64Array(T * H * W);
  const mask123 = new Uint16Array(H * W);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      if (Math.hypot(x - 10, y - 10) <= 5) mask123[y * W + x] = 1; // 81 px circular disk
      else if (x >= 18 && x < 23 && y >= 18 && y < 23) mask123[y * W + x] = 2; // 25 px ref
      else if (x < 4 && y < 3) mask123[y * W + x] = 3; // 12 px bg
    }
  }
  for (let f = 0; f < T; f++) {
    const rec = f < 4 ? 1.0 : 0.2 + 0.7 * (1 - Math.exp(-0.4 * (t[f] - t[4])));
    const off = f * H * W;
    for (let i = 0; i < H * W; i++) {
      if (mask123[i] === 1) data[off + i] = 10 + 1000 * rec;
      else if (mask123[i] === 2) data[off + i] = 10 + 900;
      else data[off + i] = 10;
    }
  }
  const r123 = analyzeFrapMovie(
    { data, width: W, height: H, frames: T, timeSec: t, pixelSizeUm: 0.2 },
    { roiMode: "mask", labelMask: mask123, normalization: "double" },
  );
  assert.equal(r123.roiSummary.bleachPixels, 81);
  assert.equal(r123.roiSummary.referencePixels, 25);
  assert.equal(r123.roiSummary.backgroundPixels, 12);
  assert.equal(r123.bitmask[0], 4, "exclusive label 3 exported as bitmask 4 (Background only), never 7");
  assert.ok(Math.abs(r123.curves.rawBleach[0] - 1010) < 1e-9);

  // 2. Axis-aligned 11x11 square bleach mask must suppress Soumpasis circular-disk D
  const sqMask = new Uint16Array(H * W);
  for (let y = 6; y < 17; y++) for (let x = 6; x < 17; x++) sqMask[y * W + x] = 1;
  for (let y = 0; y < 3; y++) for (let x = 0; x < 4; x++) sqMask[y * W + x] = 3;
  const rSq = analyzeFrapMovie(
    { data, width: W, height: H, frames: T, timeSec: t, pixelSizeUm: 0.2 },
    { roiMode: "mask", labelMask: sqMask, referenceMode: "none", normalization: "single" },
  );
  assert.equal(rSq.roiSummary.geometryValidForSoumpasis, false);
  assert.equal(rSq.models.soumpasis.diffusionUm2PerSec, null);

  // 3. Blank bleach cell must throw instead of silently fitting reference column
  const blankBleachCsv = [
    "time_s,bleach,reference",
    ...Array.from({ length: 25 }, (_, i) => {
      const b = i === 7 ? "" : i < 3 ? 1000 : 100 + 500 * (1 - Math.exp(-0.3 * (i - 3)));
      const r = i < 3 ? 100 : 60 + 35 * (1 - Math.exp(-0.2 * (i - 3)));
      return `${i},${b},${r}`;
    }),
  ].join("\n");
  assert.throws(() => parseFrapTable(blankBleachCsv), /missing or non-numeric/i);

  // 4. Header row starting with "#,Time [ms],..." is preserved with ms scaling
  const hashHeaderCsv = [
    "#,Time [ms],Bleach",
    ...Array.from({ length: 12 }, (_, i) => `${i + 1},${i * 500},${i < 3 ? 1000 : 300 + 500 * (1 - Math.exp(-0.2 * (i - 3)))}`),
  ].join("\n");
  const pHash = parseFrapTable(hashHeaderCsv);
  assert.equal(pHash.timeUnit, "ms");
  assert.ok(Math.abs(pHash.timeSec[2] - 1.0) < 1e-12);

  // 5. Rescaling timestamps by 100000x preserves exact rate selection (scale-invariant rate bounds)
  const nScale = 25;
  const tSlow = Float64Array.from({ length: nScale }, (_, i) => i * 100000);
  const bSlow = Float64Array.from({ length: nScale }, (_, i) => (i < 3 ? 1.0 : 0.2 + 0.6 * (1 - Math.exp(-0.025 * (i - 3)))));
  const rSlow = analyzeFrapCurve({ timeSec: tSlow, bleach: bSlow }, { normalization: "single" });
  assert.equal(rSlow.selectedModel, "single_exp");
  assert.ok(Math.abs(rSlow.models.single_exp.params.k - 2.5e-7) / 2.5e-7 < 1e-4);

  // 6. Non-identifiable Soumpasis fit suppresses D even when w is provided
  const flatB = Float64Array.from({ length: 25 }, (_, i) => (i < 3 ? 1000 : 350));
  const rFlatW = analyzeFrapCurve(
    { timeSec: Float64Array.from({ length: 25 }, (_, i) => i), bleach: flatB },
    { normalization: "single", bleachRadiusUm: 1.0, geometryConfirmed: true },
  );
  assert.equal(rFlatW.models.soumpasis.identifiable, false);
  assert.equal(rFlatW.models.soumpasis.diffusionUm2PerSec, null);

  // 7. Unknown mode strings are rejected
  assert.throws(() => normalizeFrapTrace({ timeSec: t, bleach: Float64Array.from(t, () => 100), bleachFrame: 3, normalization: "bogus" }), /unknown normalization/i);
});

test("CSV parser detects unbracketed time units, warns when time unit is absent, and reads semicolon decimal-comma tables", () => {
  const trueHalfSec = 8.0;
  const kTrue = Math.LN2 / trueHalfSec;
  const makeRows = (header, scaleFromSec, sep = ",", decimalComma = false) => {
    const fmt = (v) => {
      const s = v.toFixed(6);
      return decimalComma ? s.replace(".", ",") : s;
    };
    const lines = [header];
    for (let i = 0; i < 60; i++) {
      const tSec = i * 0.5;
      const frac = i < 5 ? 1.0 : 0.2 + 0.7 * (1 - Math.exp(-kTrue * (tSec - 2.5)));
      const bg = 50;
      const ref = 2000 + bg;
      const bl = 1800 * frac + bg;
      lines.push([fmt(tSec * scaleFromSec), fmt(bl), fmt(ref), fmt(bg)].join(sep));
    }
    return lines.join("\n");
  };

  for (const [header, scaleFromSec, expectedUnit] of [
    ["Time ms,Bleach,Reference,Background", 1000, "ms"],
    ['"Time, ms",Bleach,Reference,Background', 1000, "ms"],
    ["t/ms,Bleach,Reference,Background", 1000, "ms"],
    ["Zeit/min,Bleach,Reference,Background", 1 / 60, "min"],
    ["Time in minutes,Bleach,Reference,Background", 1 / 60, "min"],
    ["min,Bleach,Reference,Background", 1 / 60, "min"],
    ["Time s,Bleach,Reference,Background", 1, "s"],
    ["Time..s.,Bleach,Reference,Background", 1, "s"],
    ["Time..ms.,Bleach,Reference,Background", 1000, "ms"],
    ["Time min [s],Bleach,Reference,Background", 1, "s"],
    ["Time_min [s],Bleach,Reference,Background", 1, "s"],
    ["Time_s (ms),Bleach,Reference,Background", 1000, "ms"],
    ["Time_ms (relative),Bleach,Reference,Background", 1000, "ms"],
    ["Time_ms [relative],Bleach,Reference,Background", 1000, "ms"],
    ['"Time after bleach (s), 5 min",Bleach,Reference,Background', 1, "s"],
    ["TIME US [s],Bleach,Reference,Background", 1, "s"],
  ]) {
    const tableText = makeRows(header, scaleFromSec);
    const parsed = parseFrapTable(tableText);
    assert.equal(parsed.timeUnit, expectedUnit, `header ${header}`);
    assert.equal(parsed.timeUnitExplicit, true, `header ${header}`);
    assert.equal(parsed.warnings.length, 0, `no unit warning for ${header}`);
    assert.ok(Math.abs(parsed.timeSec[10] - 5.0) < 1e-4, `scaled time for ${header}`);
    const res = analyzeFrapTable(tableText, { normalization: "double" });
    assert.ok(Math.abs(res.models.single_exp.halfTimeSec - trueHalfSec) < 1e-3, `half-time for ${header}`);
  }

  // Missing, non-unit-position, compound, or conflicting bare units assume seconds with an explicit warning
  for (const header of [
    "Time",
    "Time since min intensity",
    "Time_min_intensity",
    "Time_ms_s",
    "Time s-1",
    "Time (min:s)",
    "Time (h:min:s)",
    "Time (hh:mm:ss)",
    "Time min s",
    "Time ms / s",
  ]) {
    const parsed = parseFrapTable(makeRows(`${header}\tBleach\tReference\tBackground`, 1, "\t"));
    assert.equal(parsed.timeUnit, "s", `assumed unit for ${header}`);
    assert.equal(parsed.timeUnitExplicit, false, `assumed flag for ${header}`);
    assert.ok(Math.abs(parsed.timeSec[10] - 5.0) < 1e-9, `unscaled seconds for ${header}`);
    assert.ok(
      parsed.warnings.some((w) => /assuming seconds/i.test(w)),
      `expected assuming-seconds warning for ${header}`,
    );
  }

  // Semicolon- and tab-delimited tables with unambiguous decimal commas parse accurately
  for (const sep of [";", "\t"]) {
    const euroTable = makeRows(["Time [s]", "Bleach", "Reference", "Background"].join(sep), 1, sep, true);
    const euroRes = analyzeFrapTable(euroTable, { normalization: "double" });
    assert.equal(euroRes.selectedModel, "single_exp");
    assert.ok(Math.abs(euroRes.models.single_exp.halfTimeSec - trueHalfSec) < 1e-3);
  }

  // Headerless 2-column semicolon table with decimal commas splits on ';' (not ',') and keeps full intensities
  const euro2ColNoHeader = Array.from({ length: 60 }, (_, i) => {
    const tSec = i * 0.5;
    const frac = i < 5 ? 1.0 : 0.2 + 0.7 * (1 - Math.exp(-kTrue * (tSec - 2.5)));
    const bl = 1000 * frac;
    return `${tSec.toFixed(3).replace(".", ",")};${bl.toFixed(3).replace(".", ",")}`;
  }).join("\n");
  const euroNoHeaderParsed = parseFrapTable(euro2ColNoHeader);
  assert.equal(euroNoHeaderParsed.rowCount, 60);
  assert.equal(euroNoHeaderParsed.columns.time.name, "col_0");
  assert.equal(euroNoHeaderParsed.columns.bleach.name, "col_1");
  assert.ok(Math.abs(euroNoHeaderParsed.timeSec[10] - 5.0) < 1e-9);
  assert.ok(Math.abs(euroNoHeaderParsed.bleach[0] - 1000) < 1e-9);
  const euroNoHeaderRes = analyzeFrapTable(euro2ColNoHeader, { normalization: "single" });
  assert.ok(Math.abs(euroNoHeaderRes.models.single_exp.halfTimeSec - trueHalfSec) < 1e-3);

  // Thousands separators in tab and semicolon tables are refused and name both readings
  const tabThousands = [
    "Time [s]\tROI1",
    ...Array.from({ length: 20 }, (_, i) => `${i}\t${i < 5 ? "1,020" : String(980 - i * 5)}`),
  ].join("\n");
  assert.throws(() => parseFrapTable(tabThousands), /1,020.*1020.*1\.02/i);

  const semiThousands = [
    "Time [s];ROI1",
    ...Array.from({ length: 20 }, (_, i) => `${i.toFixed(1)};${i < 5 ? "1,020" : String(980 - i * 5)}`),
  ].join("\n");
  assert.throws(() => parseFrapTable(semiThousands), /1,020.*1020.*1\.02/i);

  const tabAllThousands = [
    "Time [s]\tROI1",
    ...Array.from({ length: 20 }, (_, i) => `${i.toFixed(2)}\t${(10000 - i * 100).toLocaleString("en-US")}`),
  ].join("\n");
  assert.throws(() => parseFrapTable(tabAllThousands), /10,000.*10000.*10/i);

  const mixedDecimalSeps = [
    "Time [s];ROI1",
    ...Array.from({ length: 20 }, (_, i) => `${(i * 0.5).toFixed(1)};${(0.25 + i * 0.01).toFixed(2).replace(".", ",")}`),
  ].join("\n");
  assert.throws(() => parseFrapTable(mixedDecimalSeps), /mixes decimal points and decimal commas/i);
});
