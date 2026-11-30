/**
 * GPU self-check, run before every run on WebGPU (ADR 0013, amendment 3).
 *
 * The parity records cover NVIDIA and SwiftShader. A shader-compiler or
 * driver bug on another GPU could otherwise produce wrong surfaces silently.
 * This runs a small seeded workload through every kernel family the networks
 * use on the candidate back end and on the CPU reference kernels (validated
 * against PyTorch), and compares the results. On odd sizes, with multi-input
 * convolutions, strides, the longest lazy chain, upsampling, pooling,
 * smoothing, integration, sampling and argmax, it takes milliseconds and
 * needs no stored data.
 */
import { CpuBackend } from "./cpu";
import type { Backend, ChannelStats, Src, Tensor } from "./types";

export interface SelfCheckResult {
  passed: boolean;
  /** Largest error relative to the reference's magnitude, over all checks. */
  maxError: number;
  /** Names of failed checks. */
  failed: string[];
  ms: number;
}

/** Relative tolerance: 20× the measured GPU parity (about 1e-5 relative), so it trips on real faults only. */
export const SELF_CHECK_TOL = 2e-4;

function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296 - 0.5;
  };
}

const randn = (r: () => number, n: number, scale = 1) => Float32Array.from({ length: n }, () => r() * 2 * scale);

function relErr(a: ArrayLike<number>, b: ArrayLike<number>): number {
  if (a.length !== b.length) return Infinity;
  let err = 0, mag = 1e-6;
  for (let i = 0; i < a.length; i++) {
    if (!Number.isFinite(a[i]!)) return Infinity;
    err = Math.max(err, Math.abs(a[i]! - b[i]!));
    mag = Math.max(mag, Math.abs(b[i]!));
  }
  return err / Math.max(1, mag);
}

const statsArr = (s: ChannelStats | undefined) => (s ? [...s.mean, ...s.m2.map((m) => m / Math.max(1, s.count))] : []);

/** Run the workload on one back end; returns named result arrays (argmax results as numbers). */
async function workload(be: Backend): Promise<Map<string, ArrayLike<number>>> {
  const r = rng(20260927);
  const out = new Map<string, ArrayLike<number>>();
  const live: (Tensor | Awaited<ReturnType<Backend["weight"]>>)[] = [];
  const up = async (data: Float32Array, c: number, d: number, h: number, w: number) => {
    const t = await be.upload(data, { c, d, h, w });
    live.push(t);
    return t;
  };
  try {
    const [D, H, W] = [9, 10, 7];
    const n = D * H * W;
    const a = await up(randn(r, 3 * n), 3, D, H, W);
    const b = await up(randn(r, 2 * n), 2, D, H, W);
    const w1 = await be.weight(randn(r, 4 * 5 * 27, 0.3), 4, 5, 3);
    live.push(w1);
    // conv k3 s1: two inputs (one lazy with scale/shift/leaky slope), bias, statistics
    const lazy: Src = { t: b, scale: Float32Array.of(1.5, -0.7), shift: Float32Array.of(0.2, -0.1), slope: 0.01 };
    const c1 = await be.conv({ srcs: [{ t: a }, lazy], weight: w1, cout: 4, k: 3, stride: 1, bias: Float32Array.of(0.1, -0.2, 0.3, 0), stats: true });
    live.push(c1.out);
    out.set("conv3x3 (two inputs, lazy, bias)", await be.download(c1.out));
    out.set("conv statistics", statsArr(c1.stats));
    // conv k3 s2 with alpha and plus (on odd sizes)
    const w2 = await be.weight(randn(r, 4 * 4 * 27, 0.3), 4, 4, 3);
    live.push(w2);
    const plusT = await up(randn(r, 4 * 5 * 5 * 4), 4, 5, 5, 4);
    const c2 = await be.conv({ srcs: [{ t: c1.out, scale: Float32Array.of(1, 0.5, 2, 1), shift: Float32Array.of(0, 0.1, 0, -0.1), slope: 0.2 }], weight: w2, cout: 4, k: 3, stride: 2, alpha: 0.5, plus: { t: plusT } });
    live.push(c2.out);
    out.set("conv3x3 stride 2 (alpha, plus)", await be.download(c2.out));
    // conv k1
    const w3 = await be.weight(randn(r, 3 * 4, 0.5), 3, 4, 1);
    live.push(w3);
    const c3 = await be.conv({ srcs: [{ t: c2.out }], weight: w3, cout: 3, k: 1, stride: 1 });
    live.push(c3.out);
    out.set("conv1x1", await be.download(c3.out));
    // the longest lazy chain (3 members), then trilinear upsampling of a lazy value
    const p1 = await up(randn(r, 3 * n), 3, D, H, W);
    const p2 = await up(randn(r, 3 * n), 3, D, H, W);
    const chain: Src = { t: a, scale: Float32Array.of(0.5, 1, 2), slope: 0.1, plus: { t: p1, shift: Float32Array.of(0.1, 0.2, 0.3), plus: { t: p2 } } };
    const m1 = await be.materialise(chain);
    live.push(m1);
    out.set("lazy chain of 3", await be.download(m1));
    for (const alignCorners of [false, true]) {
      const m2 = await be.materialise({ t: c3.out, slope: 0.05, up: { out: [9, 10, 8], alignCorners } });
      live.push(m2);
      out.set(`trilinear upsampling (alignCorners ${alignCorners})`, await be.download(m2));
    }
    // pooling, smoothing
    const pool = await be.avgPool2({ t: a, shift: Float32Array.of(0.1, 0, -0.1) });
    live.push(pool);
    out.set("average pooling", await be.download(pool));
    const g = await be.gaussian(a, 1, 2);
    live.push(g);
    out.set("gaussian smoothing", await be.download(g));
    // scaling and squaring of a small velocity field, then vertex sampling
    const svf = await up(randn(r, 3 * n, 0.8), 3, D, H, W);
    const phi = await be.integrate(svf, 4);
    live.push(phi);
    out.set("SVF integration", await be.download(phi));
    const pts = Float32Array.from({ length: 3 * 40 }, (_, i) => (r() + 0.5) * ([D, H, W][i % 3]! - 1));
    out.set("vertex sampling", await be.sampleAt(phi, pts));
    // argmax over 9 channels with clear margins
    const logits = await up(Float32Array.from({ length: 9 * n }, (_, i) => r() + (i % 9 === Math.floor(i / 9) % 9 ? 3 : 0)), 9, D, H, W);
    out.set("argmax", Array.from(await be.argmax({ t: logits })));
  } finally {
    for (const x of live) be.release(x);
  }
  return out;
}

/** Compare `be` with the CPU reference kernels on the self-check workload. */
export async function selfCheck(be: Backend, ref: Backend = new CpuBackend()): Promise<SelfCheckResult> {
  const t0 = performance.now();
  const failed: string[] = [];
  let maxError = 0;
  try {
    const [got, want] = [await workload(be), await workload(ref)];
    for (const [name, w] of want) {
      const g = got.get(name);
      const err = !g ? Infinity : name === "argmax" ? (Array.from(w).some((v, i) => v !== g[i]) ? Infinity : 0) : relErr(g, w);
      maxError = Math.max(maxError, err);
      if (!(err <= SELF_CHECK_TOL)) failed.push(name);
    }
  } catch (e) {
    failed.push(`error: ${(e as Error).message}`);
    maxError = Infinity;
  } finally {
    if (ref !== be) ref.dispose();
  }
  return { passed: failed.length === 0, maxError, failed, ms: performance.now() - t0 };
}
