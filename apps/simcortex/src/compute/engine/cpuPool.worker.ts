/// <reference lib="webworker" />
/** One thread of the CPU pool: runs convWindow on arena memory for a plane range. */
import { convWindow } from "./cpuKernels";

interface Range {
  seg: number;
  /** Offset and length in floats. */
  off: number;
  len: number;
}

export type PoolMessage =
  | { type: "segment"; id: number; buf: SharedArrayBuffer }
  | { type: "conv"; id: number; win: Range; wt: Range; out: Range; H: number; W: number; cin: number; cout: number; k: number; stride: number; oz0: number; oz1: number; OH: number; OW: number };

const segments = new Map<number, SharedArrayBuffer>();
const view = (r: Range) => new Float32Array(segments.get(r.seg)!, r.off * 4, r.len);

self.onmessage = (e: MessageEvent<PoolMessage>) => {
  const m = e.data;
  if (m.type === "segment") {
    segments.set(m.id, m.buf);
    return;
  }
  convWindow(view(m.win), m.H, m.W, m.cin, view(m.wt), m.cout, m.k, m.stride, m.oz0, m.oz1, m.OH, m.OW, view(m.out));
  (self as DedicatedWorkerGlobalScope).postMessage(m.id);
};
