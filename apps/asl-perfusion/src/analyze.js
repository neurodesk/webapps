import { volume, imageResult, voxelSize, volumeWarnings } from "@neurodesk/analysis-workspace/volume";
import { moments } from "@neurodesk/analysis-workspace/statistics";
import { table } from "@neurodesk/analysis-workspace/tables";

// Single-delay pCASL consensus equation. The T1 multiplier is in seconds.
export function bloodFlowFactor({ delay, duration, bloodT1, efficiency, partition }) {
  return (
    (6000 * partition * Math.exp(delay / bloodT1)) /
    (2 * efficiency * (bloodT1 / 1000) * -Math.expm1(-duration / bloodT1))
  );
}

export async function analyze({ control, label, m0 }, parameters) {
  const grid = await volume(control[0], null, { allowSingleSlice: true, allowNaN: true });
  const tagged = await volume(label[0], grid, { allowSingleSlice: true, allowNaN: true });
  const baseline = await volume(m0[0], grid, { allowSingleSlice: true, allowNaN: true });
  const factor = bloodFlowFactor(parameters);
  if (!Number.isFinite(factor)) throw new Error("Check T1 and timing in milliseconds.");
  const valid = new Uint8Array(grid.data.length);
  const flow = new Float32Array(grid.data.length);
  let negative = 0;
  function* measurements() {
    for (let i = 0; i < flow.length; i++) {
      const c = grid.data[i];
      const l = tagged.data[i];
      const b = baseline.data[i];
      if (!Number.isFinite(c) || !Number.isFinite(l) || !Number.isFinite(b) || b <= parameters.floor) continue;
      flow[i] = (factor * (c - l)) / b;
      valid[i] = 1;
      if (flow[i] < 0) negative++;
      yield flow[i];
    }
  }
  const { n, mean, sd, min, max } = moments(measurements());
  const warnings = volumeWarnings([grid, tagged, baseline]);
  if ((parameters.delay > 0 && parameters.delay < 100) || parameters.duration < 100) {
    warnings.push(
      `Timing looks like seconds rather than milliseconds (delay = ${parameters.delay} ms, duration = ${parameters.duration} ms); enter post-label delay and labelling duration in milliseconds.`
    );
  }
  if (parameters.bloodT1 < 100) {
    warnings.push(
      `Blood T1 (${parameters.bloodT1} ms) looks like seconds rather than milliseconds; enter blood T1 in milliseconds.`
    );
  }
  if (n > 0 && negative > n / 2) {
    warnings.push(
      `Most valid voxels have negative CBF (${negative}/${n}, ${((100 * negative) / n).toFixed(1)}%; median < 0); check whether Control and Label images are exchanged.`
    );
  }
  if (parameters.delay === 1800 && parameters.duration === 1800) {
    warnings.push(
      "Using default timing values (delay 1800 ms, duration 1800 ms); confirm they match your acquisition."
    );
  }
  return {
    tables: {
      metrics: table(
        "CBF summary (mL/100 g/min)",
        ["valid_voxels", "excluded", "negative", "volume_mm3", "mean", "sd", "min", "max", "sd_definition"],
        [[n, flow.length - n, negative, n * voxelSize(grid), mean, sd, min, max, "population"]]
      ),
    },
    images: {
      cbf: imageResult("CBF (mL/100 g/min)", grid, flow),
      valid: imageResult("Valid voxels", grid, valid, true),
    },
    ...(warnings.length ? { details: { warnings } } : {}),
    note: ["Values outside the valid mask are stored as zero.", ...warnings].join(" "),
  };
}
