// Shared DOM-free deconvolution formatting, geometry, output naming and provenance helpers.
// Used by both the web app (apps/deconvolution) and the portable CLI (@neurodesk/deconvolution).
import { createFloat32Nifti } from "@neurodesk/webapp-components/file-io";
import { imagejDescription, writeTiffStack } from "@neurodesk/webapp-components/file-io/tiff";
import {
  createFloat32Nifti2,
  niftiGeometry as coreNiftiGeometry,
  niftiSpacingUm,
  setNiftiSpacing,
  stackNifti,
  stemName,
} from "@neurodesk/microscopy-core/niivue";

export { createFloat32Nifti2, niftiSpacingUm, setNiftiSpacing, stackNifti };

/** The form's starting values: an oil objective, widefield, green emission. */
export const DEFAULT_OPTICS = Object.freeze({
  modality: "widefield",
  na: 1.4,
  immersionIndex: 1.518,
  sampleIndex: 1.47,
  emissionNm: 520,
  excitationNm: 488,
  depthUm: 0,
});

/** Acquisition settings of each example, from its own metadata (the CZI of the confocal stack). */
export const EXAMPLE_OPTICS = Object.freeze({
  "hela-phalloidin-confocal": Object.freeze({
    modality: "confocal",
    na: 1.4,
    immersionIndex: 1.518,
    sampleIndex: 1.47,
    emissionNm: 525,
    excitationNm: 488,
    depthUm: 0,
  }),
});

/** The name stem of an input file, without .tif/.tiff/.ome.tif/.nii/.nii.gz. */
export function stem(name) {
  return stemName(name, "");
}

export function outputNames(inputName) {
  const base = stem(inputName);
  return {
    tiff: `${base}_deconvolved.tif`,
    nifti: `${base}_deconvolved.nii.gz`,
    psfTiff: `${base}_psf.tif`,
    psfNifti: `${base}_psf.nii.gz`,
    previewNifti: `${base}.nii.gz`,
  };
}

/**
 * NIfTI-1 header fields for a stack calibrated in micrometres: y-flipped to match ImageJ,
 * qform quaternion (1, 0, 0) with qfac -1 matching the sform affine.
 */
export function niftiGeometry(dims, spacingUm) {
  const { dims: d, pixDims, quatern, qoffset, affine } = coreNiftiGeometry(dims, spacingUm);
  return { dims: d, pixDims, quatern, qoffset, affine };
}

/**
 * Serializes a deconvolved estimate into NIfTI-1 or NIfTI-2 matching the input volume,
 * preserving both qform and sform verbatim unless `spacingOverridden` is true.
 * @returns {ArrayBuffer}
 */
export function deconvolvedNifti(estimate, input, spacingUm, { spacingOverridden = true } = {}) {
  if (input?.format === "nifti") {
    if (input.niftiVersion === 2 && input.niftiMeta) {
      return createFloat32Nifti2(estimate, input.niftiMeta, spacingOverridden ? spacingUm : null);
    }
    if (input.niftiHeader) {
      const base = createFloat32Nifti(estimate, input.niftiHeader);
      return spacingOverridden ? setNiftiSpacing(base, spacingUm) : base;
    }
  }
  return stackNifti(estimate, input.dims, spacingUm);
}

/** A float32 ImageJ TIFF z stack calibrated in micrometres, which Fiji and tifffile open as such. */
export function stackTiff(data, dims, spacingUm) {
  const [nz, ny, nx] = dims;
  let min = Infinity;
  let max = -Infinity;
  for (const value of data) {
    if (value < min) min = value;
    if (value > max) max = value;
  }
  const description = imagejDescription({ slices: nz, spacing: spacingUm.z, unit: "micron", min: Number.isFinite(min) ? min : 0, max: Number.isFinite(max) ? max : 0 });
  return writeTiffStack({ width: nx, height: ny, data, description, pixelSize: { x: spacingUm.x, y: spacingUm.y } });
}

/** X and y voxel sizes further apart than this (relative) are not square. */
const SQUARE_TOLERANCE = 0.01;

/**
 * Refuses pixels that are not square: the form, the PSF and the module take one lateral size.
 */
export function checkSquarePixels(spacingUm, name) {
  const { x, y } = spacingUm;
  if (x > 0 && y > 0 && Math.abs(x - y) > SQUARE_TOLERANCE * Math.max(x, y)) {
    throw new Error(`${name} has ${Number(x.toPrecision(4))} × ${Number(y.toPrecision(4))} µm pixels; this app needs square pixels. Resample x and y to one size first (Fiji: Image › Scale).`);
  }
}

/**
 * Checks a measured PSF's voxel size against the image's on all three axes: throws when an axis
 * differs by more than 5 %, and returns a warning when the PSF file records no voxel size.
 * @returns {string | null}
 */
export function checkPsfSpacing(psfSpacingUm, imageSpacingUm, name) {
  const axes = ["x", "y", "z"];
  const differs = axes.filter((axis) => psfSpacingUm[axis] > 0 && Math.abs(psfSpacingUm[axis] - imageSpacingUm[axis]) > 0.05 * imageSpacingUm[axis]);
  const describe = (spacing) => axes.map((axis) => (spacing[axis] ? Number(spacing[axis].toPrecision(4)) : "?")).join(" × ");
  if (differs.length) throw new Error(`The measured PSF's voxel size (${describe(psfSpacingUm)} µm) differs from the image's along ${differs.join(", ")}; resample it to ${describe(imageSpacingUm)} µm first.`);
  const missing = axes.filter((axis) => !(psfSpacingUm[axis] > 0));
  if (missing.length) return `${name} records no voxel size along ${missing.join(", ")}; it is taken to be on the image's ${describe(imageSpacingUm)} µm grid.`;
  return null;
}

/** Is every axis's voxel size a positive number of micrometres? */
export function spacingComplete(spacingUm) {
  return ["x", "y", "z"].every((axis) => Number.isFinite(spacingUm?.[axis]) && spacingUm[axis] > 0);
}

/** The provenance record of one run. */
export function provenance({ input, dims, spacingUm, optics, psf, settings, seconds }) {
  return {
    app: "deconvolution",
    input,
    dimensions: { x: dims[2], y: dims[1], z: dims[0] },
    voxelSizeUm: spacingUm,
    psf: psf.source === "measured"
      ? { source: "measured", file: psf.file, dimensions: psf.dims, background: psf.background }
      : { source: "Gibson-Lanni", modality: optics.modality, numericalAperture: optics.na, immersionIndex: optics.ni, sampleIndex: optics.ns, emissionNm: optics.emissionUm * 1000, excitationNm: optics.excitationUm ? optics.excitationUm * 1000 : null, depthUm: optics.depthUm, dimensions: psf.dims },
    method: settings.method === "rltv" ? "Richardson-Lucy with total variation (Dey et al. 2006)" : "Richardson-Lucy (scikit-image richardson_lucy, clip=False)",
    iterations: settings.iterations,
    tvWeight: settings.tvWeight,
    boundary: "zero outside the image (scipy.signal.convolve mode='same')",
    ...(seconds === undefined ? {} : { seconds }),
  };
}
