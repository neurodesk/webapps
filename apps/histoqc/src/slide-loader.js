// Slide loader for digital pathology images: TIFF, OME-TIFF, pyramidal TIFF,
// Aperio SVS (via direct geotiff range reads that tolerate Aperio thumbnail/macro/label
// pages without NewSubfileType=1), and PNG/JPEG/WebP raster images.
// Works in both browser main thread, Web Workers, and Node unit tests.

import { GeoTIFF, fromArrayBuffer } from "geotiff";
import { parseOmeDescription } from "@neurodesk/webapp-components/file-io/tiff";

export const DEFAULT_MAX_DIM = 2048;
const TIFF_RE = /\.(?:tiff?|svs)$/i;
const RASTER_RE = /\.(?:png|jpe?g|webp|bmp)$/i;
const PHOTOMETRIC_NAMES = {
  0: "WhiteIsZero",
  1: "BlackIsZero",
  2: "RGB",
  3: "Palette",
  4: "TransparencyMask",
  5: "CMYK",
  6: "YCbCr",
  8: "CIELab",
};
const CONVERTED_TO_RGB = new Set([3, 5, 6, 8]);
const EIGHT_BIT_CONVERSIONS = new Set([5, 6, 8]);
const MAX_SINGLE_STRIP_BYTES = 128 * 1024 * 1024;

function checkAbort(signal) {
  if (signal?.aborted) {
    const err = new Error("Slide loading cancelled");
    err.name = "AbortError";
    throw err;
  }
}

async function readTag(image, name) {
  return image.fileDirectory?.hasTag?.(name)
    ? image.fileDirectory.loadValue(name)
    : undefined;
}

function asNumberArray(val) {
  if (val === undefined || val === null) return [];
  return Array.from(Array.isArray(val) || ArrayBuffer.isView(val) ? val : [val], Number);
}

function bitsPerSample(image) {
  const raw = image.fileDirectory?.getValue?.("BitsPerSample");
  if (raw === undefined || raw === null) return 1;
  const arr = asNumberArray(raw);
  return arr.length ? arr[0] : 1;
}

function blobSource(blob) {
  return {
    fileSize: blob.size,
    fetch: (slices) =>
      Promise.all(slices.map(({ offset, length }) => blob.slice(offset, offset + length).arrayBuffer())),
    close() {},
  };
}

/**
 * Parse Aperio SVS / OME-XML metadata from TIFF ImageDescription.
 */
export function parseSlideDescription(description, width, height) {
  const text = String(description ?? "");
  const ome = parseOmeDescription(text);
  if (ome) {
    return {
      vendor: "ome-tiff",
      ome,
      mppX: ome.pixelSize.x ? Number(ome.pixelSize.x.toFixed(4)) : null,
      mppY: ome.pixelSize.y ? Number(ome.pixelSize.y.toFixed(4)) : null,
      baseMag: ome.pixelSize.x ? estimateMagFromMpp(ome.pixelSize.x) : null,
      comment: `OME-TIFF (${width} × ${height})`,
    };
  }
  if (/Aperio/i.test(text)) {
    const mppMatch = text.match(/MPP\s*=\s*([0-9.]+)/i);
    const magMatch = text.match(/AppMag\s*=\s*([0-9.]+)/i);
    const mpp = mppMatch ? Number(mppMatch[1]) : null;
    const mag = magMatch ? Number(magMatch[1]) : mpp ? estimateMagFromMpp(mpp) : null;
    return {
      vendor: "aperio",
      ome: null,
      mppX: Number.isFinite(mpp) ? mpp : null,
      mppY: Number.isFinite(mpp) ? mpp : null,
      baseMag: Number.isFinite(mag) ? mag : null,
      comment: text.split("\n")[0].slice(0, 160),
    };
  }
  return {
    vendor: "generic-tiff",
    ome: null,
    mppX: null,
    mppY: null,
    baseMag: null,
    comment: text ? text.replace(/\s+/g, " ").slice(0, 160) : "",
  };
}

function estimateMagFromMpp(mpp) {
  if (!(mpp > 0)) return null;
  if (mpp <= 0.3) return 40;
  if (mpp <= 0.6) return 20;
  if (mpp <= 1.2) return 10;
  if (mpp <= 2.5) return 5;
  return Number((10 / mpp).toFixed(2));
}

function clampByte(value) {
  const v = Math.round(value);
  return v < 0 ? 0 : v > 255 ? 255 : v;
}

/**
 * Exact separable area-weighted box-filter resampling for downsampling (zero over-smoothing
 * from overlapping unweighted windows) and bilinear interpolation for modest/upscaling.
 */
export function resizeRgba(src, srcW, srcH, dstW, dstH) {
  if (srcW === dstW && srcH === dstH) {
    return src instanceof Uint8ClampedArray ? src : new Uint8ClampedArray(src);
  }

  // Horizontal pass: srcW x srcH -> dstW x srcH (Float64 intermediate)
  const tmp = new Float64Array(dstW * srcH * 3);
  const scaleX = srcW / dstW;

  if (scaleX > 1) {
    for (let dx = 0; dx < dstW; dx++) {
      const xStart = dx * scaleX;
      const xEnd = (dx + 1) * scaleX;
      const i0 = Math.floor(xStart);
      const i1 = Math.min(srcW - 1, Math.ceil(xEnd) - 1);
      const invSpan = 1 / (xEnd - xStart);

      for (let sy = 0; sy < srcH; sy++) {
        let r = 0;
        let g = 0;
        let b = 0;
        const srcRow = sy * srcW;
        for (let sx = i0; sx <= i1; sx++) {
          const left = sx > xStart ? sx : xStart;
          const right = sx + 1 < xEnd ? sx + 1 : xEnd;
          const w = (right - left) * invSpan;
          const o = (srcRow + sx) * 4;
          r += src[o] * w;
          g += src[o + 1] * w;
          b += src[o + 2] * w;
        }
        const d = (sy * dstW + dx) * 3;
        tmp[d] = r;
        tmp[d + 1] = g;
        tmp[d + 2] = b;
      }
    }
  } else {
    for (let dx = 0; dx < dstW; dx++) {
      const fx = (dx + 0.5) * scaleX - 0.5;
      const x0 = Math.max(0, Math.floor(fx));
      const x1 = Math.min(srcW - 1, x0 + 1);
      const wx = Math.max(0, fx - x0);
      const iw = 1 - wx;
      for (let sy = 0; sy < srcH; sy++) {
        const o0 = (sy * srcW + x0) * 4;
        const o1 = (sy * srcW + x1) * 4;
        const d = (sy * dstW + dx) * 3;
        tmp[d] = src[o0] * iw + src[o1] * wx;
        tmp[d + 1] = src[o0 + 1] * iw + src[o1 + 1] * wx;
        tmp[d + 2] = src[o0 + 2] * iw + src[o1 + 2] * wx;
      }
    }
  }

  // Vertical pass: dstW x srcH -> dstW x dstH
  const out = new Uint8ClampedArray(dstW * dstH * 4);
  const scaleY = srcH / dstH;

  if (scaleY > 1) {
    for (let dy = 0; dy < dstH; dy++) {
      const yStart = dy * scaleY;
      const yEnd = (dy + 1) * scaleY;
      const j0 = Math.floor(yStart);
      const j1 = Math.min(srcH - 1, Math.ceil(yEnd) - 1);
      const invSpan = 1 / (yEnd - yStart);
      const dstRow = dy * dstW;

      for (let dx = 0; dx < dstW; dx++) {
        let r = 0;
        let g = 0;
        let b = 0;
        for (let sy = j0; sy <= j1; sy++) {
          const top = sy > yStart ? sy : yStart;
          const bot = sy + 1 < yEnd ? sy + 1 : yEnd;
          const w = (bot - top) * invSpan;
          const s = (sy * dstW + dx) * 3;
          r += tmp[s] * w;
          g += tmp[s + 1] * w;
          b += tmp[s + 2] * w;
        }
        const d = (dstRow + dx) * 4;
        out[d] = clampByte(r);
        out[d + 1] = clampByte(g);
        out[d + 2] = clampByte(b);
        out[d + 3] = 255;
      }
    }
  } else {
    for (let dy = 0; dy < dstH; dy++) {
      const fy = (dy + 0.5) * scaleY - 0.5;
      const y0 = Math.max(0, Math.floor(fy));
      const y1 = Math.min(srcH - 1, y0 + 1);
      const wy = Math.max(0, fy - y0);
      const iw = 1 - wy;
      const dstRow = dy * dstW;
      for (let dx = 0; dx < dstW; dx++) {
        const s0 = (y0 * dstW + dx) * 3;
        const s1 = (y1 * dstW + dx) * 3;
        const d = (dstRow + dx) * 4;
        out[d] = clampByte(tmp[s0] * iw + tmp[s1] * wy);
        out[d + 1] = clampByte(tmp[s0 + 1] * iw + tmp[s1 + 1] * wy);
        out[d + 2] = clampByte(tmp[s0 + 2] * iw + tmp[s1 + 2] * wy);
        out[d + 3] = 255;
      }
    }
  }
  return out;
}

function targetDimensions(width, height, maxDim) {
  if (!(maxDim > 0) || Math.max(width, height) <= maxDim) {
    return { width, height };
  }
  if (width >= height) {
    return { width: maxDim, height: Math.max(1, Math.round((height * maxDim) / width)) };
  }
  return { width: Math.max(1, Math.round((width * maxDim) / height)), height: maxDim };
}

/**
 * Validate a TIFF page's photometric interpretation, sample format, bit depth,
 * alpha layout, and OME channel structure before decoding pixels.
 */
async function validateTiffPage(image, ome) {
  const samples = image.getSamplesPerPixel();
  const photometric = Number((await readTag(image, "PhotometricInterpretation")) ?? 1);
  const extra = asNumberArray(await readTag(image, "ExtraSamples"));
  const format = image.getSampleFormat() ?? 1;
  const bits = bitsPerSample(image);
  const compression = Number((await readTag(image, "Compression")) ?? 1);
  const maxSampleValues = asNumberArray(await readTag(image, "MaxSampleValue"));

  // Reject JPEG 2000 SVS/TIFF compression upfront with a clear message
  if (compression === 33003 || compression === 33005 || compression === 34712) {
    throw new Error(
      `This TIFF/SVS uses JPEG 2000 compression (tag ${compression}), which is not supported in the browser; convert it to JPEG, deflate, or uncompressed TIFF/SVS.`,
    );
  }

  // Reject planar multi-page OME-TIFFs (one greyscale channel per IFD) rather than reading only channel 0
  if (ome && ome.sizeC > 1 && samples === 1) {
    throw new Error(
      `This OME-TIFF stores ${ome.sizeC} separate greyscale channel pages rather than interleaved RGB; convert it to an RGB TIFF or PNG before running HistoQC.`,
    );
  }
  if (ome && (ome.sizeZ > 1 || ome.sizeT > 1)) {
    throw new Error(
      `This OME-TIFF is a ${ome.sizeZ > 1 ? "Z-stack" : "time series"}; HistoQC requires a single 2D histology plane.`,
    );
  }

  // Only unsigned 8-bit or 16-bit integer samples are supported (reject float RGB, signed int, 1/4/12-bit packed)
  if (format !== 1 || (bits !== 8 && bits !== 16)) {
    throw new Error(
      `${bits}-bit TIFF samples (SampleFormat ${format}) are not supported; save the slide as 8-bit or 16-bit unsigned RGB or greyscale.`,
    );
  }

  let sampleCeiling = bits === 16 ? 65535 : 255;
  if (bits === 16 && maxSampleValues.length > 0 && maxSampleValues[0] > 0 && maxSampleValues[0] < 65535) {
    sampleCeiling = maxSampleValues[0];
  }

  if (photometric === 2) {
    const alphaIndices = [];
    let nonAlphaExtra = 0;
    for (let i = 0; i < extra.length; i++) {
      if (extra[i] === 1 || extra[i] === 2) {
        alphaIndices.push(3 + i);
      } else {
        nonAlphaExtra++;
      }
    }
    const colourSamples = samples - extra.length;
    if (colourSamples !== 3 || nonAlphaExtra > 0) {
      throw new Error(
        `This RGB TIFF stores ${samples} samples per pixel (${nonAlphaExtra} extra non-alpha channel(s)); save it as 3-channel RGB or RGBA.`,
      );
    }
    const alphaIdx = alphaIndices.length > 0 ? alphaIndices[0] : -1;
    const premultiplied = alphaIdx >= 0 && extra[alphaIdx - 3] === 1;
    return {
      mode: "rgb",
      bits,
      compression,
      sampleCeiling,
      alphaIdx,
      premultiplied,
      invert: false,
    };
  }

  if (photometric === 0 || photometric === 1) {
    const alphaIndices = [];
    let nonAlphaExtra = 0;
    for (let i = 0; i < extra.length; i++) {
      if (extra[i] === 1 || extra[i] === 2) alphaIndices.push(1 + i);
      else nonAlphaExtra++;
    }
    if (samples - alphaIndices.length !== 1 || nonAlphaExtra > 0) {
      throw new Error(
        `This greyscale TIFF stores ${samples} non-alpha samples per pixel; save a single greyscale channel or an RGB slide.`,
      );
    }
    const alphaIdx = alphaIndices.length > 0 ? alphaIndices[0] : -1;
    const premultiplied = alphaIdx >= 0 && extra[alphaIdx - 1] === 1;
    return {
      mode: "gray",
      bits,
      compression,
      sampleCeiling,
      alphaIdx,
      premultiplied,
      invert: photometric === 0,
    };
  }

  if (CONVERTED_TO_RGB.has(photometric)) {
    if (EIGHT_BIT_CONVERSIONS.has(photometric) && bits !== 8) {
      throw new Error(
        `This ${bits}-bit ${PHOTOMETRIC_NAMES[photometric]} TIFF cannot be converted to RGB (only 8-bit is supported); save it as 8-bit RGB.`,
      );
    }
    if (photometric === 6 && compression !== 7) {
      const sub = asNumberArray(await readTag(image, "YCbCrSubSampling"));
      const [hSub, vSub] = sub.length >= 2 ? sub : [2, 2];
      if (hSub !== 1 || vSub !== 1) {
        throw new Error(
          `This YCbCr TIFF uses uncompressed chroma subsampling (${hSub}:${vSub}), which cannot be decoded here; save it as RGB.`,
        );
      }
    }
    return {
      mode: "convert_rgb",
      bits: 8,
      compression,
      sampleCeiling: 255,
      alphaIdx: -1,
      premultiplied: false,
      invert: false,
    };
  }

  throw new Error(
    `Unsupported TIFF PhotometricInterpretation (${PHOTOMETRIC_NAMES[photometric] ?? photometric}); save as RGB or greyscale.`,
  );
}

/**
 * Composite an RGB(A) sample onto white (#ffffff), matching HistoQC's `rgba2rgb`.
 */
function compositeOnWhite(r, g, b, alphaNorm, premultiplied) {
  const a = Math.max(0, Math.min(1, alphaNorm));
  const invA = 1 - a;
  if (premultiplied) {
    return [
      clampByte(r + 255 * invA),
      clampByte(g + 255 * invA),
      clampByte(b + 255 * invA),
    ];
  }
  return [
    clampByte(r * a + 255 * invA),
    clampByte(g * a + 255 * invA),
    clampByte(b * a + 255 * invA),
  ];
}

/**
 * Inspect pyramid pages in a TIFF / OME-TIFF / Aperio SVS file.
 * Accepts reduced-resolution pyramid pages whether or not NewSubfileType bit 0 is set
 * (Aperio SVS thumbnail/pyramid pages often omit NewSubfileType=1), while filtering out
 * label/macro/mask pages whose aspect ratio diverges from page 0 or that carry mask bit 2.
 */
async function collectPyramidPages(tiff) {
  const count = await tiff.getImageCount();
  if (count === 0) throw new Error("TIFF file contains no image directories.");
  const first = await tiff.getImage(0);
  const baseW = first.getWidth();
  const baseH = first.getHeight();
  const baseAspect = baseW / baseH;
  const pages = [first];

  const isPyramidLevel = async (img) => {
    const subfile = Number((await readTag(img, "NewSubfileType")) ?? 0);
    if (subfile & 4) return false; // transparency mask page
    const desc = String((await readTag(img, "ImageDescription")) ?? "");
    if (/\b(?:label|macro)\b/i.test(desc)) return false;
    const w = img.getWidth();
    const h = img.getHeight();
    if (w >= baseW || h >= baseH || w < 32 || h < 32) return false;
    return Math.abs(w / h - baseAspect) <= 0.04 * baseAspect;
  };

  let equalFullResPages = 1;
  for (let i = 1; i < count; i++) {
    try {
      const img = await tiff.getImage(i);
      if (img.getWidth() === baseW && img.getHeight() === baseH) {
        equalFullResPages++;
      } else if (await isPyramidLevel(img)) {
        pages.push(img);
      }
    } catch {
      // Skip unreadable auxiliary vendor IFDs
    }
  }

  // OME-TIFF SubIFDs on page 0
  const dir = first.fileDirectory;
  if (dir?.hasTag?.("SubIFDs") && tiff.parser?.parseFileDirectoryAt) {
    try {
      const offsets = await dir.loadValue("SubIFDs");
      for (const offset of asNumberArray(offsets)) {
        try {
          const ifd = await tiff.parser.parseFileDirectoryAt(offset);
          const img = new first.constructor(ifd, tiff.littleEndian, tiff.cache, tiff.source);
          if (await isPyramidLevel(img)) pages.push(img);
        } catch {
          // Ignore unsupported SubIFD
        }
      }
    } catch {
      // Ignore SubIFD read error
    }
  }

  pages.sort((a, b) => b.getWidth() - a.getWidth());
  return { base: first, pages, equalFullResPages };
}

function wrapDecodeError(error, compression) {
  if (error?.name === "AbortError") return error;
  if (compression === 5) {
    return new Error(
      `Failed to decode LZW-compressed TIFF (${error?.message || error}); re-save as uncompressed, deflate, or JPEG-compressed TIFF.`,
    );
  }
  return error;
}

function assertValid16BitRange(observedMax, layout) {
  if (layout.bits !== 16 || layout.sampleCeiling !== 65535) return;
  // Catch 8-bit (1..255) or 12-bit (256..4095) values stored in a 16-bit container without MaxSampleValue
  if (observedMax > 0 && observedMax <= 4095) {
    const guessedBits = observedMax <= 255 ? "8-bit" : "12-bit";
    throw new Error(
      `This 16-bit TIFF contains narrow-range (${guessedBits}-like) values (max sample ${observedMax} without a MaxSampleValue tag); rescale it to 8-bit or full-range 16-bit RGB before running HistoQC.`,
    );
  }
}

/**
 * Decode a window [0, y0, srcW, y1] of a validated TIFF page into 8-bit RGBA composited on white.
 * Returns `{ rgba, observedMax }` so callers can check 16-bit dynamic range across the whole page.
 */
async function decodeTiffWindow(image, layout, y0, y1, signal) {
  checkAbort(signal);
  const srcW = image.getWidth();
  const rows = y1 - y0;
  const count = srcW * rows;
  const out = new Uint8ClampedArray(count * 4);

  if (layout.mode === "convert_rgb") {
    let rgb;
    try {
      rgb = await image.readRGB({
        window: [0, y0, srcW, y1],
        interleave: true,
        enableAlpha: false,
        signal,
      });
    } catch (error) {
      throw wrapDecodeError(error, layout.compression);
    }
    for (let i = 0; i < count; i++) {
      const s = i * 3;
      const d = i * 4;
      out[d] = rgb[s];
      out[d + 1] = rgb[s + 1];
      out[d + 2] = rgb[s + 2];
      out[d + 3] = 255;
    }
    return { rgba: out, observedMax: 255 };
  }

  const samples =
    layout.mode === "rgb"
      ? layout.alphaIdx >= 0
        ? [0, 1, 2, layout.alphaIdx]
        : [0, 1, 2]
      : layout.alphaIdx >= 0
        ? [0, layout.alphaIdx]
        : [0];

  let rasters;
  try {
    rasters = await image.readRasters({
      window: [0, y0, srcW, y1],
      samples,
      interleave: false,
      signal,
    });
  } catch (error) {
    throw wrapDecodeError(error, layout.compression);
  }

  let observedMax = 0;
  if (layout.bits === 16 && layout.sampleCeiling === 65535) {
    const checkCount = layout.mode === "rgb" ? 3 : 1;
    for (let c = 0; c < checkCount; c++) {
      const ch = rasters[c];
      for (let i = 0; i < ch.length; i++) {
        if (ch[i] > observedMax) observedMax = ch[i];
      }
    }
  }

  const scale = 255 / layout.sampleCeiling;
  const invCeiling = 1 / layout.sampleCeiling;

  if (layout.mode === "rgb") {
    const rArr = rasters[0];
    const gArr = rasters[1];
    const bArr = rasters[2];
    const aArr = layout.alphaIdx >= 0 ? rasters[3] : null;
    for (let i = 0; i < count; i++) {
      const r = scale === 1 ? rArr[i] : rArr[i] * scale;
      const g = scale === 1 ? gArr[i] : gArr[i] * scale;
      const b = scale === 1 ? bArr[i] : bArr[i] * scale;
      const d = i * 4;
      if (aArr) {
        const [cr, cg, cb] = compositeOnWhite(r, g, b, aArr[i] * invCeiling, layout.premultiplied);
        out[d] = cr;
        out[d + 1] = cg;
        out[d + 2] = cb;
      } else {
        out[d] = clampByte(r);
        out[d + 1] = clampByte(g);
        out[d + 2] = clampByte(b);
      }
      out[d + 3] = 255;
    }
    return { rgba: out, observedMax };
  }

  // Greyscale (with WhiteIsZero inversion + optional alpha compositing)
  const gArr = rasters[0];
  const aArr = layout.alphaIdx >= 0 ? rasters[1] : null;
  for (let i = 0; i < count; i++) {
    const raw = layout.invert ? layout.sampleCeiling - gArr[i] : gArr[i];
    const v = scale === 1 ? raw : raw * scale;
    const d = i * 4;
    if (aArr) {
      const [cr, cg, cb] = compositeOnWhite(v, v, v, aArr[i] * invCeiling, layout.premultiplied);
      out[d] = cr;
      out[d + 1] = cg;
      out[d + 2] = cb;
    } else {
      const b = clampByte(v);
      out[d] = b;
      out[d + 1] = b;
      out[d + 2] = b;
    }
    out[d + 3] = 255;
  }
  return { rgba: out, observedMax };
}

/**
 * Read a validated TIFF page into an RGBA buffer at `dstW x dstH`, aligning bands to
 * tile/strip height and checking 16-bit dynamic range across the whole page.
 */
async function readTiffPageToRgba(image, layout, dstW, dstH, signal) {
  const srcW = image.getWidth();
  const srcH = image.getHeight();
  const bytesPerPixel = (layout.mode === "rgb" ? 3 : 1) * (layout.bits / 8);
  const tileH = Math.max(1, image.getTileHeight?.() || srcH);

  if (srcW * srcH <= 16_000_000) {
    const { rgba, observedMax } = await decodeTiffWindow(image, layout, 0, srcH, signal);
    assertValid16BitRange(observedMax, layout);
    return resizeRgba(rgba, srcW, srcH, dstW, dstH);
  }
  if (tileH >= srcH) {
    const fullBytes = srcW * srcH * bytesPerPixel;
    if (fullBytes > MAX_SINGLE_STRIP_BYTES) {
      throw new Error(
        `This single-strip TIFF (${srcW} × ${srcH}, ${Math.round(fullBytes / 1e6)} MB decoded) is too large to decode safely without tiles or pyramid levels; save it as a tiled/pyramidal TIFF or smaller thumbnail.`,
      );
    }
    const { rgba, observedMax } = await decodeTiffWindow(image, layout, 0, srcH, signal);
    assertValid16BitRange(observedMax, layout);
    return resizeRgba(rgba, srcW, srcH, dstW, dstH);
  }

  // Banded area-weighted downsampling aligned to tile/strip boundaries
  const bandRows = Math.max(tileH, Math.min(srcH, Math.ceil(256 / tileH) * tileH));
  const scaleY = srcH / dstH;
  const accumR = new Float64Array(dstW * dstH);
  const accumG = new Float64Array(dstW * dstH);
  const accumB = new Float64Array(dstW * dstH);
  const accumW = new Float64Array(dstW * dstH);
  let pageObservedMax = 0;

  for (let y0 = 0; y0 < srcH; y0 += bandRows) {
    const y1 = Math.min(srcH, y0 + bandRows);
    const { rgba: band, observedMax } = await decodeTiffWindow(image, layout, y0, y1, signal);
    if (observedMax > pageObservedMax) pageObservedMax = observedMax;
    const rows = y1 - y0;
    const hBand = resizeRgba(band, srcW, rows, dstW, rows);
    for (let sy = y0; sy < y1; sy++) {
      const dy0 = Math.floor(sy / scaleY);
      const dy1 = Math.min(dstH - 1, Math.floor((sy + 1 - 1e-9) / scaleY));
      const srcRow = (sy - y0) * dstW;
      for (let dy = dy0; dy <= dy1; dy++) {
        const yStart = dy * scaleY;
        const yEnd = (dy + 1) * scaleY;
        const top = sy > yStart ? sy : yStart;
        const bot = sy + 1 < yEnd ? sy + 1 : yEnd;
        const w = bot - top;
        if (w <= 0) continue;
        const dstRow = dy * dstW;
        for (let dx = 0; dx < dstW; dx++) {
          const so = (srcRow + dx) * 4;
          const di = dstRow + dx;
          accumR[di] += hBand[so] * w;
          accumG[di] += hBand[so + 1] * w;
          accumB[di] += hBand[so + 2] * w;
          accumW[di] += w;
        }
      }
    }
  }

  assertValid16BitRange(pageObservedMax, layout);

  const out = new Uint8ClampedArray(dstW * dstH * 4);
  for (let i = 0; i < dstW * dstH; i++) {
    const w = accumW[i] || 1;
    const o = i * 4;
    out[o] = clampByte(accumR[i] / w);
    out[o + 1] = clampByte(accumG[i] / w);
    out[o + 2] = clampByte(accumB[i] / w);
    out[o + 3] = 255;
  }
  return out;
}

/**
 * Decode a histology slide file (TIFF, OME-TIFF, Aperio SVS, PNG, JPEG, WebP) to an 8-bit
 * RGBA working image of at most `maxDim` pixels on the longest edge, compositing
 * transparency onto white (`#ffffff`) to match HistoQC's `rgba2rgb`.
 *
 * @param {File | Blob | ArrayBuffer} source
 * @param {{ maxDim?: number, signal?: AbortSignal, filename?: string }} [options]
 */
export async function loadHistologySlide(source, { maxDim = DEFAULT_MAX_DIM, signal, filename } = {}) {
  checkAbort(signal);
  const isBuffer = source instanceof ArrayBuffer || ArrayBuffer.isView(source);
  const name = filename ?? (!isBuffer ? source.name : null) ?? "slide";

  const headerBytes = isBuffer
    ? new Uint8Array(source.buffer ?? source, source.byteOffset ?? 0, Math.min(8, source.byteLength))
    : new Uint8Array(await source.slice(0, 8).arrayBuffer());

  const isTiffMagic =
    headerBytes.length >= 4 &&
    ((headerBytes[0] === 0x49 && headerBytes[1] === 0x49 && (headerBytes[2] === 42 || headerBytes[2] === 43)) ||
      (headerBytes[0] === 0x4d && headerBytes[1] === 0x4d && (headerBytes[3] === 42 || headerBytes[3] === 43)));

  if (isTiffMagic || TIFF_RE.test(name)) {
    const tiff = isBuffer
      ? await fromArrayBuffer(
          source instanceof ArrayBuffer
            ? source
            : source.buffer.slice(source.byteOffset, source.byteOffset + source.byteLength),
        )
      : await GeoTIFF.fromSource(blobSource(source));
    checkAbort(signal);

    const { base, pages, equalFullResPages } = await collectPyramidPages(tiff);
    const baseWidth = base.getWidth();
    const baseHeight = base.getHeight();
    const rawDesc = String((await readTag(base, "ImageDescription")) ?? "").replace(/\0+$/, "");
    const meta = parseSlideDescription(rawDesc, baseWidth, baseHeight);
    const target = targetDimensions(baseWidth, baseHeight, maxDim);

    // Choose coarsest pyramid level whose dimensions are still >= target
    let selectedIdx = 0;
    for (let i = 0; i < pages.length; i++) {
      if (pages[i].getWidth() >= target.width && pages[i].getHeight() >= target.height) {
        selectedIdx = i;
      }
    }
    const chosen = pages[selectedIdx];
    const layout = await validateTiffPage(chosen, meta.ome);
    const rgba = await readTiffPageToRgba(chosen, layout, target.width, target.height, signal);
    const multiPageNote =
      equalFullResPages > 1 ? ` (page 1 of ${equalFullResPages} full-size pages)` : "";

    return {
      width: target.width,
      height: target.height,
      rgba,
      slideInfo: {
        filename: name,
        vendor: meta.vendor,
        levels: pages.length,
        selectedLevel: selectedIdx,
        selectedLevelDims: [chosen.getWidth(), chosen.getHeight()],
        baseWidth,
        baseHeight,
        workWidth: target.width,
        workHeight: target.height,
        downsampleFactor: Number((baseWidth / target.width).toFixed(3)),
        mppX: meta.mppX,
        mppY: meta.mppY,
        baseMag: meta.baseMag,
        comment: `${meta.comment}${multiPageNote}`.trim(),
      },
    };
  }

  if (isBuffer) {
    throw new Error(`Unsupported binary buffer "${name}"; expected a TIFF or Blob raster image.`);
  }
  if (!RASTER_RE.test(name) && !/^image\//i.test(source.type || "")) {
    throw new Error(`Unsupported file "${name}". Load a TIFF, OME-TIFF, SVS, PNG, or JPEG histology image.`);
  }

  // Decode PNG/JPEG/WebP at native size, composite alpha onto white, then area-resample
  const bitmap = await createImageBitmap(source);
  try {
    checkAbort(signal);
    const baseWidth = bitmap.width;
    const baseHeight = bitmap.height;
    const target = targetDimensions(baseWidth, baseHeight, maxDim);
    const canvas =
      typeof OffscreenCanvas !== "undefined"
        ? new OffscreenCanvas(baseWidth, baseHeight)
        : Object.assign(document.createElement("canvas"), {
            width: baseWidth,
            height: baseHeight,
          });
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, baseWidth, baseHeight);
    ctx.drawImage(bitmap, 0, 0, baseWidth, baseHeight);
    const fullRgba = ctx.getImageData(0, 0, baseWidth, baseHeight).data;
    canvas.width = 1;
    canvas.height = 1;
    const rgba = resizeRgba(fullRgba, baseWidth, baseHeight, target.width, target.height);

    return {
      width: target.width,
      height: target.height,
      rgba,
      slideInfo: {
        filename: name,
        vendor: source.type ? source.type.replace(/^image\//, "") : "raster",
        levels: 1,
        selectedLevel: 0,
        selectedLevelDims: [baseWidth, baseHeight],
        baseWidth,
        baseHeight,
        workWidth: target.width,
        workHeight: target.height,
        downsampleFactor: Number((baseWidth / target.width).toFixed(3)),
        mppX: null,
        mppY: null,
        baseMag: null,
        comment: "",
      },
    };
  } finally {
    bitmap.close();
  }
}
