/**
 * Shared-memory arena of the CPU worker pool.
 *
 * Tensors and convolution windows are sub-allocated from a few large
 * SharedArrayBuffer segments that every pool worker receives once. Freed
 * ranges are reused (best fit, coalesced), so the pool's memory stays near
 * the peak of live tensors, whatever the allocation history.
 *
 * Why not one SharedArrayBuffer per tensor: a buffer sent to a worker stays
 * referenced from that worker's heap, which is rarely garbage-collected, so
 * released tensors were never returned to the system. A full run (segmentation
 * then deformation) exhausted the tab's memory that way.
 */

export interface Segment {
  id: number;
  buf: SharedArrayBuffer;
  /** Free ranges in floats, sorted by offset, never adjacent (coalesced). */
  free: { off: number; len: number }[];
}

export interface Location {
  seg: number;
  /** Offset and length in floats within the segment. */
  off: number;
  len: number;
}

/** Default segment size: 256 MiB. Larger requests get a segment of their own size. */
export const SEGMENT_FLOATS = 64 * 2 ** 20;

export class Arena {
  readonly segments: Segment[] = [];
  private readonly bySab = new Map<SharedArrayBuffer, Segment>();

  constructor(
    private readonly onSegment: (s: Segment) => void = () => {},
    private readonly segmentFloats = SEGMENT_FLOATS,
  ) {}

  /** A zero-filled view of n floats. */
  alloc(n: number): Float32Array {
    n = Math.max(1, n);
    let best: { s: Segment; i: number } | null = null;
    for (const s of this.segments)
      for (let i = 0; i < s.free.length; i++) {
        const f = s.free[i]!;
        if (f.len >= n && (!best || f.len < best.s.free[best.i]!.len)) best = { s, i };
      }
    if (best) {
      const f = best.s.free[best.i]!;
      const off = f.off;
      if (f.len === n) best.s.free.splice(best.i, 1);
      else {
        f.off += n;
        f.len -= n;
      }
      return new Float32Array(best.s.buf, off * 4, n).fill(0);
    }
    const size = Math.max(n, this.segmentFloats);
    const s: Segment = { id: this.segments.length, buf: new SharedArrayBuffer(size * 4), free: size > n ? [{ off: n, len: size - n }] : [] };
    this.segments.push(s);
    this.bySab.set(s.buf, s);
    this.onSegment(s);
    return new Float32Array(s.buf, 0, n); // a new SharedArrayBuffer is zero-filled
  }

  /** Return a view from alloc() (whole, not a subarray). False when it is not arena memory. */
  release(a: Float32Array): boolean {
    const s = this.bySab.get(a.buffer as SharedArrayBuffer);
    if (!s) return false;
    const off = a.byteOffset / 4;
    const len = Math.max(1, a.length);
    const fr = s.free;
    let i = 0;
    while (i < fr.length && fr[i]!.off < off) i++;
    const prev = fr[i - 1];
    const next = fr[i];
    if ((prev && prev.off + prev.len > off) || (next && off + len > next.off)) throw new Error("arena: double or overlapping release");
    if (prev && prev.off + prev.len === off) {
      prev.len += len;
      if (next && prev.off + prev.len === next.off) {
        prev.len += next.len;
        fr.splice(i, 1);
      }
    } else if (next && off + len === next.off) {
      next.off = off;
      next.len += len;
    } else fr.splice(i, 0, { off, len });
    return true;
  }

  /** Where a view (or subarray) lives, for a worker that holds the segments. */
  locate(a: Float32Array): Location | null {
    const s = this.bySab.get(a.buffer as SharedArrayBuffer);
    return s ? { seg: s.id, off: a.byteOffset / 4, len: a.length } : null;
  }

  get reservedBytes(): number {
    return this.segments.reduce((t, s) => t + s.buf.byteLength, 0);
  }

  get freeBytes(): number {
    return this.segments.reduce((t, s) => t + s.free.reduce((u, f) => u + f.len * 4, 0), 0);
  }
}
