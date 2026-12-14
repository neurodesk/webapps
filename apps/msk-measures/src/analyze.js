import { paired, shape } from "@neurodesk/analysis-workspace/regions";
import { table } from "@neurodesk/analysis-workspace/tables";

export async function analyze(inputs, settings) {
  const { regions, mask } = await paired(inputs);
  const byId = new Map(regions.map((r) => [r.id, r]));
  const selected = ["left", "right", "fat", "cartilage"]
    .map((key) => [key, settings[key]])
    .filter(([, id]) => id);
  if (!selected.length) throw new Error("Choose at least one tissue label.");
  if (new Set(selected.map(([, id]) => id)).size !== selected.length)
    throw new Error("Select distinct tissue labels.");
  const rows = selected.map(([name, id]) => {
    const r = byId.get(id);
    if (!r) throw new Error("Missing " + name + " tissue label " + id);
    const { peak, area } = shape(mask, r);
    return [name, id, r.mm3 / 1000, peak, area, r.mean, r.sd];
  });
  const { left, right, fat } = Object.fromEntries(rows.map((row) => [row[0], row[2]]));
  const muscle = left || right ? (left ?? 0) + (right ?? 0) : null;
  const asymmetry = left && right ? (200 * (left - right)) / muscle : null;
  const fraction = fat ? (100 * fat) / rows.reduce((v, r) => v + r[2], 0) : null;
  const notes = [];
  if (asymmetry != null) notes.push("Left minus right " + asymmetry.toFixed(1) + "% of mean");
  if (fraction != null) notes.push("Adipose " + fraction.toFixed(1) + "% of selected volume");
  return {
    tables: {
      metrics: table(
        "Tissue measurements",
        ["tissue", "label", "volume_ml", "peak_slice_mm2", "surface_mm2", "mean", "sd"],
        rows
      ),
      summary: table(
        "Body composition",
        ["muscle_ml", "left_minus_right_pct_of_mean", "adipose_pct_of_selected"],
        [[muscle, asymmetry, fraction]]
      ),
    },
    plot: { title: "Tissue volume (mL)", labels: rows.map((r) => r[0]), values: rows.map((r) => r[2]) },
    note: notes.length ? notes.join(" · ") + "." : "Only selected tissues contribute to the measurements.",
  };
}
