// Module Web Worker executing lateral cephalometric calibration resolution
// and multi-school orthodontic analysis off the main thread.
import {
  computeCephalometricAnalysis,
  resolveCalibration,
} from "./core/cephalometry.js";

self.onmessage = ({ data }) => {
  const { id, landmarks, calibrationInput, preset } = data;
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
      message: "Evaluating cephalometric analyses…",
    });

    const analysis = computeCephalometricAnalysis(landmarks, calibration, { preset });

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
