// Web Worker running the RadTract parcellation and IBSI radiomics pipeline off the main thread.

import {
  MAX_AGGREGATE_VOXELS,
  MAX_SCALAR_MAPS,
  MAX_TOTAL_INPUT_BYTES,
  decodeMaskVolume,
  decodeScalarVolume,
  parseTckBuffer,
  parseTrkBuffer,
  runRadtractPipeline,
} from "./engine/pipeline.js";

function postProgress(id, fraction, message) {
  self.postMessage({ id, type: "progress", fraction, message });
}

self.addEventListener("message", async (event) => {
  const { id, type, payload } = event.data ?? {};
  if (type !== "run") return;
  try {
    postProgress(id, 0.02, "Decoding NIfTI volumes and tract inputs…");
    if (!payload?.scalarMaps?.length) {
      throw new Error("Load at least one diffusion scalar map NIfTI.");
    }
    if (payload.scalarMaps.length > MAX_SCALAR_MAPS) {
      throw new Error(`Too many scalar maps (${payload.scalarMaps.length}). At most ${MAX_SCALAR_MAPS} scalar maps are supported per run.`);
    }
    let totalBytes = (payload.tract?.buffer?.byteLength ?? 0)
      + (payload.envelope?.buffer?.byteLength ?? 0)
      + (payload.startRegion?.buffer?.byteLength ?? 0);
    for (const item of payload.scalarMaps) totalBytes += item.buffer?.byteLength ?? 0;
    if (totalBytes > MAX_TOTAL_INPUT_BYTES) {
      throw new Error(
        `Combined input payload (${(totalBytes / (1024 * 1024)).toFixed(1)} MB) exceeds the ${MAX_TOTAL_INPUT_BYTES / (1024 * 1024)} MB browser limit.`,
      );
    }

    const scalarMaps = [];
    let totalDecodedVoxels = 0;
    for (const item of payload.scalarMaps) {
      const vol = await decodeScalarVolume(item.buffer, item.name);
      totalDecodedVoxels += vol.data.length;
      if (totalDecodedVoxels > MAX_AGGREGATE_VOXELS) {
        throw new Error(
          `Aggregate scalar map size (${totalDecodedVoxels.toLocaleString()} voxels) exceeds the browser memory budget (${MAX_AGGREGATE_VOXELS.toLocaleString()} voxels).`,
        );
      }
      scalarMaps.push(vol);
    }

    let tract;
    const tName = payload.tract.name;
    if (/\.trk(\.gz)?$/i.test(tName)) {
      const parsed = await parseTrkBuffer(payload.tract.buffer);
      tract = { kind: "streamlines", name: tName, streamlines: parsed.streamlines, header: parsed.header };
    } else if (/\.tck$/i.test(tName)) {
      const parsed = parseTckBuffer(payload.tract.buffer);
      tract = { kind: "streamlines", name: tName, streamlines: parsed.streamlines, header: parsed.header };
    } else {
      const maskVol = await decodeMaskVolume(payload.tract.buffer, tName);
      tract = { kind: "mask", ...maskVol };
    }

    const envelope = payload.envelope
      ? await decodeMaskVolume(payload.envelope.buffer, payload.envelope.name)
      : null;
    const startRegion = payload.startRegion
      ? await decodeMaskVolume(payload.startRegion.buffer, payload.startRegion.name)
      : null;

    const result = await runRadtractPipeline({
      scalarMaps,
      tract,
      envelope,
      startRegion,
      ...payload.options,
      appVersion: payload.appVersion,
      onProgress: (fraction, message) => postProgress(id, 0.05 + fraction * 0.94, message),
    });

    const transfers = [result.parcellationNifti];
    if (result.displayNifti) transfers.push(result.displayNifti);
    self.postMessage(
      {
        id,
        type: "result",
        result: {
          parcellationName: result.parcellationName,
          parcellationNifti: result.parcellationNifti,
          displayNifti: result.displayNifti,
          labels: result.labels,
          numParcels: result.numParcels,
          parcellationType: result.parcellationType,
          envelopeVoxels: result.envelopeVoxels,
          reducedFibers: result.reducedFibers,
          removedSameEnd: result.removedSameEnd,
          svmConvergence: result.svmConvergence,
          maps: result.maps,
          longCsv: result.longCsv,
          wideCsv: result.wideCsv,
          jsonText: result.jsonText,
        },
      },
      transfers,
    );
  } catch (error) {
    self.postMessage({
      id,
      type: "error",
      message: error instanceof Error ? error.message : String(error),
    });
  }
});
