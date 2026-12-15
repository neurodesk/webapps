// Dedicated Web Worker for non-blocking, cancellable 3D occlusal clearance mapping.
import { computeOcclusionMap } from "./core/occlusionMap.js";

self.onmessage = (event) => {
  try {
    const { upperMesh, lowerMesh, settings } = event.data;
    const result = computeOcclusionMap({
      upperMesh,
      lowerMesh,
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
          vertexColors: result.vertexColors,
          signedDistances: result.signedDistances,
          validMask: result.validMask,
          coloredPlyBytes: result.coloredPlyBytes,
          metrics: result.metrics,
          warnings: result.warnings,
        },
      },
      [
        result.vertexColors.buffer,
        result.signedDistances.buffer,
        result.validMask.buffer,
        result.coloredPlyBytes.buffer,
      ],
    );
  } catch (err) {
    self.postMessage({ type: "error", message: err?.message || String(err) });
  }
};
