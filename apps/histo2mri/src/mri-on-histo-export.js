// The full-resolution MRI on histology download: the registered MRI pulled back onto every pixel
// of the loaded slide (src/mri-on-histo.js, frame "slide", step 1), under the panel's MRI window,
// as an 8-bit greyscale striped Deflate TIFF (src/striped-tiff.js) on the slide's own pixel grid.
// Strips are rendered and compressed one at a time in workers (src/mri-on-histo-export-worker.js),
// so the page holds only the compressed strips, never the whole image or a canvas.
//
// Pixel values: 0 off the registered sheet; on it, the MRI window [lo, hi] mapped linearly to
// 1–255 (clipped), so the sheet's support stays readable from the file (value > 0).
import { mriTile } from "./mri-on-histo.js";
import { DEFAULT_ROWS_PER_STRIP, assembleStripedTiff, deflate, stripLayout } from "./striped-tiff.js";

export { DEFAULT_ROWS_PER_STRIP };

/** The download's file name for a section id (or the slide's name): `<base>_mri_on_raw_histo.tif`. */
export function mriOnHistoName(base) {
  const stem = String(base || "section").replace(/\.(ome\.)?(tiff?|png|jpe?g)$/i, "").replace(/[^\w.-]+/g, "_");
  return `${stem}_mri_on_raw_histo.tif`;
}

/** The stored byte of an MRI value under the window: 1–255 on the sheet, 0 off it. */
export function windowByte(value, [lo, hi]) {
  if (!Number.isFinite(value)) return 0;
  const span = hi - lo;
  const t = span > 0 ? (value - lo) / span : value >= hi ? 1 : 0;
  return 1 + Math.round((t < 0 ? 0 : t > 1 ? 1 : t) * 254);
}

/**
 * Rows y0 … y0 + rows − 1 of the MRI on the loaded slide, as bytes (`width` per row), every
 * slide pixel sampled at its centre. `signal` is checked before each row.
 */
export function renderStrip(mapper, { y0, rows, width = mapper.frame.slide.width, window, signal }) {
  const tile = mriTile(mapper, { x: 0, y: y0, width, height: rows, step: 1, frame: "slide" }, { signal }).rows();
  const out = new Uint8Array(width * rows);
  for (let i = 0; i < out.length; i++) out[i] = tile.valid[i] ? windowByte(tile.values[i], window) : 0;
  return out;
}

/** A renderer on this thread: renderStrip, then Deflate. For Node and the tests. */
export function localStripRenderer(mapper, { window }) {
  return async ({ y0, rows }, signal) => deflate(renderStrip(mapper, { y0, rows, window, signal }));
}

/**
 * Render every strip with `concurrency` lanes (lane k is the k-th worker) and keep them in order.
 * `render({ index, y0, rows, lane }, signal)` resolves to the compressed strip. Progress is
 * reported per finished strip: { strips, total, rows, fraction }. The signal rejects at once.
 */
export async function renderStrips({ height, rowsPerStrip = DEFAULT_ROWS_PER_STRIP, concurrency = 1, render, signal, onProgress }) {
  signal?.throwIfAborted();
  const layout = stripLayout(height, rowsPerStrip);
  const strips = new Array(layout.length);
  let next = 0;
  let finished = 0;
  let rowsDone = 0;
  let onAbort = null;
  const aborted = new Promise((_, reject) => {
    onAbort = () => reject(signal.reason);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
  async function lane(index) {
    while (next < layout.length) {
      signal?.throwIfAborted();
      const k = next++;
      const [y0, rows] = layout[k];
      strips[k] = await render({ index: k, y0, rows, lane: index }, signal);
      finished++;
      rowsDone += rows;
      onProgress?.({ strips: finished, total: layout.length, rows: rowsDone, fraction: rowsDone / height });
    }
  }
  const lanes = Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, layout.length)) }, (_, k) => lane(k)));
  lanes.catch(() => {});
  try {
    await Promise.race([lanes, aborted]);
  } finally {
    signal?.removeEventListener("abort", onAbort);
  }
  signal?.throwIfAborted();
  return strips;
}

/**
 * The whole download: strips from `render`, assembled into a TIFF Blob of `width` × `height`.
 * @returns {Promise<{ blob: Blob, bytes: number, strips: number, rowsPerStrip: number }>}
 */
export async function exportMriOnHistoTiff({ width, height, rowsPerStrip = DEFAULT_ROWS_PER_STRIP, pixelSizeUm = null, description = "", software = "", concurrency = 1, render, signal, onProgress }) {
  const strips = await renderStrips({ height, rowsPerStrip, concurrency, render, signal, onProgress });
  const { parts, bytes } = assembleStripedTiff({ width, height, rowsPerStrip, strips, pixelSizeUm, description, software });
  return { blob: new Blob(parts, { type: "image/tiff" }), bytes, strips: strips.length, rowsPerStrip };
}

/** The TIFF's ImageDescription: what the pixels are, without any path or subject detail. */
export function exportDescription({ app, slideName, window, pixelSizeUm }) {
  const format = (value) => Number(value.toPrecision(6));
  const pixel = pixelSizeUm ? `; pixel ${format(pixelSizeUm[0])} x ${format(pixelSizeUm[1] ?? pixelSizeUm[0])} um` : "";
  return `MRI on histology (${app}): the registered MRI resampled onto every pixel of ${slideName}; MRI window [${format(window[0])}, ${format(window[1])}] mapped to 1-255, 0 off the registered sheet${pixel}`;
}

function abortError() {
  return new DOMException("The export was cancelled.", "AbortError");
}

/**
 * Export workers (src/mri-on-histo-export-worker.js), each holding the sheet's inverse mapping;
 * `init` is { grid, slide, volume, window }. `render` sends one strip to the lane's worker.
 * dispose() terminates them all, which is how a cancel stops work already started.
 */
export function createStripPool({ count, init }) {
  const workers = [];
  const pending = new Map();
  const ready = [];
  let next = 0;
  let disposed = false;
  for (let k = 0; k < count; k++) {
    const worker = new Worker(new URL("./mri-on-histo-export-worker.js", import.meta.url), { type: "module" });
    workers.push(worker);
    ready.push(new Promise((resolve, reject) => {
      worker.onmessage = ({ data }) => {
        if (data.type === "ready") {
          resolve();
          return;
        }
        const request = pending.get(data.id);
        if (!request) {
          if (data.type === "error") reject(new Error(data.message));
          return;
        }
        pending.delete(data.id);
        if (data.type === "strip") request.resolve(data.bytes);
        else request.reject(new Error(data.message));
      };
      worker.onerror = (event) => {
        event.preventDefault();
        const error = new Error(event.message || "An export worker stopped (out of memory?).");
        reject(error);
        for (const [id, request] of pending) {
          if (request.worker !== worker) continue;
          pending.delete(id);
          request.reject(error);
        }
      };
    }));
    worker.postMessage({ type: "init", ...init });
  }
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    for (const worker of workers) worker.terminate();
    for (const request of pending.values()) request.reject(abortError());
    pending.clear();
  };
  const allReady = Promise.all(ready);
  allReady.catch(() => dispose());
  return {
    ready: allReady,
    get workers() {
      return workers.length;
    },
    async render({ y0, rows, lane }, signal) {
      await allReady;
      if (disposed || signal?.aborted) throw abortError();
      const worker = workers[lane % workers.length];
      const id = ++next;
      return new Promise((resolve, reject) => {
        pending.set(id, { worker, resolve, reject });
        worker.postMessage({ type: "strip", id, y0, rows });
      });
    },
    dispose,
  };
}
