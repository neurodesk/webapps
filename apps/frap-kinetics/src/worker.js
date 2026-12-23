// Dedicated Web Worker for FRAP Kinetics inspection and analysis.
import { formatCurvesCsv, formatMetricsCsv } from "@neurodesk/frap-kinetics";
import { analyzeFrapBuffers, inspectFrapInput } from "./io.js";

self.onmessage = async (event) => {
  const { id, type, payload } = event.data;
  try {
    if (type === "inspect") {
      const info = await inspectFrapInput(payload);
      const transfers = [];
      if (info.previewFrames?.buffer) transfers.push(info.previewFrames.buffer);
      if (info.timeSec?.buffer) transfers.push(info.timeSec.buffer);
      if (info.bleach?.buffer) transfers.push(info.bleach.buffer);
      if (info.reference?.buffer) transfers.push(info.reference.buffer);
      if (info.background?.buffer) transfers.push(info.background.buffer);
      self.postMessage({ id, ok: true, result: info }, transfers);
      return;
    }

    if (type === "analyze") {
      self.postMessage({ id, progress: 0.15, message: "Decoding input…" });
      const { result, movieFrames, maskTiffBytes } = await analyzeFrapBuffers(payload);
      self.postMessage({ id, progress: 0.85, message: "Formatting exports…" });
      const metricsCsv = formatMetricsCsv(result);
      const curvesCsv = formatCurvesCsv(result);
      const maskBytesCopy = maskTiffBytes ? new Uint8Array(maskTiffBytes) : null;
      const transfers = [];
      if (movieFrames?.buffer) transfers.push(movieFrames.buffer);
      if (result.bitmask?.buffer) transfers.push(result.bitmask.buffer);
      if (maskBytesCopy?.buffer) transfers.push(maskBytesCopy.buffer);
      self.postMessage(
        {
          id,
          ok: true,
          result: {
            analysis: result,
            metricsCsv,
            curvesCsv,
            movieFrames,
            maskTiffBytes: maskBytesCopy,
          },
        },
        transfers,
      );
      return;
    }

    throw new Error(`Unknown worker action "${type}".`);
  } catch (err) {
    self.postMessage({ id, ok: false, error: err?.message ?? String(err) });
  }
};
