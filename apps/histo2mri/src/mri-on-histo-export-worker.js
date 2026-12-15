// Renders strips of the full-resolution MRI on histology download off the page's thread
// (src/mri-on-histo-export.js): the sheet's inverse mapping and the MRI box, built once, then one
// strip at a time, windowed to bytes and Deflate-compressed here. No slide pixels are read.
// Messages:
//   { type: "init", grid, slide, volume: { data, size, box }, window }  → { type: "ready" }
//   { type: "strip", id, y0, rows }  → { type: "strip", id, bytes }  (compressed, transferred)
//   any failure → { type: "error", id?, message }
// A cancel terminates the worker (createStripPool's dispose).
import { createMriOnHisto, mriVolume } from "./mri-on-histo.js";
import { renderStrip } from "./mri-on-histo-export.js";
import { deflate } from "./striped-tiff.js";

let state = null;

self.onmessage = async ({ data }) => {
  try {
    if (data.type === "init") {
      const volume = mriVolume(data.volume.data, data.volume.size, data.volume.box);
      state = { mapper: createMriOnHisto(data.grid, volume, data.slide), window: data.window };
      self.postMessage({ type: "ready" });
    } else if (data.type === "strip") {
      if (!state) throw new Error("The export worker was not initialised.");
      const bytes = await deflate(renderStrip(state.mapper, { y0: data.y0, rows: data.rows, window: state.window }));
      self.postMessage({ type: "strip", id: data.id, bytes }, [bytes.buffer]);
    }
  } catch (error) {
    self.postMessage({ type: "error", id: data.id, message: error?.message || String(error) });
  }
};
