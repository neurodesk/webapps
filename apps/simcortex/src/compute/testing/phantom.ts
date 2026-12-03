/**
 * Synthetic T1-like head phantom (scalp, skull, CSF, GM, WM, ventricles),
 * deterministic, for pipeline tests and the demo. No real anatomy.
 */
import type { Dims3 } from "../geometry/volume";

export function headPhantom(dims: Dims3, opts: { shift?: [number, number, number]; bias?: boolean; seed?: number } = {}): Float32Array {
  const [D, H, W] = dims;
  const [sz, sy, sx] = opts.shift ?? [0, 0, 0];
  let s = opts.seed ?? 1;
  const rnd = () => ((s = (s * 1103515245 + 12345) >>> 0) / 4294967296) - 0.5;
  const out = new Float32Array(D * H * W);
  for (let z = 0; z < D; z++)
    for (let y = 0; y < H; y++)
      for (let x = 0; x < W; x++) {
        const cz = D / 2 + sz, cy = H / 2 + sy, cx = W / 2 + sx;
        const r = Math.hypot((z - cz) / (D * 0.4), (y - cy) / (H * 0.44), (x - cx) / (W * 0.38));
        const wave = 0.04 * Math.sin(y / 2.5) * Math.cos(x / 3) + 0.03 * Math.sin(z / 2);
        let v = 0;
        if (r < 1) v = 60;
        if (r < 0.93) v = 15;
        if (r < 0.88) v = 35;
        if (r < 0.84 + wave) v = 80;
        if (r < 0.62 + wave) v = 120;
        if (Math.hypot((z - cz) / (D * 0.08), (y - cy) / (H * 0.15), (x - cx - W * 0.05) / (W * 0.04)) < 1) v = 30;
        v += 6 * rnd();
        if (opts.bias) v *= 1 + 0.2 * ((x / W) - 0.5) + 0.1 * ((y / H) - 0.5);
        out[(z * H + y) * W + x] = Math.max(0, v);
      }
  return out;
}
