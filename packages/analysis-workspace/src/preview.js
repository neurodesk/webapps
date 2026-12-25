import { decodeNiftiBuffer, readNiftiFrames } from "@neurodesk/webapp-components/file-io";
import { parseNiftiVolumeHeader } from "@neurodesk/webapp-components/file-io/nifti-volume";
import { bestNonEmptySlice, robustDisplayWindow } from "./slice-stats.js";
import { detectSeparator } from "./tables.js";

let tiffModulePromise;
function loadTiffModule() {
  return (tiffModulePromise ??= import("@neurodesk/webapp-components/file-io/tiff"));
}

const MAX_PREVIEW_NIFTI_BYTES = 256 * 1024 * 1024;
const MAX_PREVIEW_SAMPLES = 128 * 1024 * 1024;
const MAX_PREVIEW_TABLE_ROWS = 50;
const MAX_PREVIEW_TABLE_BYTES = 256 * 1024;

const NIFTI_NAME = /\.nii(\.gz)?$/i;
const TIFF_NAME = /\.tiff?$/i;
const IMAGE_NAME = /\.(png|jpe?g|webp)$/i;
const TABLE_NAME = /\.(csv|tsv|txt)$/i;
const NATURAL_COLLATOR = new Intl.Collator("en", { numeric: true });

function isNiftiFile(file) {
  return NIFTI_NAME.test(file?.name || "");
}

function isTiffFile(file) {
  return TIFF_NAME.test(file?.name || "");
}

function isImageFile(file) {
  return IMAGE_NAME.test(file?.name || "");
}

function isTableFile(file) {
  return TABLE_NAME.test(file?.name || "");
}

function toGrayscaleUint8(data) {
  const { min, max } = robustDisplayWindow(data);
  const span = max - min || 1;
  const out = new Uint8Array(data.length);
  for (let i = 0; i < data.length; i++) {
    const v = data[i];
    const norm = Number.isFinite(v) ? (v - min) / span : 0;
    out[i] = Math.max(0, Math.min(255, Math.round(norm * 255)));
  }
  return out;
}

function sanitizeValues(source, labels) {
  const out = new Float32Array(source.length);
  for (let i = 0; i < source.length; i++) {
    const v = source[i];
    if (!Number.isFinite(v)) {
      out[i] = 0;
    } else if (labels) {
      const rounded = Math.round(v);
      out[i] = Math.abs(v - rounded) <= 1e-4 ? rounded : v;
    } else {
      out[i] = v;
    }
  }
  return out;
}

function sliceHasNonZero(dims, data, z) {
  const plane = dims[0] * dims[1];
  const off = z * plane;
  for (let i = 0; i < plane; i++) {
    const v = data[off + i];
    if (Number.isFinite(v) && v !== 0) return true;
  }
  return false;
}

function firstNonEmptySlice(dims, data) {
  const depth = dims[2];
  for (let z = 0; z < depth; z++) {
    if (sliceHasNonZero(dims, data, z)) return z;
  }
  return 0;
}

function getCached(cache, file, key) {
  const entry = cache.get(file);
  if (!entry) return undefined;
  return entry instanceof Map ? entry.get(key) : key === "single" ? entry : undefined;
}

function setCached(cache, file, key, value) {
  let entry = cache.get(file);
  if (!(entry instanceof Map)) {
    entry = new Map(entry ? [["single", entry]] : []);
    cache.set(file, entry);
  }
  entry.set(key, value);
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
  let selectedFrame = 0;
  if (frames <= 1) {
    data = sanitizeValues(allFrames.subarray(0, voxelCount), labels);
  } else if (labels) {
    for (let t = 0; t < frames; t++) {
      const base = t * voxelCount;
      let found = false;
      for (let i = 0; i < voxelCount; i++) {
        const v = allFrames[base + i];
        if (Number.isFinite(v) && v !== 0) {
          found = true;
          break;
        }
      }
      if (found) {
        selectedFrame = t;
        break;
      }
    }
    const base = selectedFrame * voxelCount;
    data = sanitizeValues(allFrames.subarray(base, base + voxelCount), true);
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

  const win = labels ? null : robustDisplayWindow(data);
  const labelPrefix =
    frames > 1
      ? labels
        ? `Input: ${file.name} (4D, frame ${selectedFrame + 1}/${frames})`
        : `Input: ${file.name} (4D, ${frames} frames)`
      : `Input: ${file.name}`;
  return {
    kind: "slices",
    dims,
    affine: headerMeta.affine,
    frames,
    data,
    labels,
    initial: bestNonEmptySlice(dims, data, { labels, win }),
    displayMin: win?.min,
    displayMax: win?.max,
    labelPrefix,
  };
}

async function decodeSingleTiffBuffer(buffer, { labels = false, firstPageOnly = false } = {}) {
  const { openTiffPlanes, openTiffStackPages, readTiffStack } = await loadTiffModule();
  try {
    if (firstPageOnly) {
      const stack = await openTiffStackPages(buffer, { rgb: "mean" });
      const { width, height, pages } = stack;
      const planeSize = width * height;
      if (width < 1 || height < 1 || pages < 1 || planeSize > MAX_PREVIEW_SAMPLES || planeSize * 4 > MAX_PREVIEW_NIFTI_BYTES) {
        throw new Error("TIFF exceeds preview size limit.");
      }
      const raw = await stack.readPage(0);
      return { width, height, pages: 1, data: sanitizeValues(raw, labels) };
    }
    const stack = await readTiffStack(buffer, {
      maxBytes: MAX_PREVIEW_NIFTI_BYTES,
      Type: Float32Array,
      rgb: "mean",
    });
    const { width, height, pages, data: raw } = stack;
    const total = width * height * pages;
    if (width < 1 || height < 1 || pages < 1 || total > MAX_PREVIEW_SAMPLES) {
      throw new Error("TIFF exceeds preview size limit.");
    }
    return { width, height, pages, data: sanitizeValues(raw, labels) };
  } catch (stackError) {
    const opened = await openTiffPlanes(buffer, { pageLimit: 1, palette: labels ? "index" : "rgb" });
    if (!opened.pages.length) throw stackError;
    if (opened.decodedBytes() > MAX_PREVIEW_NIFTI_BYTES) {
      throw new Error("TIFF exceeds preview size limit.");
    }
    const { width, height } = opened.pages[0];
    const planeSize = width * height;
    if (width < 1 || height < 1 || planeSize > MAX_PREVIEW_SAMPLES) {
      throw new Error("TIFF exceeds preview size limit.");
    }
    const [pagePlanes] = await opened.readPlanes();
    if (!pagePlanes?.length) throw stackError;
    let plane;
    if (
      !labels &&
      pagePlanes.length >= 3 &&
      pagePlanes[0].kind === "red" &&
      pagePlanes[1].kind === "green" &&
      pagePlanes[2].kind === "blue"
    ) {
      plane = new Float32Array(planeSize);
      const r = pagePlanes[0].data;
      const g = pagePlanes[1].data;
      const b = pagePlanes[2].data;
      for (let i = 0; i < planeSize; i++) {
        const v = (r[i] + g[i] + b[i]) / 3;
        plane[i] = Number.isFinite(v) ? v : 0;
      }
    } else {
      plane = sanitizeValues(pagePlanes[0].data, labels);
    }
    return { width, height, pages: 1, data: plane };
  }
}

export async function decodeTiffPreview(files, { labels = false } = {}) {
  const list = Array.isArray(files) ? files : files ? [files] : [];
  if (!list.length) throw new Error("No TIFF files provided.");

  if (list.length === 1) {
    const file = list[0];
    if (file.size > MAX_PREVIEW_NIFTI_BYTES) {
      throw new Error("TIFF exceeds preview size limit.");
    }
    const { width, height, pages, data } = await decodeSingleTiffBuffer(await file.arrayBuffer(), { labels });
    const dims = [width, height, pages];
    const win = labels ? null : robustDisplayWindow(data);
    return {
      kind: "slices",
      dims,
      frames: pages,
      data,
      labels,
      initial: bestNonEmptySlice(dims, data, { labels, win }),
      displayMin: win?.min,
      displayMax: win?.max,
      labelPrefix: pages > 1 ? `Input: ${file.name} (${pages} planes)` : `Input: ${file.name}`,
    };
  }

  const sorted = [...list].sort((a, b) => NATURAL_COLLATOR.compare(a?.name || "", b?.name || ""));
  let totalBytes = 0;
  for (const file of sorted) {
    totalBytes += file?.size ?? 0;
    if (totalBytes > MAX_PREVIEW_NIFTI_BYTES) {
      throw new Error("TIFF series exceeds preview size limit.");
    }
  }

  const first = await decodeSingleTiffBuffer(await sorted[0].arrayBuffer(), { labels, firstPageOnly: true });
  const { width, height } = first;
  const plane = width * height;
  const count = sorted.length;
  if (plane * count > MAX_PREVIEW_SAMPLES || plane * count * 4 > MAX_PREVIEW_NIFTI_BYTES) {
    throw new Error("TIFF series exceeds preview size limit.");
  }

  const stacked = new Float32Array(plane * count);
  stacked.set(first.data.subarray(0, plane), 0);
  for (let i = 1; i < count; i++) {
    const next = await decodeSingleTiffBuffer(await sorted[i].arrayBuffer(), { labels, firstPageOnly: true });
    if (next.width !== width || next.height !== height) {
      throw new Error("TIFF frames have different dimensions.");
    }
    stacked.set(next.data.subarray(0, plane), i * plane);
  }

  const dims = [width, height, count];
  const win = labels ? null : robustDisplayWindow(stacked);
  // Time-ordered multi-file label series (e.g. cell-tracker) open on the first non-empty frame (t = 0)
  // rather than jumping to mid-sequence; single-file 3D stacks use bestNonEmptySlice.
  const initial = labels
    ? firstNonEmptySlice(dims, stacked)
    : bestNonEmptySlice(dims, stacked, { labels: false, win });
  return {
    kind: "slices",
    dims,
    frames: count,
    data: stacked,
    labels,
    initial,
    displayMin: win?.min,
    displayMax: win?.max,
    labelPrefix: `Input: ${sorted[0].name} … (${count} frames)`,
  };
}

function parseTablePreview(rawText, filename, truncated = false) {
  let text = rawText.replace(/^\uFEFF/, "");
  let explicitDelim = null;
  const sepMatch = text.match(/^sep=([;,\t])\r?\n/i);
  if (sepMatch) {
    explicitDelim = sepMatch[1];
    text = text.slice(sepMatch[0].length);
  }
  let quoted = false;
  let start = 0;
  while (start < text.length && (text[start] === "\n" || text[start] === "\r")) start++;
  let headerEnd = text.length;
  for (let i = start; i < text.length; i++) {
    const c = text[i];
    if (c === '"') {
      if (quoted && text[i + 1] === '"') i++;
      else quoted = !quoted;
    } else if (!quoted && (c === "\n" || c === "\r")) {
      headerEnd = i;
      break;
    }
  }
  const delim = explicitDelim ?? detectSeparator(text.slice(start, headerEnd));
  const parsedRows = [];
  let totalRows = 0;
  quoted = false;
  let field = "";
  let row = [];
  const limit = truncated ? text.length : text.length + 1;
  for (let i = start; i < limit; i++) {
    const c = text[i] ?? "\n";
    if (quoted) {
      if (c !== '"') {
        field += c;
      } else if (text[i + 1] === '"') {
        i++;
        field += '"';
      } else {
        quoted = false;
      }
    } else if (c === delim || c === "\n" || c === "\r") {
      row.push(field.trim());
      field = "";
      if (c !== delim) {
        if (row.some(Boolean)) {
          if (parsedRows.length <= MAX_PREVIEW_TABLE_ROWS) parsedRows.push(row);
          totalRows++;
        }
        row = [];
      }
    } else if (c === '"' && !field) {
      quoted = true;
    } else {
      field += c;
    }
  }
  if (!parsedRows.length) return null;
  const columns = parsedRows[0];
  if (!columns.length) return null;
  const dataRowCount = Math.max(0, totalRows - 1);
  const rows = parsedRows.slice(1, 1 + MAX_PREVIEW_TABLE_ROWS);
  const note = truncated
    ? `Showing the first ${rows.length} rows; the table is larger than the preview limit.`
    : dataRowCount > rows.length
    ? `Showing first ${rows.length} of ${dataRowCount} rows from ${filename}.`
    : `${dataRowCount} row${dataRowCount === 1 ? "" : "s"} loaded from ${filename}.`;
  return {
    kind: "table",
    title: `Input preview · ${filename}`,
    columns,
    rows,
    note,
  };
}

/**
 * Synchronous check for whether any currently loaded input role supports previewing.
 */
export function hasPreviewableInput(operationInputs, loadedInputs) {
  if (!operationInputs || !loadedInputs) return false;
  const entries = Object.entries(operationInputs).filter(([role]) => loadedInputs[role]?.length > 0);
  if (!entries.length) return false;
  return entries.some(([role, spec]) => {
    const file = loadedInputs[role][0];
    if (!file) return false;
    if (
      (spec.type === "neuro:volume" || spec.type === "neuro:label-map" || spec.type === "neuro:displacement-field") &&
      isNiftiFile(file)
    ) {
      return true;
    }
    if (
      (spec.type === "neuro:image" || spec.type === "neuro:volume" || spec.type === "neuro:label-map") &&
      isTiffFile(file)
    ) {
      return true;
    }
    if (isImageFile(file)) return true;
    if (spec.type === "neuro:table" && isTableFile(file)) return true;
    return false;
  });
}

function tiffCacheKey(files, labels) {
  const prefix = labels ? "tiff:labels:" : "tiff:scalar:";
  if (files.length === 1) return prefix + "single";
  const sorted = [...files].sort((a, b) => NATURAL_COLLATOR.compare(a?.name || "", b?.name || ""));
  return (
    prefix +
    sorted.length +
    ":" +
    sorted.map((f) => `${f?.name ?? ""}:${f?.size ?? 0}:${f?.lastModified ?? 0}`).join("\0")
  );
}

/**
 * Build a lightweight visual preview for the currently loaded inputs before analysis runs.
 * Supports 3D/4D NIfTI volumes (with optional same-grid label/mask overlay), 2D/3D/multi-frame
 * TIFF images and stacks, 2D PNG/JPEG/WebP images, and CSV/TSV tables when no image input is
 * present. Returns null for unsupported formats.
 */
export async function buildInputPreview(operationInputs, loadedInputs, cache = new WeakMap()) {
  const entries = Object.entries(operationInputs).filter(([role]) => loadedInputs[role]?.length > 0);
  if (!entries.length) return null;

  // 1. Prefer primary NIfTI volume (neuro:volume), then NIfTI label-map / displacement-field
  const volumeEntry =
    entries.find(([role, spec]) => spec.type === "neuro:volume" && isNiftiFile(loadedInputs[role][0])) ??
    entries.find(
      ([role, spec]) =>
        (spec.type === "neuro:label-map" || spec.type === "neuro:displacement-field") && isNiftiFile(loadedInputs[role][0])
    );

  if (volumeEntry) {
    const [primaryRole, primarySpec] = volumeEntry;
    const primaryFile = loadedInputs[primaryRole][0];
    if (primaryFile && isNiftiFile(primaryFile)) {
      const primaryIsLabel = primarySpec.type === "neuro:label-map";
      const primaryKey = primaryIsLabel ? "nifti:labels" : "nifti:scalar";
      let primary = getCached(cache, primaryFile, primaryKey);
      if (!primary) {
        primary = await decodeNiftiPreview(primaryFile, { labels: primaryIsLabel });
        setCached(cache, primaryFile, primaryKey, primary);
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
            let overlay = getCached(cache, overlayFile, "nifti:labels");
            if (!overlay) {
              overlay = await decodeNiftiPreview(overlayFile, { labels: true });
              setCached(cache, overlayFile, "nifti:labels", overlay);
            }
            const sameDims = primary.dims.every((n, i) => n === overlay.dims[i]);
            const sameAffine =
              Array.isArray(primary.affine) &&
              Array.isArray(overlay.affine) &&
              primary.affine.every((row, r) => row.every((n, c) => Math.abs(n - overlay.affine[r][c]) < 1e-4));
            if (sameDims && sameAffine) {
              const initial = sliceHasNonZero(primary.dims, overlay.data, primary.initial)
                ? primary.initial
                : overlay.initial;
              return {
                kind: "slices",
                dims: primary.dims,
                data: overlay.data,
                labels: true,
                overlayAlpha: 0.3,
                background: toGrayscaleUint8(primary.data),
                initial,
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

  // 2. TIFF images, multi-page stacks, and multi-file TIFF series
  const tiffEntry =
    entries.find(
      ([role, spec]) =>
        (spec.type === "neuro:image" || spec.type === "neuro:volume") && isTiffFile(loadedInputs[role][0])
    ) ??
    entries.find(([role, spec]) => spec.type === "neuro:label-map" && isTiffFile(loadedInputs[role][0]));

  if (tiffEntry) {
    const [primaryRole, primarySpec] = tiffEntry;
    const tiffFiles = loadedInputs[primaryRole].filter(isTiffFile);
    if (tiffFiles.length) {
      const primaryIsLabel = primarySpec.type === "neuro:label-map";
      const sortedAnchor =
        tiffFiles.length === 1
          ? tiffFiles[0]
          : [...tiffFiles].sort((a, b) => NATURAL_COLLATOR.compare(a?.name || "", b?.name || ""))[0];
      const key = tiffCacheKey(tiffFiles, primaryIsLabel);
      try {
        let primary = getCached(cache, sortedAnchor, key);
        if (!primary) {
          primary = await decodeTiffPreview(tiffFiles, { labels: primaryIsLabel });
          setCached(cache, sortedAnchor, key, primary);
        }
        if (!primaryIsLabel) {
          const overlayEntry = entries.find(
            ([role, spec]) =>
              role !== primaryRole && spec.type === "neuro:label-map" && isTiffFile(loadedInputs[role][0])
          );
          if (overlayEntry) {
            const overlayFiles = loadedInputs[overlayEntry[0]].filter(isTiffFile);
            if (overlayFiles.length === 1) {
              try {
                const overlayKey = tiffCacheKey(overlayFiles, true);
                let overlay = getCached(cache, overlayFiles[0], overlayKey);
                if (!overlay) {
                  overlay = await decodeTiffPreview(overlayFiles, { labels: true });
                  setCached(cache, overlayFiles[0], overlayKey, overlay);
                }
                if (primary.dims.every((n, i) => n === overlay.dims[i])) {
                  const initial = sliceHasNonZero(primary.dims, overlay.data, primary.initial)
                    ? primary.initial
                    : overlay.initial;
                  return {
                    kind: "slices",
                    dims: primary.dims,
                    data: overlay.data,
                    labels: true,
                    overlayAlpha: 0.3,
                    background: toGrayscaleUint8(primary.data),
                    initial,
                    labelPrefix: `${primary.labelPrefix} + ${overlayFiles[0].name}`,
                  };
                }
              } catch {
                // Fall back to showing the primary TIFF alone if overlay cannot be decoded
              }
            }
          }
        }
        return primary;
      } catch {
        // Fall through if the TIFF cannot be decoded for preview
      }
    }
  }

  // 3. Standard 2D browser images (PNG / JPEG / WebP)
  const imageEntry = entries.find(([role]) => isImageFile(loadedInputs[role][0]));
  if (imageEntry) {
    const file = loadedInputs[imageEntry[0]][0];
    return { kind: "image", file, labelPrefix: `Input: ${file.name}` };
  }

  // 4. Tabular CSV/TSV preview when no image/volume input is present
  const tableEntry = entries.find(([role, spec]) => spec.type === "neuro:table" && isTableFile(loadedInputs[role][0]));
  if (tableEntry) {
    const file = loadedInputs[tableEntry[0]][0];
    let parsed = getCached(cache, file, "table");
    if (!parsed) {
      const slice = file.slice(0, MAX_PREVIEW_TABLE_BYTES);
      parsed = parseTablePreview(await slice.text(), file.name, file.size > MAX_PREVIEW_TABLE_BYTES);
      if (parsed) setCached(cache, file, "table", parsed);
    }
    return parsed;
  }

  return null;
}
