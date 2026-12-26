import { orderVisits, records, table } from "@neurodesk/analysis-workspace/tables";
import { moments, quantile } from "@neurodesk/analysis-workspace/statistics";

const MISSING_VALUE_RE = /^(?:|na|n\/a|nan|null|none|\.|—|-)$/i;
const ROW_INDEX_NAME_RE = /^(?:row|rownames?|row_?id|row_?index|row_?num(?:ber)?|index|id|x|\.\.\.1|unnamed:\s*0)$/i;

function inspectNumericColumn(data, key) {
  let validCount = 0;
  let allIntegers = true;
  const seenInts = new Set();
  for (const { row } of data) {
    const raw = String(row[key] ?? "").trim();
    if (MISSING_VALUE_RE.test(raw)) continue;
    const n = Number(raw);
    if (!Number.isFinite(n)) return null;
    validCount++;
    if (!Number.isInteger(n) || n < 0) allIntegers = false;
    else seenInts.add(n);
  }
  if (!validCount) return null;
  let sequential = false;
  if (data.length >= 2 && validCount === data.length && allIntegers) {
    const first = Number(String(data[0].row[key] ?? "").trim());
    if (first === 0 || first === 1) {
      sequential = data.every(({ row }, i) => Number(String(row[key] ?? "").trim()) === first + i);
    }
  }
  const uniqueNonNegInts = validCount >= 2 && allIntegers && seenInts.size === validCount;
  return { key, validCount, sequential, uniqueNonNegInts };
}

function selectMetricColumn(data, subject, visit, columnKeys) {
  const candidates = [];
  for (const [colIndex, key] of columnKeys.entries()) {
    if (key === subject || key === visit) continue;
    const stats = inspectNumericColumn(data, key);
    if (!stats) continue;
    const indexName = ROW_INDEX_NAME_RE.test(key.trim());
    const looksLikeRowIndex = stats.sequential || (indexName && stats.uniqueNonNegInts);
    candidates.push({ ...stats, colIndex, indexName, looksLikeRowIndex });
  }
  if (!candidates.length) return null;
  const byCompleteness = (a, b) => b.validCount - a.validCount || a.colIndex - b.colIndex;
  const preferred = candidates.filter((c) => !c.looksLikeRowIndex && !c.indexName);
  if (preferred.length) return preferred.sort(byCompleteness)[0].key;
  const nonIndexValues = candidates.filter((c) => !c.looksLikeRowIndex);
  if (nonIndexValues.length) return nonIndexValues.sort(byCompleteness)[0].key;
  return candidates.sort(byCompleteness)[0].key;
}

const ORDER_LABELS = {
  numeric: "numeric order",
  "iso-date": "ISO date order",
  date: "date order",
  template: "numbered label order",
  phase: "clinical stage order",
  sequence: "within-subject row order",
  file: "file order",
};

export async function analyze({ tables }, { metric, subject, visit, threshold }) {
  const data = [];
  const fileTables = [];
  for (const file of tables) {
    const rows = await records(file, visit ? [subject, visit] : [subject]);
    if (data.length + rows.length > 200000) throw new Error("Choose fewer than 200,000 rows.");
    fileTables.push({ fileName: file.name, firstRow: rows[0], rows });
    for (let i = 0; i < rows.length; i++) {
      data.push({ row: rows[i], rowNumber: i + 1, fileName: file.name });
    }
  }
  let autoSelected = false;
  if (!metric) {
    const firstKeys = Object.keys(fileTables[0].firstRow);
    const commonKeys = firstKeys.filter((key) => fileTables.every((ft) => Object.hasOwn(ft.firstRow, key)));
    metric = selectMetricColumn(data, subject, visit, commonKeys);
    if (!metric && fileTables.length > 1) {
      const firstOnlyData = fileTables[0].rows.map((row, i) => ({
        row,
        rowNumber: i + 1,
        fileName: fileTables[0].fileName,
      }));
      const firstOnlyMetric = selectMetricColumn(firstOnlyData, subject, visit, firstKeys);
      if (firstOnlyMetric) {
        const missingFile = fileTables.find((ft) => !Object.hasOwn(ft.firstRow, firstOnlyMetric));
        if (missingFile) {
          throw new Error("Missing column " + firstOnlyMetric + " in " + missingFile.fileName);
        }
      }
    }
    autoSelected = Boolean(metric);
  }
  if (!metric || new Set([metric, subject, visit]).size < 3) {
    throw new Error("Use distinct subject, visit and numeric metric columns.");
  }
  for (const ft of fileTables) {
    if (!Object.hasOwn(ft.firstRow, metric)) {
      throw new Error("Missing column " + metric + " in " + ft.fileName);
    }
  }
  const byVisit = new Map();
  const seenByVisit = new Map();
  const missingByVisit = new Map();
  const subjectSequences = new Map();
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
    if (!subjectSequences.has(id)) subjectSequences.set(id, []);
    subjectSequences.get(id).push(v);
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
  const { visits: orderedVisits, method: orderMethod, warning: orderWarning } = orderVisits(byVisit.keys(), {
    sequences: [...subjectSequences.values()],
  });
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
      if (!baseline.has(id)) baseline.set(id, { value: x, visit: v });
      const base = baseline.get(id);
      const flag = x < q1 - margin || x > q3 + margin;
      if (flag) outliers++;
      individual.push([id, v, metric, x, base.value, x - base.value, Number(flag), base.visit]);
    }
    summary.push([v, metric, n, mean, sampleSd, q1, median, q3, outliers, missing]);
    for (const x of sorted) {
      values.push(x);
      labels.push(v);
    }
  }
  const lateBaselineCount = [...baseline.values()].filter((b) => b.visit !== orderedVisits[0]).length;
  const notes = [];
  if (autoSelected) {
    notes.push("Auto-selected metric: " + metric + ".");
  }
  if (visit && orderedVisits.length > 1) {
    const orderLabel = ORDER_LABELS[orderMethod] ?? orderMethod;
    if (lateBaselineCount > 0) {
      notes.push(
        "First visit: " +
          orderedVisits[0] +
          " (" +
          orderLabel +
          "); " +
          lateBaselineCount +
          (lateBaselineCount === 1 ? " subject starts" : " subjects start") +
          " at a later visit (see baseline_visit)."
      );
    } else {
      notes.push("Baseline: " + orderedVisits[0] + " (" + orderLabel + ").");
    }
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
        ["subject", "visit", "metric", "value", "baseline", "change", "outlier", "baseline_visit"],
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
      lateBaselineSubjects: lateBaselineCount,
      skippedMissing: totalMissing,
    },
    note: notes.join(" "),
  };
}
