import { paired } from "@neurodesk/analysis-workspace/regions";
import { imageResult } from "@neurodesk/analysis-workspace/volume";
import { table } from "@neurodesk/analysis-workspace/tables";

export async function analyze(inputs, { reference }) {
  const { grid, regions } = await paired(inputs);
  const denominator = regions.find((r) => r.id === reference)?.mean;
  if (!(denominator > 0)) throw new Error("Select a reference label with positive mean uptake.");
  const rows = regions.map((r) => [r.id, r.n, r.mm3, r.mean, r.mean / denominator, r.sd / denominator]);
  return {
    tables: {
      metrics: table(
        "Regional uptake",
        ["label", "voxels", "mm3", "mean_uptake", "mean_suvr", "sd_suvr"],
        rows
      ),
    },
    images: {
      suvr: imageResult(
        "SUVR",
        grid,
        grid.data.map((v) => v / denominator)
      ),
    },
    plot: { title: "Mean SUVR by label", labels: rows.map((r) => r[0]), values: rows.map((r) => r[4]) },
    details: { referenceMean: denominator },
    note: "Reference label " + reference + " · mean ratio 1.",
  };
}
