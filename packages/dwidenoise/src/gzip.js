// Gzip of the output file in a worker that loads no WebAssembly, so the web page's thread stays
// free and a cancel stops the compression.
// The worker's messages: in { type: "gzip", buffer } (the buffer is transferred), out { data }
// (the gzip bytes, transferred) or { error }.
import { runWorkerTask } from "@neurodesk/webapp-components/worker/task";

const GZIP_SLICE = 1 << 24;

/** Compresses `buffer` from 16 MB slices of it, so no second uncompressed copy is made. */
export async function gzipBuffer(buffer) {
  const bytes = new Uint8Array(buffer);
  let offset = 0;
  const source = new ReadableStream({
    pull(controller) {
      if (offset >= bytes.length) return controller.close();
      const end = Math.min(offset + GZIP_SLICE, bytes.length);
      controller.enqueue(bytes.subarray(offset, end));
      offset = end;
    },
  });
  return new Response(source.pipeThrough(new CompressionStream("gzip"))).arrayBuffer();
}

/**
 * The gzip worker's message handler.
 * @param post posts one message (and its transfer list) to the caller
 */
export function gzipWorkerHandler(post) {
  return async (message) => {
    try {
      const data = await gzipBuffer(message.buffer);
      post({ data }, [data]);
    } catch (error) {
      post({ error: error?.message ?? String(error) });
    }
  };
}

/**
 * Gzips `buffer` in a new worker from `spawn` (one running gzipWorkerHandler, with the Web Worker
 * interface the pool uses) and returns the compressed bytes. The buffer is moved to the worker,
 * not copied, so it is detached here afterwards. A cancel stops the worker.
 */
export function gzipInWorker(buffer, { signal, spawn }) {
  return runWorkerTask({
    createWorker: spawn,
    message: { type: "gzip", buffer },
    transfer: [buffer],
    signal,
    abortMessage: "Denoising cancelled",
    errorMessage: "The compression worker failed.",
    selectResult: (message) => {
      if (message.error) throw new Error(message.error);
      return message.data;
    },
  });
}
