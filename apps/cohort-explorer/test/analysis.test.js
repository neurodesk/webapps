import { test } from "node:test";
import assert from "node:assert/strict";
import { csv } from "@neurodesk/analysis-workspace/tables";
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
  assert.equal(result.tables.metrics.rows[0][4], Math.SQRT2);
  await assert.rejects(analyze({ tables }, { ...options, visit: "time" }), /Missing column time/);
});

test("Negative decimal numeric visits and free-text visit labels keep true baseline order", async () => {
  const numericCsv = [
    "Subject,age,height",
    "1,-1.0,140.5",
    "1,-0.463,144.8",
    "1,-0.0027,147.7",
    "1,0.9945,155.8",
  ].join("\n");
  const numResult = await analyze(
    { tables: [new File([numericCsv], "oxboys.csv")] },
    { metric: "height", subject: "Subject", visit: "age", threshold: 1.5 }
  );
  assert.deepEqual(
    numResult.tables.metrics.rows.map((r) => r[0]),
    ["-1.0", "-0.463", "-0.0027", "0.9945"]
  );
  const lastVisit = numResult.tables.visits.rows.at(-1);
  assert.equal(lastVisit[4], 140.5);
  assert.ok(Math.abs(lastVisit[5] - 15.3) < 1e-9);
  assert.doesNotMatch(csv(numResult.tables.visits), /'-/);

  const prePostCsv = "Subject,visit,distance\nM01,pre,20\nM01,post,25\n";
  const ppResult = await analyze(
    { tables: [new File([prePostCsv], "prepost.csv")] },
    { metric: "distance", subject: "Subject", visit: "visit", threshold: 1.5 }
  );
  assert.deepEqual(
    ppResult.tables.metrics.rows.map((r) => r[0]),
    ["pre", "post"]
  );
  assert.equal(ppResult.tables.visits.rows[1][5], 5);

  const monthsCsv = "Subject,visit,distance\nM01,baseline,20\nM01,6 months,23\nM01,12 months,26\n";
  const mResult = await analyze(
    { tables: [new File([monthsCsv], "months.csv")] },
    { metric: "distance", subject: "Subject", visit: "visit", threshold: 1.5 }
  );
  assert.deepEqual(
    mResult.tables.metrics.rows.map((r) => r[0]),
    ["baseline", "6 months", "12 months"]
  );
  assert.equal(mResult.tables.visits.rows[2][5], 6);
});

test("Missing values are skipped and counted, while non-numeric values report the offending row", async () => {
  const withMissing = [
    "Subject,age,distance",
    "M01,8,26",
    "M01,10,NA",
    "M02,8,22",
    "M02,10,24",
    "M03,8,",
    "M03,10,28",
  ].join("\n");
  const result = await analyze(
    { tables: [new File([withMissing], "missing.csv")] },
    { metric: "distance", subject: "Subject", visit: "age", threshold: 1.5 }
  );
  assert.equal(result.tables.metrics.rows[0][2], 2);
  assert.equal(result.tables.metrics.rows[0][9], 1);
  assert.equal(result.tables.metrics.rows[1][2], 2);
  assert.equal(result.tables.metrics.rows[1][9], 1);
  assert.match(result.note, /Skipped 2 missing distance values/);

  const withInvalid = "Subject,age,distance\nM01,8,26\nM02,10,badval\n";
  await assert.rejects(
    analyze(
      { tables: [new File([withInvalid], "invalid.csv")] },
      { metric: "distance", subject: "Subject", visit: "age", threshold: 1.5 }
    ),
    /row 2.*M02/
  );
});

test("Blank metric skips row-number columns and reports sample SD (n-1)", async () => {
  const sleepCsv = [
    "rownames,Reaction,Days,Subject",
    "1,250,0,308",
    "2,270,0,309",
    "3,290,0,310",
  ].join("\n");
  const result = await analyze(
    { tables: [new File([sleepCsv], "sleepstudy.csv")] },
    { metric: "", subject: "Subject", visit: "Days", threshold: 1.5 }
  );
  assert.equal(result.details.metric, "Reaction");
  assert.match(result.note, /Auto-selected metric: Reaction/);
  assert.equal(result.tables.metrics.rows[0][1], "Reaction");
  assert.equal(result.tables.metrics.rows[0][4], 20);
});

test("First subject lacking baseline preserves true visit order, reports baseline_visit, and picks the most complete metric", async () => {
  const m6First = "subject,visit,volume\nA,M6,110\nA,M12,120\nB,M0,100\nB,M6,110\nB,M12,120\n";
  const mResult = await analyze(
    { tables: [new File([m6First], "m.csv")] },
    { metric: "", subject: "subject", visit: "visit", threshold: 1.5 }
  );
  assert.deepEqual(
    mResult.tables.metrics.rows.map((r) => r[0]),
    ["M0", "M6", "M12"]
  );
  assert.match(mResult.note, /1 subject starts at a later visit/);
  const rowA = mResult.tables.visits.rows.find((r) => r[0] === "A" && r[1] === "M12");
  const rowB = mResult.tables.visits.rows.find((r) => r[0] === "B" && r[1] === "M12");
  assert.equal(rowA[7], "M6");
  assert.equal(rowA[5], 10);
  assert.equal(rowB[7], "M0");
  assert.equal(rowB[5], 20);

  const sparseFirst = "subject,visit,relapse_day,volume\nA,1,,100\nA,2,12,110\nB,1,,100\nB,2,,120\n";
  const sparseRes = await analyze(
    { tables: [new File([sparseFirst], "s.csv")] },
    { metric: "", subject: "subject", visit: "visit", threshold: 1.5 }
  );
  assert.equal(sparseRes.details.metric, "volume");

  const xOnly = "subject,visit,X\nA,1,3.5\nA,2,4.5\nB,1,5.1\nB,2,6.2\n";
  const xRes = await analyze(
    { tables: [new File([xOnly], "x.csv")] },
    { metric: "", subject: "subject", visit: "visit", threshold: 1.5 }
  );
  assert.equal(xRes.details.metric, "X");

  // Multi-file tables validate metric in every file rather than silently counting missing rows.
  const fileA = new File(["subject,visit,height\nA,1,100\nA,2,110\n"], "a.csv");
  const fileB = new File(["subject,visit,height_cm\nB,1,120\nB,2,130\n"], "b.csv");
  await assert.rejects(
    analyze({ tables: [fileA, fileB] }, { metric: "height", subject: "subject", visit: "visit", threshold: 1.5 }),
    /Missing column height in b\.csv/
  );
  await assert.rejects(
    analyze({ tables: [fileA, fileB] }, { metric: "", subject: "subject", visit: "visit", threshold: 1.5 }),
    /Missing column height in b\.csv/
  );
  const fileAWithWeight = new File(["subject,visit,height,weight\nA,1,100,65\nA,2,110,66\n"], "a_weight.csv");
  const fileBWithWeight = new File(["subject,visit,height_cm,weight\nB,1,120,70\nB,2,130,72\n"], "b_weight.csv");
  const sharedRes = await analyze(
    { tables: [fileAWithWeight, fileBWithWeight] },
    { metric: "", subject: "subject", visit: "visit", threshold: 1.5 }
  );
  assert.equal(sharedRes.details.metric, "weight");
  assert.equal(sharedRes.details.skippedMissing, 0);
});
