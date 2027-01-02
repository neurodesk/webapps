// Web Worker for HistoQC: decodes TIFF/OME-TIFF/SVS/PNG/JPEG slides and runs
// the deterministic HistoQC quality-control pipeline off the main thread.

import { loadHistologySlide } from "./slide-loader.js";
import { runHistoQc } from "./core/pipeline.js";

self.onmessage = async (event) => {
  const { id, type } = event.data;
  try {
    if (type === "load") {
      const { file, maxDim } = event.data;
      const slide = await loadHistologySlide(file, { maxDim });
      const copy = new Uint8ClampedArray(slide.rgba);
      self.postMessage(
        {
          id,
          type: "loaded",
          width: slide.width,
          height: slide.height,
          rgba: copy,
          slideInfo: slide.slideInfo,
        },
        [copy.buffer],
      );
      return;
    }

    if (type === "run") {
      const { rgba, width, height, settings, slideInfo } = event.data;
      const pixels = new Uint8ClampedArray(rgba);
      const run = runHistoQc(pixels, width, height, settings, {
        slideInfo,
        onProgress(fraction, message) {
          self.postMessage({ id, type: "progress", fraction, message });
        },
      });

      const transferables = [
        run.masks.usable.buffer,
        run.masks.initialTissue.buffer,
        run.masks.bright.buffer,
        run.masks.dark.buffer,
        run.masks.pen.buffer,
        run.masks.blur.buffer,
        run.masks.fold.buffer,
        run.masks.smooth.buffer,
        run.masks.fatlike.buffer,
        run.masks.spur.buffer,
        run.masks.smallRemoved.buffer,
        run.masks.holesFilled.buffer,
        run.masks.areaRemoved.buffer,
        run.deconvMaps[0].buffer,
        run.deconvMaps[1].buffer,
        run.deconvMaps[2].buffer,
      ];

      self.postMessage({ id, type: "result", run }, transferables);
    }
  } catch (error) {
    self.postMessage({
      id,
      type: "error",
      name: error?.name || "Error",
      message: error?.message || String(error),
    });
  }
};
