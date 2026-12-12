import test from "node:test";
import assert from "node:assert/strict";
import { buildMeshObject, generateCrownPrepPhantom, parsePly } from "@neurodesk/dental-core";
import { buildPrepCheckerCsv, computeCrownPrepAnalysis, computePathAxis } from "../src/core/prepChecker.js";

test("Path axis X and Y rotations rotate about the X and Y axes respectively (not swapped)", () => {
  const rotX10 = computePathAxis(10, 0);
  const s10 = Math.sin((10 * Math.PI) / 180);
  const c10 = Math.cos((10 * Math.PI) / 180);
  assert.ok(Math.abs(rotX10[0]) < 1e-9, `X rotation must keep x=0, got ${rotX10[0]}`);
  assert.ok(Math.abs(rotX10[1] - -s10) < 1e-9);
  assert.ok(Math.abs(rotX10[2] - c10) < 1e-9);

  const rotY10 = computePathAxis(0, 10);
  assert.ok(Math.abs(rotY10[0] - s10) < 1e-9);
  assert.ok(Math.abs(rotY10[1]) < 1e-9, `Y rotation must keep y=0, got ${rotY10[1]}`);
  assert.ok(Math.abs(rotY10[2] - c10) < 1e-9);
});

test("Downward-facing severe overhang (-90 deg) is detected as undercut (not excluded)", () => {
  // Single downward-facing 0.5 mm² triangle: normal = [0, 0, -1], draft = -90 deg
  const overhang = buildMeshObject(
    new Float32Array([0, 0, 2, 0, 1, 2, 1, 0, 2]),
    new Uint32Array([0, 1, 2]),
    { format: "overhang" },
  );
  const res = computeCrownPrepAnalysis({ prepMesh: overhang });
  assert.equal(res.metrics.hasUndercut, true);
  assert.ok(Math.abs(res.metrics.undercutAreaMm2 - 0.5) < 1e-5, `expected 0.50 mm² undercut, got ${res.metrics.undercutAreaMm2}`);
  assert.ok(Math.abs(res.metrics.worstUndercutDeg - -90) < 1e-3);
});

test("Prep Checker recovers opposing-wall TOC invariant to insertion-axis tilt, undercuts, and 1.50 mm clearance", () => {
  const phantom = generateCrownPrepPhantom();
  const res = computeCrownPrepAnalysis({
    prepMesh: phantom.prepMesh,
    opposingMesh: phantom.opposingMesh,
    settings: { pathTiltXDeg: 0, pathTiltYDeg: 0, minClearanceMm: 1.5 },
  });

  assert.ok(
    res.metrics.totalOcclusalConvergenceDeg >= 12.0 && res.metrics.totalOcclusalConvergenceDeg <= 17.5,
    `expected TOC in 12..17.5 deg, got ${res.metrics.totalOcclusalConvergenceDeg}`,
  );
  assert.equal(res.metrics.tocInIdealRange, true);
  assert.equal(res.metrics.hasUndercut, true);
  assert.ok(res.metrics.undercutAreaMm2 > 2.0, `expected measurable undercut area, got ${res.metrics.undercutAreaMm2}`);
  assert.ok(res.metrics.worstUndercutDeg < -5.0, `expected negative draft < -5 deg, got ${res.metrics.worstUndercutDeg}`);
  assert.equal(res.clearance.evaluated, true);
  assert.ok(
    Math.abs(res.clearance.minClearanceMm - 1.5) < 0.12,
    `expected ~1.50 mm occlusal clearance, got ${res.clearance.minClearanceMm}`,
  );

  // Tilting path of insertion by 10 deg should keep opposing-wall TOC stable (not inflate by +5 deg)
  const tilted = computeCrownPrepAnalysis({
    prepMesh: phantom.prepMesh,
    settings: { pathTiltXDeg: 0, pathTiltYDeg: 10 },
  });
  assert.ok(
    Math.abs(tilted.metrics.totalOcclusalConvergenceDeg - res.metrics.totalOcclusalConvergenceDeg) < 1.5,
    `TOC should remain stable under 10 deg axis tilt: ${res.metrics.totalOcclusalConvergenceDeg} vs ${tilted.metrics.totalOcclusalConvergenceDeg}`,
  );

  const ply = parsePly(res.taperPlyBytes);
  assert.equal(ply.vertexCount, phantom.prepMesh.vertexCount);
  const csv = buildPrepCheckerCsv(res);
  assert.match(csv, /buccolingual_toc_deg/);
  assert.match(csv, /mesiodistal_toc_deg/);
  assert.match(csv, /total_occlusal_convergence_deg/);
  assert.match(csv, /undercut_area_mm2/);
  assert.match(csv, /min_occlusal_clearance_mm/);
});
