/**
 * Multi-threaded CPU back end: the CPU reference kernels with tensors and
 * windows in shared memory, and each convolution chunk split by output planes
 * across a pool of workers. Needs cross-origin isolation (COOP/COEP); without
 * it, use the single-threaded CpuBackend.
 *
 * All shared memory comes from one arena (arena.ts). Workers receive each
 * segment once and then work on (segment, offset, length) ranges, so released
 * memory is reused rather than left referenced in worker heaps.
 */
import cpuWorkerUrl from "./cpuPool.worker.ts?worker&url";
import { defaultPoolThreads } from "../device";
import { Arena, type Location } from "./arena";
import { CpuBackend } from "./cpu";
import type { BackendInfo } from "./types";
import type { PoolMessage } from "./cpuPool.worker";

export function poolAvailable(): boolean {
  return typeof SharedArrayBuffer !== "undefined" && typeof crossOriginIsolated !== "undefined" && crossOriginIsolated;
}

export class CpuPoolBackend extends CpuBackend {
  override readonly info: BackendInfo;
  private readonly workers: Worker[] = [];
  private next = 1;
  private pending = new Map<number, { resolve: () => void; reject: (e: Error) => void }>();
  /** Set when a pool worker fails: pending and later work is rejected instead of waiting forever. */
  private broken: Error | null = null;
  private readonly arena: Arena;

  constructor(threads = defaultPoolThreads(navigator.hardwareConcurrency || null), f16Storage = false) {
    super({ f16Storage });
    if (!poolAvailable()) throw new Error("the CPU worker pool needs cross-origin isolation");
    for (let i = 0; i < threads; i++) {
      const w = new Worker(cpuWorkerUrl, { type: "module", name: `simcortex-cpu-${i}` });
      w.onmessage = (e: MessageEvent<number>) => {
        const job = this.pending.get(e.data);
        this.pending.delete(e.data);
        job?.resolve();
      };
      w.onerror = (e) => {
        e.preventDefault();
        this.fail(new Error(`a CPU worker stopped unexpectedly${e.message ? ` (${e.message})` : ""}`));
      };
      w.onmessageerror = () => this.fail(new Error("a CPU worker could not read its data"));
      this.workers.push(w);
    }
    this.arena = new Arena((s) => {
      const m: PoolMessage = { type: "segment", id: s.id, buf: s.buf };
      for (const w of this.workers) w.postMessage(m);
    });
    this.info = { name: "cpu", detail: `${threads} threads${f16Storage ? ", float16 storage (emulated)" : ""}`, storage: f16Storage ? "f16" : "f32", threads };
  }

  /** Reject every pending job and refuse new ones; the run fails with this error rather than hanging. */
  private fail(err: Error): void {
    if (this.broken) return;
    this.broken = err;
    for (const job of this.pending.values()) job.reject(err);
    this.pending.clear();
  }

  /** Shared memory held by the pool (the arena), in bytes, and how much of it is free. */
  poolMemory(): { reserved: number; free: number } {
    return { reserved: this.arena.reservedBytes, free: this.arena.freeBytes };
  }

  protected override floats(n: number): Float32Array {
    return this.arena.alloc(n);
  }

  protected override recycle(a: Float32Array): void {
    this.arena.release(a);
  }

  /** Arena location of a view; a view from elsewhere is copied into a temporary arena range. */
  private place(a: Float32Array, copyIn: boolean): { loc: Location; tmp: Float32Array | null } {
    const loc = this.arena.locate(a);
    if (loc) return { loc, tmp: null };
    const tmp = this.arena.alloc(a.length);
    if (copyIn) tmp.set(a);
    return { loc: this.arena.locate(tmp)!, tmp };
  }

  protected override async convChunk(win: Float32Array, H: number, W: number, cin: number, wt: Float32Array, cout: number, k: number, stride: number, oz0: number, oz1: number, OH: number, OW: number, out: Float32Array): Promise<void> {
    if (this.broken) throw this.broken;
    const planes = oz1 - oz0;
    const n = Math.min(this.workers.length, planes);
    const plane = OH * OW * cout;
    const pw = this.place(win, true);
    const pk = this.place(wt, true);
    const po = this.place(out, false);
    const jobs: Promise<void>[] = [];
    for (let t = 0; t < n; t++) {
      const a = oz0 + Math.floor((planes * t) / n);
      const b = oz0 + Math.floor((planes * (t + 1)) / n);
      if (a === b) continue;
      const id = this.next++;
      // the worker's window starts at the same global plane as ours: pass it whole, with oz0 = a
      const lz = (a - oz0) * stride;
      const wOff = lz * H * W * cin;
      const oOff = (a - oz0) * plane;
      const m: PoolMessage = {
        type: "conv",
        id,
        win: { seg: pw.loc.seg, off: pw.loc.off + wOff, len: pw.loc.len - wOff },
        wt: pk.loc,
        out: { seg: po.loc.seg, off: po.loc.off + oOff, len: (b - a) * plane },
        H, W, cin, cout, k, stride, oz0: a, oz1: b, OH, OW,
      };
      jobs.push(new Promise<void>((resolve, reject) => this.pending.set(id, { resolve, reject })));
      this.workers[t]!.postMessage(m);
    }
    try {
      await Promise.all(jobs);
      if (po.tmp) out.set(po.tmp);
    } finally {
      for (const p of [pw, pk, po]) if (p.tmp) this.arena.release(p.tmp);
    }
  }

  override dispose(): void {
    this.fail(new Error("the CPU worker pool was disposed"));
    for (const w of this.workers) w.terminate();
    super.dispose();
  }
}
