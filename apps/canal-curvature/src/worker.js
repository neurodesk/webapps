// Module Web Worker executing the deterministic Canal Curvature geometry pipeline.
import { analyzeCanalCurvature } from "./core/curvature.js";

self.onmessage = ({ data }) => {
  const { id, landmarks, settings, imageCalibration, imageWidth, imageHeight } = data;
  try {
    const result = analyzeCanalCurvature(
      {
        landmarks,
        settings,
        imageCalibration,
        imageWidth,
        imageHeight,
      },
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
