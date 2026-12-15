// Module Web Worker executing deterministic bitewing contact overlap quantification.
import { analyzeBitewingOverlap } from "./core/overlap.js";

self.onmessage = ({ data }) => {
  const { id, gray, width, height, contacts, calibration, settings } = data;
  try {
    const result = analyzeBitewingOverlap({
      gray,
      width,
      height,
      contacts,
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
