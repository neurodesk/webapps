// Module Web Worker executing panoramic mandibular cortical & ramus asymmetry analysis off the main thread.
import { analyzeMandibleIndices } from "./core/mandible.js";

self.onmessage = ({ data }) => {
  const { id, gray, width, height, landmarks, calibration, settings } = data;
  try {
    const result = analyzeMandibleIndices({
      gray,
      width,
      height,
      landmarks,
      calibration,
      settings,
      onProgress: (value, message) => {
        self.postMessage({ type: "progress", id, value, message });
      },
    });
    self.postMessage({ type: "result", id, result });
  } catch (error) {
    self.postMessage({
      type: "error",
      id,
      message: error instanceof Error ? error.message : String(error),
    });
  }
};
