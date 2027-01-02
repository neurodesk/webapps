// DOM-free 2D and 3D microscopy image I/O (TIFF, OME-TIFF, ImageJ TIFF, PNG) and label-TIFF
// writing shared across StarDist, Cellpose, InstanSeg, micro-sam, Structure Tensor, FRAP & FLIM.
import {
  imagejDescription,
  inspectTiffStack,
  isOmeDescription,
  omePageChannels,
  openTiffPlanes,
  openTiffStackPages,
  parseImagejDescription,
  parseOmeDescription,
  readTiffDescription,
  readTiffStack,
  writeLabelTiff,
  writeTiffStack,
} from '@neurodesk/webapp-components/file-io/tiff';
import { convertIndexedToRgb, decode as decodePng } from 'fast-png';
import { decodeTextAutoEncoding, parseOmePlaneTimes, stemName } from './metadata.js';

export { decodeTextAutoEncoding, parseOmePlaneTimes, stemName };

/** Default maximum 2D image area (64 megapixels). */
export const MAX_PIXELS = 8192 * 8192;
/** Default maximum decoded sample bytes across pages before refusal (1 GiB). */
export const MAX_DECODED_BYTES = 2 ** 30;
/** Default maximum number of full-resolution TIFF planes. */
export const MAX_PLANES = 1024;
export const RGB_CHANNELS = Object.freeze(['red', 'green', 'blue']);

export function isPng(bytes) {
  return bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47;
}

export function isTiff(bytes) {
  return (bytes[0] === 0x49 && bytes[1] === 0x49) || (bytes[0] === 0x4d && bytes[1] === 0x4d);
}

export function isTiffFileName(name) {
  return /\.(?:tif|tiff|ome\.tif|ome\.tiff)$/i.test(String(name ?? ''));
}

export function tifffileShape3d(description, pageCount) {
  if (!description || !description.trim().startsWith('{')) return false;
  try {
    const parsed = JSON.parse(description);
    return Array.isArray(parsed.shape) && parsed.shape.length === 3 && parsed.shape[0] === pageCount;
  } catch {
    return false;
  }
}

export function packStack(sliceArrays) {
  const planeLen = sliceArrays[0].length;
  const Type = sliceArrays[0].constructor;
  const out = new Type(sliceArrays.length * planeLen);
  for (let z = 0; z < sliceArrays.length; z += 1) out.set(sliceArrays[z], z * planeLen);
  return out;
}

/** Pack three planar channels `[R, G, B]` into an interleaved HWC Float32Array. */
export function interleaveRgb(planes) {
  if (planes.length !== 3) throw new Error(`Expected 3 RGB channels, got ${planes.length}.`);
  const n = planes[0].data.length;
  const out = new Float32Array(n * 3);
  const r = planes[0].data;
  const g = planes[1].data;
  const b = planes[2].data;
  for (let i = 0; i < n; i += 1) {
    out[3 * i] = r[i];
    out[3 * i + 1] = g[i];
    out[3 * i + 2] = b[i];
  }
  return out;
}

/** Extract validated physical spacing (`{ x, y, z, unit }`, in µm when calibrated) from TIFF metadata. */
export function extractTiffSpacing(metadata) {
  if (!metadata) return null;
  const px = metadata.pixelSize;
  if (px && (px.x || px.y || px.z)) {
    return {
      x: px.x && px.x > 0 ? px.x : null,
      y: px.y && px.y > 0 ? px.y : null,
      z: px.z && px.z > 0 ? px.z : null,
      unit: 'micron',
    };
  }
  const decl = metadata.declaredSpacing;
  if (decl && decl.z && decl.z > 0) {
    return {
      x: decl.x && decl.x > 0 ? decl.x : null,
      y: decl.y && decl.y > 0 ? decl.y : null,
      z: decl.z,
      unit: decl.unit || null,
    };
  }
  return null;
}

/** Extract calibrated lateral pixel size in µm when positive and within `maxUm`. */
export function extractPixelSizeUm(metadata, { maxUm = 2 } = {}) {
  if (!metadata) return null;
  const px = metadata.pixelSize;
  if (px && (px.x > 0 || px.y > 0)) {
    const val = px.x > 0 ? px.x : px.y;
    if (val > 0 && val <= maxUm) return val;
  }
  return null;
}

function defaultCheckSize(name, width, height, {
  appName = 'This app',
  minSide = 16,
  maxPixels = MAX_PIXELS,
  oversizeMessage = null,
  undersizeMessage = null,
} = {}) {
  if (!width || !height) throw new Error(`${name} has no pixels.`);
  if (width < minSide || height < minSide) {
    throw new Error(
      undersizeMessage
        ? undersizeMessage(name, width, height, minSide)
        : `${name} is ${width} × ${height}; ${appName} needs at least ${minSide} × ${minSide} pixels.`,
    );
  }
  if (width * height > maxPixels) {
    throw new Error(
      oversizeMessage
        ? oversizeMessage(name, width, height, maxPixels)
        : `${name} is ${width} × ${height}; split images over ${maxPixels / 2 ** 20} megapixels into tiles first.`,
    );
  }
}

/** Preflight PNG IHDR header dimensions and decoded byte budget before decompressing pixels. */
export function preflightPng(name, bytes, options = {}) {
  const { maxDecodedBytes = MAX_DECODED_BYTES, checkSize, budgetUnit = 'GB' } = options;
  if (bytes.byteLength < 33) throw new Error(`${name} is not a complete PNG image.`);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const ihdrLen = view.getUint32(8, false);
  const tag = String.fromCharCode(bytes[12], bytes[13], bytes[14], bytes[15]);
  if (ihdrLen !== 13 || tag !== 'IHDR') throw new Error(`${name} has a malformed PNG header.`);
  const width = view.getUint32(16, false);
  const height = view.getUint32(20, false);
  const bitDepth = bytes[24];
  const colorType = bytes[25];
  (checkSize ?? ((n, w, h) => defaultCheckSize(n, w, h, options)))(name, width, height);
  const channels = colorType === 0 ? 1 : colorType === 2 ? 3 : colorType === 3 ? 3 : colorType === 4 ? 2 : colorType === 6 ? 4 : 4;
  const bytesPerSample = bitDepth > 8 ? 2 : 1;
  const decoded = width * height * channels * bytesPerSample;
  if (decoded > maxDecodedBytes) {
    const sizeText = budgetUnit === 'MiB'
      ? `${(decoded / 2 ** 20).toFixed(0)} MiB`
      : `${(decoded / 2 ** 30).toFixed(1)} GB of pixels`;
    throw new Error(`${name} would decode to ${sizeText}; crop or downsample it first.`);
  }
}

/** PNG samples below 8 bits, packed from the high bit and padded to a byte per row, as bytes. */
export function unpackPngBits(png) {
  const { width, height, depth, data } = png;
  const rowBytes = Math.ceil((width * depth) / 8);
  const mask = (1 << depth) - 1;
  const out = new Uint8Array(width * height);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const bit = x * depth;
      out[y * width + x] = (data[y * rowBytes + (bit >> 3)] >> (8 - depth - (bit & 7))) & mask;
    }
  }
  return out;
}

function omeChannelLabels(ome, count) {
  return Array.from({ length: count }, (_, c) => ome.channels?.[c]?.name || `Channel ${c + 1}`);
}

/**
 * Maps pages of an OME-TIFF Z-stack (`sizeZ > 1`, `sizeT === 1`) to `(z, c)` indices in
 * `pageMap[z][c]`. Follows `DimensionOrder` and any explicit `TiffData` mapping.
 */
export function omeStackLayout(name, ome, ifds) {
  const pages = ifds.length;
  const sizeZ = ome.sizeZ;
  const sizeC = Math.max(1, ome.sizeC || 1);
  if (pages !== sizeZ * sizeC && pages !== sizeZ) {
    throw new Error(`${name} declares ${sizeZ} Z-slices × ${sizeC} channels but holds ${pages} pages.`);
  }
  const effectiveC = pages === sizeZ ? 1 : sizeC;
  // Since sizeT === 1 is enforced, strip T so XYZTC and XYTZC map identically to ZC / CZ.
  const order = String(ome.dimensionOrder || 'XYZCT').slice(2).replace(/T/g, '');
  const byIfd = new Map(ifds.map((ifd, pageIndex) => [ifd, pageIndex]));
  const pageMap = Array.from({ length: sizeZ }, () => new Array(effectiveC).fill(-1));
  if (ome.tiffData?.length) {
    const fileUuid = ome.uuid ?? ome.tiffData[0].uuid;
    for (const block of ome.tiffData) {
      if (block.uuid && block.uuid !== fileUuid) throw new Error(`${name} keeps planes in another file.`);
      const firstC = block.FirstC == null ? 0 : Number(block.FirstC);
      const firstZ = block.FirstZ == null ? 0 : Number(block.FirstZ);
      const firstT = block.FirstT == null ? 0 : Number(block.FirstT);
      if (firstT > 0) throw new Error(`${name} maps planes beyond time point 0.`);
      const startIfd = block.IFD == null ? 0 : Number(block.IFD);
      const count = block.PlaneCount == null ? (block.IFD == null ? pages : 1) : Number(block.PlaneCount);
      for (let k = 0; k < count; k += 1) {
        const pageIndex = byIfd.get(startIfd + k);
        if (pageIndex === undefined) throw new Error(`${name} references missing IFD ${startIfd + k}.`);
        let z = firstZ;
        let c = firstC;
        if (k > 0) {
          if (order.startsWith('ZC')) {
            const lin = firstC * sizeZ + firstZ + k;
            z = lin % sizeZ;
            c = Math.floor(lin / sizeZ);
          } else {
            const lin = firstZ * effectiveC + firstC + k;
            c = lin % effectiveC;
            z = Math.floor(lin / effectiveC);
          }
        }
        if (z < 0 || z >= sizeZ || c < 0 || c >= effectiveC) {
          throw new Error(`${name} maps an out-of-range (C=${c}, Z=${z}) plane.`);
        }
        pageMap[z][c] = pageIndex;
      }
    }
    if (pageMap.some((row) => row.some((idx) => idx < 0))) {
      throw new Error(`${name} has unmapped planes in its OME-XML TiffData.`);
    }
  } else {
    const zFastest = order.startsWith('Z');
    for (let z = 0; z < sizeZ; z += 1) {
      for (let c = 0; c < effectiveC; c += 1) {
        pageMap[z][c] = zFastest ? c * sizeZ + z : z * effectiveC + c;
      }
    }
  }
  return {
    format: 'OME-TIFF',
    depth: sizeZ,
    sizeC: effectiveC,
    names: effectiveC > 1 ? omeChannelLabels(ome, effectiveC) : null,
    pageMap,
    pixelSize: ome.pixelSize ?? null,
  };
}

/**
 * The plane layout OME-XML or an ImageJ description declares: channel names for 2D images or
 * `(z, c)` page mappings for 3D Z-stacks.
 */
export function describedLayout(name, description, ifds) {
  const pages = ifds.length;
  if (!description) return null;
  const ome = parseOmeDescription(description);
  if (ome) {
    if (ome.images > 1) throw new Error(`${name} holds ${ome.images} OME images; save the image to segment on its own.`);
    if (ome.sizeT > 1) {
      throw new Error(`${name} is a time series (${ome.sizeZ} slices, ${ome.sizeT} time points); save one 2D image or 3D Z-stack to segment.`);
    }
    if (ome.sizeZ > 1) return omeStackLayout(name, ome, ifds);
    const hasPx = ome.pixelSize && (ome.pixelSize.x || ome.pixelSize.y || ome.pixelSize.z);
    return { format: 'OME-TIFF', depth: 1, names: omePageChannels(name, ome, ifds), ...(hasPx ? { pixelSize: ome.pixelSize } : {}) };
  }
  const imagej = parseImagejDescription(description);
  if (imagej) {
    if (imagej.sizeT > 1) {
      throw new Error(`${name} is an ImageJ time series; save one 2D image or 3D Z-stack to segment.`);
    }
    if (imagej.sizeZ > 1) {
      const sizeZ = imagej.sizeZ;
      const sizeC = imagej.sizeC && imagej.sizeC * sizeZ === pages ? imagej.sizeC : (pages === sizeZ ? 1 : null);
      if (!sizeC) throw new Error(`${name} declares ${sizeZ} ImageJ Z-slices but holds ${pages} pages.`);
      const pageMap = Array.from({ length: sizeZ }, (_, z) => Array.from({ length: sizeC }, (_, c) => z * sizeC + c));
      return {
        format: 'ImageJ TIFF',
        depth: sizeZ,
        sizeC,
        names: sizeC > 1 ? Array.from({ length: sizeC }, (_, i) => `Channel ${i + 1}`) : null,
        pageMap,
        pixelSize: imagej.pixelSize ?? null,
      };
    }
    return {
      format: 'ImageJ TIFF',
      depth: 1,
      names: imagej.sizeC === pages && pages > 1 ? Array.from({ length: pages }, (_, i) => `Channel ${i + 1}`) : null,
      pixelSize: imagej.pixelSize ?? null,
    };
  }
  return null;
}

/**
 * Channel choices for an image with `planes` and optional `slices[z]`: each single plane, plus
 * `'rgb'` first when red/green/blue planes are present.
 */
export function channelChoices(image) {
  const slices = image.slices ?? [image.planes];
  const choices = image.planes.map((plane, index) => ({
    id: String(index),
    label: plane.label,
    planes: [plane],
    planesAt: (z = 0) => [slices[z][index]],
  }));
  const rgbIndices = RGB_CHANNELS.map((kind) => image.planes.findIndex((plane) => plane.kind === kind));
  if (rgbIndices.every((index) => index >= 0)) {
    choices.unshift({
      id: 'rgb',
      label: 'Colour (RGB)',
      planes: rgbIndices.map((index) => image.planes[index]),
      planesAt: (z = 0) => rgbIndices.map((index) => slices[z][index]),
    });
  }
  return choices;
}

async function readStackModeTiff(name, buffer, options) {
  const {
    maxPlanes = MAX_PLANES,
    maxDecodedBytes = MAX_DECODED_BYTES,
    palette = 'index',
    checkSize,
  } = options;
  const tiff = await openTiffPlanes(buffer, { pageLimit: maxPlanes + 1, palette });
  const { pages } = tiff;
  if (pages.length > maxPlanes) {
    throw new Error(`${name} has more than ${maxPlanes} planes; save the plane or sub-stack to segment as its own image.`);
  }
  if (!pages.length) throw new Error(`${name} has no image pages.`);
  const { width, height } = pages[0];
  checkSize(name, width, height);
  if (pages.some((page) => page.width !== width || page.height !== height)) {
    throw new Error(`${name} has pages of different sizes; save the plane to segment as its own image.`);
  }
  const bytes = tiff.decodedBytes();
  if (bytes > maxDecodedBytes) {
    throw new Error(`${name} holds ${(bytes / 2 ** 30).toFixed(1)} GB of pixels in ${pages.length} pages; save the plane to segment as its own image.`);
  }

  // Always read IFD 0's description directly (even if IFD 0 is reduced-resolution) so OME-XML
  // time-series or BinaryOnly companion-file headers cannot be silently dropped.
  const rawDescription = (await readTiffDescription(buffer)) || tiff.description;
  const ome = parseOmeDescription(rawDescription);
  if (!ome && isOmeDescription(rawDescription)) {
    throw new Error(`${name} references OME-XML metadata in a companion file; open the companion file set in Fiji and save it as one OME-TIFF.`);
  }
  const imagej = ome ? null : parseImagejDescription(rawDescription);
  if (ome && ome.images > 1) {
    throw new Error(`${name} holds ${ome.images} OME image series; save the series you need as its own file.`);
  }
  if (ome && ome.sizeT > 1) {
    throw new Error(`${name} is a time series (${ome.sizeT} time points); save one time point as its own file.`);
  }
  if (imagej && imagej.sizeT > 1) {
    throw new Error(`${name} is a time series (${imagej.sizeT} frames); save one time point as its own file.`);
  }

  const singleSampleAll = pages.every((page) => page.samples.filter((s) => s !== 'alpha').length === 1);

  if (ome && ome.sizeZ > 1) {
    if (!singleSampleAll) {
      throw new Error(`${name} stores multiple samples per pixel inside a 3D OME-TIFF stack; save separate greyscale channels.`);
    }
    const stackPages = await openTiffStackPages(buffer);
    if (ome.sizeZ * ome.sizeC !== stackPages.pages) {
      throw new Error(`${name} declares ${ome.sizeZ} Z slices × ${ome.sizeC} channels but holds ${stackPages.pages} mapped planes.`);
    }
    const ordered = [];
    for (let i = 0; i < stackPages.pages; i += 1) ordered.push(await stackPages.readPage(i));
    const order = String(ome.dimensionOrder ?? 'XYZCT').slice(2);
    const zFirst = order.indexOf('Z') < order.indexOf('C');
    const channels = [];
    const planes = [];
    for (let c = 0; c < ome.sizeC; c += 1) {
      const chName = ome.channels[c]?.name || (ome.sizeC > 1 ? `Channel ${c + 1}` : 'Intensity');
      const channelSlices = [];
      for (let z = 0; z < ome.sizeZ; z += 1) {
        const idx = zFirst ? c * ome.sizeZ + z : z * ome.sizeC + c;
        channelSlices.push(ordered[idx]);
      }
      channels.push({ label: chName, data: packStack(channelSlices) });
    }
    for (let z = 0; z < ome.sizeZ; z += 1) {
      for (let c = 0; c < ome.sizeC; c += 1) {
        const idx = zFirst ? c * ome.sizeZ + z : z * ome.sizeC + c;
        const chName = ome.channels[c]?.name || `Channel ${c + 1}`;
        planes.push({ label: ome.sizeC > 1 ? `Slice ${z + 1} · ${chName}` : `Slice ${z + 1}`, data: ordered[idx] });
      }
    }
    return {
      width,
      height,
      depth: ome.sizeZ,
      format: 'OME-TIFF',
      planes,
      isRgb: false,
      stack: { depth: ome.sizeZ, channels },
      is3dHint: true,
      spacing: extractTiffSpacing(stackPages.metadata),
    };
  }

  if (imagej && imagej.sizeZ > 1) {
    if (!singleSampleAll) {
      throw new Error(`${name} stores multiple samples per pixel inside a 3D ImageJ stack; save separate greyscale channels.`);
    }
    const stackPages = await openTiffStackPages(buffer);
    const sizeC = imagej.sizeC;
    const sizeZ = imagej.sizeZ;
    if (sizeC * sizeZ !== stackPages.pages) {
      throw new Error(`${name} declares ${sizeZ} slices × ${sizeC} channels but holds ${stackPages.pages} pages.`);
    }
    const ordered = [];
    for (let i = 0; i < stackPages.pages; i += 1) ordered.push(await stackPages.readPage(i));
    const channels = [];
    for (let c = 0; c < sizeC; c += 1) {
      const chName = sizeC > 1 ? `Channel ${c + 1}` : 'Intensity';
      const channelSlices = [];
      for (let z = 0; z < sizeZ; z += 1) channelSlices.push(ordered[z * sizeC + c]);
      channels.push({ label: chName, data: packStack(channelSlices) });
    }
    const planes = [];
    for (let z = 0; z < sizeZ; z += 1) {
      for (let c = 0; c < sizeC; c += 1) {
        planes.push({
          label: sizeC > 1 ? `Slice ${z + 1} · Channel ${c + 1}` : `Slice ${z + 1}`,
          data: ordered[z * sizeC + c],
        });
      }
    }
    return {
      width,
      height,
      depth: sizeZ,
      format: 'TIFF',
      planes,
      isRgb: false,
      stack: { depth: sizeZ, channels },
      is3dHint: true,
      spacing: extractTiffSpacing(stackPages.metadata),
    };
  }

  if (!ome && !imagej && pages.length >= 2 && singleSampleAll) {
    const stackPages = await openTiffStackPages(buffer);
    const ordered = [];
    for (let i = 0; i < stackPages.pages; i += 1) ordered.push(await stackPages.readPage(i));
    const planes = ordered.map((data, index) => ({ label: `Page ${index + 1}`, data }));
    const stack = { depth: stackPages.pages, channels: [{ label: 'Intensity', data: packStack(ordered) }] };
    const is3dHint = tifffileShape3d(tiff.description, stackPages.pages) || stackPages.pages >= 5;
    return {
      width,
      height,
      depth: stackPages.pages,
      format: 'TIFF',
      planes,
      isRgb: false,
      stack,
      is3dHint,
      spacing: extractTiffSpacing(stackPages.metadata),
    };
  }

  const names = ome ? omePageChannels(name, ome, pages.map((page) => page.ifd)) : null;
  const decodedPages = await tiff.readPlanes();
  const planes = [];
  for (const [index, samples] of decodedPages.entries()) {
    for (const { kind, data } of samples) {
      const fallbackPage = imagej && imagej.sizeC > 1 && pages.length === imagej.sizeC
        ? `Channel ${index + 1}`
        : (pages.length > 1 ? `Page ${index + 1}` : '');
      const page = names?.[index] ?? fallbackPage;
      const part = samples.length > 1 ? kind : '';
      planes.push({ label: [page, part].filter(Boolean).join(' · ') || 'Intensity', data });
    }
  }
  const isRgb = pages.length === 1
    && decodedPages[0].length === 3
    && decodedPages[0].every((sample, idx) => sample.kind === RGB_CHANNELS[idx]);
  let spacingMeta = ome ?? imagej;
  if (imagej && !ome) {
    try {
      spacingMeta = (await inspectTiffStack(buffer, { rgb: 'mean' })).metadata;
    } catch {
      // Multi-sample non-RGB ImageJ TIFFs keep description-only metadata.
    }
  }
  return {
    width,
    height,
    depth: 1,
    format: ome ? 'OME-TIFF' : 'TIFF',
    planes,
    isRgb,
    stack: null,
    is3dHint: false,
    spacing: extractTiffSpacing(spacingMeta),
  };
}

async function readSlicesModeTiff(name, buffer, options) {
  const {
    maxPlanes = 512,
    maxVoxels = 128 * 1024 * 1024,
    maxDecodedBytes = MAX_DECODED_BYTES,
    palette = 'rgb',
    checkSize,
  } = options;
  const tiff = await openTiffPlanes(buffer, { pageLimit: maxPlanes + 1, palette });
  const { pages } = tiff;
  if (pages.length > maxPlanes) {
    throw new Error(`${name} has more than ${maxPlanes} planes; crop the stack to at most ${maxPlanes} planes first.`);
  }
  if (!pages.length) throw new Error(`${name} has no image pages.`);
  const { width, height } = pages[0];
  checkSize(name, width, height);
  const layout = describedLayout(name, tiff.description, pages.map((page) => page.ifd));
  if (pages.some((page) => page.width !== width || page.height !== height)) {
    throw new Error(`${name} has pages of different sizes; save the image to segment on its own.`);
  }
  const depth = layout?.depth ?? 1;
  if (depth > 1 && width * height * depth > maxVoxels) {
    throw new Error(`${name} (${width} × ${height} × ${depth}) exceeds the ${maxVoxels.toLocaleString()} voxel limit; crop the stack first.`);
  }
  const bytes = tiff.decodedBytes();
  if (bytes > maxDecodedBytes) {
    throw new Error(`${name} holds ${(bytes / 2 ** 30).toFixed(1)} GB of pixels in ${pages.length} pages; crop or save fewer planes first.`);
  }
  let pixelSize = layout?.pixelSize ?? null;
  if (!pixelSize?.x && !pixelSize?.y) {
    try {
      const meta = (await inspectTiffStack(buffer, { rgb: 'mean' })).metadata;
      const px = meta?.pixelSize;
      if (px && (px.x || px.y || px.z)) {
        pixelSize = { x: px.x ?? null, y: px.y ?? null, z: px.z ?? null };
      }
    } catch {
      // Multi-sample non-RGB TIFFs keep description-only metadata.
    }
  }
  const decodedPages = await tiff.readPlanes();
  if (layout?.depth > 1) {
    const slices = layout.pageMap.map((channelPages) => {
      const slicePlanes = [];
      channelPages.forEach((pageIndex, c) => {
        const samples = decodedPages[pageIndex];
        for (const { kind, data } of samples) {
          const page = layout.names?.[c] ?? '';
          const part = samples.length > 1 ? kind : '';
          slicePlanes.push({ label: [page, part].filter(Boolean).join(' · ') || 'Intensity', kind, data });
        }
      });
      return slicePlanes;
    });
    return { width, height, depth: layout.depth, format: layout.format, pixelSize, planes: slices[0], slices };
  }
  const planes = [];
  for (const [index, samples] of decodedPages.entries()) {
    for (const { kind, data } of samples) {
      const page = layout?.names?.[index] ?? (pages.length > 1 ? `Page ${index + 1}` : '');
      const part = samples.length > 1 ? kind : '';
      planes.push({ label: [page, part].filter(Boolean).join(' · ') || 'Intensity', kind, data });
    }
  }
  return { width, height, depth: 1, format: layout?.format ?? 'TIFF', pixelSize, planes, slices: [planes] };
}

function readMicroscopyPng(name, buffer, options) {
  const { layout = 'stack', checkSize } = options;
  const bytes = new Uint8Array(buffer);
  preflightPng(name, bytes, { ...options, checkSize });
  const png = decodePng(bytes);
  checkSize(name, png.width, png.height);
  let { data, channels } = png;
  if (png.palette) {
    data = convertIndexedToRgb(png);
    channels = png.palette[0].length;
  } else if (png.depth < 8) {
    data = unpackPngBits(png);
  }
  const colour = channels >= 3;
  const kept = colour ? 3 : 1;
  const planes = [];
  for (let c = 0; c < kept; c += 1) {
    const plane = new data.constructor(png.width * png.height);
    for (let i = 0; i < plane.length; i += 1) plane[i] = data[i * channels + c];
    const entry = { label: colour ? RGB_CHANNELS[c] : 'Intensity', data: plane };
    if (layout === 'slices') entry.kind = colour ? RGB_CHANNELS[c] : 'sample 1';
    planes.push(entry);
  }
  if (layout === 'slices') {
    return { width: png.width, height: png.height, depth: 1, format: 'PNG', planes, slices: [planes] };
  }
  return { width: png.width, height: png.height, depth: 1, format: 'PNG', planes, isRgb: colour, stack: null, is3dHint: false, spacing: null };
}

/**
 * Reads a 2D microscopy image or 3D TIFF/OME-TIFF/ImageJ stack (or PNG) into its planes.
 * `layout: "stack"` (default, StarDist/Cellpose) packs 3D volumes into `stack.channels`;
 * `layout: "slices"` (micro-sam) keeps per-slice plane arrays in `slices[z]`.
 */
export async function readMicroscopyImage(name, buffer, options = {}) {
  const layout = options.layout ?? 'stack';
  const checkSize = options.checkSize ?? ((n, w, h) => defaultCheckSize(n, w, h, options));
  const resolved = { ...options, layout, checkSize };
  const bytes = new Uint8Array(buffer, 0, Math.min(8, buffer.byteLength));
  if (isPng(bytes)) return readMicroscopyPng(name, buffer, resolved);
  if (isTiff(bytes)) {
    return layout === 'slices'
      ? readSlicesModeTiff(name, buffer, resolved)
      : readStackModeTiff(name, buffer, resolved);
  }
  throw new Error(`${name} is not a TIFF, OME-TIFF or PNG image.`);
}

/**
 * Reads a bounded 2D RGB brightfield microscopy image (TIFF, OME-TIFF, or PNG) into
 * `{ width, height, format, rgbChw, planes, pixelSize }`.
 */
export async function readBrightfieldImage(name, buffer, options = {}) {
  const {
    appName = 'InstanSeg',
    minSide = 16,
    maxPixels = 4096 * 4096,
    maxDecodedBytes = 512 * 1024 * 1024,
    pageLimit = 8,
    maxPixelSizeUm = 2,
    oversizeMessage = (n, w, h) => `${n} is ${w} × ${h} (${(w * h / 1e6).toFixed(1)} MP); crop images above ${Math.round(maxPixels / 2 ** 20)} MP or run the Standalone container for whole-slide images.`,
  } = options;
  const checkSize = (n, w, h) => defaultCheckSize(n, w, h, { appName, minSide, maxPixels, oversizeMessage });
  const bytes = new Uint8Array(buffer, 0, Math.min(8, buffer.byteLength));

  if (isPng(bytes)) {
    const fullBytes = new Uint8Array(buffer);
    preflightPng(name, fullBytes, { checkSize, maxDecodedBytes, budgetUnit: 'MiB' });
    const png = decodePng(fullBytes);
    checkSize(name, png.width, png.height);
    let { data, channels } = png;
    if (png.palette) {
      data = convertIndexedToRgb(png);
      channels = png.palette[0].length;
    }
    if (channels < 3) {
      throw new Error(`${name} is greyscale (${channels} channel); ${appName} brightfield_nuclei requires a 2D RGB brightfield image.`);
    }
    const plane = png.width * png.height;
    const rgbChw = new Float32Array(3 * plane);
    const planes = [];
    for (let c = 0; c < 3; c += 1) {
      const p = new data.constructor(plane);
      const off = c * plane;
      for (let i = 0; i < plane; i += 1) {
        const v = data[i * channels + c];
        p[i] = v;
        rgbChw[off + i] = v;
      }
      planes.push({ label: RGB_CHANNELS[c], data: p });
    }
    return { width: png.width, height: png.height, format: 'PNG', rgbChw, planes, pixelSize: null };
  }

  if (isTiff(bytes)) {
    const tiff = await openTiffPlanes(buffer, { pageLimit, palette: 'rgb' });
    const { pages } = tiff;
    if (!pages.length) throw new Error(`${name} has no image pages.`);
    const { width, height } = pages[0];
    checkSize(name, width, height);
    const decodedBytes = tiff.decodedBytes();
    if (decodedBytes > maxDecodedBytes) {
      throw new Error(`${name} holds ${(decodedBytes / 2 ** 20).toFixed(0)} MiB of pixels; crop it or use the Standalone container.`);
    }

    const rawDescription = (await readTiffDescription(buffer)) || tiff.description;
    const ome = parseOmeDescription(rawDescription);
    if (!ome && isOmeDescription(rawDescription)) {
      throw new Error(`${name} references companion OME-XML metadata; save it as a single self-contained OME-TIFF.`);
    }
    const imagej = ome ? null : parseImagejDescription(rawDescription);
    if (ome && ome.images > 1) {
      throw new Error(`${name} holds ${ome.images} OME series; save one 2D RGB plane as its own file.`);
    }
    if ((ome && ome.sizeZ > 1) || (imagej && imagej.sizeZ > 1)) {
      throw new Error(`${name} is a 3D stack; brightfield_nuclei segments a single 2D RGB brightfield plane.`);
    }
    if ((ome && ome.sizeT > 1) || (imagej && imagej.sizeT > 1)) {
      throw new Error(`${name} is a time series; save one 2D RGB frame as its own file.`);
    }

    const decodedPages = await tiff.readPlanes();
    let rgbPlanes = null;
    if (pages.length === 1 && decodedPages[0].length >= 3) {
      const rgbSamples = decodedPages[0].filter((s) => RGB_CHANNELS.includes(s.kind));
      if (rgbSamples.length === 3) {
        rgbPlanes = RGB_CHANNELS.map((kind) => rgbSamples.find((s) => s.kind === kind).data);
      }
    } else if (pages.length === 3 && decodedPages.every((p) => p.length === 1)) {
      rgbPlanes = decodedPages.map((p) => p[0].data);
    }
    if (!rgbPlanes) {
      throw new Error(`${name} is not a 3-channel 2D RGB brightfield image. ${appName} brightfield_nuclei requires 2D RGB TIFF, OME-TIFF, or PNG.`);
    }

    let spacingMeta = ome ?? imagej;
    if (!spacingMeta) {
      try {
        spacingMeta = (await inspectTiffStack(buffer, { rgb: 'mean' })).metadata;
      } catch {
        // Uncalibrated baseline TIFF.
      }
    }

    const plane = width * height;
    const rgbChw = new Float32Array(3 * plane);
    for (let c = 0; c < 3; c += 1) {
      const src = rgbPlanes[c];
      const off = c * plane;
      for (let i = 0; i < plane; i += 1) rgbChw[off + i] = src[i];
    }

    return {
      width,
      height,
      format: ome ? 'OME-TIFF' : 'TIFF',
      rgbChw,
      planes: RGB_CHANNELS.map((label, c) => ({ label, data: rgbPlanes[c] })),
      pixelSize: extractPixelSizeUm(spacingMeta, { maxUm: maxPixelSizeUm }),
    };
  }

  throw new Error(`${name} is not a TIFF, OME-TIFF, or PNG image.`);
}

/**
 * Writes a 2D or 3D instance label array as an uncompressed 16-bit (or 32-bit when > 65535)
 * TIFF, preserving physical pixel spacing when known.
 *
 * `spacing` may be `{ x, y, z, unit }` (in µm) or a positive scalar pixel size in µm.
 * When `autoNm` is true (e.g. EM images with `< 0.001 µm` pixels), scales to `nm` to prevent
 * 32-bit rational overflow while remaining byte-identical at `>= 0.001 µm`.
 */
export function writeLabelsTiff(labels, width, height, depth = 1, spacing = null, { autoNm = false } = {}) {
  let max = 0;
  for (let i = 0; i < labels.length; i += 1) if (labels[i] > max) max = labels[i];
  const data = max <= 0xffff
    ? (labels instanceof Uint16Array ? labels : Uint16Array.from(labels))
    : Uint32Array.from(labels);
  const sp = typeof spacing === 'number'
    ? (Number.isFinite(spacing) && spacing > 0 ? { x: spacing, y: spacing, z: null, unit: 'micron' } : null)
    : spacing;
  const hasX = sp?.x > 0;
  const hasY = sp?.y > 0;
  const xy = hasX || hasY ? { x: hasX ? sp.x : sp.y, y: hasY ? sp.y : sp.x } : null;
  if (depth <= 1 && !xy) return writeLabelTiff(data, width, height);

  if (autoNm) {
    const zSpacing = depth > 1 && sp?.z > 0 ? sp.z : null;
    const useNm = Boolean(xy && Math.min(xy.x, xy.y) < 0.001);
    const scale = useNm ? 1000 : 1;
    const scaledXy = xy ? { x: xy.x * scale, y: xy.y * scale } : null;
    const scaledZ = zSpacing !== null ? zSpacing * scale : null;
    const unit = xy || zSpacing ? (useNm ? 'nm' : 'micron') : null;
    const description = imagejDescription({ slices: depth, spacing: scaledZ, unit });
    return writeTiffStack({ width, height, data, pixelSize: scaledXy, description });
  }

  const zSpacing = sp?.z > 0 && (xy || sp?.unit !== 'micron') ? sp.z : null;
  const unit = xy
    ? (sp?.unit ?? 'micron')
    : (zSpacing && sp?.unit !== 'micron' ? (sp.unit ?? null) : null);
  const description = depth > 1
    ? imagejDescription({ slices: depth, spacing: zSpacing, unit })
    : (xy ? imagejDescription({ slices: 1, unit }) : '');
  return writeTiffStack({ width, height, data, description, pixelSize: xy });
}

// --- Greyscale stack layout & float/RGB ImageJ TIFF helpers (structure-tensor et al.) ---

function relativeSpacing(declared) {
  const dx = declared?.x ?? declared?.y ?? declared?.z;
  if (!dx) return [1, 1, 1];
  return [declared.x ?? dx, declared.y ?? dx, declared.z ?? dx].map((size) => size / dx);
}

/**
 * The layout of a greyscale TIFF (a File, read range by range, or an ArrayBuffer) from its
 * headers alone: `{ dims: [nx, ny, nz], spacing: [dx, dy, dz], unit }`.
 */
export async function tiffLayout(source) {
  const { width, height, pages, samplesPerPixel, metadata } = await inspectTiffStack(source, { rgb: 'mean' });
  const { kind, sizeZ, pixelSize } = metadata;
  const channels = kind === 'ome' && metadata.sizeC === samplesPerPixel ? 1 : metadata.sizeC;
  const sizeT = kind === 'baseline' ? 1 : metadata.sizeT;
  if (channels > 1 || sizeT > 1) {
    const parts = [channels > 1 ? `${channels} channels` : null, sizeT > 1 ? `${sizeT} time points` : null].filter(Boolean).join(' and ');
    throw new Error(`This TIFF is a hyperstack with ${parts}. In Fiji, use Image › Duplicate with one channel and one time point, save it as TIFF and load that.`);
  }
  if (kind === 'ome' && pages < sizeZ) {
    throw new Error(`This OME-TIFF declares ${sizeZ} planes but holds ${pages}; its other planes are in other files. Save the stack as one TIFF.`);
  }
  if (pixelSize.x !== null) {
    const dx = pixelSize.x;
    return { dims: [width, height, pages], spacing: [dx, pixelSize.y ?? dx, pixelSize.z ?? dx], unit: kind === 'imagej' ? 'micron' : '\u00b5m' };
  }
  return { dims: [width, height, pages], spacing: relativeSpacing(metadata.declaredSpacing), unit: 'pixel' };
}

/**
 * One greyscale image or stack from TIFF bytes: `{ data: Float64Array, dims, spacing, unit }`.
 * Colour pages become the mean of their channels (ImageJ's RGB to 8-bit conversion).
 */
export async function readGreyscaleTiff(buffer) {
  const layout = await tiffLayout(buffer);
  const { data } = await readTiffStack(buffer, { rgb: 'mean', Type: Float64Array, maxBytes: Infinity });
  return { data, ...layout };
}

/**
 * A little-endian TIFF ArrayBuffer of float32 voxels, or of RGB triplets from a Uint8Array
 * (`rgb: true`), one page per z, with an ImageJ stack description and the voxel size.
 */
export function writeImagejTiff({ data, dims, spacing = [1, 1, 1], unit = 'pixel', rgb = false }) {
  const [nx, ny, nz] = dims;
  const description = [
    'ImageJ=1.54f',
    `images=${nz}`,
    ...(nz > 1 ? [`slices=${nz}`, `spacing=${spacing[2]}`] : []),
    `unit=${unit === 'pixel' ? 'pixel' : 'micron'}`,
    '',
  ].join('\n');
  const samples = rgb || data instanceof Float32Array ? data : Float32Array.from(data);
  return writeTiffStack({ width: nx, height: ny, data: samples, description, pixelSize: { x: spacing[0], y: spacing[1] }, rgb }).buffer;
}

/** Interleaved `[x, y, z]` per voxel to three frames, the NIfTI vector layout. */
export function frameMajor(vectors) {
  const n = vectors.length / 3;
  const frames = new Float32Array(vectors.length);
  for (let i = 0; i < n; i += 1) {
    for (let k = 0; k < 3; k += 1) frames[k * n + i] = vectors[3 * i + k];
  }
  return frames;
}
