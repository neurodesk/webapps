// Shortlist worker of Step 1B: one instance of the WebAssembly module scanning z shards of the
// MRI slab. Runs as a browser module Worker or a Node worker_threads Worker.
//
// Messages in:  { type: 'init', module }                       -> { type: 'ready' }
//               { type: 'job', jobId, bytes }                   (no reply)
//               { type: 'scan', id, jobId, z0, nz, ny, nx, image, mask }
//                                                              -> { type: 'part', id, bytes, wasmBytes, seconds }
// Errors reply { type: 'error', id, message }.

import { HmmWasm } from './wasm.js';

export function createShortlistHandler(post) {
  let wasm = null;
  const jobs = new Map();
  return function handle(msg) {
    const now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());
    try {
      if (msg.type === 'init') {
        HmmWasm.instantiate(msg.module).then(
          (w) => {
            wasm = w;
            post({ type: 'ready' });
          },
          (e) => post({ type: 'error', id: -1, message: String(e?.message ?? e) }),
        );
        return;
      }
      if (msg.type === 'job') {
        for (const [k, b] of jobs) {
          wasm.free(b);
          jobs.delete(k);
        }
        jobs.set(msg.jobId, wasm.put(new Uint8Array(msg.bytes)));
        return;
      }
      if (msg.type === 'scan') {
        const t0 = now();
        const job = jobs.get(msg.jobId);
        if (!job) throw new Error(`unknown job ${msg.jobId}`);
        const img = wasm.put(new Uint8Array(msg.image));
        const msk = wasm.put(new Uint8Array(msg.mask));
        try {
          wasm.call('hmm_scan', job.ptr, job.len, msg.z0, msg.nz, msg.ny, msg.nx, img.ptr, msk.ptr);
        } finally {
          wasm.free(img);
          wasm.free(msk);
        }
        const bytes = wasm.outBytes().buffer;
        post({ type: 'part', id: msg.id, bytes, wasmBytes: wasm.memoryBytes, seconds: (now() - t0) / 1000 }, [bytes]);
        return;
      }
      throw new Error(`unknown message ${msg.type}`);
    } catch (e) {
      post({ type: 'error', id: msg.id ?? -1, message: String(e?.message ?? e) });
    }
  };
}

if (typeof self !== 'undefined' && typeof self.addEventListener === 'function') {
  const handle = createShortlistHandler((m, t) => self.postMessage(m, t));
  self.addEventListener('message', (e) => handle(e.data));
}
