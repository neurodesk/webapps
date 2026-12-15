import assert from "node:assert/strict";
import test from "node:test";
import { computeJaccard, parseBed } from "@neurodesk/genomics-core/intervals";
import { generateSyntheticIntervals } from "@neurodesk/genomics-core/fixtures-wave2";

test("Interval Tools core computes exact Jaccard = 350/1450 on synthetic tracks", () => {
  const fx = generateSyntheticIntervals();
  const a = parseBed(fx.trackA.text).intervals;
  const b = parseBed(fx.trackB.text).intervals;
  const jac = computeJaccard(a, b);
  assert.equal(jac.intersectionBp, fx.truth.intersectionBp);
  assert.equal(jac.unionBp, fx.truth.unionBp);
  assert.ok(Math.abs(jac.jaccard - fx.truth.jaccard) < 1e-12);
});
