/// <reference lib="webworker" />
import { inspectVolumeHeader } from "../io/volume";

self.onmessage = async ({ data }: MessageEvent<File>) => {
  try {
    const { dims, affine, format } = await inspectVolumeHeader(data);
    if (!affine.every(Number.isFinite)) throw new Error("MRI affine contains invalid coordinates");
    self.postMessage({ dims, format });
  } catch (error) {
    self.postMessage({ error: error instanceof Error ? error.message : String(error) });
  }
};
