import { test } from "node:test";
import assert from "node:assert/strict";
import { analyze } from "../src/analyze.js";

test("Orthodontic Progress · Compare measurements", async () => {
  const file = (n, v, unit = "deg") =>
    new File(["id,label,value,unit,status\nsna,SNA," + v + "," + unit + ",ok"], "visit-" + n + ".csv");
  const result = await analyze({ tables: [file(12, 80), file(1, 84)] });
  assert.equal(result.tables.metrics.rows[0][5], -4);
  await assert.rejects(analyze({ tables: [file(1, 84), file(2, 80, "mm")] }), /Units/);
});
