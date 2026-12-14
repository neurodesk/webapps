import { series, volume, checkLabels, imageResult } from "@neurodesk/analysis-workspace/volume";
import { correlation } from "@neurodesk/analysis-workspace/statistics";
import { table } from "@neurodesk/analysis-workspace/tables";

export function removeTrend(values) {
  const mid = (values.length - 1) / 2;
  let numerator = 0;
  let denominator = 0;
  let mean = 0;
  for (let t = 0; t < values.length; t++) {
    numerator += (values[t] - values[0]) * (t - mid);
    denominator += (t - mid) ** 2;
    mean += values[t];
  }
  const slope = numerator / denominator;
  for (let t = 0; t < values.length; t++) values[t] -= mean / values.length + slope * (t - mid);
}

export async function analyze({ bold, labels }, { seed, detrend }) {
  const grid = await series(bold[0]);
  const mask = await volume(labels[0], grid);
  const ids = checkLabels(mask.data);
  const frames = grid.frames;
  if (frames < (detrend === "remove" ? 4 : 3)) throw new Error("Too few frames for correlation.");
  if (!ids.includes(seed)) throw new Error("Choose a seed label present in the atlas.");
  if (ids.length > 512 || ids.length * frames > 2000000 || frames > 200000)
    throw new Error("Choose a shorter run or coarser parcellation (up to 512 labels).");
  const size = mask.data.length;
  const byId = new Map(ids.map((id) => [id, { count: 0, time: new Float64Array(frames) }]));
  for (let i = 0; i < size; i++) {
    const r = byId.get(mask.data[i]);
    if (!r) continue;
    r.count++;
    for (let t = 0; t < frames; t++) r.time[t] += grid.data[t * size + i];
  }
  const signals = ids.map((id) => {
    const { count, time } = byId.get(id);
    for (let t = 0; t < frames; t++) time[t] /= count;
    if (detrend === "remove") removeTrend(time);
    return time;
  });
  const seedSignal = byId.get(seed).time;
  if (correlation(seedSignal, seedSignal) == null) throw new Error("The seed time course is constant.");
  const rows = signals.map((x, i) => [ids[i], ...signals.map((y) => correlation(x, y))]);
  const time = Array.from({ length: frames }, (_, t) => [t, ...signals.map((x) => x[t])]);
  const voxel = new Float64Array(frames);
  const map = new Float32Array(size);
  for (let i = 0; i < size; i++) {
    for (let t = 0; t < frames; t++) voxel[t] = grid.data[t * size + i];
    if (detrend === "remove") removeTrend(voxel);
    map[i] = correlation(seedSignal, voxel) ?? 0;
  }
  const names = ids.map((id) => "roi_" + id);
  return {
    tables: {
      metrics: table("Pearson correlation matrix", ["label", ...names], rows),
      series: {
        ...table("Regional signals", ["frame", ...names], time),
        plots: signals.map((values, i) => ({
          title: "Regional signal · " + ids[i],
          values: [...values],
          kind: "line",
        })),
      },
    },
    plot: { title: "Correlation with label " + seed, labels: ids, values: rows[ids.indexOf(seed)].slice(1) },
    images: { seed: imageResult("Seed correlation", grid, map) },
    note: "Constant signals are blank in the matrix and zero in the map.",
  };
}
