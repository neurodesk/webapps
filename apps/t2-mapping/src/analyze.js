import { series, imageResult, volumeWarnings } from "@neurodesk/analysis-workspace/volume";
import { moments } from "@neurodesk/analysis-workspace/statistics";
import { number, table } from "@neurodesk/analysis-workspace/tables";

function medianAndIqr(values) {
  if (!values.length) return { median: 0, iqr: 0 };
  const sorted = Float64Array.from(values).sort();
  const q = (p) => {
    const pos = p * (sorted.length - 1);
    const lo = Math.floor(pos);
    const hi = Math.ceil(pos);
    return lo === hi ? sorted[lo] : sorted[lo] + (pos - lo) * (sorted[hi] - sorted[lo]);
  };
  const q25 = q(0.25);
  const median = q(0.5);
  const q75 = q(0.75);
  return { median, iqr: q75 - q25 };
}

export function fitEchoes(grid, times, floor, minR2 = 0, maxT2 = Infinity) {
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
  let aboveCeiling = 0;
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
    const estT2 = Math.fround(1 / decay);
    if (!Number.isFinite(initial) || !Number.isFinite(estT2)) continue;
    if (estT2 > maxT2) {
      aboveCeiling++;
      continue;
    }
    t2[i] = estT2;
    s0[i] = initial;
    fit[i] = r2;
    valid[i] = 1;
  }
  return { t2, s0, fit, valid, aboveCeiling };
}

export async function analyze({ echoes }, { times, floor, minR2 }) {
  const grid = await series(echoes[0], { allowNaN: true });
  const trimmed = String(times ?? "").trim();
  if (!trimmed) {
    throw new Error('Provide echo times in milliseconds (one per frame, e.g. "10,30,50,70").');
  }
  const te = trimmed
    .split(/[,;\s]+/)
    .map((t) => number(t, "echo time"));
  const lastTe = te[te.length - 1];
  const maxT2 = 10 * lastTe;
  const { t2, s0, fit, valid, aboveCeiling } = fitEchoes(grid, te, floor, minR2, maxT2);
  const validValues = t2.filter((v) => v > 0);
  const { n, mean, sd, min, max } = moments(validValues);
  const { median, iqr } = medianAndIqr(validValues);
  const warnings = volumeWarnings([grid]);
  if (lastTe < 1) {
    warnings.push(
      `Largest echo time is ${lastTe} ms (< 1 ms); verify that echo times are in milliseconds and not seconds.`
    );
  }
  if (aboveCeiling > 0) {
    warnings.push(
      `Excluded ${aboveCeiling} voxel(s) with unbounded T2 above ${maxT2.toFixed(1)} ms (10× last echo time).`
    );
  }
  return {
    tables: {
      metrics: table(
        "T2 summary (ms)",
        ["valid_voxels", "excluded", "median_ms", "iqr_ms", "mean_ms", "sd_ms", "min_ms", "max_ms", "sd_definition"],
        [[n, t2.length - n, median, iqr, mean, sd, min, max, "population"]]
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
