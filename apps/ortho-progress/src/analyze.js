import { ordered, records, table, number } from "@neurodesk/analysis-workspace/tables";

export async function analyze({ tables }) {
  const files = ordered(tables);
  const measures = new Map();
  for (const [i, file] of files.entries()) {
    for (const r of await records(file, ["id", "label", "value", "unit", "status"])) {
      if (!r.id) throw new Error("Missing measurement ID.");
      if (!measures.has(r.id)) measures.set(r.id, { label: r.label, unit: null, values: new Map() });
      const m = measures.get(r.id);
      if (m.values.has(i) || m.label !== r.label)
        throw new Error("Inconsistent or duplicate measurement ID " + r.id);
      if (!r.value || !r.unit || /px|pixel/i.test(r.unit) || /uncalibrated|missing|invalid/i.test(r.status)) {
        m.values.set(i, null);
        continue;
      }
      if (m.unit && m.unit !== r.unit) throw new Error("Units differ for " + r.id);
      m.unit = r.unit;
      m.values.set(i, number(r.value, r.label));
    }
  }
  if (files.length * measures.size > 200000) throw new Error("Choose fewer visits or measurements.");
  const rows = [];
  const changes = [];
  const plots = [];
  for (const [id, { label, unit, values }] of measures) {
    const timeline = files.map((file, i) => values.get(i) ?? null);
    const first = timeline[0];
    const last = timeline.at(-1);
    const delta = first != null && last != null ? last - first : null;
    if (delta != null) plots.push({ title: label + " (" + unit + ")", values: timeline, kind: "line" });
    rows.push([id, label, unit, first, last, delta, timeline.filter((v) => v == null).length]);
    timeline.forEach((value, i) =>
      changes.push([files[i].name, id, unit, value, value == null || first == null ? null : value - first])
    );
  }
  if (!plots.length) throw new Error("No comparable measurements in the first and last visits.");
  return {
    tables: {
      metrics: {
        ...table(
          "First to last visit",
          ["id", "measure", "unit", "first", "last", "change", "missing"],
          rows
        ),
        plots,
      },
      changes: table("All visits", ["file", "id", "unit", "value", "from_baseline"], changes),
    },
    note: "Missing and uncalibrated values are blank. Files are ordered by name.",
  };
}
