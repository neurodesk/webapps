import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { computeRegionDensitometry } from "../src/index.js";

const fixture = JSON.parse(
  readFileSync(new URL("./fixtures/lung-ct-oracle-reference.json", import.meta.url), "utf8")
);

const CIP_FIELDS = [
  ["LAA950", "laa950Pct", 100],
  ["LAA925", "laa925Pct", 100],
  ["LAA910", "laa910Pct", 100],
  ["LAA905", "laa905Pct", 100],
  ["LAA900", "laa900Pct", 100],
  ["LAA875", "laa875Pct", 100],
  ["LAA856", "laa856Pct", 100],
  ["HAA700", "haa700Pct", 100],
  ["HAA600", "haa600Pct", 100],
  ["HAA500", "haa500Pct", 100],
  ["HAA250", "haa250Pct", 100],
  ["Perc10", "perc10Hu", 1],
  ["Perc15", "perc15Hu", 1],
  ["HUMean", "meanHu", 1],
  ["HUStd", "sdHu", 1],
  ["HUSkewness", "skewness", 1],
  ["HUKurtosis", "kurtosis", 1],
  ["HUMedian", "medianHu", 1],
  ["HUMin", "minHu", 1],
  ["HUMax", "maxHu", 1],
  ["Volume", "volumeL", 1],
  ["Mass", "massG", 1],
];

describe("Chest Imaging Platform densitometry (offline)", () => {
  it("matches CIP ParenchymaPhenotypes across all 22 fields on every stress case", () => {
    const thresholds = { hyperHu: -900, normUpperHu: -500, nonAeratedHu: -100 };
    const cases = Object.entries(fixture.gate4StressCases);
    assert.ok(cases.length > 0, "No CIP stress cases to compare");
    for (const [name, c] of cases) {
      const arr = Float64Array.from(c.hu);
      const idx = Array.from({ length: arr.length }, (_, i) => i);
      const voxVol = c.spacing[0] * c.spacing[1] * c.spacing[2];
      const res = computeRegionDensitometry(arr, idx, voxVol, thresholds);

      for (const [cipKey, jsKey, scale] of CIP_FIELDS) {
        const expected = c.cipOracle[cipKey];
        if (expected === null) {
          assert.ok(Number.isNaN(res[jsKey]), `${name}.${cipKey}: expected NaN, got ${res[jsKey]}`);
          continue;
        }
        const diff = Math.abs(res[jsKey] - expected * scale);
        assert.ok(
          diff <= 1e-8 || diff / Math.max(1, Math.abs(expected * scale)) <= 1e-9,
          `${name}.${cipKey}: js=${res[jsKey]} vs cip=${expected * scale} (diff=${diff})`
        );
      }
    }
  });

  it("partitions the finite ROI at the supplied HU cutoffs and conserves physical volume", () => {
    const hu = Float64Array.of(-1000, -850, -700, -400, -50, NaN, 500);
    const result = computeRegionDensitometry(hu, [0, 1, 2, 3, 4, 5], 2.5, {
      hyperHu: -850, normUpperHu: -400, nonAeratedHu: -50,
    });
    assert.equal(result.nonFiniteVoxels, 1);
    assert.deepEqual(
      [result.hyperinflatedPct, result.normallyAeratedPct, result.poorlyAeratedPct, result.nonAeratedPct],
      [20, 40, 20, 20],
    );
    const total = result.hyperinflatedMl + result.normallyAeratedMl + result.poorlyAeratedMl + result.nonAeratedMl;
    assert.ok(Math.abs(total - 0.0125) < 1e-12);
    assert.ok(Math.abs(result.airVolumeMl + result.tissueVolumeMl - total) < 1e-12);
  });
});
