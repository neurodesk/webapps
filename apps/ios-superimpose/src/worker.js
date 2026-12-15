// Dedicated Web Worker for non-blocking, cancellable 3D trimmed ICP registration & wear mapping.
import { computeIosSuperimposition } from "./core/iosSuperimpose.js";

self.onmessage = (event) => {
  try {
    const { t1Mesh, t2Mesh, settings } = event.data;
    const result = computeIosSuperimposition({
      t1Mesh,
      t2Mesh,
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
          alignedT2Mesh: result.alignedT2Mesh,
          vertexColors: result.vertexColors,
          signedDistances: result.signedDistances,
          validMask: result.validMask,
          alignedStlBytes: result.alignedStlBytes,
          deviationPlyBytes: result.deviationPlyBytes,
          registration: result.registration,
          wear: result.wear,
          warnings: result.warnings,
        },
      },
      [
        result.vertexColors.buffer,
        result.signedDistances.buffer,
        result.validMask.buffer,
        result.alignedStlBytes.buffer,
        result.deviationPlyBytes.buffer,
      ],
    );
  } catch (err) {
    self.postMessage({ type: "error", message: err?.message || String(err) });
  }
};
