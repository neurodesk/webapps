/**
 * Zero-dependency Node.js multi-page greyscale TIFF reader & writer
 * (Classic TIFF + BigTIFF, little/big endian, strips/tiles, Uncompressed/LZW/Deflate/PackBits,
 * Predictors 1/2/3, OME-XML & ImageJ metadata) + symlink-safe report path guard.
 */
import { lstatSync, readlinkSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { inflateRawSync, inflateSync } from 'node:zlib';

const MAX_DECODED_BYTES = 512 * 1024 * 1024;
const MAX_IFD_COUNT = 65536;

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

const SAMPLE_WRITER = {
  Uint8Array: [1, 8],
  Uint16Array: [1, 16],
  Uint32Array: [1, 32],
  Int8Array: [2, 8],
  Int16Array: [2, 16],
  Int32Array: [2, 32],
  Float32Array: [3, 32],
  Float64Array: [3, 64],
};

const PHOTOMETRIC = {
  2: 'RGB',
  3: 'palette',
  4: 'transparency mask',
  5: 'CMYK',
  6: 'YCbCr',
  8: 'CIELab',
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

const SECONDS = {
  ns: 1e-9,
  'µs': 1e-6,
  us: 1e-6,
  ms: 1e-3,
  s: 1,
  sec: 1,
  second: 1,
  seconds: 1,
  min: 60,
  h: 3600,
};

const ENTITIES = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };
const INTEGER = /^\d+$/;

const TYPE_SIZE = {
  1: 1, // BYTE
  2: 1, // ASCII
  3: 2, // SHORT
  4: 4, // LONG
  5: 8, // RATIONAL
  6: 1, // SBYTE
  7: 1, // UNDEFINED
  8: 2, // SSHORT
  9: 4, // SLONG
  10: 8, // SRATIONAL
  11: 4, // FLOAT
  12: 8, // DOUBLE
  13: 4, // IFD
  16: 8, // LONG8
  17: 8, // SLONG8
  18: 8, // IFD8
};

export function canonicalPathForComparison(filePath) {
  let current = resolve(filePath);
  const visited = new Set();
  for (let depth = 0; depth < 16; depth += 1) {
    try {
      return realpathSync(current);
    } catch {
      try {
        const st = lstatSync(current);
        if (st.isSymbolicLink()) {
          if (visited.has(current)) break;
          visited.add(current);
          const linkTarget = readlinkSync(current);
          current = resolve(dirname(current), linkTarget);
          continue;
        }
      } catch {
        // Non-existent leaf; resolve parent directory canonically.
      }
      const parent = dirname(current);
      const leaf = basename(current);
      if (parent === current) return current;
      try {
        return join(realpathSync(parent), leaf);
      } catch {
        return current;
      }
    }
  }
  return current;
}

const STRICT_DECIMAL_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;

export function parseStrictDecimal(raw, name) {
  const s = String(raw ?? '').trim();
  if (!s || !STRICT_DECIMAL_RE.test(s)) {
    throw new Error(`${name} must be a finite decimal number (got "${raw}")`);
  }
  const n = Number(s);
  if (!Number.isFinite(n)) {
    throw new Error(`${name} must be a finite number (got "${raw}")`);
  }
  return n;
}

const BIT_REVERSE_TABLE = Uint8Array.from({ length: 256 }, (_, i) => {
  let r = 0;
  for (let b = 0; b < 8; b += 1) {
    if ((i & (1 << b)) !== 0) r |= 1 << (7 - b);
  }
  return r;
});

function reverseBitsBuffer(src) {
  const out = new Uint8Array(src.byteLength);
  for (let i = 0; i < src.byteLength; i += 1) {
    out[i] = BIT_REVERSE_TABLE[src[i]];
  }
  return out;
}

function fileIdentitySync(filePath) {
  const canon = canonicalPathForComparison(filePath);
  let inodeKey = null;
  let isDirectory = false;
  try {
    const st = statSync(canon);
    isDirectory = st.isDirectory();
    if (st.dev !== undefined && st.ino !== undefined) {
      inodeKey = `${st.dev}:${st.ino}`;
    }
  } catch {
    // Non-existent target
  }
  return { raw: filePath, canon, canonLower: canon.toLowerCase(), inodeKey, isDirectory };
}

function sameTargetSync(a, b) {
  if (a.canon === b.canon) return true;
  if (a.canonLower === b.canonLower) return true;
  if (a.inodeKey && b.inodeKey && a.inodeKey === b.inodeKey) return true;
  return false;
}

export function assertSafeReportPath(reportPath, inputPaths, plannedOutputPaths) {
  const protectedIds = [];
  for (const inputPath of inputPaths.filter(Boolean)) {
    protectedIds.push(fileIdentitySync(inputPath));
  }

  const outputIds = [];
  for (const outPath of plannedOutputPaths.filter(Boolean)) {
    const outId = fileIdentitySync(outPath);
    for (const prot of protectedIds) {
      if (sameTargetSync(outId, prot)) {
        throw new Error(`Generated output artifact ${outPath} would overwrite input file ${prot.raw}`);
      }
    }
    outputIds.push(outId);
  }

  if (!reportPath) return;
  const reportId = fileIdentitySync(reportPath);
  if (reportId.isDirectory) {
    throw new Error(`--report path cannot point to an existing directory: ${reportPath}`);
  }
  for (const prot of protectedIds) {
    if (sameTargetSync(reportId, prot)) {
      throw new Error(`--report path cannot overwrite input file: ${reportPath}`);
    }
  }
  for (const outId of outputIds) {
    if (sameTargetSync(reportId, outId)) {
      throw new Error(`--report path cannot collide with output artifact: ${reportPath}`);
    }
  }
}

function normaliseUnit(unit) {
  return String(unit ?? '').trim().replace(/\\u00b5/gi, 'µ').replace(/μ/g, 'µ').toLowerCase();
}

function micrometresPerUnit(unit) {
  return MICROMETRES[normaliseUnit(unit)] ?? null;
}

function secondsPerUnit(unit) {
  return SECONDS[normaliseUnit(unit)] ?? null;
}

function finitePos(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function decodeXml(value) {
  return value.replace(/&(?:#x([\da-f]+)|#(\d+)|(\w+));/gi, (reference, hex, decimal, name) => {
    if (hex || decimal) return String.fromCodePoint(parseInt(hex ?? decimal, hex ? 16 : 10));
    return ENTITIES[name] ?? reference;
  });
}

function xmlAttribute(tag, name) {
  const match = tag.match(new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`));
  return match ? decodeXml(match[1] ?? match[2]) : undefined;
}

function firstImage(text) {
  return text.match(/<(?:[\w.-]+:)?Image\b[\s\S]*?<\/(?:[\w.-]+:)?Image\s*>/)?.[0] ?? text;
}

function omeChannels(text) {
  return (firstImage(text).match(/<(?:[\w.-]+:)?Channel\b[^>]*>/g) ?? []).map((tag) => {
    const samples = xmlAttribute(tag, 'SamplesPerPixel')?.trim();
    return {
      name: xmlAttribute(tag, 'Name') || null,
      samplesPerPixel:
        samples === undefined ? null : INTEGER.test(samples) && Number(samples) > 0 ? Number(samples) : NaN,
    };
  });
}

function omeTiffData(text) {
  const elements =
    firstImage(text).match(/<(?:[\w.-]+:)?TiffData\b[^>]*?(?:\/>|>[\s\S]*?<\/(?:[\w.-]+:)?TiffData\s*>)/g) ?? [];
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

export function parseOmeDescription(description) {
  const text = String(description ?? '');
  const root = text.match(/<(?:[\w.-]+:)?OME\b[^>]*>/)?.[0];
  if (!root) return null;
  const images = text.match(/<(?:[\w.-]+:)?Image\b[^>]*>/g) ?? [];
  const pixels = text.match(/<(?:[\w.-]+:)?Pixels\b[^>]*>/)?.[0];
  if (!pixels) return null;
  const attribute = (name) => xmlAttribute(pixels, name);
  const size = (axis) => {
    const value = finitePos(attribute(`PhysicalSize${axis}`));
    const scale = micrometresPerUnit(attribute(`PhysicalSize${axis}Unit`) ?? 'µm');
    return value && scale ? value * scale : null;
  };
  const increment = finitePos(attribute('TimeIncrement'));
  const timeScale = secondsPerUnit(attribute('TimeIncrementUnit') ?? 's');
  return {
    kind: 'ome',
    images: images.length,
    dimensionOrder: attribute('DimensionOrder') ?? null,
    sizeC: Number(attribute('SizeC') ?? 1),
    sizeZ: Number(attribute('SizeZ') ?? 1),
    sizeT: Number(attribute('SizeT') ?? 1),
    pixelSize: { x: size('X'), y: size('Y'), z: size('Z') },
    frameInterval: increment && timeScale ? increment * timeScale : null,
    uuid: xmlAttribute(root, 'UUID') ?? null,
    channels: omeChannels(text),
    tiffData: omeTiffData(text),
  };
}

export function parseImagejDescription(description, resolution = [null, null]) {
  const text = String(description ?? '');
  if (!text.startsWith('ImageJ=')) return null;
  const field = (name) => text.match(new RegExp(`^${name}=(.*)$`, 'm'))?.[1]?.trim();
  const scale = micrometresPerUnit(field('unit'));
  const [x, y] = resolution.map((value) => (value ? 1 / value : null));
  const spacing = finitePos(field('spacing'));
  const fps = finitePos(field('fps'));
  const timeScale = secondsPerUnit(field('tunit') ?? 's');
  const interval = finitePos(field('finterval'));
  const hyperstack = /^hyperstack=true\s*$/m.test(text);
  return {
    kind: 'imagej',
    unlabelledStack: !hyperstack && field('frames') === undefined,
    images: 1,
    sizeC: Number(field('channels') ?? 1),
    sizeZ: Number(field('slices') ?? 1),
    sizeT: Number(field('frames') ?? 1),
    pixelSize: scale
      ? { x: x ? x * scale : null, y: y ? y * scale : null, z: spacing ? spacing * scale : null }
      : { x: null, y: null, z: null },
    frameInterval: interval && timeScale ? interval * timeScale : fps ? 1 / fps : null,
  };
}

export function parseOmePlaneTimes(description, expectedFrames) {
  const xml = String(description ?? '');
  if (!xml) return null;
  const planes = [];
  const re = /<(?:[\w.-]+:)?Plane\b([^>]*?)\/?>/g;
  let m;
  while ((m = re.exec(xml))) {
    const attrs = m[1];
    const tMatch = attrs.match(/\bTheT\s*=\s*["'](\d+)["']/);
    const dtMatch = attrs.match(/\bDeltaT\s*=\s*["']([^"']+)["']/);
    if (!tMatch || !dtMatch) continue;
    const unitMatch = attrs.match(/\bDeltaTUnit\s*=\s*["']([^"']+)["']/);
    const scale = secondsPerUnit(unitMatch?.[1] ?? 's');
    const raw = Number(dtMatch[1]);
    if (!Number.isFinite(raw) || !scale) return null;
    planes.push({ idx: Number(tMatch[1]), sec: raw * scale });
  }
  if (planes.length === 0 || planes.length !== expectedFrames) return null;
  planes.sort((a, b) => a.idx - b.idx);
  const out = new Float64Array(expectedFrames);
  for (let i = 0; i < expectedFrames; i += 1) {
    if (planes[i].idx !== i) {
      throw new Error(
        `OME Plane DeltaT indices are incomplete or duplicated (expected TheT=${i}, got ${planes[i].idx}).`,
      );
    }
    out[i] = planes[i].sec;
  }
  for (let i = 1; i < expectedFrames; i += 1) {
    if (!(out[i] > out[i - 1])) {
      throw new Error(
        `OME Plane DeltaT timestamps are not strictly increasing at frame ${i} (${out[i]} s <= ${out[i - 1]} s).`,
      );
    }
  }
  return out;
}

function planeChannels(sizeC, channels, pageSamples) {
  const divides = (count) => Number.isInteger(count) && count > 1 && sizeC % count === 0;
  if (divides(pageSamples)) return sizeC / pageSamples;
  const samples = channels.map((ch) => (Number.isInteger(ch.samplesPerPixel) ? ch.samplesPerPixel : null));
  if (samples.length && samples.every((c) => c !== null) && samples.reduce((s, c) => s + c, 0) === sizeC) {
    return samples.length;
  }
  return divides(samples[0]) ? sizeC / samples[0] : sizeC;
}

function tiffDataNumber(value, fallback) {
  return value === undefined ? fallback : INTEGER.test(value.trim()) ? Number(value) : NaN;
}

function omePlaneIfds(ome, ifdCount, pageSamples) {
  const blocks = ome.tiffData.map((entry) => ({
    ifd: tiffDataNumber(entry.IFD, null),
    first: {
      Z: tiffDataNumber(entry.FirstZ, 0),
      C: tiffDataNumber(entry.FirstC, 0),
      T: tiffDataNumber(entry.FirstT, 0),
    },
    planeCount: tiffDataNumber(entry.PlaneCount, null),
    uuid: entry.uuid,
  }));
  if (!blocks.length) return null;
  const fileUuid = ome.uuid ?? blocks[0].uuid;
  const external = blocks.some((b) => b.uuid && b.uuid !== fileUuid);
  if (external || new Set(blocks.map((b) => b.uuid)).size > 1) {
    throw new Error('This OME-TIFF stores planes in companion files; save as a single self-contained OME-TIFF.');
  }
  const sizes = { Z: ome.sizeZ, C: planeChannels(ome.sizeC, ome.channels, pageSamples), T: ome.sizeT };
  const order = String(ome.dimensionOrder ?? 'XYZCT').slice(2).split('');
  if (
    order.length !== 3 ||
    !['Z', 'C', 'T'].every((axis) => order.includes(axis) && Number.isInteger(sizes[axis]) && sizes[axis] > 0)
  ) {
    throw new Error(`Unsupported OME-TIFF DimensionOrder (${ome.dimensionOrder}) or sizes.`);
  }
  const planes = sizes.Z * sizes.C * sizes.T;
  const linearIndex = (first) => order.reduceRight((acc, axis) => acc * sizes[axis] + first[axis], 0);
  const map = new Array(planes).fill(-1);
  for (const [k, block] of blocks.entries()) {
    const vals = [block.ifd ?? 0, block.planeCount ?? 0, block.first.Z, block.first.C, block.first.T];
    if (vals.some((v) => !Number.isInteger(v) || v < 0) || order.some((axis) => block.first[axis] >= sizes[axis])) {
      throw new Error(`Invalid OME-TIFF TiffData entry ${k + 1}.`);
    }
    const start = linearIndex(block.first);
    const ifd = block.ifd ?? 0;
    const count = block.planeCount ?? (block.ifd === null ? planes - start : 1);
    if (block.planeCount !== null && block.planeCount !== undefined && start + count > planes) {
      throw new Error(`OME-TIFF TiffData maps ${start + count} planes but Pixels declares ${planes}.`);
    }
    for (let j = 0; j < count && start + j < planes; j += 1) {
      if (map[start + j] !== -1) throw new Error(`OME-TIFF TiffData maps plane ${start + j + 1} twice.`);
      map[start + j] = ifd + j;
    }
  }
  const missing = map.indexOf(-1);
  if (missing >= 0) throw new Error(`OME-TIFF TiffData maps no page to plane ${missing + 1}.`);
  const outside = map.find((ifd) => ifd >= ifdCount);
  if (outside !== undefined) throw new Error(`OME-TIFF TiffData references page ${outside + 1}, but file has ${ifdCount}.`);
  const twice = map.find((ifd, p) => map.indexOf(ifd) !== p);
  if (twice !== undefined) throw new Error(`OME-TIFF TiffData maps page ${twice + 1} to multiple planes.`);
  return map;
}

function readUint64Safe(view, offset, le) {
  const big = view.getBigUint64(offset, le);
  if (big > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error('TIFF offset exceeds JS safe integer limit');
  }
  return Number(big);
}

function readInt64Safe(view, offset, le) {
  const big = view.getBigInt64(offset, le);
  if (big > BigInt(Number.MAX_SAFE_INTEGER) || big < BigInt(Number.MIN_SAFE_INTEGER)) {
    throw new Error('TIFF signed 64-bit value exceeds JS safe integer limit');
  }
  return Number(big);
}

function readTagValue(bytes, view, le, bigTiff, type, count, valueOffsetPos) {
  const unitSize = TYPE_SIZE[type];
  if (!unitSize) return null;
  const totalBytes = count * unitSize;
  const inlineLimit = bigTiff ? 8 : 4;
  let dataPos;
  if (totalBytes <= inlineLimit) {
    dataPos = valueOffsetPos;
  } else {
    dataPos = bigTiff ? readUint64Safe(view, valueOffsetPos, le) : view.getUint32(valueOffsetPos, le);
  }
  if (dataPos < 0 || dataPos + totalBytes > bytes.byteLength) {
    throw new Error(`TIFF tag data range [${dataPos}, ${dataPos + totalBytes}) exceeds file size ${bytes.byteLength}`);
  }
  if (type === 2) {
    let end = dataPos + totalBytes;
    while (end > dataPos && bytes[end - 1] === 0) end -= 1;
    return new TextDecoder('utf-8').decode(bytes.subarray(dataPos, end));
  }
  const out = new Array(count);
  for (let i = 0; i < count; i += 1) {
    const p = dataPos + i * unitSize;
    switch (type) {
      case 1:
      case 7:
        out[i] = bytes[p];
        break;
      case 6:
        out[i] = view.getInt8(p);
        break;
      case 3:
        out[i] = view.getUint16(p, le);
        break;
      case 8:
        out[i] = view.getInt16(p, le);
        break;
      case 4:
      case 13:
        out[i] = view.getUint32(p, le);
        break;
      case 9:
        out[i] = view.getInt32(p, le);
        break;
      case 5: {
        const num = view.getUint32(p, le);
        const den = view.getUint32(p + 4, le);
        out[i] = den ? num / den : null;
        break;
      }
      case 10: {
        const num = view.getInt32(p, le);
        const den = view.getInt32(p + 4, le);
        out[i] = den ? num / den : null;
        break;
      }
      case 11:
        out[i] = view.getFloat32(p, le);
        break;
      case 12:
        out[i] = view.getFloat64(p, le);
        break;
      case 16:
      case 18:
        out[i] = readUint64Safe(view, p, le);
        break;
      case 17:
        out[i] = readInt64Safe(view, p, le);
        break;
      default:
        out[i] = null;
    }
  }
  return count === 1 ? out[0] : out;
}

function parseIfds(bytes) {
  if (bytes.byteLength < 8) {
    throw new Error('File is too small to be a valid TIFF');
  }
  const b0 = bytes[0];
  const b1 = bytes[1];
  let le;
  if (b0 === 0x49 && b1 === 0x49) le = true;
  else if (b0 === 0x4d && b1 === 0x4d) le = false;
  else throw new Error('Invalid TIFF byte-order header (expected II or MM)');

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const magic = view.getUint16(2, le);
  let bigTiff = false;
  let nextIfd;
  if (magic === 42) {
    nextIfd = view.getUint32(4, le);
  } else if (magic === 43) {
    if (bytes.byteLength < 16) throw new Error('Truncated BigTIFF header');
    const offsetSize = view.getUint16(4, le);
    const zero = view.getUint16(6, le);
    if (offsetSize !== 8 || zero !== 0) {
      throw new Error(`Unsupported BigTIFF offset size (${offsetSize}) or reserved header (${zero})`);
    }
    bigTiff = true;
    nextIfd = readUint64Safe(view, 8, le);
  } else {
    throw new Error(`Invalid TIFF magic number ${magic} (expected 42 or 43)`);
  }

  const ifds = [];
  const visited = new Set();
  while (nextIfd !== 0) {
    if (visited.has(nextIfd)) throw new Error('Circular TIFF IFD offset chain detected');
    if (ifds.length >= MAX_IFD_COUNT) throw new Error(`TIFF exceeds ${MAX_IFD_COUNT} IFD pages`);
    visited.add(nextIfd);

    let entryCount;
    let entryStart;
    let entrySize;
    if (bigTiff) {
      if (nextIfd + 8 > bytes.byteLength) throw new Error('Truncated BigTIFF IFD');
      entryCount = readUint64Safe(view, nextIfd, le);
      entryStart = nextIfd + 8;
      entrySize = 20;
    } else {
      if (nextIfd + 2 > bytes.byteLength) throw new Error('Truncated TIFF IFD');
      entryCount = view.getUint16(nextIfd, le);
      entryStart = nextIfd + 2;
      entrySize = 12;
    }
    const nextPtrPos = entryStart + entryCount * entrySize;
    const nextPtrSize = bigTiff ? 8 : 4;
    if (nextPtrPos + nextPtrSize > bytes.byteLength) {
      throw new Error('Truncated TIFF IFD entries');
    }

    const tags = new Map();
    for (let i = 0; i < entryCount; i += 1) {
      const pos = entryStart + i * entrySize;
      const tagId = view.getUint16(pos, le);
      const type = view.getUint16(pos + 2, le);
      const count = bigTiff ? readUint64Safe(view, pos + 4, le) : view.getUint32(pos + 4, le);
      const valPos = bigTiff ? pos + 12 : pos + 8;
      tags.set(tagId, readTagValue(bytes, view, le, bigTiff, type, count, valPos));
    }
    ifds.push(tags);
    nextIfd = bigTiff ? readUint64Safe(view, nextPtrPos, le) : view.getUint32(nextPtrPos, le);
  }
  return { le, bigTiff, ifds };
}

function asArray(v) {
  if (v === undefined || v === null) return [];
  return Array.isArray(v) ? v : [v];
}

function decompressPackBits(src, expectedBytes) {
  const out = new Uint8Array(expectedBytes);
  let si = 0;
  let di = 0;
  while (si < src.length && di < expectedBytes) {
    let n = src[si];
    si += 1;
    if (n > 127) n -= 256;
    if (n >= 0) {
      const count = n + 1;
      for (let k = 0; k < count && si < src.length && di < expectedBytes; k += 1) {
        out[di] = src[si];
        di += 1;
        si += 1;
      }
    } else if (n !== -128) {
      const count = 1 - n;
      if (si >= src.length) break;
      const val = src[si];
      si += 1;
      for (let k = 0; k < count && di < expectedBytes; k += 1) {
        out[di] = val;
        di += 1;
      }
    }
  }
  if (di < expectedBytes) {
    throw new Error(`Truncated PackBits TIFF strip/tile: decoded ${di} of ${expectedBytes} expected bytes`);
  }
  return out;
}

/**
 * TIFF 6.0 §13 LZW decompressor (MSB-first bit stream, 9..12-bit codes, clear=256, EOI=257, early-change).
 */
function decompressLzw(src, expectedBytes) {
  const out = new Uint8Array(expectedBytes);
  let outPos = 0;

  let bitPos = 0;
  const totalBits = src.length * 8;
  function readCode(width) {
    if (bitPos + width > totalBits) return 257;
    let byteIdx = bitPos >> 3;
    let bitOff = bitPos & 7;
    let val = 0;
    let rem = width;
    while (rem > 0) {
      const avail = 8 - bitOff;
      const take = rem < avail ? rem : avail;
      const shift = avail - take;
      const mask = (1 << take) - 1;
      val = (val << take) | ((src[byteIdx] >> shift) & mask);
      bitOff += take;
      if (bitOff === 8) {
        bitOff = 0;
        byteIdx += 1;
      }
      rem -= take;
    }
    bitPos += width;
    return val;
  }

  const prefix = new Int32Array(4096);
  const suffix = new Uint8Array(4096);
  const stack = new Uint8Array(4096);
  let codeSize = 9;
  let nextCode = 258;
  let prevCode = -1;
  let firstByte = 0;

  for (let i = 0; i < 256; i += 1) {
    prefix[i] = -1;
    suffix[i] = i;
  }

  while (outPos < expectedBytes) {
    const code = readCode(codeSize);
    if (code === 257) break;
    if (code === 256) {
      codeSize = 9;
      nextCode = 258;
      prevCode = -1;
      continue;
    }

    let sp = 0;
    let cur = code;
    if (cur >= nextCode) {
      if (prevCode < 0 || cur > nextCode) {
        throw new Error(`Corrupt LZW stream (unexpected code ${cur} >= ${nextCode})`);
      }
      stack[sp] = firstByte;
      sp += 1;
      cur = prevCode;
    }
    while (cur >= 256) {
      if (sp >= 4096) throw new Error('Corrupt LZW stream (dictionary cycle)');
      stack[sp] = suffix[cur];
      sp += 1;
      cur = prefix[cur];
    }
    firstByte = suffix[cur];
    stack[sp] = firstByte;
    sp += 1;

    while (sp > 0 && outPos < expectedBytes) {
      sp -= 1;
      out[outPos] = stack[sp];
      outPos += 1;
    }

    if (prevCode >= 0 && nextCode < 4096) {
      prefix[nextCode] = prevCode;
      suffix[nextCode] = firstByte;
      nextCode += 1;
      // TIFF LZW uses early-change (increment bit width when nextCode hits 511, 1023, 2047)
      if (nextCode === 511) codeSize = 10;
      else if (nextCode === 1023) codeSize = 11;
      else if (nextCode === 2047) codeSize = 12;
    }
    prevCode = code;
  }
  if (outPos < expectedBytes) {
    throw new Error(`Truncated LZW TIFF strip/tile: decoded ${outPos} of ${expectedBytes} expected bytes`);
  }
  return out;
}

function decompressBlock(rawInput, compression, expectedBytes, fillOrder = 1) {
  const raw = fillOrder === 2 ? reverseBitsBuffer(rawInput) : rawInput;
  if (compression === 1) {
    if (raw.byteLength < expectedBytes) {
      throw new Error(`Truncated uncompressed TIFF strip/tile (${raw.byteLength} < ${expectedBytes} bytes)`);
    }
    return raw.subarray(0, expectedBytes);
  }
  if (compression === 8 || compression === 32946) {
    // Allow modest padding on trailing strips (e.g. libtiff full-row padding) while still stopping deflate bombs
    const inflateCap = Math.min(MAX_DECODED_BYTES, Math.max(expectedBytes * 2, expectedBytes + 65536));
    let inflated;
    try {
      inflated = inflateSync(raw, { maxOutputLength: inflateCap });
    } catch (err) {
      if (err && err.code === 'ERR_BUFFER_TOO_LARGE') {
        throw new Error(`Deflate TIFF strip/tile exceeds safety limit (${inflateCap} bytes)`);
      }
      try {
        inflated = inflateRawSync(raw, { maxOutputLength: inflateCap });
      } catch (rawErr) {
        if (rawErr && rawErr.code === 'ERR_BUFFER_TOO_LARGE') {
          throw new Error(`Deflate TIFF strip/tile exceeds safety limit (${inflateCap} bytes)`);
        }
        throw rawErr;
      }
    }
    if (inflated.byteLength < expectedBytes) {
      throw new Error(`Truncated Deflate TIFF strip/tile: decoded ${inflated.byteLength} of ${expectedBytes} expected bytes`);
    }
    return new Uint8Array(inflated.buffer, inflated.byteOffset, expectedBytes);
  }
  if (compression === 5) {
    return decompressLzw(raw, expectedBytes);
  }
  if (compression === 32773) {
    return decompressPackBits(raw, expectedBytes);
  }
  throw new Error(`Unsupported TIFF compression scheme ${compression} (supported: uncompressed, LZW, Deflate, PackBits)`);
}

function decodeBlockSamples(rawBytes, blockWidth, blockHeight, samplesPerPixel, sampleFormat, bitsPerSample, le, predictor, Type) {
  const bytesPerSample = bitsPerSample / 8;
  const pixelCount = blockWidth * blockHeight;
  const totalSamples = pixelCount * samplesPerPixel;
  const expectedBytes = totalSamples * bytesPerSample;
  if (rawBytes.byteLength < expectedBytes) {
    throw new Error(`Decoded TIFF block too small (${rawBytes.byteLength} < ${expectedBytes} bytes)`);
  }

  // Predictor 3: floating-point horizontal differencing (TIFF Tech Note 3)
  if (predictor === 3) {
    if (sampleFormat !== 3 || (bytesPerSample !== 4 && bytesPerSample !== 8)) {
      throw new Error(`TIFF Predictor 3 is only valid for 32-bit or 64-bit floating-point samples`);
    }
    const rowSamples = blockWidth * samplesPerPixel;
    const rowBytes = rowSamples * bytesPerSample;
    const unpred = new Uint8Array(expectedBytes);
    for (let r = 0; r < blockHeight; r += 1) {
      const srcRow = rawBytes.subarray(r * rowBytes, (r + 1) * rowBytes);
      const dec = new Uint8Array(rowBytes);
      for (let i = 0; i < rowBytes; i += 1) {
        dec[i] = i < samplesPerPixel ? srcRow[i] : (srcRow[i] + dec[i - samplesPerPixel]) & 0xff;
      }
      // Byte planes are stored MSB-first in dec[plane * rowSamples + s]
      const dstOff = r * rowBytes;
      for (let s = 0; s < rowSamples; s += 1) {
        for (let b = 0; b < bytesPerSample; b += 1) {
          // Host is little-endian (Node x64/arm64) -> LSB first
          unpred[dstOff + s * bytesPerSample + (bytesPerSample - 1 - b)] = dec[b * rowSamples + s];
        }
      }
    }
    return new Type(unpred.buffer, unpred.byteOffset, totalSamples);
  }

  const out = new Type(totalSamples);
  const view = new DataView(rawBytes.buffer, rawBytes.byteOffset, expectedBytes);
  if (bytesPerSample === 1) {
    if (sampleFormat === 2) {
      for (let i = 0; i < totalSamples; i += 1) out[i] = view.getInt8(i);
    } else {
      out.set(rawBytes.subarray(0, totalSamples));
    }
  } else if (bytesPerSample === 2) {
    if (sampleFormat === 2) {
      for (let i = 0; i < totalSamples; i += 1) out[i] = view.getInt16(i * 2, le);
    } else {
      for (let i = 0; i < totalSamples; i += 1) out[i] = view.getUint16(i * 2, le);
    }
  } else if (bytesPerSample === 4) {
    if (sampleFormat === 3) {
      for (let i = 0; i < totalSamples; i += 1) out[i] = view.getFloat32(i * 4, le);
    } else if (sampleFormat === 2) {
      for (let i = 0; i < totalSamples; i += 1) out[i] = view.getInt32(i * 4, le);
    } else {
      for (let i = 0; i < totalSamples; i += 1) out[i] = view.getUint32(i * 4, le);
    }
  } else if (bytesPerSample === 8) {
    for (let i = 0; i < totalSamples; i += 1) out[i] = view.getFloat64(i * 8, le);
  }

  // Predictor 2: horizontal differencing on integer sample values
  if (predictor === 2) {
    if (sampleFormat === 3) {
      throw new Error('TIFF Predictor 2 is not valid for floating-point samples');
    }
    const rowStride = blockWidth * samplesPerPixel;
    for (let r = 0; r < blockHeight; r += 1) {
      const base = r * rowStride;
      for (let i = samplesPerPixel; i < rowStride; i += 1) {
        out[base + i] = out[base + i] + out[base + i - samplesPerPixel];
      }
    }
  } else if (predictor !== 1) {
    throw new Error(`Unsupported TIFF predictor ${predictor}`);
  }
  return out;
}

function decodePage(bytes, tags, le, Type, whiteIsZero) {
  const width = Number(tags.get(256));
  const height = Number(tags.get(257));
  const samplesPerPixel = Number(tags.get(277) ?? 1);
  const bitsTag = asArray(tags.get(258));
  const bitsPerSample = Number(bitsTag[0] ?? 1);
  const sampleFormatTag = asArray(tags.get(339));
  const sampleFormat = Number(sampleFormatTag[0] ?? 1);
  const compression = Number(tags.get(259) ?? 1);
  const fillOrder = Number(tags.get(266) ?? 1);
  if (fillOrder !== 1 && fillOrder !== 2) {
    throw new Error(`Unsupported TIFF FillOrder ${fillOrder} (expected 1 or 2)`);
  }
  const planarConfig = Number(tags.get(284) ?? 1);
  const predictor = Number(tags.get(317) ?? 1);
  const bytesPerSample = bitsPerSample / 8;

  const pageOut = new Type(width * height);
  const isTiled = tags.has(324);

  if (isTiled) {
    const tileW = Number(tags.get(322));
    const tileH = Number(tags.get(323));
    if (!Number.isInteger(tileW) || tileW <= 0 || !Number.isInteger(tileH) || tileH <= 0) {
      throw new Error(`Invalid TIFF tile dimensions TileWidth=${tags.get(322)}, TileLength=${tags.get(323)}`);
    }
    const offsets = asArray(tags.get(324));
    const counts = asArray(tags.get(325));
    const tilesAcross = Math.ceil(width / tileW);
    const tilesDown = Math.ceil(height / tileH);
    const planeSamples = planarConfig === 2 ? 1 : samplesPerPixel;
    const expectedTileBytes = tileW * tileH * planeSamples * bytesPerSample;

    for (let ty = 0; ty < tilesDown; ty += 1) {
      for (let tx = 0; tx < tilesAcross; tx += 1) {
        const tIdx = ty * tilesAcross + tx;
        if (tIdx >= offsets.length || tIdx >= counts.length) {
          throw new Error(`Missing TIFF tile offset/count at tile ${tIdx}`);
        }
        const off = offsets[tIdx];
        const cnt = counts[tIdx];
        if (off < 0 || off + cnt > bytes.byteLength) {
          throw new Error(`TIFF tile ${tIdx} range [${off}, ${off + cnt}) exceeds file length`);
        }
        const raw = decompressBlock(bytes.subarray(off, off + cnt), compression, expectedTileBytes, fillOrder);
        const samples = decodeBlockSamples(
          raw,
          tileW,
          tileH,
          planeSamples,
          sampleFormat,
          bitsPerSample,
          le,
          predictor,
          Type,
        );
        const copyH = Math.min(tileH, height - ty * tileH);
        const copyW = Math.min(tileW, width - tx * tileW);
        for (let r = 0; r < copyH; r += 1) {
          const dstRow = (ty * tileH + r) * width + tx * tileW;
          const srcRow = r * tileW * planeSamples;
          for (let c = 0; c < copyW; c += 1) {
            pageOut[dstRow + c] = samples[srcRow + c * planeSamples];
          }
        }
      }
    }
  } else {
    const offsets = asArray(tags.get(273));
    const counts = asArray(tags.get(279));
    const rowsPerStrip = Number(tags.get(278) ?? height);
    if (!Number.isInteger(rowsPerStrip) || rowsPerStrip <= 0) {
      throw new Error(`Invalid TIFF RowsPerStrip ${tags.get(278)}`);
    }
    const stripsPerPlane = Math.ceil(height / rowsPerStrip);
    const planeSamples = planarConfig === 2 ? 1 : samplesPerPixel;

    for (let s = 0; s < stripsPerPlane; s += 1) {
      if (s >= offsets.length || s >= counts.length) {
        throw new Error(`Missing TIFF strip offset/count at strip ${s}`);
      }
      const stripRows = Math.min(rowsPerStrip, height - s * rowsPerStrip);
      const off = offsets[s];
      const cnt = counts[s];
      if (off < 0 || off + cnt > bytes.byteLength) {
        throw new Error(`TIFF strip ${s} range [${off}, ${off + cnt}) exceeds file length`);
      }
      const expectedStripBytes = width * stripRows * planeSamples * bytesPerSample;
      const raw = decompressBlock(bytes.subarray(off, off + cnt), compression, expectedStripBytes, fillOrder);
      const samples = decodeBlockSamples(
        raw,
        width,
        stripRows,
        planeSamples,
        sampleFormat,
        bitsPerSample,
        le,
        predictor,
        Type,
      );
      const dstBase = s * rowsPerStrip * width;
      if (planeSamples === 1) {
        pageOut.set(samples, dstBase);
      } else {
        for (let p = 0; p < width * stripRows; p += 1) {
          pageOut[dstBase + p] = samples[p * planeSamples];
        }
      }
    }
  }

  if (whiteIsZero) {
    const maxVal = 2 ** bitsPerSample - 1;
    for (let i = 0; i < pageOut.length; i += 1) {
      pageOut[i] = maxVal - pageOut[i];
    }
  }
  return pageOut;
}

function validateGreyscalePage(tags, isImageJ) {
  const width = Number(tags.get(256));
  const height = Number(tags.get(257));
  if (!Number.isInteger(width) || width <= 0 || !Number.isInteger(height) || height <= 0) {
    throw new Error(`Invalid TIFF page dimensions ${width}x${height}`);
  }
  const samplesPerPixel = Number(tags.get(277) ?? 1);
  const bitsArr = asArray(tags.get(258));
  const bitsPerSample = Number(bitsArr[0] ?? 1);
  if (bitsArr.some((b) => Number(b) !== bitsPerSample)) {
    throw new Error(`Unequal BitsPerSample (${bitsArr.join(',')}) is not supported`);
  }
  const sfArr = asArray(tags.get(339));
  const sampleFormat = Number(sfArr[0] ?? 1);
  const Type = TYPES[`${sampleFormat}:${bitsPerSample}`] ?? null;
  if (!Type) {
    throw new Error(
      `Unsupported TIFF sample format ${sampleFormat} with ${bitsPerSample} bits per sample`,
    );
  }
  const photometric = tags.has(262) ? Number(tags.get(262)) : 1;
  const extraSamples = asArray(tags.get(338)).map(Number);
  const nonAlphaSamples =
    1 + extraSamples.filter((e) => e !== 1 && e !== 2).length + Math.max(0, samplesPerPixel - 1 - extraSamples.length);

  if (photometric === 3 && !(isImageJ && nonAlphaSamples === 1 && bitsPerSample === 8)) {
    throw new Error('This TIFF is a palette (indexed colour) image; save it as greyscale.');
  }
  if (nonAlphaSamples !== 1) {
    const kind = PHOTOMETRIC[photometric] ?? 'multi-sample';
    throw new Error(
      `This TIFF stores ${samplesPerPixel} samples per pixel (${kind}); save one greyscale channel as its own stack.`,
    );
  }
  if (photometric === 0 && sampleFormat !== 1) {
    throw new Error('WhiteIsZero TIFF with signed or floating-point samples is not supported.');
  }
  if (![0, 1, 3].includes(photometric)) {
    throw new Error(
      `Unsupported TIFF photometric interpretation (${PHOTOMETRIC[photometric] ?? photometric}); expected greyscale.`,
    );
  }
  return {
    width,
    height,
    samplesPerPixel,
    bitsPerSample,
    sampleFormat,
    Type,
    whiteIsZero: photometric === 0,
  };
}

/**
 * Read a multi-page greyscale TIFF stack from a Buffer / Uint8Array / ArrayBuffer.
 */
export function readTiffStackNode(input) {
  const bytes =
    input instanceof Uint8Array
      ? input
      : input instanceof ArrayBuffer
        ? new Uint8Array(input)
        : new Uint8Array(input.buffer, input.byteOffset, input.byteLength);

  const { le, ifds } = parseIfds(bytes);
  if (ifds.length === 0) throw new Error('TIFF contains no image directories');

  const rawDesc = ifds[0].get(270);
  const description = typeof rawDesc === 'string' ? rawDesc : '';
  const xRes = finitePos(ifds[0].get(282));
  const yRes = finitePos(ifds[0].get(283));
  const ome = parseOmeDescription(description);
  if (ome && ome.images > 1) {
    throw new Error(`This OME-TIFF holds ${ome.images} image series; save the one you need as its own file.`);
  }
  const ij = ome ? null : parseImagejDescription(description, [xRes, yRes]);
  const isImageJ = Boolean(ij);

  // OME TiffData indices address the original IFD chain (before reduced-resolution filtering)
  const firstSamplesPerPixel = Number(ifds[0].get(277) ?? 1);
  let orderedIfds = null;
  if (ome) {
    const mapping = omePlaneIfds(ome, ifds.length, firstSamplesPerPixel);
    if (mapping) {
      orderedIfds = mapping.map((idx) => ifds[idx]);
    }
  }
  if (!orderedIfds) {
    orderedIfds = [];
    for (const tags of ifds) {
      const subfile = Number(tags.get(254) ?? 0);
      if ((subfile & 1) !== 0 || (subfile & 4) !== 0) continue;
      orderedIfds.push(tags);
    }
  }
  if (orderedIfds.length === 0) throw new Error('TIFF has no full-resolution pages');

  const firstSpec = validateGreyscalePage(orderedIfds[0], isImageJ);
  const pageSpecs = orderedIfds.map((tags, idx) => {
    const spec = validateGreyscalePage(tags, isImageJ);
    if (
      spec.width !== firstSpec.width ||
      spec.height !== firstSpec.height ||
      spec.Type !== firstSpec.Type
    ) {
      throw new Error(`TIFF page ${idx + 1} dimensions or sample type differ from page 1`);
    }
    return spec;
  });

  const pages = orderedIfds.length;
  if (ij) {
    const declared = Number(description.match(/^images=(\d+)\s*$/m)?.[1]);
    if (declared && declared !== pages) {
      throw new Error(
        `This ImageJ TIFF declares ${declared} images but holds ${pages} pages; save it again from ImageJ or Fiji.`,
      );
    }
  }
  const planePixels = firstSpec.width * firstSpec.height;
  const totalBytes = pages * planePixels * firstSpec.Type.BYTES_PER_ELEMENT;
  if (totalBytes > MAX_DECODED_BYTES) {
    throw new Error(
      `Decoded TIFF stack (${(totalBytes / (1024 * 1024)).toFixed(1)} MB) exceeds ${MAX_DECODED_BYTES / (1024 * 1024)} MB safety limit`,
    );
  }

  const data = new firstSpec.Type(pages * planePixels);
  for (let p = 0; p < pages; p += 1) {
    const plane = decodePage(bytes, orderedIfds[p], le, firstSpec.Type, pageSpecs[p].whiteIsZero);
    data.set(plane, p * planePixels);
  }

  const metadata = ome ?? ij ?? { kind: 'baseline' };
  return {
    width: firstSpec.width,
    height: firstSpec.height,
    pages,
    samplesPerPixel: firstSpec.samplesPerPixel,
    dtype: firstSpec.Type.name.replace('Array', '').toLowerCase(),
    data,
    description,
    ome,
    imagej: ij,
    metadata,
    pixelSize: metadata.pixelSize ?? null,
    frameInterval: metadata.frameInterval ?? null,
  };
}

/**
 * Write a greyscale stack as an uncompressed little-endian baseline TIFF, one strip per page.
 */
export function writeTiffStackNode({ width, height, data, description = '', pixelSize = null }) {
  const sample = SAMPLE_WRITER[data.constructor.name];
  if (!sample) throw new Error(`Cannot write ${data.constructor.name} to TIFF.`);
  const plane = width * height;
  if (!plane || data.length % plane !== 0) {
    throw new Error(`TIFF data length ${data.length} is not a whole number of ${width}x${height} pages.`);
  }
  const pages = data.length / plane;
  const planeBytes = plane * data.BYTES_PER_ELEMENT;
  const text = new TextEncoder().encode(`${description}\0`);
  const hasText = description.length > 0;
  const inlineText = text.length <= 4;
  const hasResolution = Boolean(pixelSize?.x && pixelSize?.y);
  const entries = 11 + (hasText ? 1 : 0) + (hasResolution ? 3 : 0);
  const ifdBytes = 2 + entries * 12 + 4;
  const extraBytes = hasResolution ? 16 : 0;
  const pageBytes = ifdBytes + extraBytes + planeBytes + (planeBytes % 2);
  const headerBytes = 8 + (hasText && !inlineText ? text.length + (text.length % 2) : 0);
  const total = headerBytes + pages * pageBytes;
  if (total >= 2 ** 32) throw new Error('This stack exceeds the 4 GB classic TIFF limit.');

  const out = new Uint8Array(total);
  const view = new DataView(out.buffer);
  out.set([0x49, 0x49, 42, 0]);
  if (hasText && !inlineText) out.set(text, 8);
  view.setUint32(4, headerBytes, true);
  const source = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  const resolution = hasResolution ? [1 / pixelSize.x, 1 / pixelSize.y] : null;

  for (let page = 0; page < pages; page += 1) {
    const ifd = headerBytes + page * pageBytes;
    const extra = ifd + ifdBytes;
    const strip = extra + extraBytes;
    const tags = [
      [254, 4, 1, 0],
      [256, 4, 1, width],
      [257, 4, 1, height],
      [258, 3, 1, sample[1]],
      [259, 3, 1, 1],
      [262, 3, 1, 1],
      ...(hasText ? [[270, 2, text.length, 8]] : []),
      [273, 4, 1, strip],
      [277, 3, 1, 1],
      [278, 4, 1, height],
      [279, 4, 1, planeBytes],
      ...(hasResolution ? [[282, 5, 1, extra], [283, 5, 1, extra + 8], [296, 3, 1, 1]] : []),
      [339, 3, 1, sample[0]],
    ];
    view.setUint16(ifd, tags.length, true);
    tags.forEach(([tagId, type, count, value], idx) => {
      const at = ifd + 2 + idx * 12;
      view.setUint16(at, tagId, true);
      view.setUint16(at + 2, type, true);
      view.setUint32(at + 4, count, true);
      if (tagId === 270 && inlineText) out.set(text, at + 8);
      else if (type === 3 && count === 1) view.setUint16(at + 8, value, true);
      else view.setUint32(at + 8, value, true);
    });
    view.setUint32(ifd + 2 + tags.length * 12, page + 1 < pages ? ifd + pageBytes : 0, true);
    if (resolution) {
      for (const [idx, value] of resolution.entries()) {
        view.setUint32(extra + idx * 8, Math.round(value * 1e6), true);
        view.setUint32(extra + idx * 8 + 4, 1e6, true);
      }
    }
    out.set(source.subarray(page * planeBytes, (page + 1) * planeBytes), strip);
  }
  return out;
}
