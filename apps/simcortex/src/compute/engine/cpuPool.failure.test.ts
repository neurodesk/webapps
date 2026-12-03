// @vitest-environment node
/**
 * A CPU-pool worker that fails must not leave convolution promises waiting
 * forever: pending work is rejected with a clear error, later work is refused,
 * and disposal terminates every worker.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

class PoolWorker {
  static all: PoolWorker[] = [];
  onmessage: ((e: MessageEvent<number>) => void) | null = null;
  onerror: ((e: { message: string; preventDefault(): void }) => void) | null = null;
  onmessageerror: (() => void) | null = null;
  posted: { type: string; id?: number }[] = [];
  terminated = false;
  constructor() {
    PoolWorker.all.push(this);
  }
  postMessage(m: { type: string; id?: number }) {
    this.posted.push(m);
  }
  terminate() {
    this.terminated = true;
  }
}

let CpuPoolBackend: typeof import("./cpuPool").CpuPoolBackend;
beforeEach(async () => {
  vi.resetModules();
  PoolWorker.all = [];
  vi.stubGlobal("Worker", PoolWorker);
  vi.stubGlobal("crossOriginIsolated", true);
  ({ CpuPoolBackend } = await import("./cpuPool"));
});
afterEach(() => vi.unstubAllGlobals());

type Chunk = (win: Float32Array, H: number, W: number, cin: number, wt: Float32Array, cout: number, k: number, stride: number, oz0: number, oz1: number, OH: number, OW: number, out: Float32Array) => Promise<void>;
const chunk = (pool: object) => (pool as unknown as { convChunk: Chunk }).convChunk.bind(pool);
const args = () => [new Float32Array(4 * 2 * 2), 2, 2, 1, new Float32Array(1), 1, 1, 1, 0, 4, 2, 2, new Float32Array(4 * 2 * 2)] as const;

describe("CPU pool failure handling", () => {
  it("completes normally when every worker answers", async () => {
    const pool = new CpuPoolBackend(2);
    expect(pool.info.threads).toBe(2);
    const done = chunk(pool)(...args());
    await Promise.resolve();
    for (const w of PoolWorker.all) for (const m of w.posted.filter((x) => x.type === "conv")) w.onmessage?.({ data: m.id! } as MessageEvent<number>);
    await expect(done).resolves.toBeUndefined();
    pool.dispose();
  });

  it("a worker error rejects pending work instead of hanging, and refuses later work", async () => {
    const pool = new CpuPoolBackend(2);
    const pending = chunk(pool)(...args());
    PoolWorker.all[0]!.onerror?.({ message: "out of memory", preventDefault: () => {} });
    await expect(pending).rejects.toThrow(/a CPU worker stopped unexpectedly \(out of memory\)/);
    await expect(chunk(pool)(...args())).rejects.toThrow(/a CPU worker stopped unexpectedly/);
    pool.dispose();
    expect(PoolWorker.all.every((w) => w.terminated)).toBe(true);
  });

  it("an unreadable message also fails the pool cleanly", async () => {
    const pool = new CpuPoolBackend(1);
    const pending = chunk(pool)(...args());
    PoolWorker.all[0]!.onmessageerror?.();
    await expect(pending).rejects.toThrow(/could not read its data/);
    pool.dispose();
  });

  it("disposal rejects anything still pending (no promise outlives the pool)", async () => {
    const pool = new CpuPoolBackend(2);
    const pending = chunk(pool)(...args());
    pool.dispose();
    await expect(pending).rejects.toThrow(/disposed/);
  });
});
