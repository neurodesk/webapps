import test from "node:test";
import assert from "node:assert/strict";
import { buildMeshObject, generateDentalArchPairPhantom, parsePly } from "@neurodesk/dental-core";
import { buildOcclusionCsv, computeOcclusionMap } from "../src/core/occlusionMap.js";

function filterMeshByX(mesh, keepFn) {
  const newIndices = [];
  for (let t = 0; t < mesh.triangleCount; t++) {
    const i0 = mesh.indices[t * 3];
    const i1 = mesh.indices[t * 3 + 1];
    const i2 = mesh.indices[t * 3 + 2];
    const cx = (mesh.vertices[i0 * 3] + mesh.vertices[i1 * 3] + mesh.vertices[i2 * 3]) / 3;
    if (keepFn(cx)) newIndices.push(i0, i1, i2);
  }
  return buildMeshObject(new Float32Array(mesh.vertices), new Uint32Array(newIndices), { format: "subset" });
}

test("Occlusion Map computes clean non-penetrating bilateral contacts, colored PLY, and CSV metrics", () => {
  const pair = generateDentalArchPairPhantom();
  const res = computeOcclusionMap({
    upperMesh: pair.upperMesh,
    lowerMesh: pair.lowerMesh,
    settings: { contactThresholdMm: 0.25, nearThresholdMm: 0.5 },
  });
  assert.ok(res.metrics.minClearanceMm > 0, `expected non-penetrating phantom, got ${res.metrics.minClearanceMm}`);
  assert.equal(res.metrics.penetrationAreaMm2, 0);
  assert.ok(res.metrics.contactAreaMm2 > 1.0);
  assert.ok(res.metrics.nearContactAreaMm2 >= res.metrics.contactAreaMm2);
  assert.ok(res.metrics.rightBalancePct > 40 && res.metrics.leftBalancePct > 40);
  assert.ok(Math.abs(res.metrics.rightBalancePct + res.metrics.leftBalancePct - 100) < 0.3);

  const ply = parsePly(res.coloredPlyBytes);
  assert.equal(ply.vertexCount, pair.lowerMesh.vertexCount);
  assert.ok(ply.vertexColors !== null);

  const csv = buildOcclusionCsv(res);
  assert.match(csv, /contact_area_mm2/);
  assert.match(csv, /matched_fraction_pct/);
  assert.match(csv, /bilateral_asymmetry_pct/);
});

test("Single-quadrant cut upper arch produces zero false contact or penetration on missing left side", () => {
  const pair = generateDentalArchPairPhantom();
  // Keep only Patient Right (+X > 2) of upper arch
  const rightOnlyUpper = filterMeshByX(pair.upperMesh, (cx) => cx > 2);
  const res = computeOcclusionMap({
    upperMesh: rightOnlyUpper,
    lowerMesh: pair.lowerMesh,
    settings: { contactThresholdMm: 0.25, nearThresholdMm: 0.5, xAxisConvention: "right-positive" },
  });
  assert.equal(res.metrics.penetrationAreaMm2, 0);
  assert.equal(res.metrics.leftContactAreaMm2, 0, "missing left upper quadrant must produce 0 left contact");
  assert.ok(res.metrics.rightContactAreaMm2 > 0.5, "present right upper quadrant must retain right contact");
  assert.equal(res.metrics.rightBalancePct, 100);
  assert.equal(res.metrics.leftBalancePct, 0);
});
