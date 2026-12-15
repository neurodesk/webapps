// Downloads of the registered sheet at MRI resolution, built from a loaded transform grid
// (src/result.js) on demand.
// Both greyscale exports use the Registered sheet panel's 1st–99th percentile window.
// Exact unwindowed float32 intensities remain in *_transform_grid.npz (mri_on_surface
// and histo_on_surface).
// Both TIFFs are on the sheet's common canvas (row 0 at the top) and are 0 off the sheet. One
// canvas pixel is one MRI voxel in x (columns) and y (rows) of load_mri's volume (histo2mri's
// create_common_canvas), so the pixel size is mri_spacing x × y. DOM-free;
// test/sheet-export.test.js covers it.
import { imagejDescription, writeTiffStack } from "@neurodesk/webapp-components/file-io/tiff";
import { histoGrey, mriGrey } from "./result.js";

/** The section stem the overlay's file name uses: section_id, or "section". */
export function sheetExportStem(grid) {
  return (grid.sectionId || "section").replace(/[^\w.-]+/g, "_");
}

/** The two downloads' file names for a grid. */
export function sheetExportNames(grid) {
  const stem = sheetExportStem(grid);
  return {
    mri: `${stem}_mri_on_sheet.tif`,
    histo: `${stem}_histo_on_sheet.tif`,
  };
}

/** One sheet pixel in millimetres: mri_spacing x (columns) by y (rows). */
export function sheetPixelSizeMm(grid) {
  return { x: grid.mriSpacing[0], y: grid.mriSpacing[1] };
}

// The resolution tags are written in millimetres (unit=mm in the ImageJ description): X/YResolution
// are rationals over 1e6, so pixels per mm keep 7 significant digits where pixels per micrometre
// of a 0.7 mm voxel would keep 4.
function sheetTiff(grid, data, { rgb = false } = {}) {
  // The viewer masks at composition time. Mask the fresh greyscale buffer here for export.
  if (!rgb) {
    for (let i = 0; i < data.length; i++) if (!grid.valid[i]) data[i] = 0;
  }
  const pixelSize = sheetPixelSizeMm(grid);
  const description = imagejDescription({ unit: "mm" });
  return writeTiffStack({ width: grid.width, height: grid.height, data, description, pixelSize, rgb });
}

/** <stem>_mri_on_sheet.tif: 8-bit greyscale MRI on the valid sheet, 0 off it. */
export function mriOnSheetTiff(grid) {
  return sheetTiff(grid, mriGrey(grid));
}

/**
 * <stem>_histo_on_sheet.tif: `stain` (RGB bytes per canvas pixel, stainColours) as 8-bit RGB on
 * the valid sheet, or without it 8-bit greyscale histology; 0 off the sheet either way.
 * @returns {{ bytes: Uint8Array, rgb: boolean }}
 */
export function histoOnSheetTiff(grid, stain = null) {
  if (!stain) return { bytes: sheetTiff(grid, histoGrey(grid)), rgb: false };
  const pixels = grid.width * grid.height;
  if (stain.length !== pixels * 3) throw new Error(`The stain colours hold ${stain.length} values, not ${pixels * 3}.`);
  const out = new Uint8Array(pixels * 3);
  for (let i = 0; i < pixels; i++) {
    if (!grid.valid[i]) continue;
    out[3 * i] = stain[3 * i];
    out[3 * i + 1] = stain[3 * i + 1];
    out[3 * i + 2] = stain[3 * i + 2];
  }
  return { bytes: sheetTiff(grid, out, { rgb: true }), rgb: true };
}
