import { decodeNiftiBuffer, readNiftiFrames } from "@neurodesk/webapp-components/file-io";
import { parseNiftiVolumeHeader } from "@neurodesk/webapp-components/file-io/nifti-volume";

const MAX_PREVIEW_NIFTI_BYTES = 256 * 1024 * 1024;
const MAX_PREVIEW_SAMPLES = 128 * 1024 * 1024;
const MAX_PREVIEW_TABLE_ROWS = 50;
const MAX_PREVIEW_TABLE_BYTES = 256 * 1024;

const NIFTI_NAME = /\.nii(\.gz)?$/i;
const IMAGE_NAME = /\.(png|jpe?g|webp)$/i;
const TABLE_NAME = /\.(csv|tsv|txt)$/i;

function robustWindow(values) {
  let min = Infinity;
  let max = -Infinity;
  const stride = Math.max(1, Math.floor(values.length / 65536));
  const sample = [];
  for (let i = 0; i < values.length; i += stride) {
    const v = values[i];
    if (!Number.isFinite(v)) continue;
    if (v < min) min = v;
    if (v > max) max = v;
    sample.push(v);
  }
  if (!sample.length) return { min: 0, max: 1 };
  if (max <= min) return { min, max: min + 1 };
  sample.sort((a, b) => a - b);
  const lo = sample[Math.floor(sample.length * 0.01)];
  const hi = sample[Math.min(sample.length - 1, Math.floor(sample.length * 0.995))];
  return hi > lo ? { min: lo, max: hi } : { min, max };
}

function toGrayscaleUint8(data) {
  const { min, max } = robustWindow(data);
  const span = max - min || 1;
  const out = new Uint8Array(data.length);
  for (let i = 0; i < data.length; i++) {
    const v = data[i];
    const norm = Number.isFinite(v) ? (v - min) / span : 0;
    out[i] = Math.max(0, Math.min(255, Math.round(norm * 255)));
  }
  return out;
}

function bestNonEmptySlice(dims, data) {
  const [width, height, depth] = dims;
  if (depth <= 1) return 0;
  const mid = Math.floor(depth / 2);
  const plane = width * height;
  let best = mid;
  let bestScore = -1;
  for (let z = 0; z < depth; z++) {
    const off = z * plane;
    let nonZero = 0;
    for (let i = 0; i < plane; i += Math.max(1, Math.floor(plane / 1024))) {
      const v = data[off + i];
      if (Number.isFinite(v) && v !== 0) nonZero++;
    }
    if (nonZero > bestScore || (nonZero === bestScore && Math.abs(z - mid) < Math.abs(best - mid))) {
      bestScore = nonZero;
      best = z;
    }
  }
  return bestScore > 0 ? best : mid;
}

export async function decodeNiftiPreview(file, { labels = false } = {}) {
  const raw = await file.arrayBuffer();
  const bytes = await decodeNiftiBuffer(raw, { maxBytes: MAX_PREVIEW_NIFTI_BYTES });
  const headerMeta = parseNiftiVolumeHeader(bytes);
  const { data: allFrames, dims, frames } = readNiftiFrames(bytes, Float32Array);
  const voxelCount = dims[0] * dims[1] * dims[2];
  if (voxelCount < 1 || voxelCount * frames > MAX_PREVIEW_SAMPLES) {
    throw new Error("Volume exceeds preview size limit.");
  }

  let data;
  if (frames <= 1) {
    data = new Float32Array(voxelCount);
    for (let i = 0; i < voxelCount; i++) {
      const v = allFrames[i];
      data[i] = Number.isFinite(v) ? v : 0;
    }
  } else {
    // Mean absolute intensity across frames stays crisp across PET, DCE, Dixon, DWI, VFA, IR, and MOLLI
    data = new Float32Array(voxelCount);
    const inv = 1 / frames;
    for (let t = 0; t < frames; t++) {
      const base = t * voxelCount;
      for (let i = 0; i < voxelCount; i++) {
        const v = allFrames[base + i];
        if (Number.isFinite(v)) data[i] += Math.abs(v) * inv;
      }
    }
  }

  const win = labels ? null : robustWindow(data);
  return {
    kind: "slices",
    dims,
    affine: headerMeta.affine,
    frames,
    data,
    labels,
    initial: bestNonEmptySlice(dims, data),
    displayMin: win?.min,
    displayMax: win?.max,
    labelPrefix: frames > 1 ? `Input: ${file.name} (4D, ${frames} frames)` : `Input: ${file.name}`,
  };
}

function parseTablePreview(text, filename) {
  const lines = text
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .filter((line) => line.trim().length > 0);
  if (!lines.length) return null;
  const delim = lines[0].includes("\t") ? "\t" : ",";
  const split = (line) => line.split(delim).map((cell) => cell.trim().replace(/^"|"$/g, ""));
  const columns = split(lines[0]);
  if (!columns.length) return null;
  const totalRows = Math.max(0, lines.length - 1);
  const rows = lines.slice(1, 1 + MAX_PREVIEW_TABLE_ROWS).map(split);
  const note =
    totalRows > rows.length
      ? `Showing first ${rows.length} of ${totalRows} rows from ${filename}.`
      : `${totalRows} row${totalRows === 1 ? "" : "s"} loaded from ${filename}.`;
  return {
    kind: "table",
    title: `Input preview · ${filename}`,
    columns,
    rows,
    note,
  };
}

/**
 * Build a lightweight visual preview for the currently loaded inputs before analysis runs.
 * Supports 3D/4D NIfTI volumes (with optional same-grid label/mask overlay), 2D PNG/JPEG/WebP
 * images, and CSV/TSV tables when no image input is present. Returns null for unsupported formats.
 */
export async function buildInputPreview(operationInputs, loadedInputs, cache = new WeakMap()) {
  const entries = Object.entries(operationInputs).filter(([role]) => loadedInputs[role]?.length > 0);
  if (!entries.length) return null;

  const isNiftiFile = (file) => NIFTI_NAME.test(file?.name || "");
  const isImageFile = (file) => IMAGE_NAME.test(file?.name || "");
  const isTableFile = (file) => TABLE_NAME.test(file?.name || "");

  // 1. Prefer primary NIfTI volume (neuro:volume), then NIfTI label-map / displacement-field
  const volumeEntry =
    entries.find(([, spec]) => spec.type === "neuro:volume" && spec.formats?.includes("nifti")) ??
    entries.find(([role, spec]) => (spec.type === "neuro:label-map" || spec.type === "neuro:displacement-field") && isNiftiFile(loadedInputs[role][0]));

  if (volumeEntry) {
    const [primaryRole, primarySpec] = volumeEntry;
    const primaryFile = loadedInputs[primaryRole][0];
    if (primaryFile && isNiftiFile(primaryFile)) {
      const primaryIsLabel = primarySpec.type === "neuro:label-map";
      let primary = cache.get(primaryFile);
      if (!primary) {
        primary = await decodeNiftiPreview(primaryFile, { labels: primaryIsLabel });
        cache.set(primaryFile, primary);
      }

      // If a matching-grid 3D mask/label-map is also loaded alongside a scalar volume, overlay it cleanly
      if (!primaryIsLabel) {
        const overlayEntry = entries.find(
          ([role, spec]) => role !== primaryRole && spec.type === "neuro:label-map" && isNiftiFile(loadedInputs[role][0])
        );
        if (overlayEntry) {
          const [overlayRole] = overlayEntry;
          const overlayFile = loadedInputs[overlayRole][0];
          try {
            let overlay = cache.get(overlayFile);
            if (!overlay) {
              overlay = await decodeNiftiPreview(overlayFile, { labels: true });
              cache.set(overlayFile, overlay);
            }
            const sameDims = primary.dims.every((n, i) => n === overlay.dims[i]);
            const sameAffine =
              Array.isArray(primary.affine) &&
              Array.isArray(overlay.affine) &&
              primary.affine.every((row, r) => row.every((n, c) => Math.abs(n - overlay.affine[r][c]) < 1e-4));
            if (sameDims && sameAffine) {
              return {
                kind: "slices",
                dims: primary.dims,
                data: overlay.data,
                labels: true,
                overlayAlpha: 0.3,
                background: toGrayscaleUint8(primary.data),
                initial: primary.initial,
                labelPrefix: `${primary.labelPrefix} + ${overlayFile.name}`,
              };
            }
          } catch {
            // Fall back to showing the primary volume alone if overlay cannot be decoded
          }
        }
      }
      return primary;
    }
  }

  // 2. Standard 2D browser images (PNG / JPEG / WebP)
  const imageEntry = entries.find(([role]) => isImageFile(loadedInputs[role][0]));
  if (imageEntry) {
    const file = loadedInputs[imageEntry[0]][0];
    return { kind: "image", file, labelPrefix: `Input: ${file.name}` };
  }

  // 3. Tabular CSV/TSV preview when no image/volume input is present
  const tableEntry = entries.find(([role, spec]) => spec.type === "neuro:table" && isTableFile(loadedInputs[role][0]));
  if (tableEntry) {
    const file = loadedInputs[tableEntry[0]][0];
    let parsed = cache.get(file);
    if (!parsed) {
      const slice = file.slice(0, MAX_PREVIEW_TABLE_BYTES);
      parsed = parseTablePreview(await slice.text(), file.name);
      if (parsed) cache.set(file, parsed);
    }
    return parsed;
  }

  return null;
}
