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

test("before/after, pre/post, dd-mm-yyyy and manual order give the true change and name first/last files", async () => {
  const make = (name, anb, overjet) =>
    new File(
      [
        [
          "id,label,value,unit,status",
          "anb,ANB," + anb + ",deg,within-1sd",
          "overjet,Overjet," + overjet + ",mm,within-1sd",
        ].join("\n"),
      ],
      name
    );

  for (const [firstName, lastName] of [
    ["before_ceph_metrics.csv", "after_ceph_metrics.csv"],
    ["pre_ceph_metrics.csv", "post_ceph_metrics.csv"],
    ["10-01-2022_ceph_metrics.csv", "05-06-2023_ceph_metrics.csv"],
    ["T1_ceph_metrics.csv", "T2_ceph_metrics.csv"],
  ]) {
    const result = await analyze({ tables: [make(lastName, 3, 2.5), make(firstName, 7, 9)] });
    assert.equal(result.tables.metrics.rows[0][3], 7, firstName);
    assert.equal(result.tables.metrics.rows[0][4], 3, firstName);
    assert.equal(result.tables.metrics.rows[0][5], -4, firstName);
    assert.equal(result.tables.metrics.rows[1][5], -6.5, firstName);
    assert.match(result.tables.metrics.title, new RegExp(firstName));
    assert.match(result.tables.metrics.columnLabels[3], new RegExp(firstName));
    assert.match(result.tables.metrics.columnLabels[4], new RegExp(lastName));
  }

  const manual = await analyze(
    { tables: [make("after_ceph_metrics.csv", 3, 2.5), make("before_ceph_metrics.csv", 7, 9)] },
    {},
    { userOrderedRoles: ["tables"] }
  );
  assert.equal(manual.tables.metrics.rows[0][5], 4);
});
