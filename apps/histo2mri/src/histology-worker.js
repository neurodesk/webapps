// Reads a histology slide's preview (src/histology.js) off the page's thread, so decoding and
// downsampling a whole-slide TIFF never blocks the page. The page may split a TIFF into row
// stripes, one worker each, and add their Gaussian sums; it stops a read by terminating the
// workers. Messages:
//   { file }                  → { progress }… then { info } (preview pixels transferred)
//   { file, part, parts }     → { progress }… then { part } (readTiffPart; sums transferred)
//   any failure               → { error }
import { readHistology, readTiffPart } from "./histology.js";

self.onmessage = async ({ data }) => {
  const onProgress = (fraction) => self.postMessage({ progress: fraction });
  try {
    if (data.parts) {
      const part = await readTiffPart(data.file, { part: data.part, parts: data.parts, onProgress });
      self.postMessage({ part }, [part.sums.buffer]);
      return;
    }
    const info = await readHistology(data.file, { onProgress });
    self.postMessage({ info }, info.preview ? [info.preview.data.buffer] : []);
  } catch (error) {
    self.postMessage({ error: error?.message || String(error) });
  }
};
