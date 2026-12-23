// Pure-JS NIfTI-1 volume-0 slice decoder and 3-plane orthogonal preview renderer.
import { Gunzip } from 'fflate';
import { isGzipped, parseNiftiHeader } from '@neurodesk/webapp-components/file-io/nifti';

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

const MAX_PREVIEW_VOXELS = 64 * 1024 * 1024;
const GUNZIP_CHUNK_BYTES = 65536;

function toUint8(bufferLike) {
  if (bufferLike instanceof Uint8Array) return bufferLike;
  if (bufferLike instanceof ArrayBuffer) return new Uint8Array(bufferLike);
  if (ArrayBuffer.isView(bufferLike)) {
    return new Uint8Array(bufferLike.buffer, bufferLike.byteOffset, bufferLike.byteLength);
  }
  throw new Error('Expected an ArrayBuffer or typed array.');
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
  while (offset < compressed.byteLength && collected < targetBytes) {
    const end = Math.min(offset + GUNZIP_CHUNK_BYTES, compressed.byteLength);
    gunzip.push(compressed.subarray(offset, end), end >= compressed.byteLength);
    offset = end;
    collected = chunks.reduce((sum, item) => sum + item.byteLength, 0);
  }
  if (collected < targetBytes) throw new Error('NIfTI voxel data is truncated.');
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
    const value = data[i];
    if (!Number.isFinite(value)) continue;
    finite.push(value);
    if (value !== 0) nonZero.push(value);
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
 * Decode volume 0 of a NIfTI-1 (.nii or .nii.gz) buffer with robust p2-p98 contrast.
 */
export function decodeNiftiPreview(bufferLike) {
  const input = toUint8(bufferLike);
  if (input.byteLength < 16) throw new Error('Input is too small to be a NIfTI image.');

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
      throw new Error('Unsupported NIfTI dimensions for preview.');
    }
    const dataStart = Math.ceil(header.voxOffset);
    if (!Number.isSafeInteger(dataStart) || dataStart < 348) throw new Error('Invalid NIfTI voxel offset.');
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
    throw new Error('Unsupported NIfTI dimensions for preview.');
  }
  const dataStart = Math.ceil(header.voxOffset);
  if (!Number.isSafeInteger(dataStart) || dataStart < 348 || dataStart + totalVoxels * stride > rawBytes.byteLength) {
    throw new Error('NIfTI voxel data is truncated.');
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
  if (plane === 'Axial') {
    const z = Math.max(0, Math.min(nz - 1, sliceIndex));
    const sliceOffset = z * nx * ny;
    return {
      label: 'Axial',
      width: nx,
      height: ny,
      physW: nx * dx,
      physH: ny * dy,
      at: (col, row) => volume.data[sliceOffset + (ny - 1 - row) * nx + col],
    };
  }
  if (plane === 'Coronal') {
    const y = Math.max(0, Math.min(ny - 1, sliceIndex));
    return {
      label: 'Coronal',
      width: nx,
      height: nz,
      physW: nx * dx,
      physH: nz * dz,
      at: (col, row) => volume.data[(nz - 1 - row) * nx * ny + y * nx + col],
    };
  }
  const x = Math.max(0, Math.min(nx - 1, sliceIndex));
  return {
    label: 'Sagittal',
    width: ny,
    height: nz,
    physW: ny * dy,
    physH: nz * dz,
    at: (col, row) => volume.data[(nz - 1 - row) * nx * ny + col * nx + x],
  };
}

/**
 * Render an aspect-ratio-preserving 3-plane orthogonal mosaic (or single Axial plane
 * for 2D inputs) into RGBA pixels. Supports scrubbing the axial slice index.
 */
export function renderOrthogonalMosaic(volume, { axialSlice, maxPanelSize = 220, gap = 2 } = {}) {
  const [nx, ny, nz] = volume.dims;
  const z = Math.max(0, Math.min(nz - 1, Number.isInteger(axialSlice) ? axialSlice : Math.floor(nz / 2)));
  const [lo, hi] = volume.window;
  const invSpan = hi > lo ? 1 / (hi - lo) : 1;

  const specs = nz >= 2
    ? [
        samplePlane(volume, 'Axial', z),
        samplePlane(volume, 'Coronal', Math.floor(ny / 2)),
        samplePlane(volume, 'Sagittal', Math.floor(nx / 2)),
      ]
    : [samplePlane(volume, 'Axial', 0)];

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
    axialSlice: z,
    planes: panels.map((panel) => panel.label),
  };
}
