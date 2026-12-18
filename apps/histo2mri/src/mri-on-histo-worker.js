// Renders MRI-on-histology tiles off the page's thread: the slide region (src/slide-reader.js)
// and the MRI pulled back through the sheet (src/mri-on-histo.js), packed as four 16-bit planes.
// One tile is worked on at a time, in the order asked; a cancelled tile is dropped before it
// starts or between row blocks, so a pan or zoom never waits for tiles it moved away from.
// Messages:
//   { type: "init", file, preview, grid, slide, volume: { data, size, box }, range }
//       → { type: "ready", kind, levels }
//   { type: "tile", id, x, y, width, height, step }  (level pixels, step = downsample)
//       → { type: "tile", id, samples, ms, read }  or  { type: "aborted", id }
//   { type: "cancel", id }
//   any failure → { type: "error", id?, message }
import { createMriOnHisto, mriTile, mriVolume, packTileSamples } from "./mri-on-histo.js";
import { openSlideReader } from "./slide-reader.js";

const ROW_BLOCK = 32;
let state = null;
const queue = [];
const cancelled = new Set();
let working = false;
let current = null;

const nextTask = () => new Promise((resolve) => setTimeout(resolve, 0));

function abortError() {
  const error = new Error("cancelled");
  error.name = "AbortError";
  return error;
}

async function render(task) {
  const controller = new AbortController();
  task.controller = controller;
  current = task;
  const { signal } = controller;
  const started = performance.now();
  const spec = { x: task.x, y: task.y, width: task.width, height: task.height, step: task.step };
  const histology = await state.reader.readTile(spec, state.mapper.frame.displayToTif, { signal });
  const tile = mriTile(state.mapper, spec, { signal });
  for (let j = 0; j < task.height; j += ROW_BLOCK) {
    // Let a cancel message in between row blocks.
    await nextTask();
    if (cancelled.has(task.id)) throw abortError();
    tile.rows(j, j + ROW_BLOCK);
  }
  const samples = packTileSamples(histology.rgb, tile, state.range);
  return { samples, ms: performance.now() - started, read: histology.choice };
}

async function drain() {
  if (working) return;
  working = true;
  try {
    while (queue.length) {
      const task = queue.shift();
      if (cancelled.delete(task.id)) {
        self.postMessage({ type: "aborted", id: task.id });
        continue;
      }
      try {
        const { samples, ms, read } = await render(task);
        current = null;
        if (cancelled.delete(task.id)) self.postMessage({ type: "aborted", id: task.id });
        else self.postMessage({ type: "tile", id: task.id, samples, ms, read }, [samples.buffer]);
      } catch (error) {
        cancelled.delete(task.id);
        current = null;
        if (error?.name === "AbortError") self.postMessage({ type: "aborted", id: task.id });
        else self.postMessage({ type: "error", id: task.id, message: error?.message || String(error) });
      }
    }
  } finally {
    working = false;
  }
}

self.onmessage = async ({ data }) => {
  try {
    if (data.type === "init") {
      const reader = await openSlideReader(data.file, { preview: data.preview });
      const volume = mriVolume(data.volume.data, data.volume.size, data.volume.box);
      const mapper = createMriOnHisto(data.grid, volume, data.slide);
      state = { reader, mapper, range: data.range };
      self.postMessage({ type: "ready", kind: reader.kind, levels: reader.levels });
    } else if (data.type === "tile") {
      queue.push(data);
      void drain();
    } else if (data.type === "cancel") {
      const index = queue.findIndex((task) => task.id === data.id);
      if (index >= 0) {
        queue.splice(index, 1);
        self.postMessage({ type: "aborted", id: data.id });
      } else if (current?.id === data.id) {
        cancelled.add(data.id);
        current.controller.abort();
      }
    } else if (data.type === "stats") {
      self.postMessage({ type: "stats", id: data.id, stats: { ...state?.reader.stats, cacheBytes: state?.reader.cache.bytes ?? 0 } });
    }
  } catch (error) {
    self.postMessage({ type: "error", id: data.id, message: error?.message || String(error) });
  }
};
