/// <reference lib="webworker" />
import { readVolume } from "../io/volume";
import { writeNifti } from "../io/write";

self.onmessage = async ({ data }: MessageEvent<File>) => {
  try {
    const vol = await readVolume(await data.arrayBuffer());
    if (!vol.affine.every(Number.isFinite)) throw new Error("MRI affine contains invalid coordinates");
    // Build an uncompressed NIfTI-1 preview in millimetres with sform = qform = vol.affine
    // so NiiVue never decompresses untrusted gzip and renders in the exact native RAS frame used for surface export.
    const preview = writeNifti(vol.data, vol.dims, vol.affine);
    const buffer = preview.buffer as ArrayBuffer;
    (self as DedicatedWorkerGlobalScope).postMessage(
      { dims: vol.dims, format: vol.format, preview: buffer },
      [buffer],
    );
  } catch (error) {
    self.postMessage({ error: error instanceof Error ? error.message : String(error) });
  }
};
