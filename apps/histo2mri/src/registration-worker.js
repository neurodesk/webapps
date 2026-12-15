// Runs one in-browser registration off the page's thread: @neurodesk/histo2mri's
// RegistrationEngine (histo2mri v0.1.1 in WebAssembly) with its own shortlist workers. The page
// starts one of these per run and terminates it to cancel, which also ends the shortlist workers
// and frees the engine's memory. The Files are only read.
//
// In:  { type: "run", histology, tissueMask, mri, brainMask (File), settings, exportMeta, workers }
//      With settings.cleanslide, `histology` is the raw slide (TIFF or PNG) and `tissueMask` is
//      absent: the engine cleans the slide first (cleanslide v0.2.0, at most 20 µm per pixel).
// Out: { type: "progress", event } … then { type: "done", grid (ArrayBuffer), summary, version }
//      or { type: "error", message }.
import { RegistrationEngine, SlideTileSource, blobByteSource, throwIfAborted } from "@neurodesk/histo2mri";

const TIFF = /\.tiff?$/i;

/**
 * A PNG raw slide as an RGB source: decoded once onto an OffscreenCanvas and read back band by
 * band, so only the canvas and one band are held. Colour management is off, so the bytes are the
 * file's own.
 */
class CanvasRgbSource extends SlideTileSource {
  static async open(file) {
    const bitmap = await createImageBitmap(file, { colorSpaceConversion: "none", premultiplyAlpha: "none" });
    const source = new CanvasRgbSource();
    source.width = bitmap.width;
    source.height = bitmap.height;
    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
    source.context = canvas.getContext("2d", { willReadFrequently: true });
    source.context.drawImage(bitmap, 0, 0);
    bitmap.close();
    return source;
  }

  async readBandRgb(y0, rows, { signal } = {}) {
    throwIfAborted(signal);
    this.checkBand(y0, rows);
    const rgba = this.context.getImageData(0, y0, this.width, rows).data;
    const out = new Uint8Array(this.width * rows * 3);
    for (let i = 0, j = 0; j < out.length; i += 4, j += 3) {
      out[j] = rgba[i];
      out[j + 1] = rgba[i + 1];
      out[j + 2] = rgba[i + 2];
    }
    return out;
  }

  async readBand(y0, rows, options) {
    const rgb = await this.readBandRgb(y0, rows, options);
    const out = new Uint8Array(this.width * rows);
    for (let i = 0; i < out.length; i++) out[i] = rgb[3 * i];
    return out;
  }
}

async function slideOf(engine, data) {
  if (!data.settings.cleanslide) {
    return {
      histology: await engine.openTiff(blobByteSource(data.histology)),
      histologyMask: await engine.openTiff(blobByteSource(data.tissueMask)),
    };
  }
  const rawSlide = TIFF.test(data.histology.name) ? await engine.openTiff(blobByteSource(data.histology)) : await CanvasRgbSource.open(data.histology);
  return { rawSlide };
}

self.onmessage = async ({ data }) => {
  if (data?.type !== "run") return;
  try {
    const engine = await RegistrationEngine.create({ workers: data.workers });
    const version = engine.version();
    const run = engine.prepare({
      ...(await slideOf(engine, data)),
      mri: new Uint8Array(await data.mri.arrayBuffer()),
      mriMask: new Uint8Array(await data.brainMask.arrayBuffer()),
      ...data.settings,
      exportMeta: data.exportMeta,
      workers: data.workers,
    });
    const out = await run.start({ onProgress: (event) => self.postMessage({ type: "progress", event }) }).result;
    const grid = out.transformGrid.slice().buffer;
    const { cleanslide, stage1, stage2, stage3, stage4, timings, memory } = out;
    out.dispose();
    self.postMessage({ type: "done", grid, summary: { cleanslide, stage1, stage2, stage3, stage4, timings, memory }, version }, [grid]);
  } catch (error) {
    self.postMessage({ type: "error", message: String(error?.message ?? error) });
  }
};
