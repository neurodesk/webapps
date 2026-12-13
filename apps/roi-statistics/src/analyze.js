import { paired } from "@neurodesk/analysis-workspace/regions";
import { quantile, binIndex } from "@neurodesk/analysis-workspace/statistics";
import { table } from "@neurodesk/analysis-workspace/tables";

export async function analyze(inputs, { bins }) {
  const { regions, grid } = await paired(inputs);
  if (regions.length * bins > 500000) throw new Error("Choose fewer labels or histogram bins.");
  const histogram = [];
  const plots = [];
  const rows = regions.map(({ id, n, mm3, mean, sd, min, max, indices }) => {
    const values = Float32Array.from(indices, (i) => grid.data[i]).sort();
    const counts = new Uint32Array(bins);
    for (const v of values) counts[binIndex(v, min, max, bins)]++;
    const width = (max - min) / bins;
    for (let b = 0; b < (width ? bins : 1); b++)
      histogram.push([id, b, min + b * width, min + (b + 1) * width, counts[b]]);
    const frequencies = width ? [...counts] : [counts[0]];
    plots.push({
      title: "Label " + id + " · voxel count by intensity",
      values: frequencies,
      labels: frequencies.map((_, i) => Number((min + i * width).toPrecision(4))),
    });
    return [
      id,
      n,
      mm3,
      mean,
      sd,
      min,
      quantile(values, 0.25),
      quantile(values, 0.5),
      quantile(values, 0.75),
      max,
    ];
  });
  return {
    tables: {
      metrics: table(
        "Region statistics",
        ["label", "voxels", "mm3", "mean", "sd", "min", "p25", "median", "p75", "max"],
        rows
      ),
      histogram: {
        ...table("Intensity histograms", ["label", "bin", "lower", "upper", "count"], histogram),
        plots,
      },
    },
    plot: {
      title: "Mean intensity by region",
      labels: regions.map((r) => r.id),
      values: regions.map((r) => r.mean),
    },
    note: "Histogram upper bounds are exclusive except for the last bin.",
  };
}
