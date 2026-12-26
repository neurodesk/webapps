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

test("parseTable and records support semicolon, European decimal-comma, R write.csv, and unquoted tab headers", async () => {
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

  // Unquoted tab wins over commas inside a column header name.
  assert.deepEqual(parseTable("a\tb, c, d, e\n1\t2\n"), [{ a: "1", "b, c, d, e": "2" }]);
  assert.deepEqual(parseTable('"a\nx";b\n1;2\n'), [{ "a\nx": "1", b: "2" }]);

  const badFile = new File(["a;b\n1;2\n"], "semi.csv");
  await assert.rejects(records(badFile, ["Subject"]), /semicolon delimiter/);
});

test("orderVisits handles numeric, letter+digit, plural, baseline, phase, ISO datetime, and per-subject sequence cases", () => {
  const cases = [
    ["negative decimals", ["-0.0027", "-0.463", "-1.0", "0.5"], ["-1.0", "-0.463", "-0.0027", "0.5"]],
    ["decimal numbers", ["3.866", "3.3924"], ["3.3924", "3.866"]],
    ["M0/M6/M12", ["M6", "M12", "M0"], ["M0", "M6", "M12"]],
    ["V1/V2/V10", ["V2", "V10", "V1"], ["V1", "V2", "V10"]],
    ["T0/T1/T2", ["T2", "T0", "T1"], ["T0", "T1", "T2"]],
    ["visit1..3", ["visit3", "visit1", "visit2"], ["visit1", "visit2", "visit3"]],
    ["bl/m06/m12", ["m12", "m06", "bl"], ["bl", "m06", "m12"]],
    ["plural months", ["3 months", "1 month"], ["1 month", "3 months"]],
    ["plural weeks", ["2 weeks", "1 week"], ["1 week", "2 weeks"]],
    ["Baseline and Visit N", ["Visit 3", "Visit 2", "Baseline"], ["Baseline", "Visit 2", "Visit 3"]],
    ["baseline and weeks", ["6 weeks", "12 weeks", "baseline"], ["baseline", "6 weeks", "12 weeks"]],
    ["mixed durations", ["3 months", "6 weeks", "1 year"], ["6 weeks", "3 months", "1 year"]],
    ["screening baseline", ["6 weeks", "baseline", "screening"], ["screening", "baseline", "6 weeks"]],
    ["Week negative space", ["Week 4", "Week 0", "Week -2"], ["Week -2", "Week 0", "Week 4"]],
    ["Week negative tight", ["Week4", "Week0", "Week-2"], ["Week-2", "Week0", "Week4"]],
    ["post/pre phase", ["post", "pre"], ["pre", "post"]],
    ["Pre/Post/Late follow-up", ["Late follow-up", "Post", "Pre"], ["Pre", "Post", "Late follow-up"]],
    ["ISO UTC Z", ["2023-01-01T10:00:00Z", "2023-01-01T09:00:00Z"], ["2023-01-01T09:00:00Z", "2023-01-01T10:00:00Z"]],
    [
      "ISO timezone offset",
      ["2023-01-01T09:00:00Z", "2023-01-01T10:00:00+02:00"],
      ["2023-01-01T10:00:00+02:00", "2023-01-01T09:00:00Z"],
    ],
    [
      "ISO milliseconds",
      ["2023-01-05 10:00:00.500", "2023-01-05 10:00:00.100"],
      ["2023-01-05 10:00:00.100", "2023-01-05 10:00:00.500"],
    ],
    ["DD/MM/YYYY", ["04/02/2024", "28/01/2024", "11/02/2024"], ["28/01/2024", "04/02/2024", "11/02/2024"]],
    ["DD/MM/YY", ["05/01/24", "28/12/23"], ["28/12/23", "05/01/24"]],
    [
      "session-run control",
      ["session-2-run-1", "session-1-run-2", "session-1-run-1", "session-2-run-2"],
      ["session-1-run-1", "session-1-run-2", "session-2-run-1", "session-2-run-2"],
    ],
    ["day-N control", ["day-800", "day-287", "day-618", "day-471"], ["day-287", "day-471", "day-618", "day-800"]],
  ];
  for (const [label, input, expected] of cases) {
    assert.deepEqual(orderVisits(input).visits, expected, label);
  }

  const ambiguous = orderVisits(["04/02/2024", "02/05/2024"]);
  assert.deepEqual(ambiguous.visits, ["04/02/2024", "02/05/2024"]);
  assert.match(ambiguous.warning, /Ambiguous date/);

  const merged = orderVisits(["Beta", "Gamma", "Alpha"], {
    sequences: [
      ["Beta", "Gamma"],
      ["Alpha", "Beta", "Gamma"],
    ],
  });
  assert.deepEqual(merged.visits, ["Alpha", "Beta", "Gamma"]);
  assert.equal(merged.warning, null);

  const conflict = orderVisits(["Alpha", "Beta"], {
    sequences: [
      ["Alpha", "Beta"],
      ["Beta", "Alpha"],
    ],
  });
  assert.match(conflict.warning, /conflicting orders/);
});

test("orderVisitFiles handles dates, durations, clinical phases, separators, and warns on unrecognised names", () => {
  const names = (list) => orderVisitFiles(list.map((name) => ({ name }))).files.map((f) => f.name);
  const cases = [
    ["before/after", ["after_ceph.csv", "before_ceph.csv"], ["before_ceph.csv", "after_ceph.csv"]],
    ["before1/after", ["after.csv", "before1.csv"], ["before1.csv", "after.csv"]],
    ["pre/post", ["post_ceph.csv", "pre_ceph.csv"], ["pre_ceph.csv", "post_ceph.csv"]],
    ["baseline/6 months", ["6 months.csv", "baseline.csv"], ["baseline.csv", "6 months.csv"]],
    ["6 weeks/3 months/1 year", ["3 months.csv", "1 year.csv", "6 weeks.csv"], ["6 weeks.csv", "3 months.csv", "1 year.csv"]],
    ["DD-MM-YYYY", ["05-06-2023_ceph.csv", "10-01-2022_ceph.csv"], ["10-01-2022_ceph.csv", "05-06-2023_ceph.csv"]],
    ["DD-MM-YY", ["05-01-24.csv", "28-12-23.csv"], ["28-12-23.csv", "05-01-24.csv"]],
    ["T1/T2", ["T2_ceph.csv", "T1_ceph.csv"], ["T1_ceph.csv", "T2_ceph.csv"]],
    ["week-N separator", ["week-2.csv", "week-4.csv", "week-0.csv"], ["week-0.csv", "week-2.csv", "week-4.csv"]],
    [
      "numbered prefix control",
      ["03-two-year-followup.csv", "01-pretreatment.csv", "02-posttreatment.csv"],
      ["01-pretreatment.csv", "02-posttreatment.csv", "03-two-year-followup.csv"],
    ],
  ];
  for (const [label, input, expected] of cases) {
    assert.deepEqual(names(input), expected, label);
  }
  const fallback = orderVisitFiles([{ name: "zebra.csv" }, { name: "alpha.csv" }]);
  assert.match(fallback.warning, /Could not infer visit order/);

  // Same-day files: clinical stage breaks ties; otherwise natural name order with a warning naming the tied files.
  const sameDayPrePost = orderVisitFiles([{ name: "post_2026-02-10.csv" }, { name: "pre_2026-02-10.csv" }]);
  assert.deepEqual(
    sameDayPrePost.files.map((f) => f.name),
    ["pre_2026-02-10.csv", "post_2026-02-10.csv"]
  );
  assert.equal(sameDayPrePost.warning, null);

  const sameDayBaseFu = orderVisitFiles([
    { name: "2026-02-10_followup.csv" },
    { name: "2026-02-10_baseline.csv" },
  ]);
  assert.deepEqual(
    sameDayBaseFu.files.map((f) => f.name),
    ["2026-02-10_baseline.csv", "2026-02-10_followup.csv"]
  );
  assert.equal(sameDayBaseFu.warning, null);

  const sameDayUnknown = orderVisitFiles([{ name: "scan_b_2026-02-10.csv" }, { name: "scan_a_2026-02-10.csv" }]);
  assert.deepEqual(
    sameDayUnknown.files.map((f) => f.name),
    ["scan_a_2026-02-10.csv", "scan_b_2026-02-10.csv"]
  );
  assert.match(sameDayUnknown.warning, /scan_a_2026-02-10\.csv/);
  assert.match(sameDayUnknown.warning, /scan_b_2026-02-10\.csv/);
});

test("orderVisits merges large free-text visit sequences in deterministic order", () => {
  const labels = Array.from({ length: 1500 }, (_, i) => "lbl_" + i.toString(36) + "_x");
  const merged = orderVisits(labels, { sequences: [["lbl_2_x", "lbl_0_x"], ...labels.map((l) => [l])] });
  assert.equal(merged.method, "sequence");
  assert.equal(merged.visits.length, 1500);
  assert.ok(merged.visits.indexOf("lbl_2_x") < merged.visits.indexOf("lbl_0_x"));
});
