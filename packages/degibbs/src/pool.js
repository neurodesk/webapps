// Spreads the volumes of a series over a few Web Workers and collects the corrected series. Each
// volume is corrected on its own, so the result equals one degibbs call on the whole series.

function workerCount(hardware = globalThis.navigator?.hardwareConcurrency ?? 2) {
  return Math.max(1, Math.min(4, hardware - 1));
}

const startWorker = () => new Worker(new URL("./worker.js", import.meta.url), { type: "module" });

/** Corrects every volume of the typed array `data` (dims[0] × dims[1] × dims[2] × frames, frame-major). */
export async function correctVolumes({ data, dims, frames, axes, signal, onProgress, spawn = startWorker }) {
  const voxels = dims[0] * dims[1] * dims[2];
  if (!frames) throw new Error("The series has no volumes.");
  if (data.length !== voxels * frames) throw new Error(`Expected ${voxels * frames} voxels, received ${data.length}.`);
  const out = new Float32Array(data.length);
  const workers = [];
  return new Promise((resolve, reject) => {
    let next = 0;
    let done = 0;
    let settled = false;
    const finish = (error) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", abort);
      for (const worker of workers) {
        worker.onmessage = null;
        worker.terminate();
      }
      if (error) reject(error);
      else resolve(out);
    };
    const abort = () => finish(signal.reason || new DOMException("Correction cancelled", "AbortError"));
    if (signal?.aborted) return abort();
    signal?.addEventListener("abort", abort, { once: true });
    const send = (worker) => {
      if (settled || next >= frames) return;
      const id = next++;
      const volume = data.slice(id * voxels, (id + 1) * voxels);
      worker.postMessage({ id, data: volume, dims, axes }, [volume.buffer]);
    };
    const receive = (worker, message) => {
      if (message.error) throw new Error(message.error);
      out.set(message.data, message.id * voxels);
      done++;
      onProgress?.(done / frames);
      if (done === frames) finish();
      else send(worker);
    };
    try {
      for (let w = 0; w < Math.min(workerCount(), frames); w++) {
        const worker = spawn();
        workers.push(worker);
        worker.onerror = (event) => finish(new Error(event.message || "A correction worker failed."));
        worker.onmessage = ({ data: message }) => {
          try {
            receive(worker, message);
          } catch (error) {
            finish(error);
          }
        };
        send(worker);
      }
    } catch (error) {
      finish(error);
    }
  });
}
