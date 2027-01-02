// NIfTI files that feed NiiVue only (downloads are TIFF, CSV and JSON).
import {
  displayAffine,
  displayNifti as coreDisplayNifti,
  displaySpacing as coreDisplaySpacing,
  displayWindow,
  zoneColormap,
} from "@neurodesk/microscopy-core/niivue";

export { displayAffine, zoneColormap };

/** NIfTI spacing (mm) for a voxel size in micrometres. */
export function displaySpacing({ x, y, z }) {
  return coreDisplaySpacing({ x, y, z }, 3);
}

/** A 3D volume (planes >= 1) as a NIfTI File. */
export function displayNifti(name, data, { width, height, planes, spacing, window = displayWindow(data, { highPercentile: 0.999, maxSamples: 200000 }) }) {
  return coreDisplayNifti(name, data, { width, height, planes, spacing, window });
}

/**
 * Bead overlay labels on the z maximum projection: the outline of every bead's crop box.
 * 1 = used, 2 = poor fit, 3 = rejected.
 */
export function beadOverlay(beads, { width, height }, halfBox) {
  const labels = new Uint8Array(width * height);
  for (const bead of beads) {
    const label = bead.rejection ? 3 : bead.goodFit ? 1 : 2;
    for (let d = -halfBox; d <= halfBox; d++) {
      for (const [x, y] of [[bead.peakX + d, bead.peakY - halfBox], [bead.peakX + d, bead.peakY + halfBox], [bead.peakX - halfBox, bead.peakY + d], [bead.peakX + halfBox, bead.peakY + d]]) {
        if (x >= 0 && y >= 0 && x < width && y < height) labels[y * width + x] = label;
      }
    }
  }
  return labels;
}

export const BEAD_COLORMAP = Object.freeze({
  R: [0, 70, 240, 200],
  G: [0, 200, 180, 70],
  B: [0, 90, 40, 70],
  A: [0, 255, 255, 255],
  I: [0, 1, 2, 3],
  labels: ["", "Used", "Poor fit", "Rejected"],
});

/** Iso-intensity zones (0, 10, …, 100 %) as labels 1…11 so 0 % is still drawn. */
export function zoneLabels(zones, step) {
  const out = new Uint8Array(zones.length);
  for (let i = 0; i < zones.length; i++) out[i] = Math.round(zones[i] / step) + 1;
  return out;
}
