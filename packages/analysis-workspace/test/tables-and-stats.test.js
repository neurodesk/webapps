import { test } from "node:test";
import assert from "node:assert/strict";
import {
  table,
  csv,
  parseTable,
  records,
  orderVisits,
  orderVisitFiles,
} from "../src/tables.js";
import { moments } from "../src/statistics.js";

test("moments preserves population sd and exposes sampleSd (n-1)", () => {
  const two = moments([2, 4]);
  assert.equal(two.sd, 1);
  assert.equal(two.sampleSd, Math.SQRT2);
  assert.equal(moments([5]).sampleSd, null);
});

test("CSV export keeps signed numbers unquoted while protecting formulas", () => {
  const report = table(
    "signed",
    ["visit", "sgr", "formula"],
    [
      ["-0.0027", "-2.735", "=SUM(A1:A2)"],
      ["0.5562", "+2.272", "-1+1"],
      ["1.0", "+1.5e-2", "+cmd|' /C calc'!A0"],
    ]
  );
  const text = csv(report);
  assert.equal(
    text,
    "visit,sgr,formula\n-0.0027,-2.735,'=SUM(A1:A2)\n0.5562,+2.272,'-1+1\n1.0,+1.5e-2,'+cmd|' /C calc'!A0\n"
  );
});

test("parseTable and records support semicolon, European decimal-comma, and R write.csv tables", async () => {
  const semi = "Subject;age;height\n1;-1.0;140.5\n1;0.5;150.2\n";
  assert.deepEqual(parseTable(semi), [
    { Subject: "1", age: "-1.0", height: "140.5" },
    { Subject: "1", age: "0.5", height: "150.2" },
  ]);

  const dec = "Subject;age;height;note\n1;-1,0;140,5;ok,fine\n1;0,5;150,2;1,2\n";
  assert.deepEqual(parseTable(dec), [
    { Subject: "1", age: "-1.0", height: "140.5", note: "ok,fine" },
    { Subject: "1", age: "0.5", height: "150.2", note: "1,2" },
  ]);

  const rCsv = '"","Subject","age","height"\n"1","1",-1,140.5\n"2","1",0.5,150.2\n';
  assert.deepEqual(parseTable(rCsv), [
    { row: "1", Subject: "1", age: "-1", height: "140.5" },
    { row: "2", Subject: "1", age: "0.5", height: "150.2" },
  ]);

  const badFile = new File(["a;b\n1;2\n"], "semi.csv");
  await assert.rejects(records(badFile, ["Subject"]), /semicolon delimiter/);
});

test("orderVisits and orderVisitFiles handle numeric, date, phase, and CSV-order visits", () => {
  assert.deepEqual(orderVisits(["-0.0027", "-0.463", "-1.0", "0.5"]).visits, [
    "-1.0",
    "-0.463",
    "-0.0027",
    "0.5",
  ]);
  assert.deepEqual(orderVisits(["3.866", "3.3924"]).visits, ["3.3924", "3.866"]);
  assert.deepEqual(orderVisits(["Baseline", "6 weeks", "12 weeks"]).visits, [
    "Baseline",
    "6 weeks",
    "12 weeks",
  ]);
  assert.deepEqual(orderVisits(["Pre", "Post", "Late follow-up"]).visits, [
    "Pre",
    "Post",
    "Late follow-up",
  ]);
  assert.deepEqual(orderVisits(["04/02/2024", "28/01/2024", "11/02/2024"]).visits, [
    "28/01/2024",
    "04/02/2024",
    "11/02/2024",
  ]);
  const ambiguous = orderVisits(["04/02/2024", "02/05/2024"]);
  assert.deepEqual(ambiguous.visits, ["04/02/2024", "02/05/2024"]);
  assert.match(ambiguous.warning, /Ambiguous date/);

  const names = (list) => orderVisitFiles(list.map((name) => ({ name }))).files.map((f) => f.name);
  assert.deepEqual(names(["after_ceph.csv", "before_ceph.csv"]), ["before_ceph.csv", "after_ceph.csv"]);
  assert.deepEqual(names(["post_ceph.csv", "pre_ceph.csv"]), ["pre_ceph.csv", "post_ceph.csv"]);
  assert.deepEqual(names(["05-06-2023_ceph.csv", "10-01-2022_ceph.csv"]), [
    "10-01-2022_ceph.csv",
    "05-06-2023_ceph.csv",
  ]);
  assert.deepEqual(names(["T2_ceph.csv", "T1_ceph.csv"]), ["T1_ceph.csv", "T2_ceph.csv"]);
});
