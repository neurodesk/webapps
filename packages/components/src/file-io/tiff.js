// Multi-page greyscale TIFF stacks (baseline, ImageJ and OME-TIFF): read with geotiff, written
// as uncompressed little-endian baseline TIFF that ImageJ, Fiji, tifffile and geotiff open.
// `openTiffPages` (at the end) reads page by page and keeps RGB samples apart instead.
//
// A stack is one plane per full-resolution page (reduced-resolution pages, NewSubfileType bit 0,
// are skipped), in page order unless OME TiffData maps the pages to other planes, all the same
// size and sample type. The reader refuses colour, multi-sample pages (other than one grey sample
// plus alpha) and palette images rather than guessing a channel; an ImageJ 8-bit palette (a
// display lookup table) is read as intensity, and WhiteIsZero integers are inverted. It refuses a
// stack whose decoded size is above `maxBytes` from the page directories alone, before any pixel
// is decoded. `rgb: 'mean'` reads RGB pages as the mean of their red, green and blue samples
// instead, as ImageJ converts RGB to 8-bit. Plain TIFF resolution tags are print sizes, not voxel
// sizes: they are reported only as `declaredSpacing` ratios.
//
// A 2D image with several channels (RGB, palette, multi-sample or one page per channel) is read
// with `openTiffPlanes`, which keeps every sample as a plane of its own.
import { GeoTIFF, fromArrayBuffer, getDecoder } from 'geotiff';
import { InputTooLargeError, MAX_INPUT_BYTES } from './input-limits.js';

// PhotometricInterpretation values converted to RGB through geotiff's readRGB.
const CONVERTED_TO_RGB = new Set([3, 5, 6, 8]);

// geotiff converts CMYK, YCbCr and CIELab with 8-bit arithmetic (255 - c), so only 8-bit samples
// convert correctly; a palette looks its 8 or 16-bit index up in the colour map.
const EIGHT_BIT_CONVERSIONS = new Set([5, 6, 8]);

function bitsPerSample(image) {
  // TIFF 6.0 section 8: BitsPerSample defaults to 1 (bilevel) when omitted, whereas
  // geotiff's getBitsPerSample() returns 0 when the tag is absent.
  const raw = image.fileDirectory.getValue('BitsPerSample');
  if (raw === undefined || raw === null) return 1;
  return Array.isArray(raw) || ArrayBuffer.isView(raw) ? Number(raw[0] ?? 1) : Number(raw);
}

// geotiff 3.0.5's applyPredictor accumulates predictor 2 in host little-endian TypedArrays and
// always unshuffles predictor 3 floats into little-endian byte order, corrupting big-endian TIFFs.
function applyBigEndianPredictor(block, predictor, width, height, bps, planarConfiguration) {
  if (!predictor || predictor === 1) return block;
  for (let i = 0; i < bps.length; i += 1) {
    if (bps[i] % 8 !== 0) throw new Error('When decoding with predictor, only multiple of 8 bits are supported.');
    if (bps[i] !== bps[0]) throw new Error('When decoding with predictor, all samples must have the same size.');
  }
  const bits = bps[0];
  const bytesPerSample = bits / 8;
  const stride = planarConfiguration === 2 ? 1 : bps.length;
  const rowStrideBytes = stride * width * bytesPerSample;
  for (let row = 0; row < height; row += 1) {
    const rowOffset = row * rowStrideBytes;
    if (rowOffset >= block.byteLength) break;
    const rowBytes = Math.min(rowStrideBytes, block.byteLength - rowOffset);
    if (predictor === 2) {
      if (bits === 8) {
        const bytes = new Uint8Array(block, rowOffset, rowBytes);
        for (let i = stride; i < bytes.length; i += 1) bytes[i] = (bytes[i] + bytes[i - stride]) & 0xff;
      } else if (bits === 16) {
        const view = new DataView(block, rowOffset, rowBytes);
        const samples = Math.floor(rowBytes / 2);
        for (let s = stride; s < samples; s += 1) {
          const off = s * 2;
          const prev = (s - stride) * 2;
          view.setUint16(off, (view.getUint16(off, false) + view.getUint16(prev, false)) & 0xffff, false);
        }
      } else if (bits === 32) {
        const view = new DataView(block, rowOffset, rowBytes);
        const samples = Math.floor(rowBytes / 4);
        for (let s = stride; s < samples; s += 1) {
          const off = s * 4;
          const prev = (s - stride) * 4;
          view.setUint32(off, (view.getUint32(off, false) + view.getUint32(prev, false)) >>> 0, false);
        }
      } else {
        throw new Error(`Predictor 2 not allowed with ${bits} bits per sample.`);
      }
    } else if (predictor === 3) {
      const bytes = new Uint8Array(block, rowOffset, rowBytes);
      for (let i = stride; i < bytes.length; i += 1) bytes[i] = (bytes[i] + bytes[i - stride]) & 0xff;
      const wc = Math.floor(bytes.length / bytesPerSample);
      const copy = bytes.slice();
      // Adobe Tech Note 3 stores byte planes MSB-first; big-endian samples keep byte 0 = MSB.
      for (let i = 0; i < wc; i += 1) {
        for (let b = 0; b < bytesPerSample; b += 1) {
          bytes[bytesPerSample * i + b] = copy[b * wc + i];
        }
      }
    }
  }
  return block;
}

const BIG_ENDIAN_PREDICTOR_POOL = {
  bindParameters(compression, decoderParameters) {
    const { predictor, tileWidth, tileHeight, bitsPerSample: bps, planarConfiguration } = decoderParameters;
    const decoderPromise = getDecoder(compression, { ...decoderParameters, predictor: 1 });
    return {
      async decode(buffer) {
        const decoder = await decoderPromise;
        const decoded = await decoder.decode(buffer);
        if (predictor === 2 || predictor === 3) {
          const adapted = Array.isArray(bps) || ArrayBuffer.isView(bps) ? Array.from(bps) : [bps];
          return applyBigEndianPredictor(decoded, predictor, tileWidth, tileHeight, adapted, planarConfiguration);
        }
        return decoded;
      },
    };
  },
};

function wrapBigEndianImage(image) {
  if (!image || image.littleEndian) return image;
  const predictor = Number(image.fileDirectory?.getValue?.('Predictor') ?? 1);
  if (predictor !== 2 && predictor !== 3) return image;
  const withPool = (options = {}) => (options.pool ? options : { ...options, pool: BIG_ENDIAN_PREDICTOR_POOL });
  return new Proxy(image, {
    get(target, key) {
      if (key === 'readRasters') return (options) => target.readRasters(withPool(options));
      if (key === 'readRGB') return (options) => target.readRGB(withPool(options));
      const value = Reflect.get(target, key);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

function wrapBigEndianTiff(tiff) {
  if (!tiff || tiff.littleEndian) return tiff;
  return new Proxy(tiff, {
    get(target, key) {
      if (key === 'getImage') return async (index = 0) => wrapBigEndianImage(await target.getImage(index));
      const value = Reflect.get(target, key);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

async function checkYcbcrSubsampling(image, photometric) {
  if (photometric !== 6) return;
  const compression = Number((await tag(image, 'Compression')) ?? 1);
  // JPEG compression (7) upsamples chroma inside the JPEG decoder; other compressions pack subsampled bytes.
  if (compression === 7) return;
  const sub = values(await tag(image, 'YCbCrSubSampling'));
  const [horiz, vert] = sub.length >= 2 ? sub : [2, 2];
  if (horiz !== 1 || vert !== 1) {
    throw new Error(`This YCbCr TIFF uses chroma subsampling (${horiz}:${vert} without JPEG compression), which cannot be decoded here; save it as RGB.`);
  }
}

const TYPES = {
  '1:8': Uint8Array,
  '1:16': Uint16Array,
  '1:32': Uint32Array,
  '2:8': Int8Array,
  '2:16': Int16Array,
  '2:32': Int32Array,
  '3:32': Float32Array,
  '3:64': Float64Array,
};

const MICROMETRES = {
  pm: 1e-6,
  nm: 1e-3,
  nanometer: 1e-3,
  nanometre: 1e-3,
  'µm': 1,
  um: 1,
  micron: 1,
  microns: 1,
  micrometer: 1,
  micrometre: 1,
  mm: 1e3,
  millimeter: 1e3,
  millimetre: 1e3,
  cm: 1e4,
  centimeter: 1e4,
  centimetre: 1e4,
  m: 1e6,
  meter: 1e6,
  metre: 1e6,
};

const SECONDS = { ns: 1e-9, 'µs': 1e-6, us: 1e-6, ms: 1e-3, s: 1, sec: 1, second: 1, seconds: 1, min: 60, h: 3600 };

const PHOTOMETRIC = { 2: 'RGB', 3: 'palette', 4: 'transparency mask', 5: 'CMYK', 6: 'YCbCr', 8: 'CIELab' };

function normaliseUnit(unit) {
  return String(unit ?? '').trim().replace(/\\u00b5/gi, 'µ').replace(/μ/g, 'µ').toLowerCase();
}

/** A length unit's size in micrometres, or null when the unit is unknown or absent. */
export function micrometresPerUnit(unit) {
  return MICROMETRES[normaliseUnit(unit)] ?? null;
}

function secondsPerUnit(unit) {
  return SECONDS[normaliseUnit(unit)] ?? null;
}

function finite(value) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : null;
}

function rational(value) {
  if (value == null) return null;
  if (Array.isArray(value) || ArrayBuffer.isView(value)) return value[1] ? value[0] / value[1] : null;
  return Number(value);
}

const ENTITIES = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };

/** XML character and predefined entity references decoded (`&#181;m` is `µm`). */
export function decodeXml(value) {
  return value.replace(/&(?:#x([\da-f]+)|#(\d+)|(\w+));/gi, (reference, hex, decimal, name) => {
    if (hex || decimal) return String.fromCodePoint(parseInt(hex ?? decimal, hex ? 16 : 10));
    return ENTITIES[name] ?? reference;
  });
}

/** An XML start tag's attribute, in either quote form, with entities decoded. */
function xmlAttribute(tag, name) {
  const match = tag.match(new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`));
  return match ? decodeXml(match[1] ?? match[2]) : undefined;
}

/** Recognise OME-XML even when its image metadata lives in a companion file. */
export function isOmeDescription(description) {
  return /<(?:[\w.-]+:)?OME\b/.test(String(description ?? ''));
}

const INTEGER = /^\d+$/;

/** OME-XML `Pixels` attributes, whatever the namespace prefix (`<Pixels>`, `<ome:Pixels>`). */
export function parseOmeDescription(description) {
  const text = String(description ?? '');
  const root = text.match(/<(?:[\w.-]+:)?OME\b[^>]*>/)?.[0];
  if (!root) return null;
  const images = text.match(/<(?:[\w.-]+:)?Image\b[^>]*>/g) ?? [];
  const pixels = text.match(/<(?:[\w.-]+:)?Pixels\b[^>]*>/)?.[0];
  if (!pixels) return null;
  const attribute = (name) => xmlAttribute(pixels, name);
  const size = (axis) => {
    const value = finite(attribute(`PhysicalSize${axis}`));
    const scale = micrometresPerUnit(attribute(`PhysicalSize${axis}Unit`) ?? 'µm');
    return value && scale ? value * scale : null;
  };
  const increment = finite(attribute('TimeIncrement'));
  const timeScale = secondsPerUnit(attribute('TimeIncrementUnit') ?? 's');
  return {
    kind: 'ome',
    images: images.length,
    dimensionOrder: attribute('DimensionOrder') ?? null,
    sizeC: Number(attribute('SizeC') ?? 1),
    sizeZ: Number(attribute('SizeZ') ?? 1),
    sizeT: Number(attribute('SizeT') ?? 1),
    pixelSize: { x: size('X'), y: size('Y'), z: size('Z') },
    declaredSpacing: { x: finite(attribute('PhysicalSizeX')), y: finite(attribute('PhysicalSizeY')), z: finite(attribute('PhysicalSizeZ')), unit: attribute('PhysicalSizeXUnit') ?? 'µm' },
    frameInterval: increment && timeScale ? increment * timeScale : null,
    stagePosition: omeStagePosition(text),
    uuid: xmlAttribute(root, 'UUID') ?? null,
    channels: omeChannels(text),
    tiffData: omeTiffData(text),
  };
}

/** The first image's XML, or the whole description when it has no closed Image element. */
function firstImage(text) {
  return text.match(/<(?:[\w.-]+:)?Image\b[\s\S]*?<\/(?:[\w.-]+:)?Image\s*>/)?.[0] ?? text;
}

/**
 * The first image's Channel elements: Name (null when absent or empty) and SamplesPerPixel (null
 * when absent, NaN when it is not a positive integer).
 */
function omeChannels(text) {
  return (firstImage(text).match(/<(?:[\w.-]+:)?Channel\b[^>]*>/g) ?? []).map((tag) => {
    const samples = xmlAttribute(tag, 'SamplesPerPixel')?.trim();
    return {
      name: xmlAttribute(tag, 'Name') || null,
      samplesPerPixel: samples === undefined ? null : INTEGER.test(samples) && Number(samples) > 0 ? Number(samples) : NaN,
    };
  });
}

/**
 * The first image's TiffData elements: IFD, FirstC, FirstZ, FirstT and PlaneCount as written
 * (undefined when absent; the reader decides what a malformed value means), and the UUID of the
 * file holding those planes (null when they are in this file's own pages).
 */
function omeTiffData(text) {
  const elements = firstImage(text).match(/<(?:[\w.-]+:)?TiffData\b[^>]*?(?:\/>|>[\s\S]*?<\/(?:[\w.-]+:)?TiffData\s*>)/g) ?? [];
  return elements.map((element) => {
    const tag = element.match(/^<[^>]*>/)[0];
    const uuid = element.match(/<(?:[\w.-]+:)?UUID\b[^>]*>([^<]*)</)?.[1];
    return {
      IFD: xmlAttribute(tag, 'IFD'),
      FirstC: xmlAttribute(tag, 'FirstC'),
      FirstZ: xmlAttribute(tag, 'FirstZ'),
      FirstT: xmlAttribute(tag, 'FirstT'),
      PlaneCount: xmlAttribute(tag, 'PlaneCount'),
      uuid: uuid ? decodeXml(uuid).trim() || null : null,
    };
  });
}

/**
 * The stage position of the first image's first plane (TheZ, TheC and TheT 0, the OME
 * default when absent), in micrometres (z is null when absent), or null when that plane does
 * not record x and y. Positions of other planes or other images are never used: a position
 * recorded only at a later z plane is not the stack's origin. A position without a unit is
 * taken as micrometres.
 */
function omeStagePosition(text) {
  const image = text.match(/<(?:[\w.-]+:)?Image\b[\s\S]*?<\/(?:[\w.-]+:)?Image\s*>/)?.[0];
  const pixels = image?.match(/<(?:[\w.-]+:)?Pixels\b[^>]*?(?:\/>|>[\s\S]*?<\/(?:[\w.-]+:)?Pixels\s*>)/)?.[0];
  if (!pixels) return null;
  const index = (plane, name) => Number(xmlAttribute(plane, name) ?? 0);
  const first = (pixels.match(/<(?:[\w.-]+:)?Plane\b[^>]*>/g) ?? [])
    .find((plane) => index(plane, 'TheZ') === 0 && index(plane, 'TheC') === 0 && index(plane, 'TheT') === 0);
  if (!first) return null;
  const axis = (name) => {
    const raw = xmlAttribute(first, `Position${name}`);
    if (raw === undefined || raw.trim() === '') return null;
    const value = Number(raw);
    const scale = micrometresPerUnit(xmlAttribute(first, `Position${name}Unit`) ?? 'µm');
    return Number.isFinite(value) && scale ? value * scale : null;
  };
  const x = axis('X');
  const y = axis('Y');
  return x !== null && y !== null ? { x, y, z: axis('Z') } : null;
}

/**
 * The channel extent of the plane grid. OME counts samples in SizeC, so an interleaved RGB
 * image is SizeC 3 with one `<Channel SamplesPerPixel="3">` and one IFD per plane. The samples
 * the first page holds decide when there are several and they divide SizeC (the pages are the
 * data; their `<Channel>` elements can contradict them), else the channels' SamplesPerPixel
 * when they add up to SizeC, else the first channel's when it divides SizeC.
 */
function planeChannels(sizeC, channels, pageSamples) {
  const divides = (count) => Number.isInteger(count) && count > 1 && sizeC % count === 0;
  if (divides(pageSamples)) return sizeC / pageSamples;
  const samples = channels.map((channel) => (Number.isInteger(channel.samplesPerPixel) ? channel.samplesPerPixel : null));
  if (samples.length && samples.every((count) => count !== null) && samples.reduce((sum, count) => sum + count, 0) === sizeC) return samples.length;
  return divides(samples[0]) ? sizeC / samples[0] : sizeC;
}

/** A TiffData attribute as a plane index or count: `fallback` when absent, NaN when malformed. */
function tiffDataNumber(value, fallback) {
  return value === undefined ? fallback : INTEGER.test(value.trim()) ? Number(value) : NaN;
}

/**
 * The IFD of each plane, in the order of `DimensionOrder` (plane k is the k-th page of a
 * sequential file), or null when the description has no TiffData. Throws for planes in another
 * file, a mapping it cannot follow, planes mapped twice or not at all, IFDs the file does not
 * have and an IFD named for two planes.
 */
function omePlaneIfds(ome, ifdCount, pageSamples) {
  const blocks = ome.tiffData.map((entry) => ({
    ifd: tiffDataNumber(entry.IFD, null),
    first: { Z: tiffDataNumber(entry.FirstZ, 0), C: tiffDataNumber(entry.FirstC, 0), T: tiffDataNumber(entry.FirstT, 0) },
    planeCount: tiffDataNumber(entry.PlaneCount, null),
    uuid: entry.uuid,
  }));
  if (!blocks.length) return null;
  const fileUuid = ome.uuid ?? blocks[0].uuid;
  const external = blocks.some((block) => block.uuid && block.uuid !== fileUuid);
  if (external || new Set(blocks.map((block) => block.uuid)).size > 1) {
    throw new Error('This OME-TIFF keeps some of its planes in other files; open the companion file set in Fiji and save it as one OME-TIFF.');
  }
  const sizes = { Z: ome.sizeZ, C: planeChannels(ome.sizeC, ome.channels, pageSamples), T: ome.sizeT };
  const order = String(ome.dimensionOrder ?? 'XYZCT').slice(2).split('');
  if (order.length !== 3 || !['Z', 'C', 'T'].every((axis) => order.includes(axis) && Number.isInteger(sizes[axis]) && sizes[axis] > 0)) {
    throw new Error(`This OME-TIFF's DimensionOrder (${ome.dimensionOrder}) or sizes cannot be followed.`);
  }
  const planes = sizes.Z * sizes.C * sizes.T;
  const index = (first) => order.reduceRight((linear, axis) => linear * sizes[axis] + first[axis], 0);
  const map = new Array(planes).fill(-1);
  for (const [k, block] of blocks.entries()) {
    const values = [block.ifd ?? 0, block.planeCount ?? 0, block.first.Z, block.first.C, block.first.T];
    if (values.some((value) => !Number.isInteger(value) || value < 0) || order.some((axis) => block.first[axis] >= sizes[axis])) {
      throw new Error(`This OME-TIFF's TiffData ${k + 1} is not a valid plane mapping.`);
    }
    const start = index(block.first);
    // OME: without IFD the block starts at IFD 0; without PlaneCount it maps one plane when IFD
    // is given, else every remaining plane.
    const ifd = block.ifd ?? 0;
    const count = block.planeCount ?? (block.ifd === null ? planes - start : 1);
    // An explicit PlaneCount past the planes Pixels declares contradicts the sizes.
    if (block.planeCount !== null && block.planeCount !== undefined && start + count > planes) {
      throw new Error(`This OME-TIFF's TiffData maps ${start + count} planes but its Pixels declare ${planes}; save it again.`);
    }
    for (let j = 0; j < count && start + j < planes; j++) {
      if (map[start + j] !== -1) throw new Error(`This OME-TIFF's TiffData maps plane ${start + j + 1} twice.`);
      map[start + j] = ifd + j;
    }
  }
  const missing = map.indexOf(-1);
  if (missing >= 0) throw new Error(`This OME-TIFF's TiffData maps no page to plane ${missing + 1}.`);
  const outside = map.find((ifd) => ifd >= ifdCount);
  if (outside !== undefined) throw new Error(`This OME-TIFF's TiffData names page ${outside + 1}, but the file has ${ifdCount}.`);
  const twice = map.find((ifd, plane) => map.indexOf(ifd) !== plane);
  if (twice !== undefined) throw new Error(`This OME-TIFF's TiffData names page ${twice + 1} for two planes.`);
  return map;
}

/** ImageJ's `ImageJ=…` description: hyperstack sizes, z spacing, frame interval and unit. */
export function parseImagejDescription(description, resolution = [null, null]) {
  const text = String(description ?? '');
  if (!text.startsWith('ImageJ=')) return null;
  const field = (name) => text.match(new RegExp(`^${name}=(.*)$`, 'm'))?.[1]?.trim();
  const scale = micrometresPerUnit(field('unit'));
  const [x, y] = resolution.map((value) => (value ? 1 / value : null));
  const spacing = finite(field('spacing'));
  const fps = finite(field('fps'));
  const timeScale = secondsPerUnit(field('tunit') ?? 's');
  const interval = finite(field('finterval'));
  const hyperstack = /^hyperstack=true\s*$/m.test(text);
  return {
    kind: 'imagej',
    // ImageJ writes `slices=N` for any stack it has not labelled; only a hyperstack or an
    // explicit `frames=` says which axis the pages are on.
    unlabelledStack: !hyperstack && field('frames') === undefined,
    images: 1,
    sizeC: Number(field('channels') ?? 1),
    sizeZ: Number(field('slices') ?? 1),
    sizeT: Number(field('frames') ?? 1),
    pixelSize: scale ? { x: x ? x * scale : null, y: y ? y * scale : null, z: spacing ? spacing * scale : null } : { x: null, y: null, z: null },
    declaredSpacing: { x, y, z: spacing, unit: field('unit') ?? null },
    frameInterval: interval && timeScale ? interval * timeScale : fps ? 1 / fps : null,
    stagePosition: null,
  };
}

/** A tag's value, loading it when geotiff deferred it (an out-of-line value). */
async function tag(image, name) {
  return image.fileDirectory.hasTag(name) ? image.fileDirectory.loadValue(name) : undefined;
}

/** Whether a page is a reduced-resolution copy (NewSubfileType bit 0): a pyramid level or thumbnail. */
async function reducedResolution(image) {
  return Boolean(Number((await tag(image, 'NewSubfileType')) ?? 0) & 1);
}

function values(value) {
  if (value === undefined || value === null) return [];
  return Array.from(Array.isArray(value) || ArrayBuffer.isView(value) ? value : [value], Number);
}

/**
 * How one page stores its intensity, `{ rgb, whiteIsZero }`, or a refusal. With `rgb: 'mean'`,
 * RGB pages are read as the mean of their first three samples. ExtraSamples 1 and 2
 * are alpha and carry no intensity; 0 (unspecified) is how further channels are stored. ImageJ
 * saves an 8-bit stack shown with a colour lookup table as Palette: its indices are the
 * intensities.
 */
async function pageLayout(image, imagej, rgb) {
  const samples = image.getSamplesPerPixel();
  const photometric = await tag(image, 'PhotometricInterpretation');
  if (rgb === 'mean' && photometric === 2 && samples >= 3) return { rgb: true, whiteIsZero: false };
  const intensities = sampleRoles(1, samples, values(await tag(image, 'ExtraSamples'))).filter((role) => role !== 'alpha').length;
  if (photometric === 3 && !(imagej && intensities === 1 && bitsPerSample(image) === 8)) return { refusal: 'This TIFF is a palette (indexed colour) image; save it as greyscale.' };
  if (intensities !== 1) {
    const kind = PHOTOMETRIC[photometric] ?? 'multi-sample';
    return { refusal: `This TIFF stores ${samples} samples per pixel (${kind}); save one greyscale channel as its own stack.` };
  }
  if (photometric === 0 && image.getSampleFormat() !== 1) return { refusal: 'This TIFF is stored white-is-zero with signed or floating-point samples; save it as a black-is-zero greyscale stack.' };
  if (photometric !== undefined && ![0, 1, 3].includes(photometric)) return { refusal: `This TIFF's photometric interpretation (${PHOTOMETRIC[photometric] ?? photometric}) is not greyscale.` };
  return { whiteIsZero: photometric === 0 };
}

/**
 * A geotiff source that reads only the byte ranges geotiff asks for, so the page directories
 * of a File are parsed without reading its pixels. geotiff's `fromBlob` needs FileReader.
 */
function blobSource(blob) {
  return {
    fileSize: blob.size,
    fetch: (slices) => Promise.all(slices.map(({ offset, length }) => blob.slice(offset, offset + length).arrayBuffer())),
    close() {},
  };
}

const RESOLUTION_UNITS = { 2: 'inch', 3: 'centimeter' };

/**
 * A plain TIFF's pixel size from XResolution/YResolution, in the ResolutionUnit it names (null
 * for none). Many writers put a nominal 72 dpi here, so it is a ratio, never a calibration.
 */
function baselineSpacing(image, resolution) {
  const [x, y] = resolution.map((value) => (finite(value) ? 1 / value : null));
  return { x, y, z: null, unit: RESOLUTION_UNITS[image.fileDirectory.getValue('ResolutionUnit') ?? 2] ?? null };
}

async function openGeoTiff(source) {
  const tiff = source instanceof Blob ? await GeoTIFF.fromSource(blobSource(source)) : await fromArrayBuffer(source);
  return wrapBigEndianTiff(tiff);
}

/** The first page's ImageDescription (NUL terminator removed), or '' when it has none. */
async function pageDescription(image) {
  // geotiff keeps the NUL terminator of a value stored inline in its entry.
  return String((await tag(image, 'ImageDescription')) ?? '').replace(/\0+$/, '');
}

/**
 * The first page's ImageDescription of a TIFF, '' when it has none, read from the page
 * directory alone (a Blob or File range by range).
 * @param {ArrayBuffer | Blob} source
 */
export async function readTiffDescription(source) {
  return pageDescription(await (await openGeoTiff(source)).getImage(0));
}

/** A page's sample type, or a refusal naming the types the reader decodes. */
function sampleType(image) {
  const format = image.getSampleFormat();
  const bits = bitsPerSample(image);
  const Type = TYPES[`${format}:${bits}`];
  if (!Type) throw new Error(`${bits}-bit TIFF samples (format ${format}) are not supported; use 8, 16 or 32-bit integer or 32/64-bit float samples.`);
  return { format, bits, Type };
}

async function openStack(source, rgb) {
  const tiff = await openGeoTiff(source);
  const ifdCount = await tiff.getImageCount();
  const first = await tiff.getImage(0);
  const description = await pageDescription(first);
  const ome = parseOmeDescription(description);
  // A File is read range by range, so values stored past the directory load on demand.
  const resolution = [rational(await tag(first, 'XResolution')), rational(await tag(first, 'YResolution'))];
  const imagej = ome ? null : parseImagejDescription(description, resolution);
  const layout = await pageLayout(first, Boolean(imagej), rgb);
  if (layout.refusal) throw new Error(layout.refusal);
  let { format, bits, Type } = sampleType(first);
  if (ome?.images > 1) throw new Error(`This OME-TIFF holds ${ome.images} image series; save the one you need as its own file.`);
  // The stack's pages: the OME planes' IFDs, else every full-resolution page in file order.
  let ifds = ome ? omePlaneIfds(ome, ifdCount, first.getSamplesPerPixel()) : null;
  if (!ifds) {
    ifds = [];
    for (let index = 0; index < ifdCount; index++) {
      const image = index === 0 ? first : await tiff.getImage(index);
      if (!(await reducedResolution(image))) ifds.push(index);
    }
  }
  // The OME-XML is always on page 0, which need not be a plane (a thumbnail, say): then the
  // first plane's page sets the size and sample type, refused like page 0 before any decoding.
  let plane = first;
  if (ifds.length && ifds[0] !== 0) {
    plane = await tiff.getImage(ifds[0]);
    const planeLayout = await pageLayout(plane, Boolean(imagej), rgb);
    if (planeLayout.refusal) throw new Error(`TIFF page ${ifds[0] + 1}: ${planeLayout.refusal}`);
    ({ format, bits, Type } = sampleType(plane));
  }
  const pages = ifds.length;
  // A plain TIFF does not say whether its pages are planes or time points.
  const metadata = ome ?? imagej ?? { kind: 'baseline', unlabelledStack: true, images: 1, sizeC: 1, sizeZ: null, sizeT: null, pixelSize: { x: null, y: null, z: null }, declaredSpacing: baselineSpacing(first, resolution), frameInterval: null, stagePosition: null };
  const declared = imagej ? Number(description.match(/^images=(\d+)\s*$/m)?.[1]) : NaN;
  if (declared && declared !== pages) throw new Error(`This ImageJ TIFF declares ${declared} images but holds ${pages} pages; save it again from ImageJ or Fiji.`);
  const width = plane.getWidth();
  const height = plane.getHeight();
  const info = { width, height, pages, dtype: dtypeName(Type), bytesPerSample: Type.BYTES_PER_ELEMENT, samplesPerPixel: plane.getSamplesPerPixel(), metadata: { ...metadata, description } };
  /**
   * Plane `index` (row, column order): the grey sample in the file's sample type, WhiteIsZero
   * integers inverted, or with `rgb: 'mean'` an RGB page's mean as a Float64Array. Each page is
   * checked against the first plane's size, sample type and layout before it is decoded.
   */
  async function readPage(index, { signal } = {}) {
    signal?.throwIfAborted();
    if (!Number.isInteger(index) || index < 0 || index >= pages) throw new RangeError(`TIFF plane ${index} is outside 0-${pages - 1}.`);
    const ifd = ifds[index];
    const image = ifd === 0 ? first : await tiff.getImage(ifd);
    if (image.getWidth() !== width || image.getHeight() !== height) throw new Error(`TIFF page ${ifd + 1} is ${image.getWidth()} × ${image.getHeight()}, not ${width} × ${height} like page 1.`);
    if (image.getSampleFormat() !== format || bitsPerSample(image) !== bits) throw new Error(`TIFF page ${ifd + 1} has a different sample type from page 1.`);
    const layout = await pageLayout(image, Boolean(imagej), rgb);
    if (layout.refusal) throw new Error(`TIFF page ${ifd + 1}: ${layout.refusal}`);
    if (layout.rgb) {
      const [red, green, blue] = await image.readRasters({ interleave: false, samples: [0, 1, 2], signal });
      const mean = new Float64Array(width * height);
      for (let i = 0; i < mean.length; i++) mean[i] = (red[i] + green[i] + blue[i]) / 3;
      return mean;
    }
    const [raster] = await image.readRasters({ samples: [0], interleave: false, signal });
    if (layout.whiteIsZero) {
      const top = 2 ** bits - 1;
      for (let i = 0; i < raster.length; i++) raster[i] = top - raster[i];
    }
    return raster;
  }
  return { Type, info, readPage };
}

/**
 * The size, sample type and metadata of a greyscale TIFF stack, from its page directories
 * alone (no pixel is decoded). A Blob or File is read range by range, only as far as its
 * page directories and description.
 * @param {ArrayBuffer | Blob} source
 * @param {{ rgb?: 'refuse' | 'mean' }} [options]
 */
export async function inspectTiffStack(source, { rgb = 'refuse' } = {}) {
  return (await openStack(source, rgb)).info;
}

/**
 * A greyscale TIFF stack opened for plane-by-plane reading: what `inspectTiffStack` returns,
 * with every refusal it makes, and `readPage(index, { signal })`, which decodes one plane (in
 * OME plane order) as `readTiffStack` does. A Blob or File is read range by range, so only
 * the pages read are loaded.
 * @param {ArrayBuffer | Blob} source
 * @param {{ rgb?: 'refuse' | 'mean' }} [options]
 */
export async function openTiffStackPages(source, { rgb = 'refuse' } = {}) {
  const { info, readPage } = await openStack(source, rgb);
  return { ...info, readPage };
}

/**
 * Reads every page of a greyscale TIFF into one typed array (page, row, column order).
 * By default the array has the file's sample type. `Type` (e.g. Float32Array) converts each
 * page straight into an array of that type, and `shared` backs it with a SharedArrayBuffer,
 * so no second whole-stack copy is made. `maxBytes` limits the size of that output array.
 * Conversion follows TypedArray assignment: an integer `Type` truncates and wraps values it
 * cannot hold (a negative float becomes a large uint16), so convert floats only to a float Type.
 * @param {ArrayBuffer} buffer
 * @param {{ signal?: AbortSignal, maxBytes?: number, Type?: Function, shared?: boolean, rgb?: 'refuse' | 'mean', onProgress?: (done: number, total: number) => void }} [options]
 */
export async function readTiffStack(buffer, { signal, maxBytes = MAX_INPUT_BYTES, Type: OutputType, shared = false, rgb = 'refuse', onProgress } = {}) {
  signal?.throwIfAborted();
  const { Type, info, readPage } = await openStack(buffer, rgb);
  const { width, height, pages } = info;
  const Output = OutputType ?? Type;
  if (!SAMPLE[Output.name]) throw new Error(`Cannot read a TIFF stack into ${Output.name}.`);
  const bytes = pages * width * height * Output.BYTES_PER_ELEMENT;
  if (bytes > maxBytes) throw new InputTooLargeError(bytes, maxBytes, { subject: 'Decoded TIFF stack' });
  const data = new Output(shared ? new SharedArrayBuffer(bytes) : bytes / Output.BYTES_PER_ELEMENT);
  const plane = width * height;
  for (let page = 0; page < pages; page++) {
    // TypedArray set converts each value as element assignment does.
    data.set(await readPage(page, { signal }), page * plane);
    onProgress?.(page + 1, pages);
  }
  return { ...info, data };
}

const RGB_SAMPLES = ['red', 'green', 'blue'];
// openTiffPlanes converts only 8-bit YCbCr and standard 4-ink CMYK (InkSet 1 / absent);
// geotiff 3.0.5's CIELab converter mis-scales 8-bit L* and breaks 1-sample L*, so CIELab
// and custom/multi-ink separated TIFFs keep their raw sample planes.
const PLANE_RGB8_CONVERSIONS = new Set([5, 6]);

async function shouldConvertToRgb8(image, photometric) {
  if (!PLANE_RGB8_CONVERSIONS.has(photometric)) return false;
  if (bitsPerSample(image) !== 8 || (image.getSampleFormat() ?? 1) !== 1) return false;
  if (photometric === 6) return image.getSamplesPerPixel() === 3;
  // TIFF 6.0 section 16: InkSet defaults to 1 (CMYK); InkSet 2 marks non-CMYK inks.
  const inkSet = Number((await tag(image, 'InkSet')) ?? 1);
  return image.getSamplesPerPixel() === 4 && inkSet === 1;
}

/**
 * What each sample of a page is: red, green and blue for the first three samples of an RGB page,
 * a palette page read as colour, or an 8-bit YCbCr/4-ink CMYK page converted to RGB, "alpha"
 * for an ExtraSamples alpha, and "sample N" for every other sample, a channel of its own.
 */
async function sampleKinds(image, palette) {
  const count = image.getSamplesPerPixel();
  const photometric = Number((await tag(image, 'PhotometricInterpretation')) ?? 1);
  if (photometric === 3 && palette === 'rgb') return [...RGB_SAMPLES];
  if (await shouldConvertToRgb8(image, photometric)) return [...RGB_SAMPLES];
  // Every layout but RGB is one base sample followed by its ExtraSamples.
  const roles = sampleRoles(photometric === 2 && count >= 3 ? 2 : 1, count, values(await tag(image, 'ExtraSamples')));
  return roles.map((role, sample) => (role === 'value' ? `sample ${sample + 1}` : role));
}

function splitRgb(data, count) {
  const Output = data instanceof Uint8ClampedArray ? Uint8Array : data.constructor;
  return [0, 1, 2].map((c) => {
    const plane = new Output(count);
    for (let i = 0; i < count; i++) plane[i] = data[i * 3 + c];
    return plane;
  });
}

/**
 * The planes of a 2D image TIFF: every sample of every full-resolution page, whatever it holds
 * (RGB, palette, 8-bit YCbCr/CMYK converted to RGB, raw CIELab samples, one page per
 * channel). Reduced-resolution pages (NewSubfileType bit 0) are pyramid levels and are left out.
 * A palette page is read as its red, green and blue colours (`palette: 'rgb'`, the default) or as
 * its colour indices, one sample, as tifffile and Python StarDist read it (`palette: 'index'`).
 *
 * Only the page directories are read here, at most `pageLimit` full-resolution pages of them, and
 * nothing that depends on the sample type, so the caller can refuse a file by its page count,
 * sizes and layout first. `decodedBytes()` then sizes the decoded samples, alpha included, and
 * throws on a sample type geotiff cannot decode; `readPlanes` decodes the pixels.
 * @param {ArrayBuffer} buffer
 * @param {{ pageLimit?: number, palette?: 'rgb' | 'index' }} [options]
 */
export async function openTiffPlanes(buffer, { pageLimit = Infinity, palette = 'rgb' } = {}) {
  const tiff = await openGeoTiff(buffer);
  const count = await tiff.getImageCount();
  const images = [];
  const colourModes = [];
  const pages = [];
  for (let ifd = 0; ifd < count && pages.length < pageLimit; ifd++) {
    const image = await tiff.getImage(ifd);
    if (await reducedResolution(image)) continue;
    const photometric = Number((await tag(image, 'PhotometricInterpretation')) ?? 1);
    let colourMode = null;
    if (photometric === 3 && palette === 'rgb') {
      colourMode = 'palette';
    } else if (await shouldConvertToRgb8(image, photometric)) {
      await checkYcbcrSubsampling(image, photometric);
      colourMode = 'rgb8';
    }
    const samples = await sampleKinds(image, palette);
    images.push(image);
    colourModes.push(colourMode);
    pages.push({ ifd, width: image.getWidth(), height: image.getHeight(), samples });
  }
  const description = images.length ? ((await tag(images[0], 'ImageDescription')) ?? null) : null;
  return {
    pages,
    // geotiff keeps the NUL terminator of a value stored inline in its entry.
    description: description == null ? null : String(description).replace(/\0+$/, ''),
    decodedBytes() {
      let bytes = 0;
      for (const [index, image] of images.entries()) {
        const { width, height } = pages[index];
        // Decoded size, not stored size: geotiff widens some samples (float16 to Float32Array),
        // a palette page read as colour decodes to three 16-bit samples at most, and 8-bit
        // YCbCr/CMYK pages convert to three 8-bit RGB planes. CIELab keeps its sample planes.
        if (colourModes[index] === 'palette') {
          bytes += width * height * 3 * 2;
        } else if (colourModes[index] === 'rgb8') {
          bytes += width * height * 3;
        } else {
          const bits = bitsPerSample(image);
          if (bits < 8) {
            throw new Error(`${bits}-bit TIFF samples are not supported; use 8, 16 or 32-bit integer or 32/64-bit float samples.`);
          }
          for (let sample = 0; sample < image.getSamplesPerPixel(); sample++) {
            bytes += width * height * image.getArrayForSample(sample, 1).BYTES_PER_ELEMENT;
          }
        }
      }
      return bytes;
    },
    async readPlanes({ signal } = {}) {
      const planes = [];
      for (const [index, image] of images.entries()) {
        signal?.throwIfAborted();
        const { width, height, samples } = pages[index];
        const rasters = colourModes[index]
          ? splitRgb(await image.readRGB({ interleave: true, enableAlpha: false, signal }), width * height)
          : await image.readRasters({ interleave: false, signal });
        planes.push(rasters.flatMap((data, sample) => (samples[sample] === 'alpha' ? [] : [{ kind: samples[sample], data }])));
      }
      return planes;
    },
  };
}

/**
 * The OME channel name of each kept page (`ifds`, their IFD indices), when the pages are the
 * channels of one 2D image, one sample each: from the first image's TiffData (the planes of one
 * TiffData are consecutive channels from FirstC), or the IFDs in channel order without TiffData.
 * A channel without a Name is "Channel N". Returns null when the pages are not that image's
 * channels (a Z or T stack, a channel count other than the page count, multi-sample channels).
 * Throws when TiffData puts planes in another file or beyond Z 0 and T 0, names an IFD or a
 * channel twice, names a channel beyond SizeC, or leaves a kept page unassigned.
 * @param {string} name the file name, for the refusal
 * @param {ReturnType<typeof parseOmeDescription>} ome
 * @param {number[]} ifds
 * @returns {string[] | null}
 */
export function omePageChannels(name, ome, ifds) {
  if (ome.sizeZ > 1 || ome.sizeT > 1 || ome.sizeC !== ifds.length) return null;
  if (!ome.channels.every((channel) => (channel.samplesPerPixel ?? 1) === 1)) return null;
  const names = ifds.map((_, i) => ome.channels[i]?.name || `Channel ${i + 1}`);
  const map = tiffDataChannels(name, ome, names.length);
  const missing = ifds.find((ifd) => !map.has(ifd));
  if (missing !== undefined) throw new Error(`${name} has a TIFF page (IFD ${missing}) its OME-XML assigns to no channel; save the channels as one OME-TIFF with tifffile or Fiji.`);
  return ifds.map((ifd) => names[map.get(ifd)]);
}

/** IFD index → channel index from the TiffData of a 2D OME image; throws on a layout it cannot follow. */
function tiffDataChannels(name, ome, channels) {
  const refuse = (why) => new Error(`${name} maps its channels to TIFF pages in a way the app cannot read (${why}); save the channels as one OME-TIFF with tifffile or Fiji.`);
  const map = new Map();
  if (!ome.tiffData.length) {
    for (let c = 0; c < channels; c++) map.set(c, c);
    return map;
  }
  if (ome.tiffData.some((entry) => entry.uuid && entry.uuid !== ome.uuid)) throw refuse('planes in another file');
  for (const entry of ome.tiffData) {
    const integer = (key, fallback) => {
      if (entry[key] === undefined) return fallback;
      if (!/^\d+$/.test(entry[key])) throw refuse(`${key}="${entry[key]}"`);
      return Number(entry[key]);
    };
    if (integer('FirstZ', 0) || integer('FirstT', 0)) throw refuse('a plane beyond Z 0, T 0');
    const ifd = integer('IFD', 0);
    const first = integer('FirstC', 0);
    const count = integer('PlaneCount', entry.IFD === undefined ? channels : 1);
    for (let k = 0; k < count; k++) {
      if (first + k >= channels) throw refuse(`channel ${first + k + 1} of ${channels}`);
      if (map.has(ifd + k)) throw refuse(`IFD ${ifd + k} named twice`);
      map.set(ifd + k, first + k);
    }
  }
  if (new Set(map.values()).size !== map.size) throw refuse('a channel in two IFDs');
  return map;
}

function dtypeName(Type) {
  return Type.name.replace('Array', '').toLowerCase();
}

const SAMPLE = {
  Uint8Array: [1, 8],
  Uint16Array: [1, 16],
  Uint32Array: [1, 32],
  Int8Array: [2, 8],
  Int16Array: [2, 16],
  Int32Array: [2, 32],
  Float32Array: [3, 32],
  Float64Array: [3, 64],
};

/**
 * The ImageJ description that makes ImageJ and Fiji open a stack as a time series (`frames`),
 * a z stack (`slices`, with the z `spacing` in `unit`s) or both; time varies slowest.
 */
export function imagejDescription({ frames = 1, slices = 1, frameInterval = null, spacing = null, unit = null, min = null, max = null }) {
  const lines = ['ImageJ=1.11a', `images=${frames * slices}`];
  if (slices > 1) lines.push(`slices=${slices}`);
  if (frames > 1) lines.push(`frames=${frames}`);
  // Without it ImageJ reads `slices=N` as an unlabelled stack, whose pages might be time points.
  if (slices > 1) lines.push('hyperstack=true');
  if (frameInterval) lines.push(`finterval=${frameInterval}`);
  if (spacing) lines.push(`spacing=${spacing}`);
  if (unit) lines.push(`unit=${unit}`);
  if (min != null && max != null) lines.push(`min=${min}`, `max=${max}`);
  return `${lines.join('\n')}\n`;
}

const MAX_UINT32 = 0xffffffff;

function resolutionRational(value) {
  let denominator = 1e6;
  while (denominator > 1 && Math.round(value * denominator) > MAX_UINT32) {
    denominator /= 10;
  }
  const numerator = Math.round(value * denominator);
  if (!Number.isFinite(numerator) || numerator < 0 || numerator > MAX_UINT32) {
    throw new RangeError(`TIFF resolution ${value} does not fit in a 32-bit unsigned rational.`);
  }
  return [numerator, denominator];
}

/**
 * Writes a stack as an uncompressed little-endian baseline TIFF, one strip per page.
 * `pixelSize` (micrometres) becomes X/YResolution with ImageJ's `unit=micron` convention.
 * `rgb` writes a Uint8Array of red, green, blue triplets as RGB pages.
 * @param {{ width: number, height: number, data: ArrayBufferView, description?: string, pixelSize?: { x: number, y: number } | null, rgb?: boolean }} stack
 * @returns {Uint8Array}
 */
export function writeTiffStack({ width, height, data, description = '', pixelSize = null, rgb = false }) {
  const sample = SAMPLE[data.constructor.name];
  if (!sample) throw new Error(`Cannot write ${data.constructor.name} to TIFF.`);
  if (rgb && !(data instanceof Uint8Array)) throw new Error('RGB TIFF data must be a Uint8Array.');
  const samples = rgb ? 3 : 1;
  const plane = width * height * samples;
  if (!plane || data.length % plane) throw new Error(`TIFF data length ${data.length} is not a whole number of ${width} × ${height} pages.`);
  const pages = data.length / plane;
  const planeBytes = plane * data.BYTES_PER_ELEMENT;
  const text = new TextEncoder().encode(`${description}\0`);
  const hasText = description.length > 0;
  // TIFF 6.0: a value of 4 bytes or fewer sits in the entry itself, not at an offset.
  const inlineText = text.length <= 4;
  const hasResolution = Boolean(pixelSize?.x && pixelSize?.y);
  const entries = (rgb ? 10 : 11) + (hasText ? 1 : 0) + (hasResolution ? 3 : 0);
  const ifdBytes = 2 + entries * 12 + 4;
  // Resolution rationals, then the three RGB BitsPerSample values, after each IFD.
  const bitsAt = hasResolution ? 16 : 0;
  const extraBytes = bitsAt + (rgb ? 6 : 0);
  // Every IFD starts on a word boundary, so an odd plane is padded by one byte.
  const pageBytes = ifdBytes + extraBytes + planeBytes + (planeBytes % 2);
  const headerBytes = 8 + (hasText && !inlineText ? text.length + (text.length % 2) : 0);
  const total = headerBytes + pages * pageBytes;
  if (total >= 2 ** 32) throw new Error('This stack is larger than 4 GB, the classic TIFF limit.');
  const out = new Uint8Array(total);
  const view = new DataView(out.buffer);
  out.set([0x49, 0x49, 42, 0]);
  if (hasText && !inlineText) out.set(text, 8);
  view.setUint32(4, headerBytes, true);
  const source = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  const resolution = hasResolution ? [resolutionRational(1 / pixelSize.x), resolutionRational(1 / pixelSize.y)] : null;
  for (let page = 0; page < pages; page++) {
    const ifd = headerBytes + page * pageBytes;
    const extra = ifd + ifdBytes;
    const strip = extra + extraBytes;
    const tags = [
      [254, 4, 1, 0],
      [256, 4, 1, width],
      [257, 4, 1, height],
      [258, 3, samples, rgb ? extra + bitsAt : sample[1]],
      [259, 3, 1, 1],
      [262, 3, 1, rgb ? 2 : 1],
      ...(hasText ? [[270, 2, text.length, 8]] : []),
      [273, 4, 1, strip],
      [277, 3, 1, samples],
      [278, 4, 1, height],
      [279, 4, 1, planeBytes],
      ...(hasResolution ? [[282, 5, 1, extra], [283, 5, 1, extra + 8], [296, 3, 1, 1]] : []),
      // Unsigned integer is the default SampleFormat, which RGB pages leave out.
      ...(rgb ? [] : [[339, 3, 1, sample[0]]]),
    ];
    view.setUint16(ifd, tags.length, true);
    tags.forEach(([tag, type, count, value], index) => {
      const at = ifd + 2 + index * 12;
      view.setUint16(at, tag, true);
      view.setUint16(at + 2, type, true);
      view.setUint32(at + 4, count, true);
      if (tag === 270 && inlineText) out.set(text, at + 8);
      else if (type === 3 && count === 1) view.setUint16(at + 8, value, true);
      else view.setUint32(at + 8, value, true);
    });
    view.setUint32(ifd + 2 + tags.length * 12, page + 1 < pages ? ifd + pageBytes : 0, true);
    if (resolution) {
      for (const [index, [numerator, denominator]] of resolution.entries()) {
        view.setUint32(extra + index * 8, numerator, true);
        view.setUint32(extra + index * 8 + 4, denominator, true);
      }
    }
    if (rgb) for (let k = 0; k < 3; k++) view.setUint16(extra + bitsAt + 2 * k, 8, true);
    out.set(source.subarray(page * planeBytes, (page + 1) * planeBytes), strip);
  }
  return out;
}

/**
 * A label image as an uncompressed baseline TIFF: unsigned 16-bit when every label fits, 32-bit
 * otherwise. 0 is background.
 * @param {ArrayLike<number>} labels
 * @param {number} width
 * @param {number} height
 */
export function writeLabelTiff(labels, width, height) {
  let max = 0;
  for (let i = 0; i < labels.length; i++) if (labels[i] > max) max = labels[i];
  return writeTiffStack({ width, height, data: max <= 0xffff ? Uint16Array.from(labels) : Uint32Array.from(labels) });
}

// Page-wise reading, for readers that keep samples apart (RGB as channels) or stream page by
// page rather than holding the whole stack, and for OME readers (fiff) that map planes
// themselves from the geotiff instance.

const OME_NAMESPACE = 'http://www.openmicroscopy.org/Schemas/OME/';
const PHOTOMETRIC_NAMES = { 0: 'min-is-white', 1: 'min-is-black', 2: 'rgb', 3: 'palette', 4: 'mask', 5: 'separated', 6: 'ycbcr', 8: 'cielab' };

/**
 * The OME-XML in an ImageDescription as regex-based OME readers such as fiff expect it: a
 * namespace prefix (`<ome:OME xmlns:ome=…>`) moved to the default namespace and single-quoted
 * attributes double-quoted. Null when the description is not OME-XML.
 */
export function omeXml(description) {
  if (typeof description !== 'string') return null;
  let text = description.replace(/\0+$/, '');
  const root = text.match(/<([A-Za-z_][\w.-]*:)?OME[\s>]/);
  if (!root || !text.includes(OME_NAMESPACE)) return null;
  const prefix = root[1]?.slice(0, -1);
  if (prefix) {
    text = text
      .replace(new RegExp(`<(/?)${prefix}:`, 'g'), '<$1')
      .replace(new RegExp(`xmlns:${prefix}=`, 'g'), 'xmlns=');
  }
  // Inside start tags only: single-quoted values become double-quoted, their quotes escaped.
  return text.replace(/<[^!?/][^>]*>/g, (tag) => tag.replace(/(\s[\w:.-]+\s*=\s*)'([^']*)'/g, (_, name, value) => `${name}"${value.replace(/"/g, '&quot;')}"`));
}

/**
 * The role of each sample in a pixel: 'red', 'green', 'blue' for the first three samples of
 * an RGB image, 'alpha' for an ExtraSamples entry of 1 or 2, otherwise 'value' (one channel
 * each). Palette, YCbCr, CMYK and CIELab images return null: their samples are not intensities.
 */
export function sampleRoles(photometric, samplesPerPixel, extraSamples = []) {
  if (![0, 1, 2].includes(photometric)) return null;
  // The base samples (three for RGB, one for greyscale) come first; ExtraSamples describes the rest.
  const base = photometric === 2 ? 3 : 1;
  if (samplesPerPixel < base) return null;
  const roles = [];
  for (let sample = 0; sample < samplesPerPixel; sample += 1) {
    if (photometric === 2 && sample < base) roles.push(['red', 'green', 'blue'][sample]);
    else if (sample < base) roles.push('value');
    else roles.push([1, 2].includes(extraSamples[sample - base]) ? 'alpha' : 'value');
  }
  return roles;
}

async function describePage(image) {
  const format = image.getSampleFormat() ?? 1;
  const bits = bitsPerSample(image);
  return {
    width: image.getWidth(),
    height: image.getHeight(),
    samplesPerPixel: image.getSamplesPerPixel(),
    bitsPerSample: bits,
    Type: TYPES[`${format}:${bits}`] ?? null,
    photometric: Number((await tag(image, 'PhotometricInterpretation')) ?? 1),
    extraSamples: values(await tag(image, 'ExtraSamples')),
    reduced: await reducedResolution(image),
    // NewSubfileType bit 2 marks a transparency mask.
    mask: Boolean(Number((await tag(image, 'NewSubfileType')) ?? 0) & 4),
  };
}

/**
 * Open a TIFF (Blob or ArrayBuffer) as its full-resolution pages, without decoding pixels.
 * Reduced-resolution pages (thumbnails, flat pyramids) and transparency masks are skipped; the
 * others must share size, samples and sample type, except in an OME-TIFF when `unequalOme` is
 * set: its OME-XML maps the pages (several images of different sizes), so only the first page
 * is described. `maxBytes` refuses a stack whose decoded pages would exceed it.
 * `metadata` is the OME or ImageJ calibration (parseOmeDescription, parseImagejDescription),
 * null for a baseline TIFF; `resolution` is X/YResolution in pixels per ResolutionUnit.
 */
export async function openTiffPages(source, { signal, maxBytes = Infinity, unequalOme = false } = {}) {
  signal?.throwIfAborted();
  // A Blob is read range by range, only as far as geotiff asks.
  const tiff = await openGeoTiff(source);
  const count = await tiff.getImageCount();
  const description = await tag(await tiff.getImage(0), 'ImageDescription');
  const text = typeof description === 'string' ? description : null;
  const ome = omeXml(text) !== null;
  const pages = [];
  let first = null;
  let bytes = 0;
  for (let index = 0; index < count; index += 1) {
    signal?.throwIfAborted();
    const image = await tiff.getImage(index);
    const page = await describePage(image);
    if (page.reduced || page.mask) continue;
    first ??= { ...page, image };
    if (!(ome && unequalOme)) {
      for (const key of ['width', 'height', 'samplesPerPixel', 'bitsPerSample', 'Type', 'photometric']) {
        if (page[key] !== first[key]) throw new Error(`TIFF page ${index + 1} differs from page 1 in ${key === 'Type' ? 'sample type' : key}; only stacks of equal pages can be read.`);
      }
    }
    bytes += page.samplesPerPixel * page.width * page.height * (page.Type?.BYTES_PER_ELEMENT ?? 0);
    pages.push(image);
  }
  if (!first) throw new Error('The TIFF has no full-resolution page.');
  if (!first.Type) throw new Error(`${first.bitsPerSample}-bit TIFF samples are not supported; use 8, 16 or 32-bit integer or 32/64-bit float samples.`);
  const roles = sampleRoles(first.photometric, first.samplesPerPixel, first.extraSamples);
  if (!roles) throw new Error(`TIFF ${PHOTOMETRIC_NAMES[first.photometric] ?? `photometric ${first.photometric}`} images are not supported; save them as greyscale or RGB.`);
  if (bytes > maxBytes) throw new InputTooLargeError(bytes, maxBytes, { subject: 'The decoded TIFF stack' });
  const resolutionUnit = Number((await tag(first.image, 'ResolutionUnit')) ?? 2);
  const x = rational(await tag(first.image, 'XResolution'));
  const y = rational(await tag(first.image, 'YResolution'));
  const resolution = Number.isFinite(x) && x > 0 && Number.isFinite(y) && y > 0
    ? { x, y, unit: RESOLUTION_UNITS[resolutionUnit] ?? null }
    : null;
  return {
    /** The geotiff instance the pages come from. */
    tiff,
    pageCount: pages.length,
    width: first.width,
    height: first.height,
    samplesPerPixel: first.samplesPerPixel,
    dtype: dtypeName(first.Type),
    photometric: PHOTOMETRIC_NAMES[first.photometric],
    sampleRoles: roles,
    description: text,
    ome,
    metadata: ome ? parseOmeDescription(text) : parseImagejDescription(text, resolution ? [resolution.x, resolution.y] : [null, null]),
    resolution,
    /** The samples of one page as separate row-major planes. */
    async readPage(index, { signal: pageSignal } = {}) {
      return Array.from(await pages[index].readRasters({ interleave: false, signal: pageSignal }));
    },
  };
}

function imagePixelSize(metadata) {
  const size = metadata?.kind === 'ome' || metadata?.kind === 'imagej' ? metadata.pixelSize : null;
  return size?.x && size?.y ? { x: size.x, y: size.y } : null;
}

/** How a single TIFF image's samples become grey or RGB, or why they cannot. */
async function colourLayout(image) {
  const samples = image.getSamplesPerPixel();
  const photometric = Number((await tag(image, 'PhotometricInterpretation')) ?? 1);
  const extra = values(await tag(image, 'ExtraSamples'));
  if (photometric === 2) {
    if (samples - extra.length !== 3) throw new Error(`This RGB TIFF has ${samples - extra.length} colour samples per pixel, not 3; save it as 8 or 16-bit RGB.`);
    return { channels: 3, samples: [0, 1, 2], invert: false, convert: false };
  }
  if (photometric === 0 || photometric === 1) {
    // ExtraSamples 1 and 2 are alpha; 0 (unspecified) marks further data channels.
    if (sampleRoles(photometric, samples, extra)?.filter((role) => role !== 'alpha').length !== 1) {
      throw new Error(`This TIFF stores ${samples} greyscale samples per pixel, a channel stack rather than a colour image; save one channel or an RGB image.`);
    }
    return { channels: 1, samples: [0], invert: photometric === 0, convert: false };
  }
  if (CONVERTED_TO_RGB.has(photometric)) return { channels: 3, samples: null, invert: false, convert: true, photometric };
  throw new Error(`This TIFF's photometric interpretation (${PHOTOMETRIC[photometric] ?? photometric}) is not greyscale or colour.`);
}

/**
 * Reads one 2-D image from a TIFF as greyscale or RGB: a histology section or a slide overview.
 * The first page is the image; further pages are accepted only when they are reduced-resolution
 * copies of it (pyramids, thumbnails), and a stack of full-size pages or several OME series is
 * refused. PhotometricInterpretation decides the channels: RGB (alpha and other extra samples
 * dropped), black- or white-is-zero greyscale (white-is-zero is inverted), and palette, YCbCr,
 * CMYK or CIELab converted to 8-bit RGB by geotiff (CMYK, YCbCr and CIELab only from 8-bit
 * samples; 16-bit ones are refused before decoding). Several samples on a greyscale image are a
 * channel stack and are refused. Samples are 8 or 16-bit unsigned integers, interleaved
 * (row, column, channel). The decoded size is checked against `maxBytes` from the page directory
 * before any pixel is decoded. `pixelSize` (micrometres) comes from OME-XML or ImageJ, else it
 * is null: a plain TIFF's resolution tags are only `declaredSpacing`, as in `readTiffStack`.
 * @param {ArrayBuffer} buffer
 * @param {{ signal?: AbortSignal, maxBytes?: number }} [options]
 */
export async function readTiffImage(buffer, { signal, maxBytes = MAX_INPUT_BYTES } = {}) {
  signal?.throwIfAborted();
  const tiff = await openGeoTiff(buffer);
  const pages = await tiff.getImageCount();
  const image = await tiff.getImage(0);
  const width = image.getWidth();
  const height = image.getHeight();
  for (let page = 1; page < pages; page++) {
    const other = await tiff.getImage(page);
    if (!(await reducedResolution(other))) {
      throw new Error(`This TIFF holds ${pages} full-size pages, a stack rather than one image; save the section you need as its own file.`);
    }
  }
  const description = await pageDescription(image);
  const resolution = [rational(await tag(image, 'XResolution')), rational(await tag(image, 'YResolution'))];
  const metadata = parseOmeDescription(description) ?? parseImagejDescription(description, resolution);
  if (metadata?.images > 1) throw new Error(`This OME-TIFF holds ${metadata.images} image series; save the one you need as its own file.`);
  if (metadata && (metadata.sizeZ > 1 || metadata.sizeT > 1)) throw new Error(`This TIFF is a ${metadata.sizeZ > 1 ? 'z-stack' : 'time series'}, not one image; save the section you need as its own file.`);
  const layout = await colourLayout(image);
  const format = image.getSampleFormat();
  const bits = bitsPerSample(image);
  if (format !== 1 || (bits !== 8 && bits !== 16)) throw new Error(`${bits}-bit TIFF samples (format ${format}) are not 8 or 16-bit unsigned; save the image as 8 or 16-bit.`);
  if (layout.convert && EIGHT_BIT_CONVERSIONS.has(layout.photometric) && bits !== 8) {
    throw new Error(`This ${bits}-bit ${PHOTOMETRIC[layout.photometric]} TIFF cannot be converted to RGB (only 8-bit ${PHOTOMETRIC[layout.photometric]} can); save it as 8 or 16-bit RGB.`);
  }
  if (layout.convert) await checkYcbcrSubsampling(image, layout.photometric);
  const outputBits = layout.convert ? 8 : bits;
  const bytes = width * height * layout.channels * (outputBits / 8);
  if (bytes > maxBytes) throw new InputTooLargeError(bytes, maxBytes, { subject: 'Decoded TIFF image' });
  let data;
  if (layout.convert) {
    data = await image.readRGB({ interleave: true, enableAlpha: false, signal });
  } else {
    data = await image.readRasters({ interleave: true, samples: layout.samples, signal });
    if (layout.invert) {
      const max = 2 ** bits - 1;
      for (let i = 0; i < data.length; i++) data[i] = max - data[i];
    }
  }
  const Output = outputBits === 8 ? Uint8Array : Uint16Array;
  return {
    width,
    height,
    channels: layout.channels,
    bitsPerSample: outputBits,
    maxValue: 2 ** outputBits - 1,
    data: data instanceof Output ? data : Output.from(data),
    pixelSize: imagePixelSize(metadata),
    declaredSpacing: metadata ? metadata.declaredSpacing ?? null : baselineSpacing(image, resolution),
    metadata: { kind: metadata?.kind ?? 'baseline', description },
  };
}
