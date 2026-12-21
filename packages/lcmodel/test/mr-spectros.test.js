import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { gzipSync } from "node:zlib";
import { loadLcmodel } from "../src/wasm.js";
import { parseParameters } from "../src/node.js";
import { parseControl } from "../src/inputs.js";
import { CUSTOM, fitDataset, rawInput, resultTexts, settingsFrom } from "../src/pipeline.js";

function makeMetcycleNiftiMrs({ points = 1024, averages = 4, dt = 0.00025, f0 = 297.2 } = {}) {
  const metadata = Buffer.from(JSON.stringify({
    SpectrometerFrequency: [f0],
    ResonantNucleus: ["1H"],
    EchoTime: 0.008,
    RepetitionTime: 3.0,
    MixingTime: 0.032,
    SequenceName: "STEAM",
    dim_5: "DIM_METCYCLE",
    dim_6: "DIM_DYN",
  }));
  const extensionSize = Math.ceil((metadata.length + 8) / 16) * 16;
  const extensionOffset = 352;
  const offset = extensionOffset + extensionSize;
  const totalComplex = points * 2 * averages;
  const bytes = Buffer.alloc(offset + totalComplex * 8);
  const dimensions = [6, 1, 1, 1, points, 2, averages, 1];
  bytes.writeInt32LE(348, 0);
  bytes.write("n+1\0", 344, "binary");
  dimensions.forEach((d, k) => bytes.writeInt16LE(d, 40 + k * 2));
  bytes.writeInt16LE(32, 70);
  bytes.writeInt16LE(64, 72);
  bytes.writeFloatLE(dt, 92);
  bytes.writeFloatLE(offset, 108);
  bytes[extensionOffset - 4] = 1;
  bytes.writeInt32LE(extensionSize, extensionOffset);
  bytes.writeInt32LE(44, extensionOffset + 4);
  metadata.copy(bytes, extensionOffset + 8);

  const wWater = 2 * Math.PI * (4.66 - 4.66) * f0;
  const wNaa = 2 * Math.PI * (2.01 - 4.66) * f0;
  const wDown = 2 * Math.PI * (7.8 - 4.66) * f0;
  // NIfTI layout is Fortran-order: fastest = points, then dim_5 (subspec 0/1), then dim_6 (avg).
  for (let a = 0; a < averages; a++) {
    const df = (a - 1.5) * 2.0;
    const dphi = 0.1 * a;
    for (let s = 0; s < 2; s++) {
      // Subspec 0: upfield (NAA) inverted (-1), downfield (+1); Subspec 1: downfield inverted (-1), upfield (+1), scaled by 1/1.05
      const gain = s === 1 ? 1 / 1.05 : 1.0;
      const signNaa = s === 0 ? -1 : 1;
      const signDown = s === 0 ? 1 : -1;
      for (let i = 0; i < points; i++) {
        const t = i * dt;
        const decayW = 100 * Math.exp(-t * 18);
        const decayM = 4 * Math.exp(-t * 14);
        const driftAngle = dphi + 2 * Math.PI * df * t;
        const wr = decayW * Math.cos(wWater * t + driftAngle);
        const wi = decayW * Math.sin(wWater * t + driftAngle);
        const nr = signNaa * decayM * Math.cos(wNaa * t + driftAngle);
        const ni = signNaa * decayM * Math.sin(wNaa * t + driftAngle);
        const dr = signDown * decayM * Math.cos(wDown * t + driftAngle);
        const di = signDown * decayM * Math.sin(wDown * t + driftAngle);
        // NIfTI-MRS stores standard positive-frequency FIDs; our reader conjugates to match FID-A's internal convention.
        const idx = i + points * (s + 2 * a);
        bytes.writeFloatLE(gain * (wr + nr + dr), offset + idx * 8);
        bytes.writeFloatLE(-gain * (wi + ni + di), offset + idx * 8 + 4);
      }
    }
  }
  return bytes;
}

async function loadTestLcmodel() {
  return loadLcmodel(await readFile(new URL("../src/lcmodel.wasm", import.meta.url)));
}

test("CLI parameters accept preprocessingPipeline, mcUndoPhaseCycling, and baselineSelection", () => {
  const parsed = parseParameters({
    "preprocessing-pipeline": "mr-spectros-mc",
    "mc-undo-phase-cycling": true,
    "baseline-selection": "maic",
  });
  assert.deepEqual(parsed, {
    preprocessingPipeline: "mr-spectros-mc",
    mcUndoPhaseCycling: true,
    baselineSelection: "maic",
  });
  assert.throws(
    () => parseParameters({ "preprocessing-pipeline": "unknown" }),
    /--preprocessing-pipeline must be one of fida, mr-spectros, mr-spectros-mc/,
  );
  assert.throws(
    () => parseParameters({ "baseline-selection": "bic" }),
    /--baseline-selection must be one of fixed, maic/,
  );
});

test("NIfTI-MRS DIM_METCYCLE runs full 12-step MR_spectroS MC pipeline and exports ProFit RAW", async () => {
  const lcm = await loadTestLcmodel();
  lcm.reset();
  lcm.addFile("mc_steam.nii.gz", gzipSync(makeMetcycleNiftiMrs()));
  const loaded = lcm.load();
  assert.deepEqual(loaded.errors, []);
  assert.equal(loaded.datasets.length, 1);
  assert.equal(loaded.datasets[0].header.subspectra, 2);

  const result = lcm.process(0, {
    preprocessingPipeline: "mr-spectros-mc",
    eddyCurrentCorrection: true,
    mcUndoPhaseCycling: false,
  });
  assert.equal(result.error, undefined);
  assert.equal(result.report.pipeline, "mr_spectros_mc");
  assert.equal(result.report.is_mc, true);
  assert.ok(result.report.mc_rescale?.factor > 1.0 && result.report.mc_rescale?.factor < 1.1, `unexpected rescale ${result.report.mc_rescale?.factor}`);
  assert.equal(result.report.ecc_applied, true);
  assert.equal(result.report.hsvd?.passes, 4);
  assert.ok(result.report.reverse_mc_bin != null);
  assert.equal(result.lcmodel.eccApplied, true);
  assert.equal(result.lcmodel.hsvdApplied, true);
  assert.ok(result.lcmodel.raw.includes("$NMID"));
  assert.ok(result.lcmodel.h2o.includes("$NMID"));
  assert.ok(result.lcmodel.mrSpectrosRaw.includes("BRUKER= T"));
  assert.ok(result.lcmodel.mrSpectrosWaterRaw.includes("BRUKER= T"));
});

test("LCModel mAIC baseline selection sweeps dkntmn using conditional ED and emits baselineSweep JSON", async () => {
  const lcm = await loadTestLcmodel();
  const dir = new URL("../../../exes/lcmodel/tests/data/test_lcm/", import.meta.url);
  const rawText = await readFile(new URL("data.raw", dir), "utf8");
  const controlText = await readFile(new URL("control.file", dir), "utf8");
  const basisText = await readFile(new URL("3t.basis", dir), "utf8");
  const input = rawInput({ name: "data.raw", text: rawText, control: parseControl(controlText) });
  const bases = {
    library: [],
    custom: { name: "3t.basis", text: basisText, header: { hzpppm: 127.78, fwhmba: 0.01 } },
  };
  const engine = {
    fit: async ({ control, files: inputs, basis, fdate }) => lcm.run({ control, files: { ...inputs, [basis.name]: basis.text }, fdate }),
  };

  const fixedSettings = settingsFrom({ baselineSelection: "fixed", lineBroadening: "lcmodel" });
  const maicSettings = settingsFrom({ baselineSelection: "maic", lineBroadening: "lcmodel" });

  const fixed = await fitDataset(engine, {
    input,
    index: 0,
    choice: CUSTOM,
    range: [4.0, 0.2],
    settings: fixedSettings,
    bases,
    acquisition: { hzpppm: input.header.hzpppm, deltat: input.header.deltat },
    generated: new Date("2025-01-01T00:00:00Z"),
  });
  const maic = await fitDataset(engine, {
    input,
    index: 0,
    choice: CUSTOM,
    range: [4.0, 0.2],
    settings: maicSettings,
    bases,
    acquisition: { hzpppm: input.header.hzpppm, deltat: input.header.deltat },
    generated: new Date("2025-01-01T00:00:00Z"),
  });

  assert.equal(fixed.fit.baselineSweep, null);
  assert.ok(fixed.fit.baselineDiagnostics.baselineEd > 0);
  assert.ok(Number.isFinite(fixed.fit.baselineDiagnostics.maic));

  const sweep = maic.fit.baselineSweep;
  assert.ok(sweep, "mAIC sweep should be populated");
  assert.match(sweep.criterion, /mAIC/);
  assert.ok(sweep.selectedEd > 0 && sweep.selectedEdPerPpm > 0);
  assert.ok(sweep.candidates.length >= 6, `expected >= 6 candidates, got ${sweep.candidates.length}`);
  const minMaic = Math.min(...sweep.candidates.map((c) => c.maic));
  assert.equal(sweep.selectedMaic, minMaic);
  // Stiffest candidate should have strictly smaller ED than most flexible candidate.
  assert.ok(sweep.candidates[sweep.candidates.length - 1].baselineEd < sweep.candidates[0].baselineEd);

  const texts = resultTexts(maic, input, { app: "test", lcmodel: "6.3-1N", fida: "test" });
  assert.ok(texts.baselineSweep, "baselineSweep JSON artifact should be emitted");
  const parsedSweep = JSON.parse(texts.baselineSweep.body);
  assert.equal(parsedSweep.selectedDkntmn, sweep.selectedDkntmn);
  assert.match(texts.fitReport.make(), /Baseline selection \(mAIC\)/);
});

test("MR_spectroS rejects SPECIAL (ISIS) datasets with an explicit FID-A guidance message", async () => {
  const lcm = await loadTestLcmodel();
  const metadata = Buffer.from(JSON.stringify({
    SpectrometerFrequency: [123.25],
    ResonantNucleus: ["1H"],
    EchoTime: 0.0085,
    RepetitionTime: 3.0,
    SequenceName: "SPECIAL",
    dim_5: "DIM_ISIS",
    dim_6: "DIM_DYN",
  }));
  const extensionSize = Math.ceil((metadata.length + 8) / 16) * 16;
  const offset = 352 + extensionSize;
  const points = 512;
  const bytes = Buffer.alloc(offset + points * 2 * 2 * 8);
  bytes.writeInt32LE(348, 0);
  bytes.write("n+1\0", 344, "binary");
  [6, 1, 1, 1, points, 2, 2, 1].forEach((d, k) => bytes.writeInt16LE(d, 40 + k * 2));
  bytes.writeInt16LE(32, 70);
  bytes.writeInt16LE(64, 72);
  bytes.writeFloatLE(0.00025, 92);
  bytes.writeFloatLE(offset, 108);
  bytes[348] = 1;
  bytes.writeInt32LE(extensionSize, 352);
  bytes.writeInt32LE(44, 356);
  metadata.copy(bytes, 360);

  lcm.reset();
  lcm.addFile("special_isis.nii.gz", gzipSync(bytes));
  const loaded = lcm.load();
  assert.deepEqual(loaded.errors, []);
  assert.equal(loaded.datasets[0].header.family, "SPECIAL");
  for (const pipe of ["mr-spectros", "mr-spectros-mc"]) {
    const res = lcm.process(0, { preprocessingPipeline: pipe });
    assert.match(res.error ?? "", /SPECIAL requires ISIS subspectrum combination.*FID-A/);
  }
});
