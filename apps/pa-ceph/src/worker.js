// Module Web Worker executing PA frontal cephalometric calibration resolution
// and Grummons (1987) + Ricketts (1978, 1981) asymmetry analysis off the main thread.
import { computePaCephAnalysis, resolveCalibration } from "./core/paCeph.js";

self.onmessage = ({ data }) => {
  const { id, landmarks, calibrationInput, msrMode, viewerLeftIsPatientRight } = data;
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
