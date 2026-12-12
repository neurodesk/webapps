import test from "node:test";
import assert from "node:assert/strict";
import { generateDentalArchPairPhantom, parsePly } from "@neurodesk/dental-core";
import { buildOcclusionCsv, computeOcclusionMap } from "../src/core/occlusionMap.js";

test("Occlusion Map computes bilateral contact area, valid colored PLY, and CSV metrics", () => {
  const pair = generateDentalArchPairPhantom();
  const res = computeOcclusionMap({
    upperMesh: pair.upperMesh,
    lowerMesh: pair.lowerMesh,
    settings: { contactThresholdMm: 0.35, nearThresholdMm: 0.7 },
  });
  assert.ok(res.metrics.contactAreaMm2 > 0);
  assert.ok(res.metrics.nearContactAreaMm2 >= res.metrics.contactAreaMm2);
  assert.ok(res.metrics.rightBalancePct > 25 && res.metrics.leftBalancePct > 25);
  assert.ok(Math.abs(res.metrics.rightBalancePct + res.metrics.leftBalancePct - 100) < 0.3);

  const ply = parsePly(res.coloredPlyBytes);
  assert.equal(ply.vertexCount, pair.lowerMesh.vertexCount);
  assert.ok(ply.vertexColors !== null);

  const csv = buildOcclusionCsv(res);
  assert.match(csv, /contact_area_mm2/);
  assert.match(csv, /bilateral_asymmetry_pct/);
});
