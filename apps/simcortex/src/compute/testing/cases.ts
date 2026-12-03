/**
 * Parity cases against PyTorch golden tensors, independent of the test
 * framework: vitest runs them on the CPU back end (Node), the browser runner
 * on WebGPU (and CPU) inside the isolated harness.
 */
import { normAffine, simcortexGroups } from "../engine/norm";
import type { Backend, Shape } from "../engine/types";
import type { WeightSource } from "../nets/layers";
import { SurfDeformNet } from "../nets/surfdeform";
import { SegUnet } from "../nets/unet";
import { maxAbsDiff, type GoldenCase, type GoldenLoader } from "./goldenCase";

/** One measured comparison; passes when max ≤ limit. */
export interface Check {
  label: string;
  max: number;
  ref: number;
  limit: number;
}

export interface ParityCase {
  suite: "ops" | "nets";
  name: string;
  run(be: Backend, load: GoldenLoader): Promise<Check[]>;
}

export interface Tolerances {
  op: number;
  net: number;
}

export const DEFAULT_TOL: Tolerances = { op: 2e-5, net: 2e-4 };

function shapeOf(s: number[]): Shape {
  const [c, d, h, w] = s as [number, number, number, number];
  return { c, d, h, w };
}

function rel(label: string, got: ArrayLike<number>, want: ArrayLike<number>, tol: number): Check {
  const d = maxAbsDiff(got, want);
  return { label, max: d.max, ref: d.ref, limit: tol * Math.max(1, d.ref) };
}

export function goldenWeights(g: GoldenCase): WeightSource {
  return {
    has: (k) => g.has(`w:${k}`),
    get: (k) => {
      const a = g.get(`w:${k}`);
      return { data: a.data as Float32Array, shape: a.shape };
    },
  };
}

export function parityCases(tol: Tolerances = DEFAULT_TOL): ParityCase[] {
  const cases: ParityCase[] = [];
  const op = (name: string, run: ParityCase["run"]) => cases.push({ suite: "ops", name, run });

  for (const cname of ["conv_k3s1", "conv_k3s2", "conv_k3s2_even", "conv_k1_bias", "conv_k3_bias"])
    op(cname, async (be, load) => {
      const g = await load(cname);
      const x = g.get("x");
      const p = g.params as { k: 1 | 3; stride: 1 | 2; cin: number; cout: number };
      const t = await be.upload(x.data as Float32Array, shapeOf(x.shape));
      const w = await be.weight(g.f32("weight"), p.cout, p.cin, p.k);
      const bias = g.has("bias") ? g.f32("bias") : undefined;
      const { out } = await be.conv({ srcs: [{ t }], weight: w, cout: p.cout, k: p.k, stride: p.stride, bias });
      const y = g.get("y");
      const shapeOk = [out.shape.c, out.shape.d, out.shape.h, out.shape.w].join() === y.shape.join();
      const res = [rel("output", await be.download(out), y.data, tol.op)];
      if (!shapeOk) res.push({ label: "shape", max: 1, ref: 0, limit: 0 });
      [t, out, w].forEach((z) => be.release(z));
      return res;
    });

  for (const [cname, groupsOf] of [
    ["instnorm_leaky", (c: number) => c],
    ["groupnorm_leaky", (c: number) => simcortexGroups(c)],
  ] as const)
    op(cname, async (be, load) => {
      const g = await load(cname);
      const x = g.get("x");
      const C = x.shape[0]!;
      const t = await be.upload(x.data as Float32Array, shapeOf(x.shape));
      const eye = new Float32Array(C * C);
      for (let i = 0; i < C; i++) eye[i * C + i] = 1;
      const w = await be.weight(eye, C, C, 1);
      const { out, stats } = await be.conv({ srcs: [{ t }], weight: w, cout: C, k: 1, stride: 1, stats: true });
      const { scale, shift } = normAffine(stats!, g.f32("gamma"), g.f32("beta"), groupsOf(C));
      const y = await be.materialise({ t: out, scale, shift, slope: 0.2 });
      const res = [rel("normalised", await be.download(y), g.f32("y"), tol.op)];
      [t, out, y, w].forEach((z) => be.release(z));
      return res;
    });

  for (const cname of ["up2_acF", "up2_acT", "resize_acF"])
    op(cname, async (be, load) => {
      const g = await load(cname);
      const x = g.get("x");
      const p = g.params as { align_corners: boolean; out: [number, number, number] };
      const t = await be.upload(x.data as Float32Array, shapeOf(x.shape));
      const y = await be.materialise({ t, up: { out: p.out, alignCorners: p.align_corners } });
      const res = [rel("resized", await be.download(y), g.f32("y"), tol.op)];
      [t, y].forEach((z) => be.release(z));
      return res;
    });

  for (const name of ["avgpool2", "avgpool2_odd"])
  op(name, async (be, load) => {
    const g = await load(name);
    const x = g.get("x");
    const t = await be.upload(x.data as Float32Array, shapeOf(x.shape));
    const y = await be.avgPool2({ t });
    const res = [rel("pooled", await be.download(y), g.f32("y"), tol.op)];
    [t, y].forEach((z) => be.release(z));
    return res;
  });

  op("gaussian_s1_t2", async (be, load) => {
    const g = await load("gaussian_s1_t2");
    const x = g.get("x");
    const t = await be.upload(x.data as Float32Array, shapeOf(x.shape));
    const y = await be.gaussian(t, 1, 2);
    const res = [rel("smoothed", await be.download(y), g.f32("y"), tol.op)];
    [t, y].forEach((z) => be.release(z));
    return res;
  });

  op("integrate_n8", async (be, load) => {
    const g = await load("integrate_n8");
    const s = g.get("svf");
    const t = await be.upload(s.data as Float32Array, shapeOf(s.shape));
    const phi = await be.integrate(t, 8);
    const res = [rel("phi", await be.download(phi), g.f32("phi"), 1e-4)];
    [t, phi].forEach((z) => be.release(z));
    return res;
  });

  op("sample_vertices", async (be, load) => {
    const g = await load("sample_vertices");
    const phi = g.get("phi");
    const f = await be.upload(phi.data as Float32Array, shapeOf(phi.shape));
    const dv = await be.sampleAt(f, g.f32("verts"));
    be.release(f);
    const d = maxAbsDiff(dv, g.f32("delta"));
    return [{ label: "delta", max: d.max, ref: d.ref, limit: 1e-4 }];
  });

  cases.push({
    suite: "nets",
    name: "unet_small",
    async run(be, load) {
      const g = await load("unet_small");
      const x = g.get("x");
      const net = new SegUnet(be, goldenWeights(g));
      const input = await be.upload(x.data as Float32Array, shapeOf(x.shape));
      const logits = await net.logits(input);
      const res = [rel("logits", await be.download(logits), g.f32("logits"), tol.net)];
      const lab = await be.argmax({ t: logits });
      const refLab = g.get("labels").data;
      let bad = 0;
      for (let i = 0; i < lab.length; i++) bad += lab[i] === refLab[i] ? 0 : 1;
      res.push({ label: "label disagreement (fraction)", max: bad / lab.length, ref: 1, limit: 1e-4 });
      be.release(logits);
      be.release(input);
      net.dispose();
      res.push({ label: "tensors leaked (bytes)", max: be.memory().current, ref: 0, limit: 0 });
      return res;
    },
  });

  cases.push({
    suite: "nets",
    name: "surfdeform_small",
    async run(be, load) {
      const g = await load("surfdeform_small");
      const v = g.get("vol");
      const net = new SurfDeformNet(be, goldenWeights(g));
      const vol = await be.upload(v.data as Float32Array, shapeOf(v.shape));
      const res: Check[] = [];
      const svfs = await net.svfs(vol);
      for (let i = 0; i < 4; i++) {
        res.push(rel(`svf${i + 1}`, await be.download(svfs[i]!), g.f32(`svf${i + 1}`), tol.net));
        be.release(svfs[i]!);
      }
      const out = await net.deform(vol, g.f32("verts"));
      res.push(rel("deformed vertices (voxels)", out, g.f32("out"), tol.net));
      be.release(vol);
      net.dispose();
      res.push({ label: "tensors leaked (bytes)", max: be.memory().current, ref: 0, limit: 0 });
      return res;
    },
  });
  return cases;
}

export function passed(checks: Check[]): boolean {
  return checks.every((c) => c.max <= c.limit);
}
