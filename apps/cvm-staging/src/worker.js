// Module Web Worker executing CVM calibration resolution, C2–C4 concavity and
// body-shape morphometry, Baccetti (2005) CS1–CS6 staging, and Mito (2002) CVBA.
import { evaluateCvmStaging, resolveCalibration } from "./core/cvmStaging.js";

self.onmessage = ({ data }) => {
  const { id, landmarks, calibrationInput, options } = data;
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
