import test from "node:test";
import assert from "node:assert/strict";
import {
  buildEulerRotation3,
  buildMeshObject,
  generateWearPairPhantom,
  parsePly,
  parseStl,
  transformMeshRigid,
} from "@neurodesk/dental-core";
import { buildIosSuperimposeCsv, computeIosSuperimposition } from "../src/core/iosSuperimpose.js";

function buildFlatPatch(nx, ny, width, depth, zFn) {
  const verts = [];
  const tris = [];
  for (let iy = 0; iy <= ny; iy++) {
    const y = (iy / ny - 0.5) * depth;
    for (let ix = 0; ix <= nx; ix++) {
      const x = (ix / nx - 0.5) * width;
      verts.push(x, y, zFn(x, y));
    }
  }
  const stride = nx + 1;
  for (let iy = 0; iy < ny; iy++) {
    for (let ix = 0; ix < nx; ix++) {
      const a = iy * stride + ix;
      const b = a + 1;
      const c = a + stride + 1;
      const d = a + stride;
      tris.push(a, b, c, a, c, d);
    }
  }
  return buildMeshObject(new Float32Array(verts), new Uint32Array(tris), { format: "patch" });
}

test("Default trimmed 3D ICP converges on wear phantom, recovers exact pose & 0.80 mm wear pit", () => {
  const pair = generateWearPairPhantom();
  const res = computeIosSuperimposition({
    t1Mesh: pair.t1Mesh,
    t2Mesh: pair.t2Mesh,
  });
  assert.equal(res.registration.converged, true);
  assert.equal(res.registration.reliable, true);
  assert.ok(Math.abs(res.registration.det - 1) < 1e-5);
  assert.ok(res.registration.trimmedRmsMm < 0.01, `trimmed RMS too high: ${res.registration.trimmedRmsMm}`);
  assert.ok(res.wear.maxLossMm > 0.72 && res.wear.maxLossMm < 0.88, `unexpected maxLoss: ${res.wear.maxLossMm}`);
  assert.equal(res.wear.volumeGainMm3, 0, `expected zero false gain on wear-only phantom, got ${res.wear.volumeGainMm3}`);
  assert.ok(res.wear.volumeLossMm3 > 12 && res.wear.volumeLossMm3 < 26, `unexpected wear volume: ${res.wear.volumeLossMm3}`);

  const stl = parseStl(res.alignedStlBytes);
  assert.equal(stl.triangleCount, pair.t2Mesh.triangleCount);
  const ply = parsePly(res.deviationPlyBytes);
  assert.equal(ply.vertexCount, pair.t2Mesh.vertexCount);
  const csv = buildIosSuperimposeCsv(res);
  assert.match(csv, /volume_loss_mm3/);
});

test("Rigid-only moved scan reports zero false wear and zero warnings at default settings", () => {
  const pair = generateWearPairPhantom();
  const R = buildEulerRotation3(6, -4, 3);
  const movedOnly = transformMeshRigid(pair.t1Mesh, R, [3.5, -2.0, 1.5]);
  const res = computeIosSuperimposition({
    t1Mesh: pair.t1Mesh,
    t2Mesh: movedOnly,
  });
  assert.equal(res.registration.converged, true);
  assert.ok(res.registration.trimmedRmsMm < 0.005);
  assert.equal(res.wear.volumeLossMm3, 0);
  assert.equal(res.wear.volumeGainMm3, 0);
  assert.equal(res.wear.wornAreaMm2, 0);
  assert.equal(res.warnings.length, 0);
});

test("Baseline-projected wear volume matches exact analytic square-pyramid depression volume", () => {
  // Flat baseline z = 0 on [-6, 6] x [-6, 6], with a steep 2 mm x 2 mm x 1.5 mm pyramid pit at (0, -2)
  // Exact pyramid volume = (2 * 2 * 1.5) / 3 = 2.000 mm^3 (slopes are steep ~56 deg so unprojected area would overestimate by ~80%!)
  const t1 = buildFlatPatch(24, 24, 12, 12, () => 0);
  const t2 = buildFlatPatch(24, 24, 12, 12, (x, y) => {
    const dx = Math.abs(x);
    const dy = Math.abs(y + 2);
    const m = Math.max(dx, dy);
    return m < 1.0 ? -1.5 * (1.0 - m) : 0;
  });

  // Compute exact analytical volume of the discretized piecewise-planar surface beneath z = 0:
  // sum over all triangles of A_xy * (-(z0 + z1 + z2) / 3)
  let exactVol = 0;
  for (let t = 0; t < t2.triangleCount; t++) {
    const i0 = t2.indices[t * 3] * 3;
    const i1 = t2.indices[t * 3 + 1] * 3;
    const i2 = t2.indices[t * 3 + 2] * 3;
    const axy = 0.5 * Math.abs(
      (t2.vertices[i1] - t2.vertices[i0]) * (t2.vertices[i2 + 1] - t2.vertices[i0 + 1]) -
      (t2.vertices[i1 + 1] - t2.vertices[i0 + 1]) * (t2.vertices[i2] - t2.vertices[i0]),
    );
    exactVol += axy * (-(t2.vertices[i0 + 2] + t2.vertices[i1 + 2] + t2.vertices[i2 + 2]) / 3);
  }

  const res = computeIosSuperimposition({
    t1Mesh: t1,
    t2Mesh: t2,
    settings: { referenceRegion: "anterior-half", trimFraction: 0.9, wearThresholdMm: 0.0 },
  });
  assert.equal(res.registration.converged, true);
  assert.ok(
    Math.abs(res.wear.volumeLossMm3 - exactVol) < 0.005,
    `expected exact baseline-projected volume ${exactVol.toFixed(4)} mm³, got ${res.wear.volumeLossMm3}`,
  );
  assert.ok(Math.abs(res.wear.maxLossMm - 1.5) < 0.02);
});

test("Unconverged ICP unconditionally withholds quantitative wear metrics with warning", () => {
  const pair = generateWearPairPhantom();
  // Distinct non-rigidly scaled mesh with 1 iteration cannot converge within wear tolerance
  const stretchedVerts = Float32Array.from(pair.t1Mesh.vertices, (v, i) => (i % 3 === 0 ? v * 1.15 : v));
  const stretchedMesh = buildMeshObject(stretchedVerts, new Uint32Array(pair.t1Mesh.indices), { format: "stretched" });
  const res = computeIosSuperimposition({
    t1Mesh: pair.t1Mesh,
    t2Mesh: stretchedMesh,
    settings: { maxIterations: 1 },
  });
  assert.equal(res.registration.reliable, false);
  assert.equal(res.wear.quantificationValid, false);
  assert.equal(res.wear.volumeLossMm3, null);
  assert.equal(res.wear.maxLossMm, null);
  assert.ok(res.warnings.length > 0);
});

test("Unit mismatches (mm vs inches or metres) are refused, and moderate scale/coverage mismatch withholds wear", () => {
  const pair = generateWearPairPhantom();
  const scaleMesh = (mesh, factor) =>
    buildMeshObject(
      Float32Array.from(mesh.vertices, (v) => v * factor),
      new Uint32Array(mesh.indices),
      { format: "scaled" },
    );

  // mm vs inches (25.4x) and mm vs metres (1000x) must refuse with clear unit/scale error
  assert.throws(
    () => computeIosSuperimposition({ t1Mesh: pair.t1Mesh, t2Mesh: scaleMesh(pair.t1Mesh, 1 / 25.4) }),
    /unit or scale mismatch.*millimetres/i,
  );
  assert.throws(
    () => computeIosSuperimposition({ t1Mesh: pair.t1Mesh, t2Mesh: scaleMesh(pair.t1Mesh, 1 / 1000) }),
    /unit or scale mismatch.*millimetres/i,
  );

  // Moderate 1.5x scale mismatch (> 30%, <= 2x) must mark unreliable and withhold wear with warning
  const smaller = scaleMesh(pair.t1Mesh, 0.65);
  const modRes = computeIosSuperimposition({ t1Mesh: pair.t1Mesh, t2Mesh: smaller });
  assert.equal(modRes.registration.reliable, false);
  assert.equal(modRes.wear.quantificationValid, false);
  assert.equal(modRes.wear.maxLossMm, null);
  assert.equal(modRes.wear.volumeLossMm3, null);
  assert.ok(modRes.warnings.some((w) => /extents differ|covers only/i.test(w)));

  // Both scans in inches (< 5 mm extent) flag suspicious physical unit range
  const bothInches = computeIosSuperimposition({
    t1Mesh: scaleMesh(pair.t1Mesh, 1 / 25.4),
    t2Mesh: scaleMesh(pair.t1Mesh, 1 / 25.4),
  });
  assert.ok(bothInches.warnings.some((w) => /5–200 mm/i.test(w)));
});
