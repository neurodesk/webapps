import { test } from "node:test";
import assert from "node:assert/strict";
import { analyze } from "../src/analyze.js";

test("Cohort Explorer · Compare visits", async () => {
  const options = { metric: "", subject: "id", visit: "week", threshold: 1.5 };
  const tables = [new File(["id,week,m\nS1,12,11\nS1,2,3"], "visits.csv")];
  const result = await analyze({ tables }, options);
  assert.equal(result.tables.visits.rows[1][5], 8);
  await assert.rejects(analyze({ tables: [...tables, ...tables] }, options), /Duplicate/);
});

test("Cross-sectional measurements can be supplied in separate files without visit IDs", async () => {
  const tables = ["a,5", "b,7"].map((row) => new File(["subject,volume\n" + row], row[0] + ".csv"));
  const options = { metric: "volume", subject: "subject", visit: "", threshold: 1.5 };
  const result = await analyze({ tables }, options);
  assert.deepEqual(result.tables.metrics.rows[0].slice(0, 4), ["All", "volume", 2, 6]);
  await assert.rejects(analyze({ tables }, { ...options, visit: "time" }), /Missing column time/);
});
