// Pure-JS BIDS inventory and NIfTI orthogonal mid-slice preview renderer.
// Uses only existing dependencies (fflate + @neurodesk/webapp-components/file-io/nifti).
import { Gunzip } from "fflate";
import { isGzipped, parseNiftiHeader } from "@neurodesk/webapp-components/file-io/nifti";

const BYTES_PER_VOXEL = Object.freeze({
  2: 1,
  4: 2,
  8: 4,
  16: 4,
  64: 8,
  256: 1,
  512: 2,
  768: 4,
});

const MODALITY_ORDER = Object.freeze({
  anat: 0,
  func: 1,
  fmap: 2,
  dwi: 3,
  other: 4,
});

const MAX_PREVIEW_VOXELS = 64 * 1024 * 1024;
const GUNZIP_CHUNK_BYTES = 65536;

function toUint8(bufferLike) {
  if (bufferLike instanceof Uint8Array) return bufferLike;
  if (bufferLike instanceof ArrayBuffer) return new Uint8Array(bufferLike);
  if (ArrayBuffer.isView(bufferLike)) {
    return new Uint8Array(bufferLike.buffer, bufferLike.byteOffset, bufferLike.byteLength);
  }
  throw new Error("Expected an ArrayBuffer or typed array.");
}

function isNiftiPath(path) {
  return /\.nii(\.gz)?$/i.test(path);
}

function suffixOf(name) {
  const stem = name.replace(/\.nii(\.gz)?$/i, "").replace(/\.[^.]+$/, "");
  return stem.split("_").at(-1) || "";
}

function modalityOf(relPath) {
  const parts = relPath.split("/");
  const found = parts.find((part) => part in MODALITY_ORDER && part !== "other");
  if (found) return found;
  const suffix = suffixOf(parts.at(-1) || "").toLowerCase();
  if (["t1w", "t2w", "flair", "t1wrms", "unit1", "mp2rage", "pdw", "t2starw"].includes(suffix)) return "anat";
  if (["bold", "sbref"].includes(suffix)) return "func";
  if (["epi", "phasediff", "magnitude", "magnitude1", "magnitude2", "phase1", "phase2", "fieldmap"].includes(suffix)) return "fmap";
  if (suffix === "dwi") return "dwi";
  return "other";
}

export function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return "—";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function formatDimensions(dims, frames = 1) {
  const base = dims.join("×");
  return frames > 1 ? `${base} × ${frames}` : base;
}

/**
 * Summarize a loaded BIDS dataset array of [relativePath, File] pairs.
 */
export function summarizeBidsDataset(dataset) {
  const subjects = new Set();
  const scans = [];
  let ancillaryCount = 0;

  for (const [relPath, file] of dataset) {
    const parts = relPath.split("/");
    const subject = parts.find((part) => part.startsWith("sub-")) || "";
    const session = parts.find((part) => part.startsWith("ses-")) || "";
    if (subject) subjects.add(subject);

    if (isNiftiPath(relPath)) {
      const name = parts.at(-1) || file.name;
      scans.push({
        path: relPath,
        name,
        subject,
        session,
        modality: modalityOf(relPath),
        suffix: suffixOf(name),
        sizeBytes: file?.size ?? 0,
        file,
      });
    } else {
      ancillaryCount += 1;
    }
  }

  scans.sort((a, b) => {
    const modDiff = (MODALITY_ORDER[a.modality] ?? 9) - (MODALITY_ORDER[b.modality] ?? 9);
    if (modDiff !== 0) return modDiff;
    return a.path.localeCompare(b.path);
  });

  return {
    subjects: [...subjects].sort(),
    totalFiles: dataset.length,
    scans,
    ancillaryCount,
  };
}

function scanPriority(scan) {
  const suffix = (scan.suffix || "").toLowerCase();
  if (scan.modality === "anat" && suffix === "t1w") return 0;
  if (scan.modality === "anat") return 1;
  if (scan.modality === "func" && suffix === "bold") return 2;
  if (scan.modality === "func") return 3;
  return 4;
}

/**
 * Choose the primary scan to preview before running: T1w under anat/ first,
 * falling back to other anat, then BOLD under func/, then the first NIfTI.
 */
export function selectPreviewScan(scans) {
  if (!scans?.length) return null;
  let best = scans[0];
  let bestScore = scanPriority(best);
  for (let index = 1; index < scans.length; index += 1) {
    const candidate = scans[index];
    const score = scanPriority(candidate);
    if (score < bestScore) {
      best = candidate;
      bestScore = score;
    }
  }
  return best;
}

function readGzipPrefix(compressed, targetBytes) {
  const chunks = [];
  let collected = 0;
  const gunzip = new Gunzip((chunk) => {
    chunks.push(chunk);
    collected += chunk.byteLength;
  });

  let offset = 0;
  while (offset < compressed.byteLength && collected < targetBytes) {
    const end = Math.min(offset + GUNZIP_CHUNK_BYTES, compressed.byteLength);
    gunzip.push(compressed.subarray(offset, end), end >= compressed.byteLength);
    offset = end;
  }

  const out = new Uint8Array(Math.min(collected, targetBytes));
  let written = 0;
  for (const chunk of chunks) {
    const remaining = out.byteLength - written;
    if (remaining <= 0) break;
    const take = Math.min(remaining, chunk.byteLength);
    out.set(chunk.subarray(0, take), written);
    written += take;
  }
  return { bytes: out, gunzip, chunks, collected, offset };
}

function continueGzipPrefix(state, compressed, targetBytes) {
  let { collected, offset } = state;
  const { chunks, gunzip } = state;
  // Re-attach handler closure via the existing chunks array (already updated by gunzip).
  while (offset < compressed.byteLength && collected < targetBytes) {
    const end = Math.min(offset + GUNZIP_CHUNK_BYTES, compressed.byteLength);
    gunzip.push(compressed.subarray(offset, end), end >= compressed.byteLength);
    offset = end;
    collected = chunks.reduce((sum, item) => sum + item.byteLength, 0);
  }
  if (collected < targetBytes) {
    throw new Error("NIfTI voxel data is truncated.");
  }
  const out = new Uint8Array(targetBytes);
  let written = 0;
  for (const chunk of chunks) {
    const remaining = targetBytes - written;
    if (remaining <= 0) break;
    const take = Math.min(remaining, chunk.byteLength);
    out.set(chunk.subarray(0, take), written);
    written += take;
  }
  return out;
}

function readRawVoxel(view, dataStart, index, datatype, littleEndian) {
  switch (datatype) {
    case 2: return view.getUint8(dataStart + index);
    case 4: return view.getInt16(dataStart + index * 2, littleEndian);
    case 8: return view.getInt32(dataStart + index * 4, littleEndian);
    case 16: return view.getFloat32(dataStart + index * 4, littleEndian);
    case 64: return view.getFloat64(dataStart + index * 8, littleEndian);
    case 256: return view.getInt8(dataStart + index);
    case 512: return view.getUint16(dataStart + index * 2, littleEndian);
    case 768: return view.getUint32(dataStart + index * 4, littleEndian);
    default: throw new Error(`Unsupported NIfTI datatype: ${datatype}`);
  }
}

export function computeRobustWindow(data) {
  const total = data.length;
  const step = Math.max(1, Math.floor(total / 100000));
  const nonZero = [];
  const finite = [];
  for (let i = 0; i < total; i += step) {
    const v = data[i];
    if (!Number.isFinite(v)) continue;
    finite.push(v);
    if (v !== 0) nonZero.push(v);
  }
  if (!finite.length) return [0, 1];
  const sample = nonZero.length >= Math.max(16, finite.length * 0.02) ? nonZero : finite;
  sample.sort((a, b) => a - b);
  const lo = sample[Math.floor((sample.length - 1) * 0.02)];
  const hi = sample[Math.floor((sample.length - 1) * 0.98)];
  if (hi > lo) return [lo, hi];
  const min = sample[0];
  const max = sample[sample.length - 1];
  return max > min ? [min, max] : [min, min + 1];
}

/**
 * Decode volume 0 of a 3D or 4D NIfTI-1 (.nii or .nii.gz) buffer into Float32Array
 * with robust p2-p98 intensity windowing, decompressing only the bytes needed for volume 0.
 */
export function decodeNiftiPreview(bufferLike) {
  const input = toUint8(bufferLike);
  if (input.byteLength < 16) throw new Error("Input is too small to be a NIfTI image.");

  let rawBytes;
  let header;
  if (isGzipped(input)) {
    const state = readGzipPrefix(input, 352);
    header = parseNiftiHeader(state.bytes);
    const stride = BYTES_PER_VOXEL[header.datatype];
    if (!stride) throw new Error(`Unsupported NIfTI datatype: ${header.datatype}`);
    const nx = header.nx;
    const ny = header.ny;
    const nz = Math.max(1, header.nz);
    const totalVoxels = nx * ny * nz;
    if (nx < 1 || ny < 1 || nz < 1 || !Number.isSafeInteger(totalVoxels) || totalVoxels > MAX_PREVIEW_VOXELS) {
      throw new Error("Unsupported NIfTI dimensions for preview.");
    }
    const dataStart = Math.ceil(header.voxOffset);
    if (!Number.isSafeInteger(dataStart) || dataStart < 348) {
      throw new Error("Invalid NIfTI voxel offset.");
    }
    rawBytes = continueGzipPrefix(state, input, dataStart + totalVoxels * stride);
  } else {
    header = parseNiftiHeader(input);
    rawBytes = input;
  }

  const stride = BYTES_PER_VOXEL[header.datatype];
  if (!stride) throw new Error(`Unsupported NIfTI datatype: ${header.datatype}`);
  const nx = header.nx;
  const ny = header.ny;
  const nz = Math.max(1, header.nz);
  const totalVoxels = nx * ny * nz;
  if (nx < 1 || ny < 1 || nz < 1 || !Number.isSafeInteger(totalVoxels) || totalVoxels > MAX_PREVIEW_VOXELS) {
    throw new Error("Unsupported NIfTI dimensions for preview.");
  }
  const dataStart = Math.ceil(header.voxOffset);
  if (!Number.isSafeInteger(dataStart) || dataStart < 348 || dataStart + totalVoxels * stride > rawBytes.byteLength) {
    throw new Error("NIfTI voxel data is truncated.");
  }

  const view = new DataView(rawBytes.buffer, rawBytes.byteOffset, rawBytes.byteLength);
  const data = new Float32Array(totalVoxels);
  for (let i = 0; i < totalVoxels; i += 1) {
    data[i] = readRawVoxel(view, dataStart, i, header.datatype, header.littleEndian) * header.sclSlope + header.sclInter;
  }

  const frames = header.dims[0] >= 4 && header.dims[4] > 1 ? header.dims[4] : 1;
  const voxelSize = header.voxelSize.map((v) => (Number.isFinite(v) && Math.abs(v) > 0 ? Math.abs(v) : 1));
  return {
    data,
    dims: [nx, ny, nz],
    frames,
    voxelSize,
    window: computeRobustWindow(data),
  };
}

function intensityByte(value, lo, invSpan) {
  if (!Number.isFinite(value)) return 0;
  const scaled = Math.round((value - lo) * invSpan * 255);
  return scaled <= 0 ? 0 : scaled >= 255 ? 255 : scaled;
}

function samplePlane(volume, plane, sliceIndex) {
  const [nx, ny, nz] = volume.dims;
  const [dx, dy, dz] = volume.voxelSize;
  if (plane === "Axial") {
    const z = Math.max(0, Math.min(nz - 1, sliceIndex));
    const sliceOffset = z * nx * ny;
    return {
      label: "Axial",
      width: nx,
      height: ny,
      physW: nx * dx,
      physH: ny * dy,
      at: (col, row) => volume.data[sliceOffset + (ny - 1 - row) * nx + col],
    };
  }
  if (plane === "Coronal") {
    const y = Math.max(0, Math.min(ny - 1, sliceIndex));
    return {
      label: "Coronal",
      width: nx,
      height: nz,
      physW: nx * dx,
      physH: nz * dz,
      at: (col, row) => volume.data[(nz - 1 - row) * nx * ny + y * nx + col],
    };
  }
  const x = Math.max(0, Math.min(nx - 1, sliceIndex));
  return {
    label: "Sagittal",
    width: ny,
    height: nz,
    physW: ny * dy,
    physH: nz * dz,
    at: (col, row) => volume.data[(nz - 1 - row) * nx * ny + col * nx + x],
  };
}

/**
 * Render an aspect-ratio-preserving orthogonal mid-slice mosaic (Axial | Coronal | Sagittal,
 * or Axial alone for thin/2D volumes) into an RGBA Uint8ClampedArray.
 */
export function renderOrthogonalMosaic(volume, { maxPanelSize = 256, gap = 2 } = {}) {
  const [nx, ny, nz] = volume.dims;
  const [lo, hi] = volume.window;
  const invSpan = hi > lo ? 1 / (hi - lo) : 1;

  const specs = nz >= 2
    ? [
        samplePlane(volume, "Axial", Math.floor(nz / 2)),
        samplePlane(volume, "Coronal", Math.floor(ny / 2)),
        samplePlane(volume, "Sagittal", Math.floor(nx / 2)),
      ]
    : [samplePlane(volume, "Axial", 0)];

  const panelSize = Math.max(64, Math.min(maxPanelSize, Math.max(nx, ny, nz)));
  const panels = specs.map((spec) => {
    const scale = panelSize / Math.max(spec.physW, spec.physH, 1e-6);
    const drawW = Math.max(1, Math.min(panelSize, Math.round(spec.physW * scale)));
    const drawH = Math.max(1, Math.min(panelSize, Math.round(spec.physH * scale)));
    return { ...spec, drawW, drawH };
  });

  const width = panels.length * panelSize + (panels.length - 1) * gap;
  const height = panelSize;
  const rgba = new Uint8ClampedArray(width * height * 4);
  // Fill opaque black background.
  for (let i = 3; i < rgba.length; i += 4) rgba[i] = 255;

  // Neutral divider between orthogonal panels.
  for (let p = 1; p < panels.length; p += 1) {
    const gapX = p * panelSize + (p - 1) * gap;
    for (let y = 0; y < height; y += 1) {
      for (let g = 0; g < gap; g += 1) {
        const idx = (y * width + gapX + g) * 4;
        rgba[idx] = 48;
        rgba[idx + 1] = 48;
        rgba[idx + 2] = 48;
      }
    }
  }

  for (let p = 0; p < panels.length; p += 1) {
    const panel = panels[p];
    const originX = p * (panelSize + gap) + Math.floor((panelSize - panel.drawW) / 2);
    const originY = Math.floor((panelSize - panel.drawH) / 2);
    for (let py = 0; py < panel.drawH; py += 1) {
      const srcRow = Math.min(panel.height - 1, Math.floor((py * panel.height) / panel.drawH));
      const dstRowOffset = (originY + py) * width + originX;
      for (let px = 0; px < panel.drawW; px += 1) {
        const srcCol = Math.min(panel.width - 1, Math.floor((px * panel.width) / panel.drawW));
        const gray = intensityByte(panel.at(srcCol, srcRow), lo, invSpan);
        const idx = (dstRowOffset + px) * 4;
        rgba[idx] = gray;
        rgba[idx + 1] = gray;
        rgba[idx + 2] = gray;
      }
    }
  }

  return {
    width,
    height,
    rgba,
    dims: volume.dims,
    frames: volume.frames,
    voxelSize: volume.voxelSize,
    window: volume.window,
    planes: panels.map((panel) => panel.label),
  };
}
