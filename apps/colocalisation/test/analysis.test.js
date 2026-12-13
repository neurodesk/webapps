import { test } from "node:test";
import assert from "node:assert/strict";
import { analyze } from "../src/analyze.js";
import { writeTiffStack } from "@neurodesk/webapp-components/file-io/tiff";

test("Colocalisation · Measure overlap", async () => {
  const file = (data) => [
    new File([writeTiffStack({ width: 2, height: 2, data: Uint8Array.from(data) })], "channel.tif"),
  ];
  const result = await analyze(
    { first: file([0, 1, 3, 0]), second: file([0, 0, 2, 2]) },
    { thresholdA: 0, thresholdB: 0 }
  );
  assert.deepEqual(result.tables.metrics.rows[0].slice(1), [0.75, 0.5, 1, 4]);
  assert.deepEqual([...result.images.overlap.preview.data], [0, 0, 1, 0]);
});
