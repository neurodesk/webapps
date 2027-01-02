// Module Web Worker executing PA frontal cephalometric calibration resolution,
// Grummons (1987) + Ricketts (1978, 1981) asymmetry analysis, and PNG encoding off the main thread.
import { encodeRgbaToPng } from "@neurodesk/dental-core/raster";
import { computePaCephAnalysis, resolveCalibration } from "./core/paCeph.js";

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

    const { landmarks, calibrationInput, msrMode, viewerLeftIsPatientRight } = data;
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
      message: "Evaluating Grummons triangles, cants, and Ricketts widths…",
    });

    const analysis = computePaCephAnalysis(landmarks, calibration, {
      msrMode,
      viewerLeftIsPatientRight,
    });

    self.postMessage({
      type: "progress",
      id,
      value: 0.95,
      message: "Preparing PA report and export artifacts…",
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
