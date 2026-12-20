// Runs the single-threaded WebAssembly module on a synthetic distorted phantom when wasm/single
// has been built (`pnpm --filter @neurodesk/pepolar build:wasm`). Skips cleanly otherwise so
// offline `pnpm test:packages` stays fast and dependency-free.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { acqparamsText, runPepolar } from "../src/index.js";

const singleDir = fileURLToPath(new URL("../wasm/single/", import.meta.url));
const wasmPath = join(singleDir, "pepolar_wasm_bg.wasm");
const [NX, NY, NZ] = [32, 32, 24];
const READOUT = 0.05;

function makeNifti(data, frames) {
  const bytes = new Uint8Array(352 + 4 * data.length);
  const view = new DataView(bytes.buffer);
  view.setInt32(0, 348, true);
  for (const [i, n] of [4, NX, NY, NZ, frames, 1, 1, 1].entries()) view.setInt16(40 + 2 * i, n, true);
  view.setInt16(70, 16, true);
  view.setInt16(72, 32, true);
  for (const [i, value] of [1, 2, 2, 2, 1, 1, 1, 1].entries()) view.setFloat32(76 + 4 * i, value, true);
  view.setFloat32(108, 352, true);
  view.setFloat32(112, 1, true);
  view.setInt16(254, 1, true);
  [[2, 0, 0, -32], [0, 2, 0, -32], [0, 0, 2, -24]].forEach((row, r) => row.forEach((value, c) => view.setFloat32(280 + 16 * r + 4 * c, value, true)));
  bytes.set([0x6e, 0x2b, 0x31, 0x00], 344);
  new Float32Array(bytes.buffer, 352).set(data);
  return bytes;
}

const phantom = (x, y, z) => {
  const r = ((x - 16) / 11) ** 2 + ((y - 16) / 12) ** 2 + ((z - 12) / 8) ** 2;
  return 1000 / (1 + Math.exp((r - 1) * 8)) + 300 * Math.exp(-((x - 12) ** 2 + (y - 18) ** 2 + (z - 12) ** 2) / 8);
};
const field = (x, y, z) => 40 * Math.exp(-((x - 18) ** 2 + (y - 14) ** 2 + (z - 10) ** 2) / 40) - 10;

function acquire(v) {
  const out = new Float32Array(NX * NY * NZ);
  const d = (x, y, z) => field(x, y, z) * READOUT * v;
  for (let z = 0; z < NZ; z++) for (let y = 0; y < NY; y++) for (let x = 0; x < NX; x++) {
    let source = y;
    for (let k = 0; k < 50; k++) source = y - d(x, source, z);
    const jacobian = 1 + (d(x, source + 1e-3, z) - d(x, source - 1e-3, z)) / 2e-3;
    out[(z * NY + y) * NX + x] = phantom(x, source, z) / jacobian;
  }
  return out;
}

/** Pearson r of the estimated and the true field inside the phantom. */
function fieldCorrelation(out) {
  const estimate = new Float32Array(out.field.slice(352).buffer);
  let n = 0, sa = 0, sb = 0, saa = 0, sbb = 0, sab = 0;
  for (let z = 0; z < NZ; z++) for (let y = 0; y < NY; y++) for (let x = 0; x < NX; x++) {
    if (phantom(x, y, z) < 200) continue;
    const a = field(x, y, z), b = estimate[(z * NY + y) * NX + x];
    n++; sa += a; sb += b; saa += a * a; sbb += b * b; sab += a * b;
  }
  return (sab - (sa * sb) / n) / Math.sqrt((saa - (sa * sa) / n) * (sbb - (sb * sb) / n));
}

const skip = !existsSync(wasmPath) && "run pnpm --filter @neurodesk/pepolar build:wasm first";

test(
  "single-threaded pepolar WASM recovers a known 3D field and emits intent_code 2016 coefficients",
  { skip, timeout: 120_000 },
  async () => {
    const glue = await import(join(singleDir, "pepolar_wasm.js"));
    glue.initSync({ module: readFileSync(wasmPath) });
    const data = new Float32Array(2 * NX * NY * NZ);
    data.set(acquire(1), 0);
    data.set(acquire(-1), NX * NY * NZ);
    const lines = [];
    const out = runPepolar({
      api: glue,
      image: makeNifti(data, 2),
      acqparams: acqparamsText([
        { direction: "j", readout: READOUT, volumes: 1 },
        { direction: "j-", readout: READOUT, volumes: 1 },
      ]),
      onLog: (line) => lines.push(line),
    });
    assert.ok(lines.some((line) => line.startsWith("level 1/")), "progress lines reach onLog");
    assert.equal(out.movpar.trim().split("\n").length, 2);
    const coefView = new DataView(out.fieldcoef.buffer, out.fieldcoef.byteOffset);
    assert.equal(coefView.getInt16(68, true), 2016, "fieldcoef carries intent_code 2016");
    const r = fieldCorrelation(out);
    assert.ok(r > 0.95, `expected field correlation > 0.95, got ${r.toFixed(4)}`);
  },
);

test(
  "an undistorted target (readout 0) with the synb0 schedule gives the field of the distorted image",
  { skip, timeout: 120_000 },
  async () => {
    const glue = await import(join(singleDir, "pepolar_wasm.js"));
    glue.initSync({ module: readFileSync(wasmPath) });
    const data = new Float32Array(2 * NX * NY * NZ);
    data.set(acquire(1), 0);
    data.set(acquire(0), NX * NY * NZ);
    const lines = [];
    const out = runPepolar({
      api: glue,
      image: makeNifti(data, 2),
      acqparams: acqparamsText([
        { direction: "j", readout: READOUT, volumes: 1 },
        { direction: "j", readout: 0, volumes: 1 },
      ]),
      options: { schedule: "synb0" },
      onLog: (line) => lines.push(line),
    });
    assert.ok(lines.some((line) => /^level 6\/7: .*movement fixed/.test(line)), "the last steps keep the movement");
    const r = fieldCorrelation(out);
    assert.ok(r > 0.95, `expected field correlation > 0.95, got ${r.toFixed(4)}`);
  },
);
