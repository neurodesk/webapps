// Module Web Worker executing deterministic alveolar bone-level analysis off the main thread.
import { analyzeBoneLevel } from "./core/boneLevel.js";

self.onmessage = ({ data }) => {
  const { id, landmarks, calibration, manualScaleOverride, settings, imageWidth, imageHeight } = data;
  try {
    const result = analyzeBoneLevel(
      { landmarks, calibration, manualScaleOverride, settings, imageWidth, imageHeight },
      {
        onProgress: (value, message) => {
          self.postMessage({ type: "progress", id, value, message });
        },
      },
    );
    self.postMessage({ type: "result", id, result });
  } catch (error) {
    self.postMessage({
      type: "error",
      id,
      message: error instanceof Error ? error.message : String(error),
    });
  }
};
