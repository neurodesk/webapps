import { lookupUid } from './spec-loader.ts';
import type { DicomDataset, ParsedDicomFile, PixelDataInfo } from './types.ts';

const TAG_SAMPLES_PER_PIXEL = 0x00280002;
const TAG_PHOTOMETRIC = 0x00280004;
const TAG_PLANAR_CONFIG = 0x00280006;
const TAG_NUM_FRAMES = 0x00280008;
const TAG_ROWS = 0x00280010;
const TAG_COLUMNS = 0x00280011;
const TAG_BITS_ALLOCATED = 0x00280100;
const TAG_PIXEL_REPRESENTATION = 0x00280103;
const TAG_WINDOW_CENTER = 0x00281050;
const TAG_WINDOW_WIDTH = 0x00281051;
const TAG_RESCALE_INTERCEPT = 0x00281052;
const TAG_RESCALE_SLOPE = 0x00281053;

const JPEG_TRANSFER_SYNTAXES = new Set([
  '1.2.840.10008.1.2.4.50',
  '1.2.840.10008.1.2.4.51',
]);

export interface PreviewRenderResult {
  rendered: boolean;
  width: number;
  height: number;
  frameCount: number;
  frameIndex: number;
  reason?: string;
}

function getNumeric(ds: DicomDataset, tag: number, fallback: number): number {
  const elem = ds.get(tag);
  if (!elem || elem.value === null) return fallback;
  const raw = Array.isArray(elem.value) ? elem.value[0] : elem.value;
  const n = typeof raw === 'number' ? raw : Number.parseFloat(String(raw));
  return Number.isFinite(n) ? n : fallback;
}

function getString(ds: DicomDataset, tag: number): string {
  const elem = ds.get(tag);
  if (!elem || elem.value === null) return '';
  return String(Array.isArray(elem.value) ? elem.value[0] : elem.value).trim();
}

function concatChunks(chunks: Uint8Array[]): Uint8Array {
  if (chunks.length === 1) return chunks[0];
  let total = 0;
  for (const c of chunks) total += c.byteLength;
  const out = new Uint8Array(total);
  let pos = 0;
  for (const c of chunks) {
    out.set(c, pos);
    pos += c.byteLength;
  }
  return out;
}

/**
 * Groups encapsulated fragments into per-frame byte buffers using the Basic Offset Table
 * (PS3.5 Table A.4-1). Returns null when multi-frame boundaries cannot be determined unambiguously.
 */
export function resolveEncapsulatedFrames(
  pixelData: PixelDataInfo,
  declaredFrameCount: number,
): Uint8Array[] | null {
  const fragments = pixelData.fragments ?? [];
  const botOffsets = pixelData.botOffsets ?? [];
  if (fragments.length === 0) return null;

  // Populated Basic Offset Table: each entry is the byte offset of a frame's first fragment
  // relative to the first byte of the first fragment item tag (each fragment adds 8 header bytes).
  if (botOffsets.length > 0) {
    const fragStarts: number[] = [];
    let cursor = 0;
    for (const frag of fragments) {
      fragStarts.push(cursor);
      cursor += 8 + frag.byteLength;
    }

    const frames: Uint8Array[] = [];
    for (let f = 0; f < botOffsets.length; f++) {
      const startOff = botOffsets[f];
      const endOff = f + 1 < botOffsets.length ? botOffsets[f + 1] : cursor;
      const frameFrags: Uint8Array[] = [];
      for (let i = 0; i < fragments.length; i++) {
        if (fragStarts[i] >= startOff && fragStarts[i] < endOff) {
          frameFrags.push(fragments[i]);
        }
      }
      if (frameFrags.length === 0) return null;
      frames.push(concatChunks(frameFrags));
    }
    return frames;
  }

  // Empty BOT: single-frame combines all fragments; multi-frame maps 1:1 only when counts match.
  if (declaredFrameCount <= 1) {
    return [concatChunks(fragments)];
  }
  if (fragments.length === declaredFrameCount) {
    return fragments;
  }
  return null;
}

export async function renderDicomPreview(
  canvas: HTMLCanvasElement,
  buffer: ArrayBuffer,
  parsed: ParsedDicomFile,
  frameIndex = 0,
  isCurrent?: () => boolean,
): Promise<PreviewRenderResult> {
  const ds = parsed.dataset;
  const rows = Math.trunc(getNumeric(ds, TAG_ROWS, 0));
  const cols = Math.trunc(getNumeric(ds, TAG_COLUMNS, 0));
  const frameCount = Math.max(1, Math.trunc(getNumeric(ds, TAG_NUM_FRAMES, 1)));
  const clampedFrame = Math.min(Math.max(0, frameIndex), frameCount - 1);

  if (!parsed.pixelData || rows <= 0 || cols <= 0) {
    return {
      rendered: false,
      width: 0,
      height: 0,
      frameCount: 0,
      frameIndex: 0,
      reason: 'This DICOM instance contains no displayable image pixel data.',
    };
  }

  // Encapsulated transfer syntaxes (e.g. JPEG Baseline / Extended / JPEG Lossless / RLE / J2K)
  if (parsed.pixelData.encapsulated) {
    if (
      JPEG_TRANSFER_SYNTAXES.has(parsed.pixelData.transferSyntaxUid) &&
      typeof createImageBitmap === 'function'
    ) {
      const frames = resolveEncapsulatedFrames(parsed.pixelData, frameCount);
      if (!frames || frames.length === 0) {
        return {
          rendered: false,
          width: cols,
          height: rows,
          frameCount,
          frameIndex: clampedFrame,
          reason: `Multi-frame encapsulated JPEG lacks a Basic Offset Table matching ${frameCount} frames.`,
        };
      }
      const effectiveFrameCount = frames.length;
      const safeIdx = Math.min(clampedFrame, effectiveFrameCount - 1);
      const frameBytes = frames[safeIdx];
      const copy = new Uint8Array(frameBytes.byteLength);
      copy.set(frameBytes);
      const blob = new Blob([copy], { type: 'image/jpeg' });
      try {
        const bitmap = await createImageBitmap(blob);
        // Guard against stale async decode overwriting a newer file's canvas (M4).
        if (isCurrent && !isCurrent()) {
          bitmap.close();
          return {
            rendered: false,
            width: cols,
            height: rows,
            frameCount: effectiveFrameCount,
            frameIndex: safeIdx,
            reason: 'Preview cancelled.',
          };
        }
        canvas.width = bitmap.width;
        canvas.height = bitmap.height;
        const ctx = canvas.getContext('2d');
        if (ctx) {
          ctx.drawImage(bitmap, 0, 0);
        }
        bitmap.close();
        return {
          rendered: true,
          width: canvas.width,
          height: canvas.height,
          frameCount: effectiveFrameCount,
          frameIndex: safeIdx,
        };
      } catch {
        return {
          rendered: false,
          width: cols,
          height: rows,
          frameCount,
          frameIndex: safeIdx,
          reason: `Could not decode encapsulated JPEG frame (${parsed.pixelData.transferSyntaxUid}).`,
        };
      }
    }
    const tsName = lookupUid(parsed.pixelData.transferSyntaxUid)?.name;
    const tsLabel = tsName ? `${tsName} (${parsed.pixelData.transferSyntaxUid})` : parsed.pixelData.transferSyntaxUid;
    return {
      rendered: false,
      width: cols,
      height: rows,
      frameCount,
      frameIndex: clampedFrame,
      reason: `Compressed pixel transfer syntax ${tsLabel} is validated without pixel decoding.`,
    };
  }

  // Use inflated body bytes when Deflated Explicit VR Little Endian was used (M3).
  const sourceBytes = parsed.inflatedBody ?? new Uint8Array(buffer);
  const view = new DataView(sourceBytes.buffer, sourceBytes.byteOffset, sourceBytes.byteLength);

  const samplesPerPixel = Math.trunc(getNumeric(ds, TAG_SAMPLES_PER_PIXEL, 1));
  const bitsAllocated = Math.trunc(getNumeric(ds, TAG_BITS_ALLOCATED, 16));
  const pixelRep = Math.trunc(getNumeric(ds, TAG_PIXEL_REPRESENTATION, 0));
  const planarConfig = Math.trunc(getNumeric(ds, TAG_PLANAR_CONFIG, 0));
  const photometric = getString(ds, TAG_PHOTOMETRIC).toUpperCase();
  const pixelCount = rows * cols;
  const le = parsed.isLittleEndian;

  // Explicitly report unsupported photometric interpretations before buffer sizing (M5).
  if (photometric === 'PALETTE COLOR') {
    return {
      rendered: false,
      width: cols,
      height: rows,
      frameCount,
      frameIndex: clampedFrame,
      reason: 'PALETTE COLOR lookup-table rendering is not supported in preview.',
    };
  }

  // Uncompressed YBR_FULL_422 (4:2:2 chroma subsampling: 2 bytes per pixel, 4 bytes per 2 pixels)
  if (photometric === 'YBR_FULL_422' && samplesPerPixel === 3 && bitsAllocated === 8) {
    const frameBytesLen = pixelCount * 2;
    const start = parsed.pixelData.offset + clampedFrame * frameBytesLen;
    if (start + frameBytesLen > sourceBytes.byteLength) {
      return {
        rendered: false,
        width: cols,
        height: rows,
        frameCount,
        frameIndex: clampedFrame,
        reason: 'Pixel buffer is shorter than expected for YBR_FULL_422 dimensions.',
      };
    }
    canvas.width = cols;
    canvas.height = rows;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      return { rendered: false, width: cols, height: rows, frameCount, frameIndex: clampedFrame, reason: 'Canvas 2D context unavailable.' };
    }
    const imageData = ctx.createImageData(cols, rows);
    const rgba = imageData.data;
    for (let i = 0; i < pixelCount; i += 2) {
      const base = start + i * 2;
      const y1 = sourceBytes[base];
      const y2 = sourceBytes[base + 1];
      const cb = sourceBytes[base + 2] - 128;
      const cr = sourceBytes[base + 3] - 128;
      const ys = [y1, y2];
      for (let k = 0; k < 2 && i + k < pixelCount; k++) {
        const y = ys[k];
        const dst = (i + k) * 4;
        rgba[dst] = Math.max(0, Math.min(255, Math.round(y + 1.402 * cr)));
        rgba[dst + 1] = Math.max(0, Math.min(255, Math.round(y - 0.344136 * cb - 0.714136 * cr)));
        rgba[dst + 2] = Math.max(0, Math.min(255, Math.round(y + 1.772 * cb)));
        rgba[dst + 3] = 255;
      }
    }
    ctx.putImageData(imageData, 0, 0);
    return { rendered: true, width: cols, height: rows, frameCount, frameIndex: clampedFrame };
  }

  // 1-bit bit-packed monochrome (e.g. DICOM Segmentation / Single-Bit SC).
  // Per DICOM PS3.5 Section 8.1.1, multi-frame 1-bit frames are packed continuously without inter-frame padding.
  if (samplesPerPixel === 1 && bitsAllocated === 1) {
    const bitStart = clampedFrame * pixelCount;
    const requiredBytes = Math.ceil((bitStart + pixelCount) / 8);
    if (parsed.pixelData.offset + requiredBytes > sourceBytes.byteLength) {
      return {
        rendered: false,
        width: cols,
        height: rows,
        frameCount,
        frameIndex: clampedFrame,
        reason: 'Pixel buffer is shorter than expected for 1-bit monochrome dimensions.',
      };
    }
    canvas.width = cols;
    canvas.height = rows;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      return { rendered: false, width: cols, height: rows, frameCount, frameIndex: clampedFrame, reason: 'Canvas 2D context unavailable.' };
    }
    const imageData = ctx.createImageData(cols, rows);
    const rgba = imageData.data;
    const invert = photometric === 'MONOCHROME1';
    for (let i = 0; i < pixelCount; i++) {
      const globalBit = bitStart + i;
      const bit = (sourceBytes[parsed.pixelData.offset + (globalBit >>> 3)] >>> (globalBit & 7)) & 1;
      const gray = invert ? (bit ? 0 : 255) : (bit ? 255 : 0);
      const dst = i * 4;
      rgba[dst] = gray;
      rgba[dst + 1] = gray;
      rgba[dst + 2] = gray;
      rgba[dst + 3] = 255;
    }
    ctx.putImageData(imageData, 0, 0);
    return { rendered: true, width: cols, height: rows, frameCount, frameIndex: clampedFrame };
  }

  // Standard 8-bit or 16-bit uncompressed pixels
  if (bitsAllocated !== 8 && bitsAllocated !== 16) {
    return {
      rendered: false,
      width: cols,
      height: rows,
      frameCount,
      frameIndex: clampedFrame,
      reason: `Unsupported pixel bit depth (${photometric || 'unknown'}, ${samplesPerPixel} spp, ${bitsAllocated}-bit).`,
    };
  }

  const bytesPerSample = bitsAllocated === 8 ? 1 : 2;
  const frameBytesLen = pixelCount * samplesPerPixel * bytesPerSample;
  const start = parsed.pixelData.offset + clampedFrame * frameBytesLen;

  if (start + frameBytesLen > sourceBytes.byteLength) {
    return {
      rendered: false,
      width: cols,
      height: rows,
      frameCount,
      frameIndex: clampedFrame,
      reason: 'Pixel buffer is shorter than expected for the image dimensions.',
    };
  }

  canvas.width = cols;
  canvas.height = rows;
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    return { rendered: false, width: cols, height: rows, frameCount, frameIndex: clampedFrame, reason: 'Canvas 2D context unavailable.' };
  }

  const imageData = ctx.createImageData(cols, rows);
  const rgba = imageData.data;

  if (samplesPerPixel === 3 && bytesPerSample === 1) {
    const isYbr = photometric.startsWith('YBR');
    for (let i = 0; i < pixelCount; i++) {
      let c0: number;
      let c1: number;
      let c2: number;
      if (planarConfig === 1) {
        c0 = sourceBytes[start + i];
        c1 = sourceBytes[start + pixelCount + i];
        c2 = sourceBytes[start + 2 * pixelCount + i];
      } else {
        const base = start + i * 3;
        c0 = sourceBytes[base];
        c1 = sourceBytes[base + 1];
        c2 = sourceBytes[base + 2];
      }
      let r = c0;
      let g = c1;
      let b = c2;
      if (isYbr) {
        const y = c0;
        const cb = c1 - 128;
        const cr = c2 - 128;
        r = Math.max(0, Math.min(255, Math.round(y + 1.402 * cr)));
        g = Math.max(0, Math.min(255, Math.round(y - 0.344136 * cb - 0.714136 * cr)));
        b = Math.max(0, Math.min(255, Math.round(y + 1.772 * cb)));
      }
      const dst = i * 4;
      rgba[dst] = r;
      rgba[dst + 1] = g;
      rgba[dst + 2] = b;
      rgba[dst + 3] = 255;
    }
    ctx.putImageData(imageData, 0, 0);
    return { rendered: true, width: cols, height: rows, frameCount, frameIndex: clampedFrame };
  }

  if (samplesPerPixel === 1) {
    const slope = getNumeric(ds, TAG_RESCALE_SLOPE, 1);
    const intercept = getNumeric(ds, TAG_RESCALE_INTERCEPT, 0);
    const rawVals = new Float32Array(pixelCount);
    let minVal = Infinity;
    let maxVal = -Infinity;

    for (let i = 0; i < pixelCount; i++) {
      let raw: number;
      if (bytesPerSample === 1) {
        raw = pixelRep === 1 ? view.getInt8(start + i) : sourceBytes[start + i];
      } else {
        raw = pixelRep === 1 ? view.getInt16(start + i * 2, le) : view.getUint16(start + i * 2, le);
      }
      const val = raw * slope + intercept;
      rawVals[i] = val;
      if (val < minVal) minVal = val;
      if (val > maxVal) maxVal = val;
    }

    const wc = getNumeric(ds, TAG_WINDOW_CENTER, NaN);
    const ww = getNumeric(ds, TAG_WINDOW_WIDTH, NaN);
    let low = minVal;
    let high = maxVal;
    if (Number.isFinite(wc) && Number.isFinite(ww) && ww > 0) {
      low = wc - ww / 2;
      high = wc + ww / 2;
    }
    const span = high > low ? high - low : 1;
    const invert = photometric === 'MONOCHROME1';

    for (let i = 0; i < pixelCount; i++) {
      let norm = (rawVals[i] - low) / span;
      if (norm < 0) norm = 0;
      if (norm > 1) norm = 1;
      const gray = invert ? Math.round((1 - norm) * 255) : Math.round(norm * 255);
      const dst = i * 4;
      rgba[dst] = gray;
      rgba[dst + 1] = gray;
      rgba[dst + 2] = gray;
      rgba[dst + 3] = 255;
    }
    ctx.putImageData(imageData, 0, 0);
    return { rendered: true, width: cols, height: rows, frameCount, frameIndex: clampedFrame };
  }

  return {
    rendered: false,
    width: cols,
    height: rows,
    frameCount,
    frameIndex: clampedFrame,
    reason: `Unsupported pixel format (${photometric || 'unknown'}, ${samplesPerPixel} spp, ${bitsAllocated}-bit).`,
  };
}
