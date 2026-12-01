// @vitest-environment node
/**
 * Affine registration vs ANTs (three seeded runs of ants.registration(type="Affine")
 * on synthetic phantoms). ANTs itself varies with the sampling seed, so the port is
 * judged against that spread: the mapped-point difference over the fixed head.
 */
import { describe, expect, it } from "vitest";
import type { ItkGeometry } from "../io/volume";
import { haveGolden, loadCase } from "../../../test/golden";
import { applyAffine, registerAffine, type AffineTransform } from "./affine";
import { indexToPoint, resampleLinear, type ItkImage, type Vec3 } from "./itkImage";

const f64 = (a: Float32Array) => new Float64Array(a.buffer, a.byteOffset, a.length / 2);

function geometry(g: Awaited<ReturnType<typeof loadCase>>, key: string, size: number[]): ItkGeometry {
  const o = f64(g.f32(`${key}:origin`)), s = f64(g.f32(`${key}:spacing`)), d = f64(g.f32(`${key}:direction`));
  return { size: size as Vec3, origin: [o[0]!, o[1]!, o[2]!], spacing: [s[0]!, s[1]!, s[2]!], direction: Float64Array.from(d) };
}

function fromRow(r: Float64Array): AffineTransform {
  return { matrix: r.slice(0, 9), translation: [r[9]!, r[10]!, r[11]!], center: [r[12]!, r[13]!, r[14]!] };
}

/** Max and mean distance between two transforms' images of the fixed head voxels (value > thr). */
function discrepancy(a: AffineTransform, b: AffineTransform, fixed: ItkImage, thr: number): { max: number; mean: number } {
  let max = 0, sum = 0, n = 0;
  const p: Vec3 = [0, 0, 0], u: Vec3 = [0, 0, 0], v: Vec3 = [0, 0, 0];
  const [n0, n1, n2] = fixed.size;
  for (let i = 0; i < n0; i += 2)
    for (let j = 0; j < n1; j += 2)
      for (let k = 0; k < n2; k += 2) {
        if (fixed.data[(i * n1 + j) * n2 + k]! <= thr) continue;
        indexToPoint(fixed, i, j, k, p);
        applyAffine(a, p[0], p[1], p[2], u);
        applyAffine(b, p[0], p[1], p[2], v);
        const d = Math.hypot(u[0] - v[0], u[1] - v[1], u[2] - v[2]);
        max = Math.max(max, d);
        sum += d;
        n++;
      }
  return { max, mean: sum / n };
}

describe.skipIf(!haveGolden)("affine registration vs ANTs", () => {
  it("lands within ANTs' own seed-to-seed spread", async () => {
    const g = await loadCase("pre_affine");
    const f = g.get("fixed"), m = g.get("moving");
    const fixed: ItkImage = { ...geometry(g, "fixed", f.shape), data: f.data as Float32Array };
    const moving: ItkImage = { ...geometry(g, "moving", m.shape), data: m.data as Float32Array };
    const rows = f64(g.f32("params"));
    const ants = [0, 1, 2].map((r) => fromRow(rows.slice(15 * r, 15 * r + 15)));
    const t0 = performance.now();
    const res = registerAffine(fixed, moving);
    const ms = performance.now() - t0;
    const spread = Math.max(discrepancy(ants[0]!, ants[1]!, fixed, 20).max, discrepancy(ants[0]!, ants[2]!, fixed, 20).max, discrepancy(ants[1]!, ants[2]!, fixed, 20).max);
    const ours = ants.map((a) => discrepancy(res.transform, a, fixed, 20));
    if (process.env.SIMCORTEX_REPORT)
      console.info(`[affine] ${ms.toFixed(0)} ms; levels ${JSON.stringify(res.levels)}; ANTs spread max ${spread.toFixed(3)} mm; ours vs ANTs ${ours.map((o) => `${o.max.toFixed(3)}/${o.mean.toFixed(3)}`).join(", ")} mm (max/mean)`);
    const worst = Math.max(...ours.map((o) => o.max));
    expect(worst).toBeLessThan(Math.max(1.0, 1.5 * spread));
  }, 600_000);
});

describe.skipIf(!haveGolden)("resampling onto the fixed grid", () => {
  it("reproduces ANTs' warpedmovout for the same transform", async () => {
    const g = await loadCase("pre_affine");
    const f = g.get("fixed"), m = g.get("moving");
    const fixedGeo = geometry(g, "fixed", f.shape);
    const moving: ItkImage = { ...geometry(g, "moving", m.shape), data: m.data as Float32Array };
    const t = fromRow(f64(g.f32("params")).slice(0, 15));
    const w = resampleLinear(moving, fixedGeo, (p, o) => applyAffine(t, p[0], p[1], p[2], o));
    const want = g.f32("warped");
    let mx = 0;
    for (let i = 0; i < w.length; i++) mx = Math.max(mx, Math.abs(w[i]! - want[i]!));
    expect(mx).toBeLessThan(1e-3);
  });
});
