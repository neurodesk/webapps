import { orderVisits, records, table } from "@neurodesk/analysis-workspace/tables";
import { moments, quantile } from "@neurodesk/analysis-workspace/statistics";

const MISSING_VALUE_RE = /^(?:|na|n\/a|nan|null|none|\.|—|-)$/i;
const ROW_INDEX_NAME_RE = /^(?:row|rownames?|row_?id|row_?index|row_?num(?:ber)?|index|id|x|\.\.\.1|unnamed:\s*0)$/i;

function isNumericEligible(data, key) {
  let validCount = 0;
  for (const { row } of data) {
    const raw = String(row[key] ?? "").trim();
    if (MISSING_VALUE_RE.test(raw)) continue;
    if (!Number.isFinite(Number(raw))) return false;
    validCount++;
  }
  return validCount > 0;
}

function isSequentialIndex(data, key) {
  if (data.length < 2) return false;
  const first = Number(String(data[0].row[key] ?? "").trim());
  if (first !== 0 && first !== 1) return false;
  for (let i = 0; i < data.length; i++) {
    const raw = String(data[i].row[key] ?? "").trim();
    if (!raw || Number(raw) !== first + i) return false;
  }
  return true;
}

function selectMetricColumn(data, subject, visit) {
  const candidates = Object.keys(data[0].row).filter(
    (key) => key !== subject && key !== visit && isNumericEligible(data, key)
  );
  const nonNamedIndex = candidates.filter((key) => !ROW_INDEX_NAME_RE.test(key.trim()));
  const nonSequential = nonNamedIndex.filter((key) => !isSequentialIndex(data, key));
  return nonSequential[0] ?? nonNamedIndex[0] ?? null;
}

const ORDER_LABELS = {
  numeric: "numeric order",
  "iso-date": "ISO date order",
  date: "date order",
  template: "numbered label order",
  file: "file order",
};

export async function analyze({ tables }, { metric, subject, visit, threshold }) {
  const data = [];
  for (const file of tables) {
    const rows = await records(file, visit ? [subject, visit] : [subject]);
    if (data.length + rows.length > 200000) throw new Error("Choose fewer than 200,000 rows.");
    for (let i = 0; i < rows.length; i++) {
      data.push({ row: rows[i], rowNumber: i + 1, fileName: file.name });
    }
  }
  let autoSelected = false;
  if (!metric) {
    metric = selectMetricColumn(data, subject, visit);
    autoSelected = Boolean(metric);
  }
  if (!metric || new Set([metric, subject, visit]).size < 3) {
    throw new Error("Use distinct subject, visit and numeric metric columns.");
  }
  if (!Object.hasOwn(data[0].row, metric)) {
    throw new Error("Missing column " + metric + " in " + data[0].fileName);
  }
  const byVisit = new Map();
  const seenByVisit = new Map();
  const missingByVisit = new Map();
  let totalMissing = 0;
  let totalValid = 0;
  for (const { row, rowNumber, fileName } of data) {
    const id = row[subject];
    const v = visit ? row[visit] : "All";
    const loc = "row " + rowNumber + (tables.length > 1 ? " of " + fileName : "");
    if (!id || !v) {
      throw new Error("Missing subject or visit on " + loc + ".");
    }
    if (!byVisit.has(v)) {
      byVisit.set(v, new Map());
      seenByVisit.set(v, new Set());
      missingByVisit.set(v, 0);
    }
    const seen = seenByVisit.get(v);
    if (seen.has(id)) {
      throw new Error("Duplicate subject and visit: " + id + ", " + v);
    }
    seen.add(id);
    const raw = String(row[metric] ?? "").trim();
    if (MISSING_VALUE_RE.test(raw)) {
      missingByVisit.set(v, missingByVisit.get(v) + 1);
      totalMissing++;
      continue;
    }
    const parsed = Number(raw);
    if (!Number.isFinite(parsed)) {
      throw new Error(
        "Invalid " +
          metric +
          ' value "' +
          raw +
          '" on ' +
          loc +
          " (subject " +
          id +
          (visit ? ", visit " + v : "") +
          ")."
      );
    }
    byVisit.get(v).set(id, parsed);
    totalValid++;
  }
  if (!totalValid) {
    throw new Error("No non-missing numeric measurements in " + metric + ".");
  }
  const { visits: orderedVisits, method: orderMethod, warning: orderWarning } = orderVisits(byVisit.keys());
  const baseline = new Map();
  const individual = [];
  const values = [];
  const labels = [];
  const summary = [];
  for (const v of orderedVisits) {
    const group = byVisit.get(v);
    const missing = missingByVisit.get(v);
    if (!group.size) {
      summary.push([v, metric, 0, null, null, null, null, null, 0, missing]);
      continue;
    }
    const sorted = [...group.values()].sort((a, b) => a - b);
    const { mean, sampleSd, n } = moments(sorted);
    const [q1, median, q3] = [0.25, 0.5, 0.75].map((p) => quantile(sorted, p));
    const margin = (q3 - q1) * threshold;
    let outliers = 0;
    for (const [id, x] of group) {
      if (!baseline.has(id)) baseline.set(id, x);
      const flag = x < q1 - margin || x > q3 + margin;
      if (flag) outliers++;
      individual.push([id, v, metric, x, baseline.get(id), x - baseline.get(id), Number(flag)]);
    }
    summary.push([v, metric, n, mean, sampleSd, q1, median, q3, outliers, missing]);
    for (const x of sorted) {
      values.push(x);
      labels.push(v);
    }
  }
  const notes = [];
  if (autoSelected) {
    notes.push("Auto-selected metric: " + metric + ".");
  }
  if (visit && orderedVisits.length > 1) {
    notes.push("Baseline: " + orderedVisits[0] + " (" + (ORDER_LABELS[orderMethod] ?? orderMethod) + ").");
  }
  if (orderWarning) {
    notes.push(orderWarning);
  }
  if (totalMissing > 0) {
    notes.push("Skipped " + totalMissing + " missing " + metric + (totalMissing === 1 ? " value." : " values."));
  }
  notes.push("SD is sample SD (n − 1). Outliers use " + threshold + " × IQR fences per visit. Changes use each subject’s first observation.");
  return {
    tables: {
      metrics: table(
        "Distribution by visit",
        ["visit", "metric", "n", "mean", "sd", "q1", "median", "q3", "outliers", "missing"],
        summary
      ),
      visits: table(
        "Subject trajectories",
        ["subject", "visit", "metric", "value", "baseline", "change", "outlier"],
        individual
      ),
    },
    plot: { title: metric + " · sorted observations by visit", values, labels },
    details: {
      metric,
      autoSelectedMetric: autoSelected,
      visitOrder: orderedVisits,
      visitOrderMethod: orderMethod,
      baselineVisit: orderedVisits[0],
      skippedMissing: totalMissing,
    },
    note: notes.join(" "),
  };
}
