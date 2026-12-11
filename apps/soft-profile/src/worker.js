// Module Web Worker executing soft-tissue profile calibration resolution
// and geometric analysis off the main thread.
import {
  computeSoftProfileAnalysis,
  resolveCalibration,
} from "./core/softProfile.js";

self.onmessage = ({ data }) => {
  const { id, landmarks, calibrationInput } = data;
  try {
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
      message: "Evaluating soft-tissue profile planes and angles…",
    });

    const analysis = computeSoftProfileAnalysis(landmarks, calibration);

    self.postMessage({
      type: "progress",
      id,
      value: 0.95,
      message: "Preparing report and export artifacts…",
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
