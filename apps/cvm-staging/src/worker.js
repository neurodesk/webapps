// Module Web Worker executing CVM calibration resolution, C2–C4 concavity and
// body-shape morphometry, Baccetti (2005) CS1–CS6 staging, Mito (2002) CVBA, and PNG encoding.
import { encodeRgbaToPng } from "@neurodesk/dental-core/raster";
import { evaluateCvmStaging, resolveCalibration } from "./core/cvmStaging.js";

self.onmessage = ({ data }) => {
  const { id, action } = data;
  try {
    if (action === "encodePng") {
      const rgba = new Uint8ClampedArray(data.rgbaBuffer, data.byteOffset ?? 0, data.byteLength);
      const pngBytes = encodeRgbaToPng(rgba, data.width, data.height);
      const copy = pngBytes.byteOffset === 0 && pngBytes.byteLength === pngBytes.buffer.byteLength
        ? pngBytes
        : pngBytes.slice();
      self.postMessage(
        {
          type: "result",
          id,
          pngBuffer: copy.buffer,
        },
        [copy.buffer],
      );
      return;
    }

    const { landmarks, calibrationInput, options } = data;
    self.postMessage({
      type: "progress",
      id,
      value: 0.25,
      message: "Resolving spatial calibration…",
    });

    const calibration = resolveCalibration(calibrationInput);

    self.postMessage({
      type: "progress",
      id,
      value: 0.65,
      message: "Evaluating C2–C4 morphometry and CVM stage…",
    });

    const analysis = evaluateCvmStaging(landmarks, calibration, options);

    self.postMessage({
      type: "progress",
      id,
      value: 0.95,
      message: "Preparing tracing and report artifacts…",
    });

    self.postMessage({
      type: "result",
      id,
      result: analysis,
    });
  } catch (error) {
    self.postMessage({
      type: "error",
      id,
      message: error instanceof Error ? error.message : String(error),
    });
  }
};
