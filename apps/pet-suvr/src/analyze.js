import { regionsOf } from "@neurodesk/analysis-workspace/regions";
import { volume, imageResult, volumeWarnings } from "@neurodesk/analysis-workspace/volume";
import { table } from "@neurodesk/analysis-workspace/tables";

export async function analyze(inputs, { reference }) {
  const grid = await volume(inputs.image[0], null, { allowSingleSlice: true, allowNaN: true });
  const mask = await volume(inputs.labels[0], grid, { allowSingleSlice: true });
  let effectiveMask = mask;
  if (grid.nanCount > 0) {
    const filtered = new Float32Array(mask.data);
    for (let i = 0; i < filtered.length; i++) {
      if (Number.isNaN(grid.data[i])) filtered[i] = 0;
    }
    effectiveMask = { ...mask, data: filtered };
  }
  const regions = regionsOf(grid, effectiveMask);
  const denominator = regions.find((r) => r.id === reference)?.mean;
  if (!(denominator > 0)) throw new Error("Select a reference label with positive mean uptake.");
  const rows = regions.map((r) => [r.id, r.n, r.mm3, r.mean, r.mean / denominator, r.sd / denominator, "population"]);
  const warnings = volumeWarnings([grid, mask]);
  const suvr = new Float32Array(grid.data.length);
  for (let i = 0; i < suvr.length; i++) {
    const v = grid.data[i];
    suvr[i] = Number.isFinite(v) ? v / denominator : 0;
  }
  return {
    tables: {
      metrics: table(
        "Regional uptake",
        ["label", "voxels", "mm3", "mean_uptake", "mean_suvr", "sd_suvr", "sd_definition"],
        rows
      ),
    },
    images: {
      suvr: imageResult("SUVR", grid, suvr),
    },
    plot: { title: "Mean SUVR by label", labels: rows.map((r) => r[0]), values: rows.map((r) => r[4]) },
    details: { referenceMean: denominator, ...(warnings.length ? { warnings } : {}) },
    note: ["Reference label " + reference + " · mean ratio 1.", ...warnings].join(" "),
  };
}
