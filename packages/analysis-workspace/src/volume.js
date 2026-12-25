import {
  readNiftiVolumeAsync,
  parseNiftiVolumeHeader,
  writeNiftiVolume,
  affineDeterminant3,
} from "@neurodesk/webapp-components/file-io/nifti-volume";
import { decodeNiftiBuffer, readNiftiFrames } from "@neurodesk/webapp-components/file-io";
import { bestNonEmptySlice, robustDisplayWindow } from "./slice-stats.js";

export function requireGrid(first, second) {
  const dimensionsMatch = first.dims.every((n, i) => n === second.dims[i]);
  const sameSpace = first.affine.every((row, r) =>
    row.every((n, c) => Math.abs(n - second.affine[r][c]) < 1e-4)
  );
  if (!dimensionsMatch || !sameSpace)
    throw new Error("Image grids differ. Align them explicitly before measuring.");
}

export function checkLabels(values) {
  const ids = new Set();
  for (const v of values) {
    if (!Number.isInteger(v) || v < 0 || v > 65535)
      throw new Error("Choose an integer label map in the range 0–65535.");
    if (v) ids.add(v);
  }
  return [...ids].sort((a, b) => a - b);
}

function checkGeometry(v, name = "") {
  const prefix = name ? `${name}: ` : "";
  const unit = v.xyztUnits & 7;
  if (unit > 3 || v.affineSource === "fallback") {
    throw new Error(
      `${prefix}Physical measurements need a coded NIfTI affine (sform or qform) and valid spatial units (mm, m, or µm).`
    );
  }
  if (v.affine.flat().some((x) => !Number.isFinite(x)) || Math.abs(affineDeterminant3(v.affine)) < 1e-12)
    throw new Error(`${prefix}Invalid spatial transform.`);
  return v;
}

export function volumeWarnings(volumes) {
  const list = Array.isArray(volumes) ? volumes.filter(Boolean) : [volumes].filter(Boolean);
  const warnings = [];
  const unitless = list.filter((v) => v.assumedUnitsMm);
  if (unitless.length) {
    const names = unitless.map((v) => v.fileName).filter(Boolean);
    warnings.push(
      names.length
        ? `Spatial units unspecified (xyzt_units=0) in ${names.join(", ")}; assumed millimetres.`
        : "Spatial units unspecified (xyzt_units=0); assumed millimetres."
    );
  }
  const nanTotal = list.reduce((sum, v) => sum + (v.nanCount || 0), 0);
  if (nanTotal > 0) {
    warnings.push(`Excluded ${nanTotal} NaN ${nanTotal === 1 ? "voxel" : "voxels"}.`);
  }
  return warnings;
}

export async function volume(file, reference) {
  const raw = await readNiftiVolumeAsync(await file.arrayBuffer(), {
    maxVoxels: 64 * 1024 * 1024,
    allowSingleSlice: true,
    allowNaN: true,
  });
  const v = checkGeometry(raw, file?.name);
  if (reference) requireGrid(reference, v);
  return {
    ...v,
    fileName: file?.name || "",
    assumedUnitsMm: (v.xyztUnits & 7) === 0,
  };
}

export async function series(file) {
  const bytes = await decodeNiftiBuffer(await file.arrayBuffer(), { maxBytes: 512 * 1024 * 1024 });
  const geometry = checkGeometry(parseNiftiVolumeHeader(bytes), file?.name);
  const dims = geometry.dims;
  if (
    dims[0] !== 4 ||
    dims.slice(1, 5).some((n) => n < 1) ||
    dims.slice(1, 5).reduce((a, b) => a * b, 1) > 128 * 1024 * 1024
  )
    throw new Error("Choose a 4D NIfTI series of up to 128 million samples.");
  const { data, frames } = readNiftiFrames(bytes);
  let nanCount = 0;
  for (let i = 0; i < data.length; i++) {
    const v = data[i];
    if (Number.isNaN(v)) nanCount++;
    else if (!Number.isFinite(v)) {
      throw new Error(`${file?.name ? `${file.name}: ` : ""}The series contains infinite or float32-overflowing values.`);
    }
  }
  return {
    ...geometry,
    dims: dims.slice(1, 4),
    data,
    frames,
    nanCount,
    fileName: file?.name || "",
    assumedUnitsMm: (geometry.xyztUnits & 7) === 0,
  };
}

export function voxelSize({ affine }) {
  return Math.abs(affineDeterminant3(affine));
}

export function physical(affine, x, y, z) {
  return [0, 1, 2].map((r) => affine[r][0] * x + affine[r][1] * y + affine[r][2] * z + affine[r][3]);
}

export function imageResult(title, grid, data, labels = false) {
  if (!data.every(Number.isFinite)) throw new Error("Invalid or overflowing image calculation.");
  const bytes = writeNiftiVolume(
    { dims: grid.dims, affine: grid.affine, data, transforms: grid.transforms, version: grid.version },
    title
  );
  const win = labels ? null : robustDisplayWindow(data);
  const preview = {
    dims: grid.dims,
    data,
    labels,
    initial: bestNonEmptySlice(grid.dims, data, { labels, win }),
    ...(win ? { displayMin: win.min, displayMax: win.max } : {}),
  };
  return { title, bytes, extension: "nii", preview };
}
