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

const UNITLESS_WARNING = "Spatial units unspecified (xyzt_units=0); assumed millimetres.";
const UNITLESS_PREFIX = "Spatial units unspecified (xyzt_units=0) in ";
const UNITLESS_SUFFIX = "; assumed millimetres.";

async function readPrefixBytes(buffer, maxBytes) {
  const bytes = new Uint8Array(buffer);
  if (bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b && typeof DecompressionStream === "function") {
    const stream = new Blob([buffer]).stream().pipeThrough(new DecompressionStream("gzip"));
    const reader = stream.getReader();
    const out = new Uint8Array(maxBytes);
    let offset = 0;
    try {
      while (offset < maxBytes) {
        const { value, done } = await reader.read();
        if (done) break;
        const take = Math.min(value.byteLength, maxBytes - offset);
        out.set(value.subarray(0, take), offset);
        offset += take;
      }
    } catch {
      return null;
    } finally {
      await reader.cancel().catch(() => {});
    }
    return out.subarray(0, offset);
  }
  return bytes.subarray(0, Math.min(bytes.length, maxBytes));
}

/** True when `buffer` is a NIfTI-1 file (.nii or .nii.gz) with unspecified spatial units (xyzt_units & 7 === 0). */
export async function hasUnspecifiedSpatialUnits(buffer) {
  const head = await readPrefixBytes(buffer, 348);
  if (!head || head.byteLength < 348) return false;
  const view = new DataView(head.buffer, head.byteOffset, head.byteLength);
  const le = view.getInt32(0, true) === 348;
  const be = !le && view.getInt32(0, false) === 348;
  if (!le && !be) return false;
  const magic = String.fromCharCode(head[344], head[345], head[346], head[347]);
  if (magic !== "n+1\0" && magic !== "ni1\0") return false;
  return (head[123] & 7) === 0;
}

/** Remove input filenames from unitless-header warnings so run records remain filename-free. */
export function stripUnitlessWarningFileNames(text) {
  if (typeof text !== "string" || !text.includes(UNITLESS_PREFIX)) return text;
  let out = "";
  let pos = 0;
  while (pos < text.length) {
    const start = text.indexOf(UNITLESS_PREFIX, pos);
    if (start === -1) {
      out += text.slice(pos);
      break;
    }
    const end = text.indexOf(UNITLESS_SUFFIX, start + UNITLESS_PREFIX.length);
    out += text.slice(pos, start) + UNITLESS_WARNING;
    // Without a terminator the rest of the message may still be a filename.
    if (end === -1) break;
    pos = end + UNITLESS_SUFFIX.length;
  }
  return out;
}

function countNanVoxels(list) {
  const withNaN = list.filter((v) => (v.nanCount || 0) > 0);
  if (!withNaN.length) return 0;
  if (withNaN.length === 1) return withNaN[0].nanCount;
  const gridSize = withNaN[0].dims ? withNaN[0].dims[0] * withNaN[0].dims[1] * withNaN[0].dims[2] : 0;
  const sameGrid =
    gridSize > 0 &&
    withNaN.every((v) => v.data && v.dims && v.dims[0] * v.dims[1] * v.dims[2] === gridSize);
  if (!sameGrid) return withNaN.reduce((sum, v) => sum + v.nanCount, 0);
  let union = 0;
  for (let i = 0; i < gridSize; i++) {
    for (const v of withNaN) {
      const frames = v.frames || 1;
      let hit = false;
      for (let t = 0; t < frames; t++) {
        if (Number.isNaN(v.data[t * gridSize + i])) {
          hit = true;
          break;
        }
      }
      if (hit) {
        union++;
        break;
      }
    }
  }
  return union;
}

export function volumeWarnings(volumes, { includeFileNames = true } = {}) {
  const list = Array.isArray(volumes) ? volumes.filter(Boolean) : [volumes].filter(Boolean);
  const warnings = [];
  const unitless = list.filter((v) => v.assumedUnitsMm);
  if (unitless.length) {
    const names = includeFileNames ? [...new Set(unitless.map((v) => v.fileName).filter(Boolean))] : [];
    warnings.push(
      names.length
        ? `Spatial units unspecified (xyzt_units=0) in ${names.join(", ")}; assumed millimetres.`
        : UNITLESS_WARNING
    );
  }
  const nanTotal = countNanVoxels(list);
  if (nanTotal > 0) {
    warnings.push(`Excluded ${nanTotal} NaN ${nanTotal === 1 ? "voxel" : "voxels"}.`);
  }
  return warnings;
}

export async function volume(file, reference = null, { allowNaN = false, allowSingleSlice = false } = {}) {
  let raw;
  try {
    raw = await readNiftiVolumeAsync(await file.arrayBuffer(), {
      maxVoxels: 64 * 1024 * 1024,
      allowSingleSlice,
      allowNaN,
    });
  } catch (error) {
    if (file?.name && error instanceof Error && !error.message.startsWith(`${file.name}: `)) {
      throw new Error(`${file.name}: ${error.message}`);
    }
    throw error;
  }
  const v = checkGeometry(raw, file?.name);
  if (reference) requireGrid(reference, v);
  return {
    ...v,
    fileName: file?.name || "",
    assumedUnitsMm: (v.xyztUnits & 7) === 0,
  };
}

export async function series(file, { allowNaN = false } = {}) {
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
  const prefix = file?.name ? `${file.name}: ` : "";
  const voxelCount = dims[1] * dims[2] * dims[3];
  let nanCount = 0;
  for (let i = 0; i < voxelCount; i++) {
    let hasNaN = false;
    for (let t = 0; t < frames; t++) {
      const v = data[t * voxelCount + i];
      if (Number.isNaN(v)) {
        hasNaN = true;
      } else if (!Number.isFinite(v)) {
        throw new Error(`${prefix}The series contains infinite or float32-overflowing values.`);
      }
    }
    if (hasNaN) {
      if (!allowNaN) throw new Error(`${prefix}The series contains non-finite values.`);
      nanCount++;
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
