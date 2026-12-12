import test from "node:test";
import assert from "node:assert/strict";
import { generateCrownPrepPhantom, parsePly } from "@neurodesk/dental-core";
import { buildPrepCheckerCsv, computeCrownPrepAnalysis } from "../src/core/prepChecker.js";

test("Prep Checker recovers ~16 deg TOC, detects distolingual undercut, and measures 1.50 mm occlusal clearance", () => {
  const phantom = generateCrownPrepPhantom();
  const res = computeCrownPrepAnalysis({
    prepMesh: phantom.prepMesh,
    opposingMesh: phantom.opposingMesh,
    settings: { pathTiltXDeg: 0, pathTiltYDeg: 0, minClearanceMm: 1.5 },
  });

  assert.ok(
    Math.abs(res.metrics.totalOcclusalConvergenceDeg - 16.0) < 1.2,
    `expected TOC ~16 deg, got ${res.metrics.totalOcclusalConvergenceDeg}`,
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

  const ply = parsePly(res.taperPlyBytes);
  assert.equal(ply.vertexCount, phantom.prepMesh.vertexCount);
  const csv = buildPrepCheckerCsv(res);
  assert.match(csv, /total_occlusal_convergence_deg/);
  assert.match(csv, /undercut_area_mm2/);
  assert.match(csv, /min_occlusal_clearance_mm/);
});
