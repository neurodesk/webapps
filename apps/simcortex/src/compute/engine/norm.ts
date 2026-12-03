import type { ChannelStats } from "./types";

/** Combine per-chunk (count, mean, M2) into exact channel statistics. */
export class StatsAccumulator {
  // Chan et al. combination of chunk means/M2 keeps accuracy for large volumes.
  private n = 0;
  private readonly mean: Float64Array;
  private readonly m2: Float64Array;

  constructor(readonly channels: number) {
    this.mean = new Float64Array(channels);
    this.m2 = new Float64Array(channels);
  }

  /** Add a chunk given its count, per-channel mean and M2. */
  addChunk(count: number, mean: ArrayLike<number>, m2: ArrayLike<number>): void {
    if (count === 0) return;
    const n0 = this.n;
    const n = n0 + count;
    for (let c = 0; c < this.channels; c++) {
      const delta = mean[c] - this.mean[c];
      this.mean[c] += (delta * count) / n;
      this.m2[c] += m2[c] + (delta * delta * n0 * count) / n;
    }
    this.n = n;
  }

  result(): ChannelStats {
    return { count: this.n, mean: this.mean.slice(), m2: this.m2.slice() };
  }
}

/**
 * Per-channel scale/shift equivalent to InstanceNorm3d (groups = channels) or
 * GroupNorm (biased variance, as PyTorch), followed by the affine gamma/beta.
 */
export function normAffine(
  stats: ChannelStats,
  gamma: Float32Array,
  beta: Float32Array,
  groups: number,
  eps = 1e-5,
): { scale: Float32Array; shift: Float32Array } {
  const C = stats.mean.length;
  if (C % groups !== 0) throw new Error(`channels ${C} not divisible by groups ${groups}`);
  const per = C / groups;
  const scale = new Float32Array(C);
  const shift = new Float32Array(C);
  for (let g = 0; g < groups; g++) {
    let gm = 0;
    for (let c = g * per; c < (g + 1) * per; c++) gm += stats.mean[c];
    gm /= per;
    let m2 = 0;
    for (let c = g * per; c < (g + 1) * per; c++) {
      const d = stats.mean[c] - gm;
      m2 += stats.m2[c] + stats.count * d * d;
    }
    const variance = m2 / (stats.count * per);
    const rstd = 1 / Math.sqrt(variance + eps);
    for (let c = g * per; c < (g + 1) * per; c++) {
      scale[c] = gamma[c] * rstd;
      shift[c] = beta[c] - gm * gamma[c] * rstd;
    }
  }
  return { scale, shift };
}

/** Number of groups SimCortex uses for a GroupNorm over `c` channels (ConvGNAct). */
export function simcortexGroups(c: number, groups = 8): number {
  let g = Math.min(groups, c);
  while (g > 1 && c % g !== 0) g--;
  return g;
}
