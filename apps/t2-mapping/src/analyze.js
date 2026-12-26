import { series, imageResult, volumeWarnings } from "@neurodesk/analysis-workspace/volume";
import { moments } from "@neurodesk/analysis-workspace/statistics";
import { number, table } from "@neurodesk/analysis-workspace/tables";

export function fitEchoes(grid, times, floor, minR2 = 0) {
  const n = grid.frames;
  if (n < 2 || times.length !== n || times.some((t, i) => t <= 0 || (i && t <= times[i - 1])))
    throw new Error("Provide one positive, strictly increasing echo time per frame (at least two).");
  const meanTime = moments(times).mean;
  const centered = times.map((t) => t - meanTime);
  const ss = centered.reduce((sum, x) => sum + x * x, 0);
  const count = grid.data.length / n;
  const t2 = new Float32Array(count);
  const s0 = new Float32Array(count);
  const fit = new Float32Array(count);
  const valid = new Uint8Array(count);
  voxels: for (let i = 0; i < count; i++) {
    let mean = 0;
    let covariance = 0;
    let variance = 0;
    for (let k = 0; k < n; k++) {
      const signal = grid.data[k * count + i];
      if (!Number.isFinite(signal) || signal <= floor) continue voxels;
      const log = Math.log(signal);
      const diff = log - mean;
      mean += diff / (k + 1);
      variance += diff * (log - mean);
      covariance += centered[k] * log;
    }
    if (covariance >= 0 || variance <= 0) continue;
    const r2 = Math.min(1, covariance ** 2 / (ss * variance));
    if (r2 < minR2) continue;
    const decay = -covariance / ss;
    const initial = Math.fround(Math.exp(mean + decay * meanTime));
    if (!Number.isFinite(initial) || !Number.isFinite(Math.fround(1 / decay))) continue;
    t2[i] = 1 / decay;
    s0[i] = initial;
    fit[i] = r2;
    valid[i] = 1;
  }
  return { t2, s0, fit, valid };
}

export async function analyze({ echoes }, { times, floor, minR2 }) {
  const grid = await series(echoes[0], { allowNaN: true });
  const te = times
    .trim()
    .split(/[,;\s]+/)
    .map((t) => number(t, "echo time"));
  const { t2, s0, fit, valid } = fitEchoes(grid, te, floor, minR2);
  const { n, mean, sd, min, max } = moments(t2.filter((v) => v > 0));
  const warnings = volumeWarnings([grid]);
  return {
    tables: {
      metrics: table(
        "T2 summary (ms)",
        ["valid_voxels", "excluded", "mean_ms", "sd_ms", "min_ms", "max_ms"],
        [[n, t2.length - n, mean, sd, min, max]]
      ),
    },
    images: {
      t2: imageResult("T2 (ms)", grid, t2),
      s0: imageResult("Signal at TE zero", grid, s0),
      fit: imageResult("Log fit R²", grid, fit),
      valid: imageResult("Valid voxels", grid, valid, true),
    },
    ...(warnings.length ? { details: { warnings } } : {}),
    note: [
      "Excluded voxels are zero in all maps." +
        (te.length === 2 ? " Two echoes give no independent fit check." : ""),
      ...warnings,
    ].join(" "),
  };
}
