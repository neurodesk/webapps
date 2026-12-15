import assert from "node:assert/strict";
import test from "node:test";
import { acqparamsText, runTopup } from "../src/index.js";
import { loadTopupSingleThread } from "../src/single.js";

const [NX, NY, NZ] = [32, 32, 24];
const READOUT = 0.05;

// A float32 NIfTI-1 with `frames` volumes of 2 mm voxels.
function nifti(data, frames) {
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

// A smooth ellipsoid phantom with internal structure, and a smooth field bump (Hz).
const phantom = (x, y, z) => {
  const r = ((x - 16) / 11) ** 2 + ((y - 16) / 12) ** 2 + ((z - 12) / 8) ** 2;
  return 1000 / (1 + Math.exp((r - 1) * 8)) + 300 * Math.exp(-((x - 12) ** 2 + (y - 18) ** 2 + (z - 12) ** 2) / 8);
};
const field = (x, y, z) => 50 * Math.exp(-((x - 18) ** 2 + (y - 14) ** 2 + (z - 10) ** 2) / 40);

// The image acquired with phase-encoding sign v along y. topup corrects it as
// acquired(y + d(y)) · (1 + d'(y)), d = f·trt·v voxels, so the acquisition at y' is
// phantom(y) / (1 + d'(y)) where y + d(y) = y' (solved by fixed-point iteration, |d'| < 1).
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

test("the single-threaded build recovers a known field from a reverse phase-encoding pair", async () => {
  const api = await loadTopupSingleThread();
  const data = new Float32Array(2 * NX * NY * NZ);
  data.set(acquire(1), 0);
  data.set(acquire(-1), NX * NY * NZ);
  const lines = [];
  const out = runTopup({
    api,
    image: nifti(data, 2),
    acqparams: acqparamsText([{ direction: "j", readout: READOUT, volumes: 1 }, { direction: "j-", readout: READOUT, volumes: 1 }]),
    onLog: (line) => lines.push(line),
  });
  assert.ok(lines.length > 20 && lines[0].startsWith("SSD = "), "the --verbose trace reaches onLog");
  assert.equal(out.movpar.trim().split("\n").length, 2);
  const view = new DataView(out.field.buffer, out.field.byteOffset);
  assert.equal(view.getInt16(68, true), 2018, "fout carries topup's field intent code");
  const estimate = new Float32Array(out.field.slice(352).buffer);
  // Inside the object, where the field is identifiable.
  let n = 0, sa = 0, sb = 0, saa = 0, sbb = 0, sab = 0, err = 0;
  for (let z = 0; z < NZ; z++) for (let y = 0; y < NY; y++) for (let x = 0; x < NX; x++) {
    if (phantom(x, y, z) < 200) continue;
    const a = field(x, y, z), b = estimate[(z * NY + y) * NX + x];
    n++; sa += a; sb += b; saa += a * a; sbb += b * b; sab += a * b; err += Math.abs(a - b);
  }
  const r = (sab - sa * sb / n) / Math.sqrt((saa - sa * sa / n) * (sbb - sb * sb / n));
  assert.ok(r > 0.9, `field correlation ${r.toFixed(3)}`);
  assert.ok(err / n < 5, `mean absolute error ${(err / n).toFixed(2)} Hz`);
});
