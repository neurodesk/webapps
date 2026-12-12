import test from "node:test";
import assert from "node:assert/strict";
import { generateWearPairPhantom, parsePly, parseStl } from "@neurodesk/dental-core";
import { buildIosSuperimposeCsv, computeIosSuperimposition } from "../src/core/iosSuperimpose.js";

test("Trimmed 3D ICP recovers rigid pose with det=+1 and quantifies 0.80 mm occlusal wear pit", () => {
  const pair = generateWearPairPhantom();
  const res = computeIosSuperimposition({
    t1Mesh: pair.t1Mesh,
    t2Mesh: pair.t2Mesh,
    settings: { trimFraction: 0.75, wearThresholdMm: 0.15 },
  });
  assert.ok(Math.abs(res.registration.det - 1) < 1e-5);
  assert.ok(res.registration.trimmedRmsMm < 0.08, `trimmed RMS too high: ${res.registration.trimmedRmsMm}`);
  assert.ok(res.wear.maxLossMm > 0.55 && res.wear.maxLossMm < 1.05, `unexpected maxLoss: ${res.wear.maxLossMm}`);
  assert.ok(res.wear.volumeLossMm3 > 0.5, `expected measurable wear volume loss, got ${res.wear.volumeLossMm3}`);

  const stl = parseStl(res.alignedStlBytes);
  assert.equal(stl.triangleCount, pair.t2Mesh.triangleCount);
  const ply = parsePly(res.deviationPlyBytes);
  assert.equal(ply.vertexCount, pair.t2Mesh.vertexCount);
  const csv = buildIosSuperimposeCsv(res);
  assert.match(csv, /volume_loss_mm3/);
});
