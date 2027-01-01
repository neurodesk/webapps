import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import reference from "./fixtures/pc-flow-oracle-reference.json" with { type: "json" };
import {
  analyzePcFlow,
  computeVesselMetrics,
  decodePhaseToVelocity,
  detectVessels,
  fitBackgroundOffset,
  unwrapVelocity2D,
} from "../src/index.js";

describe("@neurodesk/pc-flow", () => {
  it("decodes all five explicit phase encodings and rejects out-of-range values", () => {
    const rad = new Float64Array([-Math.PI, 0, Math.PI / 2, Math.PI]);
    const vRad = decodePhaseToVelocity(rad, { phaseEncoding: "radians", vencCmS: 80 });
    assert.deepEqual(Array.from(vRad.velocity), [-80, 0, 40, 80]);

    const s4096 = new Float64Array([-4096, 0, 2048, 4096]);
    const v4096 = decodePhaseToVelocity(s4096, { phaseEncoding: "siemens_signed_4096", vencCmS: 120 });
    assert.deepEqual(Array.from(v4096.velocity), [-120, 0, 60, 120]);

    const s2048 = new Float64Array([-2048, 0, 1024, 2048]);
    const v2048 = decodePhaseToVelocity(s2048, { phaseEncoding: "siemens_signed_2048", vencCmS: 100 });
    assert.deepEqual(Array.from(v2048.velocity), [-100, 0, 50, 100]);

    const u4096 = new Float64Array([0, 2048, 3072, 4096]);
    const vu = decodePhaseToVelocity(u4096, { phaseEncoding: "siemens_unsigned_4096", vencCmS: 100 });
    assert.deepEqual(Array.from(vu.velocity), [-100, 0, 50, 100]);

    assert.throws(
      () => decodePhaseToVelocity(new Float64Array([106]), { phaseEncoding: "cm_s", vencCmS: 100 }),
      /1\.05 × VENC/
    );
    assert.throws(
      () => decodePhaseToVelocity(new Float64Array([0, 100]), { phaseEncoding: "siemens_signed_4096" }),
      /VENC \(cm\/s\) is required/
    );
    assert.throws(
      () => decodePhaseToVelocity(new Float64Array([0, Number.NaN]), { phaseEncoding: "cm_s" }),
      /non-finite/
    );
    // Reject unsigned 0-4095 data mistakenly decoded as signed ±4096
    assert.throws(
      () => decodePhaseToVelocity(new Float64Array([1900, 2048, 2600]), { phaseEncoding: "siemens_signed_4096", vencCmS: 100 }),
      /unsigned 0–4095/
    );
  });

  it("recovers an exact 2D quadratic background offset and excludes steady-flow contamination", () => {
    const nx = 32;
    const ny = 32;
    const nt = 12;
    const nPix = nx * ny;
    const mod = new Float64Array(nPix * nt).fill(100);
    const roi = new Uint16Array(nPix);
    const ph = new Float64Array(nPix * nt);

    for (let y = 0; y < ny; y++) {
      for (let x = 0; x < nx; x++) {
        const i = y * nx + x;
        const u = (x - 15.5) / 15.5;
        const w = (y - 15.5) / 15.5;
        const bg = 0.8 + 1.2 * u - 0.9 * w + 0.7 * u * u - 0.5 * u * w + 0.4 * w * w;
        const inRoi = x >= 14 && x < 18 && y >= 14 && y < 18;
        if (inRoi) roi[i] = 1;
        for (let t = 0; t < nt; t++) {
          const vFlow = inRoi ? 30 + 15 * Math.sin((2 * Math.PI * t) / nt) : 0;
          ph[t * nPix + i] = bg + vFlow;
        }
      }
    }

    const res = analyzePcFlow({
      rawPhase: ph,
      magnitude: mod,
      roiMask: roi,
      nx,
      ny,
      nt,
      pixelAreaMm2: 1,
      phaseEncoding: "cm_s",
      vencCmS: 100,
      backgroundOrder: "quadratic",
    });
    assert.equal(res.background.appliedOrder, "quadratic");
    assert.equal(res.background.downgraded, false);
    assert.ok(Math.abs(res.vessels[0].meanFlowMlMin - 30 * 16 * 0.6) < 1e-10);

    // 10% steady-flow contamination at +8 cm/s on +1.5 cm/s static offset
    const phContam = new Float64Array(nPix * nt).fill(1.5);
    for (let y = 0; y < 3; y++) {
      for (let x = 0; x < nx; x++) {
        for (let t = 0; t < nt; t++) phContam[t * nPix + y * nx + x] = 9.5;
      }
    }
    for (let i = 0; i < nPix; i++) {
      if (roi[i]) {
        for (let t = 0; t < nt; t++) phContam[t * nPix + i] = 1.5 + 25;
      }
    }
    const contam = fitBackgroundOffset({
      velocity: phContam,
      magnitude: mod,
      nx,
      ny,
      nt,
      order: "constant",
      roiUnion: Uint8Array.from(roi),
      vencCmS: 100,
    });
    assert.ok(Math.abs(contam.coefficients[0] - 1.5) < 1e-12);
  });

  it("downgrades extrapolated background surfaces when ROI prediction SE exceeds guard", () => {
    const nx = 80;
    const ny = 60;
    const nt = 8;
    const nPix = nx * ny;
    const mod = new Float64Array(nPix * nt);
    const ph = new Float64Array(nPix * nt);
    const roi = new Uint16Array(nPix);

    // Deterministic LCG noise on an 8x8 static corner patch far from the ROI at (40..44, 45..49)
    let seed = 1234567;
    const nextRand = () => {
      seed = (1103515245 * seed + 12345) & 0x7fffffff;
      return (seed / 0x7fffffff) * 2 - 1;
    };
    for (let y = 4; y < 12; y++) {
      for (let x = 4; x < 12; x++) {
        const i = y * nx + x;
        const n = nextRand() * 1.5;
        for (let t = 0; t < nt; t++) {
          mod[t * nPix + i] = 100;
          ph[t * nPix + i] = n;
        }
      }
    }
    for (let y = 45; y < 49; y++) {
      for (let x = 40; x < 44; x++) {
        const i = y * nx + x;
        roi[i] = 1;
        for (let t = 0; t < nt; t++) {
          mod[t * nPix + i] = 100;
          ph[t * nPix + i] = 20 + 8 * Math.sin((2 * Math.PI * t) / nt);
        }
      }
    }

    const res = analyzePcFlow({
      rawPhase: ph,
      magnitude: mod,
      roiMask: roi,
      nx,
      ny,
      nt,
      pixelAreaMm2: 1,
      vencCmS: 100,
      backgroundOrder: "quadratic",
    });
    assert.equal(res.background.downgraded, true);
    assert.equal(res.background.appliedOrder, "constant");
    assert.ok(res.warnings.some((w) => /downgraded/i.test(w)));
  });

  it("recovers parabolic flow when diastolic velocity falls below VENC or stays above it", () => {
    const nx = 32;
    const ny = 32;
    const nt = 28;
    const nPix = nx * ny;
    const venc = 100;
    const twoV = 2 * venc;
    const mod = new Float64Array(nPix * nt).fill(100);
    const trueV = new Float64Array(nPix * nt);
    const wrapped = new Float64Array(nPix * nt);

    // Regenerate the two validation waveforms. Both peak at 240 cm/s.
    for (const [name, mean, amplitude] of [
      ["parabolic_130_110cos_peak240", 130, 110],
      ["parabolic_180_60cos_diastole120", 180, 60],
    ]) {
      const expected = reference.gate3.syntheticParabolic.find((item) => item.name === name);
      for (let t = 0; t < nt; t++) {
        const center = mean + amplitude * Math.cos((2 * Math.PI * t) / nt);
        for (let y = 0; y < ny; y++) {
          for (let x = 0; x < nx; x++) {
            const i = t * nPix + y * nx + x;
            const r = Math.hypot(x - 16, y - 16);
            trueV[i] = center * Math.max(0, 1 - (r / 6) ** 2);
            wrapped[i] = (trueV[i] + venc) % twoV - venc;
          }
        }
      }

      const unw = unwrapVelocity2D({ velocity: wrapped, magnitude: mod, nx, ny, nt, vencCmS: venc });
      assert.equal(unw.anchorFrame, expected.anchorFrame, name);
      assert.equal(unw.loopFailedPixelCount, 0, name);
      let maxErr = 0;
      for (let i = 0; i < trueV.length; i++) {
        maxErr = Math.max(maxErr, Math.abs(unw.velocity[i] - trueV[i]));
      }
      assert.ok(maxErr < 1e-12, `${name} velocity error: ${maxErr} cm/s`);
    }
  });

  it("flags a failed periodic closure without overwriting the measured velocity", () => {
    // Rapid-step sequence with |Δv| > VENC must fail periodic closure and stay unmodified
    const bad = new Float64Array(4 * 4 * 4);
    const badMod = new Float64Array(4 * 4 * 4).fill(100);
    // Pixel 0 jumps by +70 each step modulo 200 -> 0, 70, -60, 10 (loop sum != 0)
    const seq = [0, 70, -60, 10];
    for (let t = 0; t < 4; t++) bad[t * 16] = seq[t];
    const unwBad = unwrapVelocity2D({ velocity: bad, magnitude: badMod, nx: 4, ny: 4, nt: 4, vencCmS: 100 });
    assert.equal(unwBad.loopFailedMask[0], 1);
    assert.equal(unwBad.velocity[2 * 16], -60);
  });

  it("separates adjacent opposite-sign vessels during automatic detection and enforces magnitude", () => {
    const nx = 20;
    const ny = 20;
    const nt = 8;
    const nPix = nx * ny;
    const mod = new Float64Array(nPix * nt).fill(100);
    const vel = new Float64Array(nPix * nt);

    // Adjacent 3×3 artery (+40 cm/s) and 3×3 vein (-50 cm/s) touching along x=9/10
    for (let y = 8; y < 11; y++) {
      for (let x = 7; x < 10; x++) {
        for (let t = 0; t < nt; t++) vel[t * nPix + y * nx + x] = 40;
      }
      for (let x = 10; x < 13; x++) {
        for (let t = 0; t < nt; t++) vel[t * nPix + y * nx + x] = -50;
      }
    }

    const det = detectVessels({
      velocity: vel,
      magnitude: mod,
      nx,
      ny,
      nt,
      pixelAreaMm2: 1,
      vencCmS: 100,
      vesselThresholdPct: 15,
      minVesselAreaMm2: 4,
    });
    assert.equal(det.labels.length, 2);
    assert.equal(det.labels[0].sign, "negative");
    assert.equal(det.labels[0].pixelCount, 9);
    assert.equal(det.labels[1].sign, "positive");
    assert.equal(det.labels[1].pixelCount, 9);

    assert.throws(
      () =>
        analyzePcFlow({
          rawPhase: vel,
          magnitude: null,
          roiMask: null,
          nx,
          ny,
          nt,
          pixelAreaMm2: 1,
        }),
      /magnitude/i
    );

    // Zero-velocity volume with blank VENC must return 0 vessels (never label static tissue)
    const zeroDet = detectVessels({
      velocity: new Float64Array(nPix * nt),
      magnitude: mod,
      nx,
      ny,
      nt,
      pixelAreaMm2: 1,
      vencCmS: null,
    });
    assert.equal(zeroDet.labels.length, 0);

    // Random-phase ghosting band must be rejected by temporal coherence & >3xVENC excursion guard
    const gnx = 32;
    const gny = 32;
    const gnt = 20;
    const gnPix = gnx * gny;
    const gMod = new Float64Array(gnPix * gnt).fill(100);
    const gVel = new Float64Array(gnPix * gnt);
    let seed = 987654321;
    const nextU = () => {
      seed = (1664525 * seed + 1013904223) >>> 0;
      return (seed / 0xffffffff) * 200 - 100;
    };
    for (let y = 10; y < 18; y++) {
      for (let x = 0; x < gnx; x++) {
        for (let t = 0; t < gnt; t++) gVel[t * gnPix + y * gnx + x] = nextU();
      }
    }
    const unwGhost = unwrapVelocity2D({ velocity: gVel, magnitude: gMod, nx: gnx, ny: gny, nt: gnt, vencCmS: 100 });
    const detGhost = detectVessels({
      velocity: unwGhost.velocity,
      magnitude: gMod,
      nx: gnx,
      ny: gny,
      nt: gnt,
      pixelAreaMm2: 1,
      vencCmS: 100,
      loopFailedMask: unwGhost.loopFailedMask,
    });
    assert.equal(detGhost.labels.length, 0);
  });

  it("preserves steep linear background ramps at low VENC and warns on empty ROI frames or missing seeds", () => {
    const nx = 32;
    const ny = 32;
    const nt = 8;
    const nPix = nx * ny;
    const mod = new Float64Array(nPix * nt).fill(100);
    const ph = new Float64Array(nPix * nt);
    const roi = new Uint16Array(nPix);
    // Steep ±3 cm/s linear ramp across FOV at VENC=10 cm/s (exceeds 0.1*VENC=1.0 cm/s global median cap!)
    for (let y = 0; y < ny; y++) {
      for (let x = 0; x < nx; x++) {
        const i = y * nx + x;
        const ramp = 3.0 * ((x - 15.5) / 15.5);
        const inRoi = x >= 14 && x < 18 && y >= 14 && y < 18;
        if (inRoi) roi[i] = 1;
        for (let t = 0; t < nt; t++) {
          ph[t * nPix + i] = ramp + (inRoi ? 4.0 : 0);
        }
      }
    }
    const bg = fitBackgroundOffset({
      velocity: ph,
      magnitude: mod,
      nx,
      ny,
      nt,
      order: "linear",
      roiUnion: Uint8Array.from(roi),
      vencCmS: 10,
    });
    assert.equal(bg.appliedOrder, "linear");
    // Physical fitted background surface must recover the full ±3 cm/s linear ramp everywhere (not truncated)
    let maxRampErr = 0;
    for (let y = 0; y < ny; y++) {
      for (let x = 0; x < nx; x++) {
        const expected = 3.0 * ((x - 15.5) / 15.5);
        maxRampErr = Math.max(maxRampErr, Math.abs(bg.backgroundSurface[y * nx + x] - expected));
      }
    }
    assert.ok(maxRampErr < 1e-12, `Expected exact ramp recovery, got maxRampErr=${maxRampErr}`);

    // Dynamic ROI with one empty frame triggers warning
    const dynRoi = new Uint16Array(nPix * nt);
    for (let t = 1; t < nt; t++) dynRoi[t * nPix + 15 * nx + 15] = 1;
    const resEmpty = analyzePcFlow({
      rawPhase: ph,
      magnitude: mod,
      roiMask: dynRoi,
      isDynamicRoi: true,
      nx,
      ny,
      nt,
      pixelAreaMm2: 1,
      vencCmS: 10,
      backgroundOrder: "none",
    });
    assert.equal(resEmpty.vessels[0].emptyFrameCount, 1);
    assert.ok(resEmpty.warnings.some((w) => /0 lumen pixels/i.test(w)));
  });

  it("handles polarity invariance, oscillatory CSF waveforms and zero flow", () => {
    const nx = 4;
    const ny = 4;
    const nt = 8;
    const nPix = nx * ny;
    const roi = new Uint16Array(nPix);
    roi[5] = 1;
    const posVel = new Float64Array(nPix * nt);
    const negVel = new Float64Array(nPix * nt);
    const oscVel = new Float64Array(nPix * nt);
    const zeroVel = new Float64Array(nPix * nt);

    for (let t = 0; t < nt; t++) {
      const s = 30 + 20 * Math.sin((2 * Math.PI * t) / nt);
      posVel[t * nPix + 5] = s;
      negVel[t * nPix + 5] = -s;
      oscVel[t * nPix + 5] = 10 * Math.sin((2 * Math.PI * t) / nt);
    }

    const mPos = computeVesselMetrics({ velocity: posVel, roiMask: roi, nx, ny, nt, pixelAreaMm2: 1, rrIntervalMs: 800 });
    const mNeg = computeVesselMetrics({ velocity: negVel, roiMask: roi, nx, ny, nt, pixelAreaMm2: 1, rrIntervalMs: 800 });
    assert.ok(Math.abs(mPos.meanFlowMlMin + mNeg.meanFlowMlMin) < 1e-12);
    assert.ok(Math.abs(mPos.flowPulsatilityIndex - mNeg.flowPulsatilityIndex) < 1e-12);
    assert.ok(Math.abs(mPos.flowResistiveIndex - mNeg.flowResistiveIndex) < 1e-12);
    assert.equal(mPos.bidirectionalFractionPct, 0);
    assert.equal(mNeg.bidirectionalFractionPct, 0);
    assert.ok(Math.abs(mPos.netStrokeVolumeMl - (mPos.meanFlowMlMin / 60) * 0.8) < 1e-12);

    const mOsc = computeVesselMetrics({ velocity: oscVel, roiMask: roi, nx, ny, nt, pixelAreaMm2: 1 });
    assert.equal(mOsc.isOscillatory, true);
    assert.equal(mOsc.dominantDirection, "oscillatory");
    assert.equal(mOsc.flowPulsatilityIndex, null);
    assert.equal(mOsc.flowResistiveIndex, null);
    assert.ok(mOsc.peakPositiveVelocityCmS > 9 && mOsc.peakNegativeVelocityCmS < -9);

    const mZero = computeVesselMetrics({ velocity: zeroVel, roiMask: roi, nx, ny, nt, pixelAreaMm2: 1 });
    assert.equal(mZero.bidirectionalFractionPct, null);
    assert.equal(mZero.flowPulsatilityIndex, null);
    assert.equal(mZero.flowResistiveIndex, null);
  });

  it("integrates the selected moving lumen at each frame, excluding neighbouring vessels", () => {
    const result = computeVesselMetrics({
      nx: 2, ny: 1, nt: 3, pixelAreaMm2: 2.5, rrIntervalMs: 900,
      isDynamicRoi: true, labelId: 2,
      roiMask: Uint16Array.of(2, 1, 1, 2, 2, 2),
      velocity: Float64Array.of(10, 90, 90, 20, -4, -6),
    });
    // Each cm/s through 2.5 mm² contributes 0.025 mL/s. Each frame spans 0.3 s.
    assert.deepEqual(result.waveform.areaMm2, [2.5, 2.5, 5]);
    assert.deepEqual(result.waveform.flowMlMin, [15, 30, -15]);
    assert.deepEqual(result.waveform.meanVelocityCmS, [10, 20, -5]);
    assert.ok(Math.abs(result.netStrokeVolumeMl - 0.15) < 1e-12);
  });

  it("warns when cm/s encoding receives values within ±π at high VENC while staying silent for real cm/s", () => {
    const nx = 4;
    const ny = 4;
    const nt = 6;
    const nPix = nx * ny;
    const roi = new Uint16Array(nPix);
    roi[5] = 1;
    const radPhase = new Float64Array(nPix * nt);
    const cmsPhase = new Float64Array(nPix * nt);
    for (let t = 0; t < nt; t++) {
      radPhase[t * nPix + 5] = -Math.PI * 0.9;
      cmsPhase[t * nPix + 5] = -85;
    }

    const resRad = analyzePcFlow({
      rawPhase: radPhase,
      roiMask: roi,
      nx,
      ny,
      nt,
      pixelAreaMm2: 1,
      phaseEncoding: "cm_s",
      vencCmS: 100,
      backgroundOrder: "none",
    });
    assert.ok(resRad.warnings.some((w) => /radians/i.test(w)));

    const resCms = analyzePcFlow({
      rawPhase: cmsPhase,
      roiMask: roi,
      nx,
      ny,
      nt,
      pixelAreaMm2: 1,
      phaseEncoding: "cm_s",
      vencCmS: 100,
      backgroundOrder: "none",
    });
    assert.equal(resCms.warnings.length, 0);
  });

  it("CLI accepts x*y*frames (3D and 4D*1) ROI masks and reports frame-count mismatch instead of single-slice", () => {
    const buildSimpleNii = (dims, data, datatype = 16) => {
      const bpe = datatype === 2 ? 1 : 4;
      const buf = Buffer.alloc(352 + data.length * bpe);
      buf.writeInt32LE(348, 0);
      buf.writeInt16LE(dims.length, 40);
      for (let i = 0; i < dims.length; i += 1) buf.writeInt16LE(dims[i], 42 + i * 2);
      buf.writeInt16LE(datatype, 70);
      buf.writeInt16LE(bpe * 8, 72);
      buf.writeFloatLE(1, 76);
      buf.writeFloatLE(1, 80);
      buf.writeFloatLE(1, 84);
      buf.writeFloatLE(1, 88);
      buf.writeFloatLE(352, 108);
      buf.writeFloatLE(1, 112);
      buf[123] = 2; // mm
      buf.writeInt16LE(1, 254); // sform_code
      buf.writeFloatLE(1, 280);
      buf.writeFloatLE(1, 300);
      buf.writeFloatLE(1, 320);
      buf.write("n+1\0", 344, "latin1");
      for (let i = 0; i < data.length; i += 1) {
        if (datatype === 2) buf[352 + i] = data[i];
        else buf.writeFloatLE(data[i], 352 + i * 4);
      }
      return buf;
    };

    const dir = mkdtempSync(join(tmpdir(), "pc-flow-cli-"));
    try {
      const nx = 8;
      const ny = 8;
      const nt = 6;
      const nPix = nx * ny;
      const phaseData = new Float32Array(nPix * nt).fill(40);
      const maskData = new Uint8Array(nPix * nt);
      for (let t = 0; t < nt; t += 1) maskData[t * nPix + 3 * nx + 3] = 1;
      const phasePath = join(dir, "phase.nii");
      const mask3dPath = join(dir, "mask3d.nii");
      const mask4dPath = join(dir, "mask4d.nii");
      const badMaskPath = join(dir, "mask_bad.nii");
      writeFileSync(phasePath, buildSimpleNii([nx, ny, 1, nt], phaseData, 16));
      writeFileSync(mask3dPath, buildSimpleNii([nx, ny, nt], maskData, 2));
      writeFileSync(mask4dPath, buildSimpleNii([nx, ny, nt, 1], maskData, 2));
      writeFileSync(badMaskPath, buildSimpleNii([nx, ny, 3], new Uint8Array(nPix * 3).fill(1), 2));

      const cli = fileURLToPath(new URL("../bin/pc-flow.js", import.meta.url));
      const out3d = JSON.parse(
        execFileSync(process.execPath, [cli, phasePath, join(dir, "out3d"), "--mask", mask3dPath, "--phase-encoding", "cm_s", "--venc", "100", "--background-order", "none"], { encoding: "utf8" })
      );
      assert.equal(out3d.ok, true);
      const out4d = JSON.parse(
        execFileSync(process.execPath, [cli, phasePath, join(dir, "out4d"), "--mask", mask4dPath, "--phase-encoding", "cm_s", "--venc", "100", "--background-order", "none"], { encoding: "utf8" })
      );
      assert.equal(out4d.ok, true);
      assert.throws(
        () =>
          execFileSync(process.execPath, [cli, phasePath, join(dir, "outBad"), "--mask", badMaskPath, "--phase-encoding", "cm_s", "--venc", "100"], {
            encoding: "utf8",
            stdio: "pipe",
          }),
        /ROI mask has 3 slices\/frames.*phase series frame count \(6\)/i
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
