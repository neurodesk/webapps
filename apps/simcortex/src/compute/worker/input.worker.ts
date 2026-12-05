/// <reference lib="webworker" />
import { readVolume } from "../io/volume";
import { writeNifti } from "../io/write";
import { OBLIQUE_TOLERANCE_DEG, assertPreviewAffine, axisAlignedGrid, obliqueAngleDeg, previewFits, resampleToGrid } from "../../viewer/axisAligned";

self.onmessage = async ({ data }: MessageEvent<File>) => {
  try {
    const vol = await readVolume(await data.arrayBuffer());
    if (!vol.affine.every(Number.isFinite)) throw new Error("MRI affine contains invalid coordinates");
    const { dims, format } = vol;
    try {
      // NiiVue displays tilted voxel planes for oblique inputs. Resample only
      // the preview so its planes and surface contours share scanner RAS.
      assertPreviewAffine(vol.affine);
      const obliqueDegrees = obliqueAngleDeg(vol.affine);
      const grid = obliqueDegrees > OBLIQUE_TOLERANCE_DEG || !previewFits(dims)
        ? axisAlignedGrid(vol.affine, dims)
        : null;
      const preview = grid
        ? writeNifti(resampleToGrid(vol.data, dims, vol.affine, grid), grid.dims, grid.affine)
        : writeNifti(vol.data, dims, vol.affine);
      const buffer = preview.buffer as ArrayBuffer;
      (self as DedicatedWorkerGlobalScope).postMessage(
        { dims, format, preview: buffer, previewDims: grid?.dims ?? dims, obliqueDegrees, resampled: !!grid },
        [buffer],
      );
    } catch (error) {
      self.postMessage({ dims, format, previewError: error instanceof Error ? error.message : String(error) });
    }
  } catch (error) {
    self.postMessage({ error: error instanceof Error ? error.message : String(error) });
  }
};
