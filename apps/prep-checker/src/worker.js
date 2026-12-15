// Dedicated Web Worker for non-blocking, cancellable 3D crown preparation analysis.
import { computeCrownPrepAnalysis } from "./core/prepChecker.js";

self.onmessage = (event) => {
  try {
    const { prepMesh, opposingMesh, settings } = event.data;
    const result = computeCrownPrepAnalysis({
      prepMesh,
      opposingMesh,
      settings,
      onProgress: (fraction) => {
        self.postMessage({ type: "progress", value: fraction });
      },
    });
    self.postMessage(
      {
        type: "done",
        result: {
          app: result.app,
          version: result.version,
          disclaimer: result.disclaimer,
          settings: result.settings,
          pathAxis: result.pathAxis,
          vertexDraftDeg: result.vertexDraftDeg,
          vertexColors: result.vertexColors,
          taperPlyBytes: result.taperPlyBytes,
          metrics: result.metrics,
          quadrants: result.quadrants,
          clearance: result.clearance,
          warnings: result.warnings,
        },
      },
      [
        result.vertexDraftDeg.buffer,
        result.vertexColors.buffer,
        result.taperPlyBytes.buffer,
      ],
    );
  } catch (err) {
    self.postMessage({ type: "error", message: err?.message || String(err) });
  }
};
