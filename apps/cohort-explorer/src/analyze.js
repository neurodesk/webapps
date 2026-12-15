import { records, number, table } from "@neurodesk/analysis-workspace/tables";
import { moments, quantile } from "@neurodesk/analysis-workspace/statistics";

export async function analyze({ tables }, { metric, subject, visit, threshold }) {
  const data = [];
  for (const file of tables) {
    const rows = await records(file, visit ? [subject, visit] : [subject]);
    if (data.length + rows.length > 200000) throw new Error("Choose fewer than 200,000 rows.");
    for (const row of rows) data.push(row);
  }
  if (!metric)
    metric = Object.keys(data[0]).find(
      (key) =>
        key !== subject && key !== visit && data.every((row) => row[key] && Number.isFinite(Number(row[key])))
    );
  if (!metric || new Set([metric, subject, visit]).size < 3)
    throw new Error("Use distinct subject, visit and numeric metric columns.");
  const byVisit = new Map();
  for (const row of data) {
    const id = row[subject];
    const v = visit ? row[visit] : "All";
    if (!id || !v) throw new Error("Missing subject or visit.");
    if (!byVisit.has(v)) byVisit.set(v, new Map());
    const group = byVisit.get(v);
    if (group.has(id)) throw new Error("Duplicate subject and visit: " + id + ", " + v);
    group.set(id, number(row[metric], metric));
  }
  const sort = new Intl.Collator("en", { numeric: true });
  const baseline = new Map();
  const individual = [];
  const values = [];
  const labels = [];
  const summary = [];
  for (const v of [...byVisit.keys()].sort(sort.compare)) {
    const group = byVisit.get(v);
    const sorted = [...group.values()].sort((a, b) => a - b);
    const { mean, sd, n } = moments(sorted);
    const [q1, median, q3] = [0.25, 0.5, 0.75].map((p) => quantile(sorted, p));
    const margin = (q3 - q1) * threshold;
    let outliers = 0;
    for (const [id, x] of group) {
      if (!baseline.has(id)) baseline.set(id, x);
      const flag = x < q1 - margin || x > q3 + margin;
      if (flag) outliers++;
      individual.push([id, v, metric, x, baseline.get(id), x - baseline.get(id), Number(flag)]);
    }
    summary.push([v, metric, n, mean, sd, q1, median, q3, outliers]);
    for (const x of sorted) {
      values.push(x);
      labels.push(v);
    }
  }
  return {
    tables: {
      metrics: table(
        "Distribution by visit",
        ["visit", "metric", "n", "mean", "sd", "q1", "median", "q3", "outliers"],
        summary
      ),
      visits: table(
        "Subject trajectories",
        ["subject", "visit", "metric", "value", "baseline", "change", "outlier"],
        individual
      ),
    },
    plot: { title: metric + " · sorted observations by visit", values, labels },
    details: { metric },
    note:
      "Outliers use " + threshold + " × IQR fences per visit. Changes use each subject’s first observation.",
  };
}
