// NIfTI files that only feed NiiVue; downloads are TIFF and OME-Zarr.
import {
  displayNifti as coreDisplayNifti,
  displaySpacing as coreDisplaySpacing,
  displayWindow as coreDisplayWindow,
} from "@neurodesk/microscopy-core/niivue";

/** NIfTI spacing (mm) for a pixel size in micrometres, x, y and z. */
export function displaySpacing(pixelSize, dims) {
  if (dims > 2) return coreDisplaySpacing(pixelSize, 3);
  const [sx, sy] = coreDisplaySpacing(pixelSize, 2);
  return [sx, sy, sx];
}

/** The 1st and 99.5th percentiles of up to 100 000 evenly strided nonzero samples. */
export function displayWindow(data) {
  return coreDisplayWindow(data, { excludeZero: true });
}

/**
 * A 2D image or 3D stack (`shape` [nx, ny(, nz)]) as a NIfTI File for NiiVue, windowed to
 * `window` ([min, max]) or to its own nonzero percentiles.
 */
export function displayNifti(name, data, { shape, spacing, window = displayWindow(data) }) {
  return coreDisplayNifti(name, data, { shape, spacing, window });
}
