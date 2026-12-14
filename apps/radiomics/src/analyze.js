import { paired, shape } from "@neurodesk/analysis-workspace/regions";
import { binIndex } from "@neurodesk/analysis-workspace/statistics";
import { table } from "@neurodesk/analysis-workspace/tables";

// Pool the three positive axes, adding the reversed pair once for symmetry.
export function texture(grid, mask, { id, indices, min, max }, bins) {
  const [w, h] = grid.dims;
  const stride = [1, w, w * h];
  const matrix = new Float64Array(bins * bins);
  const level = (i) => binIndex(grid.data[i], min, max, bins);
  let count = 0;
  for (const i of indices) {
    const a = level(i);
    for (let d = 0; d < 3; d++) {
      const j = i + stride[d];
      if (Math.floor(i / stride[d]) % grid.dims[d] === grid.dims[d] - 1 || mask.data[j] !== id) continue;
      const b = level(j);
      matrix[a * bins + b]++;
      matrix[b * bins + a]++;
      count += 2;
    }
  }
  if (!count) return [0, null, null, null, null];
  let contrast = 0;
  let uniformity = 0;
  let inverseDifference = 0;
  let entropy = 0;
  matrix.forEach((n, i) => {
    if (!n) return;
    const p = n / count;
    const difference = Math.floor(i / bins) - (i % bins);
    contrast += p * difference ** 2;
    inverseDifference += p / (1 + difference ** 2);
    uniformity += p * p;
    entropy -= p * Math.log2(p);
  });
  return [count / 2, contrast, uniformity, inverseDifference, entropy];
}

export async function analyze(inputs, { bins }) {
  const { grid, mask, regions } = await paired(inputs);
  if (regions.length * bins * bins > 48000000) throw new Error("Choose fewer grey levels or regions.");
  const rows = regions.map((r) => {
    const { area } = shape(mask, r);
    const sphericity = Math.cbrt(36 * Math.PI * r.mm3 * r.mm3) / area;
    return [r.id, r.n, r.mm3, area, sphericity, r.mean, r.sd, r.min, r.max, ...texture(grid, mask, r, bins)];
  });
  return {
    tables: {
      metrics: table(
        "Radiomic features",
        [
          "label",
          "voxels",
          "volume_mm3",
          "surface_mm2",
          "sphericity",
          "mean",
          "sd",
          "min",
          "max",
          "face_pairs",
          "contrast",
          "angular_second_moment",
          "inverse_difference_moment",
          "entropy_bits",
        ],
        rows
      ),
    },
    plot: {
      title: "Volume (mm³) by label",
      labels: regions.map((r) => r.id),
      values: regions.map((r) => r.mm3),
    },
    note:
      "Native grid · symmetric 3D GLCM · " + bins + " levels per region. Empty pairs give blank features.",
  };
}
