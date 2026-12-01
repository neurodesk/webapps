// @vitest-environment node
/** Full MNI-grid phantom (182×218×182): exactness and single-thread timing. Needs `make_initsurf_golden.py --full`. */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { GOLDEN_DIR, loadCase } from "../../../test/golden";
import { runInitSurf } from "./initsurf";
import type { Dims3 } from "./volume";

const have = existsSync(join(GOLDEN_DIR, "initsurf_mni", "meta.json"));
const f64 = (a: Float32Array) => new Float64Array(a.buffer, a.byteOffset, a.length / 2);

describe.skipIf(!have)("InitSurf on the full-size phantom", () => {
  it("matches the reference levels, meshes and ribbon", async () => {
    const g = await loadCase("initsurf_mni");
    const seg = g.get("seg");
    const t0 = performance.now();
    const steps: string[] = [];
    const r = runInitSurf(seg.data as Uint8Array, seg.shape as Dims3, f64(g.f32("affine64")), undefined, (_s, d) => d && steps.push(`${Math.round(performance.now() - t0)} ms ${d}`));
    const ms = performance.now() - t0;
    if (process.env.SIMCORTEX_REPORT) console.info(`[initsurf full] ${ms.toFixed(0)} ms single thread\n${steps.join("\n")}`);
    expect(r.wmLevel).toBe(g.params.wm_level);
    expect(r.pialLevel.l).toBe(g.params.pial_l);
    for (const [k, m] of [["white_l", r.white.l], ["white_r", r.white.r], ["pial_l", r.pial.l], ["pial_r", r.pial.r]] as const) {
      const wv = f64(g.f32(`${k}_v`));
      expect(m.verts.length, k).toBe(wv.length);
      let mx = 0;
      for (let i = 0; i < wv.length; i++) mx = Math.max(mx, Math.abs(m.verts[i]! - wv[i]!));
      expect(mx, k).toBeLessThan(1e-5);
      const wf = g.get(`${k}_f`).data;
      let bad = 0;
      for (let i = 0; i < wf.length; i++) if (m.faces[i] !== wf[i]) bad++;
      expect(bad, k).toBe(0);
    }
    const rp = g.f32("ribbon_prob");
    let mx = 0;
    for (let i = 0; i < rp.length; i++) mx = Math.max(mx, Math.abs(r.ribbonProb[i]! - rp[i]!));
    expect(mx).toBeLessThan(1e-6);
  }, 900_000);
});
