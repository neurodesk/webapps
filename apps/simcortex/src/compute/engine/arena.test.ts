// @vitest-environment node
/** The CPU pool's shared-memory arena: reuse, zeroing, coalescing, bounded growth. */
import { describe, expect, it } from "vitest";
import { Arena } from "./arena";

describe("pool arena", () => {
  it("reuses released memory instead of growing (the full-run leak, regression)", () => {
    const a = new Arena(() => {}, 1000);
    // A segmentation-like phase, then a deformation-like phase with other sizes.
    for (let round = 0; round < 50; round++) {
      const xs = [a.alloc(300), a.alloc(200), a.alloc(450)];
      for (const x of xs) a.release(x);
    }
    for (let round = 0; round < 50; round++) {
      const ys = [a.alloc(700), a.alloc(250)];
      for (const y of ys) a.release(y);
    }
    expect(a.segments.length).toBe(1);
    expect(a.reservedBytes).toBe(4000);
    expect(a.freeBytes).toBe(4000);
  });

  it("hands out zero-filled, non-overlapping views", () => {
    const a = new Arena(() => {}, 100);
    const x = a.alloc(10).fill(7);
    a.release(x);
    const y = a.alloc(10);
    expect([...y]).toEqual(new Array(10).fill(0));
    const z = a.alloc(20);
    z.fill(1);
    expect([...y]).toEqual(new Array(10).fill(0));
  });

  it("coalesces neighbours and gives large requests their own segment", () => {
    const seen: number[] = [];
    const a = new Arena((s) => seen.push(s.buf.byteLength), 100);
    const p = a.alloc(30), q = a.alloc(30), r = a.alloc(40);
    a.release(q);
    a.release(p);
    a.release(r);
    expect(a.segments[0]!.free).toEqual([{ off: 0, len: 100 }]);
    const big = a.alloc(250);
    expect(seen).toEqual([400, 1000]);
    expect(a.locate(big.subarray(10))).toEqual({ seg: 1, off: 10, len: 240 });
    expect(a.locate(new Float32Array(4))).toBeNull();
  });

  it("refuses a double release", () => {
    const a = new Arena(() => {}, 100);
    const x = a.alloc(10);
    a.release(x);
    expect(() => a.release(x)).toThrow(/double/);
  });
});
