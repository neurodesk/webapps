// Pure-JS BIDS inventory and NIfTI orthogonal mid-slice preview renderer.
// Uses existing shared exports (fflate, @neurodesk/webapp-components/file-io/nifti, volume).
import { Gunzip } from "fflate";
import { isGzipped, isValidNifti1, parseNiftiHeader } from "@neurodesk/webapp-components/file-io/nifti";
import { computeAutoWindow, getOrientationTransform, orientToRAS } from "@neurodesk/webapp-components/volume";

const DATATYPE_INFO = Object.freeze({
  2: { stride: 1, bitpix: 8 },
  4: { stride: 2, bitpix: 16 },
  8: { stride: 4, bitpix: 32 },
  16: { stride: 4, bitpix: 32 },
  64: { stride: 8, bitpix: 64 },
  256: { stride: 1, bitpix: 8 },
  512: { stride: 2, bitpix: 16 },
  768: { stride: 4, bitpix: 32 },
});

const MODALITY_ORDER = Object.freeze({
  anat: 0,
  func: 1,
  fmap: 2,
  dwi: 3,
  other: 4,
});

export const MAX_PREVIEW_VOXELS = 64 * 1024 * 1024;
export const MAX_PREVIEW_BYTES = 256 * 1024 * 1024;
const HEADER_PROBE_CHUNK_BYTES = 4096;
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

function isDerivativePath(relPath) {
  return String(relPath || "").split("/").some((part) => part.toLowerCase() === "derivatives");
}

function normalizeSubject(subject) {
  if (!subject) return "";
  const trimmed = String(subject).trim();
  if (!trimmed) return "";
  return trimmed.startsWith("sub-") ? trimmed : `sub-${trimmed}`;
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
 * Paths under `derivatives/` are excluded from raw subjects and scan candidates.
 * When `subject` is provided (e.g. `"sub-01"` or `"01"`), `scans` is filtered to that subject.
 */
export function summarizeBidsDataset(dataset, { subject } = {}) {
  const targetSubject = normalizeSubject(subject);
  const subjects = new Set();
  const scans = [];
  let ancillaryCount = 0;

  for (const [relPath, file] of dataset) {
    if (isDerivativePath(relPath)) continue;
    const parts = relPath.split("/");
    const scanSubject = parts[0]?.startsWith("sub-")
      ? parts[0]
      : (parts.find((part) => part.startsWith("sub-")) || "");
    const session = parts.find((part) => part.startsWith("ses-")) || "";
    if (scanSubject) subjects.add(scanSubject);

    if (isNiftiPath(relPath)) {
      if (targetSubject && scanSubject !== targetSubject) continue;
      const name = parts.at(-1) || file.name;
      scans.push({
        path: relPath,
        name,
        subject: scanSubject,
        session,
        modality: modalityOf(relPath),
        suffix: suffixOf(name),
        sizeBytes: file?.size ?? 0,
        file,
      });
    } else if (!targetSubject || !scanSubject || scanSubject === targetSubject) {
      ancillaryCount += 1;
    }
  }

  scans.sort((a, b) => {
    const modDiff = (MODALITY_ORDER[a.modality] ?? 9) - (MODALITY_ORDER[b.modality] ?? 9);
    if (modDiff !== 0) return modDiff;
    return a.path.localeCompare(b.path);
  });

  return {
    subject: targetSubject,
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
 * Always excludes `derivatives/` paths and, when `subject` is provided (or present
 * on the inventory summary), restricts candidates strictly to that subject.
 */
export function selectPreviewScan(inventory, { subject } = {}) {
  const list = Array.isArray(inventory) ? inventory : (inventory?.scans || []);
  if (!list.length) return null;
  const targetSubject = normalizeSubject(subject ?? (!Array.isArray(inventory) ? inventory?.subject : ""));
  const candidates = list.filter((scan) => {
    if (!scan || isDerivativePath(scan.path)) return false;
    if (targetSubject && scan.subject !== targetSubject) return false;
    return true;
  });
  if (!candidates.length) return null;

  let best = candidates[0];
  let bestScore = scanPriority(best);
  for (let index = 1; index < candidates.length; index += 1) {
    const candidate = candidates[index];
    const score = scanPriority(candidate);
    if (score < bestScore) {
      best = candidate;
      bestScore = score;
    }
  }
  return best;
}

function hasSingleFileNifti1Magic(bytes) {
  return bytes.byteLength >= 348
    && isValidNifti1(bytes)
    && bytes[345] === 0x2b
    && bytes[347] === 0x00;
}

function validateNiftiHeader(bytes) {
  if (!hasSingleFileNifti1Magic(bytes)) {
    throw new Error("Input must be a single-file NIfTI-1 (n+1) image.");
  }
  const header = parseNiftiHeader(bytes);
  const ndim = header.dims[0];
  if (!Number.isInteger(ndim) || ndim < 2 || ndim > 7) {
    throw new Error("Unsupported NIfTI dimensionality for preview.");
  }
  const nx = header.nx;
  const ny = header.ny;
  const rawNz = header.nz;
  if (!Number.isInteger(nx) || nx < 1 || !Number.isInteger(ny) || ny < 1) {
    throw new Error("Unsupported NIfTI dimensions for preview.");
  }
  if (ndim >= 3) {
    if (!Number.isInteger(rawNz) || rawNz < 1) {
      throw new Error("Unsupported NIfTI dimensions for preview.");
    }
  } else if (rawNz !== 0 && rawNz !== 1) {
    throw new Error("Unsupported NIfTI dimensions for preview.");
  }
  for (let d = 4; d <= ndim; d += 1) {
    if (!Number.isInteger(header.dims[d]) || header.dims[d] < 1) {
      throw new Error("Unsupported NIfTI dimensions for preview.");
    }
  }
  const nz = ndim === 2 ? 1 : rawNz;
  const totalVoxels = nx * ny * nz;
  if (!Number.isSafeInteger(totalVoxels) || totalVoxels < 1 || totalVoxels > MAX_PREVIEW_VOXELS) {
    throw new Error("Unsupported NIfTI dimensions for preview.");
  }
  const typeInfo = DATATYPE_INFO[header.datatype];
  if (!typeInfo) {
    throw new Error(`Unsupported NIfTI datatype: ${header.datatype}`);
  }
  if (header.bitpix !== typeInfo.bitpix) {
    throw new Error(`NIfTI bitpix (${header.bitpix}) does not match datatype ${header.datatype}.`);
  }
  if (!Number.isFinite(header.voxOffset) || header.voxOffset < 348) {
    throw new Error("Invalid NIfTI voxel offset.");
  }
  const dataStart = Math.ceil(header.voxOffset);
  const volumeBytes = totalVoxels * typeInfo.stride;
  const totalBytes = dataStart + volumeBytes;
  if (!Number.isSafeInteger(dataStart) || !Number.isSafeInteger(totalBytes) || totalBytes > MAX_PREVIEW_BYTES) {
    throw new Error("NIfTI preview exceeds memory limit.");
  }
  const headerView = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const qformCode = headerView.getInt16(252, header.littleEndian);
  const sformCode = headerView.getInt16(254, header.littleEndian);
  return {
    header,
    qformCode,
    sformCode,
    nx,
    ny,
    nz,
    totalVoxels,
    stride: typeInfo.stride,
    dataStart,
    totalBytes,
  };
}

function readGzipPrefix(compressed, targetBytes) {
  const chunks = [];
  const state = {
    chunks,
    stored: 0,
    offset: 0,
    gunzip: null,
  };
  state.gunzip = new Gunzip((chunk) => {
    const remaining = MAX_PREVIEW_BYTES - state.stored;
    if (remaining <= 0) return;
    const take = Math.min(remaining, chunk.byteLength);
    chunks.push(take === chunk.byteLength ? chunk : chunk.subarray(0, take));
    state.stored += take;
  });

  while (state.offset < compressed.byteLength && state.stored < targetBytes) {
    const end = Math.min(state.offset + HEADER_PROBE_CHUNK_BYTES, compressed.byteLength);
    state.gunzip.push(compressed.subarray(state.offset, end), end >= compressed.byteLength);
    state.offset = end;
  }

  const out = new Uint8Array(Math.min(state.stored, targetBytes));
  let written = 0;
  for (const chunk of chunks) {
    const remaining = out.byteLength - written;
    if (remaining <= 0) break;
    const take = Math.min(remaining, chunk.byteLength);
    out.set(chunk.subarray(0, take), written);
    written += take;
  }
  return { bytes: out, state };
}

function continueGzipPrefix(state, compressed, targetBytes) {
  if (targetBytes > MAX_PREVIEW_BYTES) {
    throw new Error("NIfTI preview exceeds memory limit.");
  }
  while (state.offset < compressed.byteLength && state.stored < targetBytes) {
    const end = Math.min(state.offset + GUNZIP_CHUNK_BYTES, compressed.byteLength);
    state.gunzip.push(compressed.subarray(state.offset, end), end >= compressed.byteLength);
    state.offset = end;
  }
  if (state.stored < targetBytes) {
    throw new Error("NIfTI voxel data is truncated.");
  }
  const out = new Uint8Array(targetBytes);
  let written = 0;
  for (const chunk of state.chunks) {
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

function hasEstablishedOrientation(qformCode, sformCode, affine) {
  if (!(qformCode > 0 || sformCode > 0)) return false;
  if (!Array.isArray(affine) || affine.length < 3) return false;
  for (let row = 0; row < 3; row += 1) {
    for (let col = 0; col < 3; col += 1) {
      if (!Number.isFinite(affine[row]?.[col])) return false;
    }
  }
  const [[a, b, c], [d, e, f], [g, h, i]] = affine;
  const det = a * (e * i - f * h) - b * (d * i - f * g) + c * (d * h - e * g);
  return Number.isFinite(det) && Math.abs(det) > 1e-12;
}

/**
 * Decode volume 0 of a 3D or 4D NIfTI-1 (.nii or .nii.gz) buffer into a Float32Array
 * (reoriented to RAS when qform/sform orientation is established) with robust p2-p98
 * intensity windowing, decompressing only the bytes needed for volume 0 within a strict
 * byte budget.
 */
export function decodeNiftiPreview(bufferLike) {
  const input = toUint8(bufferLike);
  if (input.byteLength < 16) throw new Error("Input is too small to be a NIfTI image.");

  let rawBytes;
  let validated;
  if (isGzipped(input)) {
    const { bytes, state } = readGzipPrefix(input, 352);
    validated = validateNiftiHeader(bytes);
    rawBytes = continueGzipPrefix(state, input, validated.totalBytes);
  } else {
    validated = validateNiftiHeader(input.subarray(0, Math.min(input.byteLength, 352)));
    if (validated.totalBytes > input.byteLength) {
      throw new Error("NIfTI voxel data is truncated.");
    }
    rawBytes = input;
  }

  const { header, qformCode, sformCode, nx, ny, nz, totalVoxels, dataStart } = validated;
  const view = new DataView(rawBytes.buffer, rawBytes.byteOffset, rawBytes.byteLength);
  const rawData = new Float32Array(totalVoxels);
  const sclSlope = header.sclSlope;
  const sclInter = Number.isFinite(header.sclInter) ? header.sclInter : 0;
  for (let i = 0; i < totalVoxels; i += 1) {
    rawData[i] = readRawVoxel(view, dataStart, i, header.datatype, header.littleEndian) * sclSlope + sclInter;
  }

  const orientationKnown = hasEstablishedOrientation(qformCode, sformCode, header.affine);
  const { perm, flip } = orientationKnown
    ? getOrientationTransform(header.affine)
    : { perm: [0, 1, 2], flip: [false, false, false] };
  const oriented = orientToRAS(rawData, [nx, ny, nz], perm, flip);

  const rawVoxelSize = [0, 1, 2].map((axis) => {
    if (orientationKnown) {
      const norm = Math.hypot(header.affine[0][axis], header.affine[1][axis], header.affine[2][axis]);
      if (Number.isFinite(norm) && norm > 0) return norm;
    }
    const pix = header.voxelSize[axis];
    return Number.isFinite(pix) && Math.abs(pix) > 0 ? Math.abs(pix) : 1;
  });
  const voxelSize = [rawVoxelSize[perm[0]], rawVoxelSize[perm[1]], rawVoxelSize[perm[2]]];

  const win = computeAutoWindow(oriented.data, { lowPct: 0.02, highPct: 0.98 });
  const frames = header.dims[0] >= 4 && header.dims[4] > 1 ? header.dims[4] : 1;
  return {
    data: oriented.data,
    dims: oriented.dims,
    frames,
    voxelSize,
    window: [win.low, win.high],
    orientationKnown,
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
  const oriented = Boolean(volume.orientationKnown);
  if (plane === "Axial") {
    const z = Math.max(0, Math.min(nz - 1, sliceIndex));
    const sliceOffset = z * nx * ny;
    return {
      label: oriented ? "Axial" : "Slice K",
      lrMarkers: oriented,
      width: nx,
      height: ny,
      physW: nx * dx,
      physH: ny * dy,
      // When RAS orientation is established, show radiological view (patient Right on screen left).
      at: oriented
        ? (col, row) => volume.data[sliceOffset + (ny - 1 - row) * nx + (nx - 1 - col)]
        : (col, row) => volume.data[sliceOffset + (ny - 1 - row) * nx + col],
    };
  }
  if (plane === "Coronal") {
    const y = Math.max(0, Math.min(ny - 1, sliceIndex));
    return {
      label: oriented ? "Coronal" : "Slice J",
      lrMarkers: oriented,
      width: nx,
      height: nz,
      physW: nx * dx,
      physH: nz * dz,
      at: oriented
        ? (col, row) => volume.data[(nz - 1 - row) * nx * ny + y * nx + (nx - 1 - col)]
        : (col, row) => volume.data[(nz - 1 - row) * nx * ny + y * nx + col],
    };
  }
  const x = Math.max(0, Math.min(nx - 1, sliceIndex));
  return {
    label: oriented ? "Sagittal" : "Slice I",
    lrMarkers: false,
    width: ny,
    height: nz,
    physW: ny * dy,
    physH: nz * dz,
    // Screen left = Posterior (y = 0), screen right = Anterior (y = ny - 1), screen top = Superior (z = nz - 1).
    at: (col, row) => volume.data[(nz - 1 - row) * nx * ny + col * nx + x],
  };
}

/**
 * Render an aspect-ratio-preserving orthogonal mid-slice mosaic (Axial | Coronal | Sagittal,
 * or Axial alone for thin/2D volumes) into an RGBA Uint8ClampedArray in radiological orientation.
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
  for (let i = 3; i < rgba.length; i += 4) rgba[i] = 255;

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
    markers: panels.map((panel) => (panel.lrMarkers ? { left: "R", right: "L" } : null)),
  };
}
