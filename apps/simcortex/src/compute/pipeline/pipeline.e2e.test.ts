// @vitest-environment node
/**
 * End-to-end pipeline on synthetic phantoms with the CPU back end:
 * every stage runs; segmentation is replaced by an intensity rule (random
 * test weights give no usable labels) and the deformation uses the small
 * random-weight network on a reduced grid. Structure, not accuracy, is tested.
 */
import { describe, expect, it } from "vitest";
import { CpuBackend } from "../engine/cpu";
import type { Dims3 } from "../geometry/volume";
import { writeNifti } from "../io/write";
import { goldenWeights } from "../testing/cases";
import { haveGolden, loadCase } from "../../../test/golden";
import { headPhantom } from "../testing/phantom";
import { runPipeline, STAGES, type PipelineProgress } from "./pipeline";

describe.skipIf(!haveGolden)("browser pipeline (synthetic, CPU)", () => {
  it("runs preproc → segmentation → initsurf → deform → export", async () => {
    const tDims: Dims3 = [48, 56, 48];
    const template = writeNifti(headPhantom(tDims, { seed: 3 }), tDims, new Float64Array([-1, 0, 0, 24, 0, 1, 0, -30, 0, 0, 1, -20, 0, 0, 0, 1]));
    const mDims: Dims3 = [46, 54, 50];
    const input = writeNifti(headPhantom(mDims, { seed: 4, bias: true, shift: [1.5, -2, 1] }), mDims, new Float64Array([-1.05, 0, 0, 25, 0, 0.98, 0.05, -28, 0, -0.05, 0.98, -22, 0, 0, 0, 1]));
    const stages: string[] = [];
    const events: PipelineProgress[] = [];
    const g = await loadCase("surfdeform_small");
    const r = await runPipeline({
      input,
      template,
      segWeights: goldenWeights(await loadCase("unet_small")),
      deformWeights: goldenWeights(g),
      backend: new CpuBackend(),
      progress: (p) => {
        events.push(p);
        if (!stages.includes(p.stage)) stages.push(p.stage);
      },
      testHooks: {
        deformShape: [48, 56, 48],
        segment: (t1, d) => {
          const seg = new Uint8Array(t1.length);
          let mx = 0;
          for (const v of t1) mx = Math.max(mx, v);
          for (let i = 0; i < d[0]; i++)
            for (let j = 0; j < d[1]; j++)
              for (let k = 0; k < d[2]; k++) {
                const p = (i * d[1] + j) * d[2] + k;
                const v = t1[p]! / mx;
                const left = i < d[0] / 2 - 1, right = i > d[0] / 2;
                if (v > 0.75) seg[p] = left ? 1 : right ? 2 : 0;
                else if (v > 0.5) seg[p] = left ? 3 : right ? 4 : 0;
              }
          return seg;
        },
      },
    });
    expect(stages).toEqual(STAGES);
    // Lifecycle: each stage starts, reports monotonic progress, then ends once, with the worker-side seconds.
    for (const stage of STAGES) {
      const ev = events.filter((e) => e.stage === stage);
      expect(ev[0]!.event, stage).toBe("start");
      expect(ev.at(-1)!.event, stage).toBe("end");
      expect(ev.filter((e) => e.event === "end"), stage).toHaveLength(1);
      const fr = ev.flatMap((e) => (e.event === "progress" && e.fraction !== undefined ? [e.fraction] : []));
      for (let i = 1; i < fr.length; i++) expect(fr[i]!, stage).toBeGreaterThanOrEqual(fr[i - 1]!);
      const end = ev.at(-1) as Extract<PipelineProgress, { event: "end" }>;
      expect(end.seconds, stage).toBe(r.timings[stage]);
    }
    // Deformation stays running through smoothing, integration and sampling: all four integration
    // steps are reported before its end, and it reaches 1 only with the last of them.
    const deform = events.filter((e) => e.stage === "deform" && e.event === "progress") as Extract<PipelineProgress, { event: "progress" }>[];
    const integrate = deform.filter((e) => /^integrate \d$/.test(e.detail ?? ""));
    expect(integrate.map((e) => e.detail)).toEqual(["integrate 1", "integrate 2", "integrate 3", "integrate 4"]);
    expect(deform.filter((e) => e.fraction === 1).map((e) => e.detail)).toEqual(["integrate 4"]);
    expect(deform.find((e) => e.detail === "svf4")!.fraction!).toBeLessThan(1);
    expect(r.mni.dims).toEqual(tDims);
    expect(r.t1Mni.length).toBe(48 * 56 * 48);
    for (const space of ["mni", "native"] as const)
      for (const k of ["lh_white", "lh_pial", "rh_white", "rh_pial"] as const) {
        const m = r.surfaces[space][k];
        expect(m.verts.length, `${space} ${k}`).toBeGreaterThan(300);
        expect(m.verts.every(Number.isFinite)).toBe(true);
        expect(m.faces.length % 3).toBe(0);
      }
    expect(r.surfaceKind).toBe("deformed");
    for (const s of STAGES) expect(r.timings[s], s).toBeGreaterThanOrEqual(0);
  }, 300_000);
});
