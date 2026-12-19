import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  FIT_STATUS,
  computeLaminarZones,
  createFitterWorkspace,
  fitVoxelCurve,
} from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const fixture = JSON.parse(
  fs.readFileSync(path.join(__dirname, "fixtures", "cartilage-oracle-reference.json"), "utf8")
);

test("offline oracle fixture matches SciPy TRF, DOSMA v0.1.2, and qMRLab v3.0.0 on CC BY 4.0 Pala femoral 500 Hz voxels", () => {
  const tsls = Float64Array.from(fixture.tsls_ms);
  const ws2 = createFitterWorkspace(tsls, { model: "mono_nls", minTimeMs: 1, maxTimeMs: 250, r2Threshold: 0.7 });
  const ws3 = createFitterWorkspace(tsls, { model: "mono_offset_nls", minTimeMs: 1, maxTimeMs: 250, r2Threshold: 0.7 });
  const wsLin = createFitterWorkspace(tsls, { model: "mono_loglinear", minTimeMs: 1, maxTimeMs: 250, r2Threshold: 0 });

  for (const vox of fixture.pala_femoral_500hz.voxels) {
    const sig = Float64Array.from(vox.signal);
    const r2 = fitVoxelCurve(sig, ws2);
    assert.equal(r2.status, FIT_STATUS.VALID);
    assert.ok(Math.abs(r2.timeMs - vox.scipy_2p.timeMs) <= 1e-4, `2p T diff: ${r2.timeMs} vs ${vox.scipy_2p.timeMs}`);
    assert.ok(r2.sse <= vox.scipy_2p.sse * (1 + 1e-9) + 1e-12);
    assert.ok(Math.abs(r2.timeMs - vox.dosma_2p_ms) <= 0.15, `DOSMA diff: ${r2.timeMs} vs ${vox.dosma_2p_ms}`);

    const r3 = fitVoxelCurve(sig, ws3);
    if (r3.status === FIT_STATUS.VALID && vox.scipy_3p.timeMs > 1.01 && vox.scipy_3p.timeMs < 249.9) {
      assert.ok(Math.abs(r3.timeMs - vox.scipy_3p.timeMs) <= 1e-3, `3p T diff: ${r3.timeMs} vs ${vox.scipy_3p.timeMs}`);
      assert.ok(r3.sse <= vox.scipy_3p.sse * (1 + 1e-8) + 1e-12);
    }
  }

  for (const row of fixture.pala_femoral_500hz.qmrlab_subset) {
    const sig = Float64Array.from(row.signal);
    const rExp = fitVoxelCurve(sig, ws2);
    assert.equal(rExp.status, FIT_STATUS.VALID);
    assert.ok(Math.abs(rExp.timeMs - row.exp.timeMs) <= 0.05, `qMRLab Exp diff: ${rExp.timeMs} vs ${row.exp.timeMs}`);

    const rLin = fitVoxelCurve(sig, wsLin);
    assert.equal(rLin.status, FIT_STATUS.VALID);
    assert.ok(Math.abs(rLin.timeMs - row.lin.timeMs) <= 1e-10, `qMRLab Lin diff: ${rLin.timeMs} vs ${row.lin.timeMs}`);
  }
});

test("offline oracle fixture matches SciPy TRF and DOSMA v0.1.2 on CC BY 4.0 Pala tibial 200 Hz voxels", () => {
  const tsls = Float64Array.from(fixture.tsls_ms);
  const ws2 = createFitterWorkspace(tsls, { model: "mono_nls", minTimeMs: 1, maxTimeMs: 250, r2Threshold: 0.7 });
  const ws3 = createFitterWorkspace(tsls, { model: "mono_offset_nls", minTimeMs: 1, maxTimeMs: 250, r2Threshold: 0.7 });

  for (const vox of fixture.pala_tibial_200hz.voxels) {
    const sig = Float64Array.from(vox.signal);
    const r2 = fitVoxelCurve(sig, ws2);
    assert.equal(r2.status, FIT_STATUS.VALID);
    assert.ok(Math.abs(r2.timeMs - vox.scipy_2p.timeMs) <= 1e-4);
    assert.ok(Math.abs(r2.timeMs - vox.dosma_2p_ms) <= 0.15);

    const r3 = fitVoxelCurve(sig, ws3);
    if (r3.status === FIT_STATUS.VALID && vox.scipy_3p.timeMs > 1.01 && vox.scipy_3p.timeMs < 249.9) {
      assert.ok(Math.abs(r3.timeMs - vox.scipy_3p.timeMs) <= 1e-3);
    }
  }
});

test("offline oracle fixture matches SciPy multi-basin fits and true 3D through-plane EDT", () => {
  const tsls = Float64Array.from(fixture.tsls_ms);
  const { astra_mono2, astra_mono3, edt3d_through_plane } = fixture.synthetic;

  const ws2 = createFitterWorkspace(tsls, { model: "mono_nls", minTimeMs: 1, maxTimeMs: 250, r2Threshold: 0 });
  const r2 = fitVoxelCurve(Float64Array.from(astra_mono2.signal), ws2);
  assert.ok(Math.abs(r2.timeMs - astra_mono2.timeMs) <= 1e-4);
  assert.ok(r2.sse <= astra_mono2.sse * (1 + 1e-9));

  const ws3 = createFitterWorkspace(tsls, { model: "mono_offset_nls", minTimeMs: 1, maxTimeMs: 250, r2Threshold: 0 });
  const r3 = fitVoxelCurve(Float64Array.from(astra_mono3.signal), ws3);
  assert.ok(Math.abs(r3.timeMs - astra_mono3.timeMs) <= 1e-4);
  assert.ok(r3.sse <= astra_mono3.sse * (1 + 1e-9));

  const lam = computeLaminarZones({
    cartMask: Uint8Array.from(edt3d_through_plane.cart),
    boneMask: Uint8Array.from(edt3d_through_plane.bone),
    dims: edt3d_through_plane.dims,
    spacingMm: edt3d_through_plane.spacingMm,
  });
  assert.equal(lam.applied, true);
  assert.deepEqual(Array.from(lam.zoneMap), edt3d_through_plane.zones);
});
