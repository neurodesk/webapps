// A striped, Deflate-compressed, 8-bit greyscale baseline TIFF, assembled from strips that were
// compressed one at a time, so an image larger than a browser canvas (16384 px a side, about
// 268 MP) is never held whole. DOM-free; test/mri-on-histo-export.test.js covers it.
//
// Layout (little-endian, classic TIFF): the 8-byte header, every strip's compressed bytes in
// order (each starting on a word boundary), then one IFD with its out-of-line values (the strip
// offsets and byte counts, the resolution rationals and the text tags). The header points at the
// IFD, which TIFF 6.0 allows anywhere in the file. Compression 8 is zlib-framed Deflate
// (RFC 1950), what CompressionStream("deflate") writes and what libtiff, tifffile, Pillow,
// ImageJ/Fiji, Bio-Formats (QuPath), macOS Preview and Windows read. No predictor is used.
//
// Classic TIFF addresses bytes with 32-bit offsets, so the whole file must stay under 4 GiB;
// assembleStripedTiff refuses a larger one. An 8-bit greyscale image that large would be over
// 4 billion pixels before compression.

export const DEFAULT_ROWS_PER_STRIP = 128;
export const CLASSIC_TIFF_LIMIT = 2 ** 32;

const SHORT = 3;
const LONG = 4;
const RATIONAL = 5;
const ASCII = 2;

/** zlib-framed Deflate (RFC 1950) of `bytes`, through the platform's CompressionStream. */
export async function deflate(bytes) {
  const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream("deflate"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/**
 * Pixels per centimetre for a pixel of `um` micrometres, as a TIFF RATIONAL [numerator,
 * denominator] of 32-bit unsigned integers, reduced: 4 µm → [2500, 1].
 */
export function pixelsPerCm(um) {
  if (!(Number.isFinite(um) && um > 0)) throw new Error("The pixel size must be a positive number of micrometres.");
  // 1e4 / um, with um kept to 1e-4 µm: numerator 1e8, denominator um · 1e4.
  let numerator = 1e8;
  let denominator = Math.round(um * 1e4);
  if (denominator < 1 || denominator >= CLASSIC_TIFF_LIMIT) throw new Error(`A ${um} µm pixel cannot be written as a TIFF resolution.`);
  const gcd = (a, b) => (b ? gcd(b, a % b) : a);
  const g = gcd(numerator, denominator);
  numerator /= g;
  denominator /= g;
  return [numerator, denominator];
}

/** The strips of an image `height` rows tall: [y0, rows] each. */
export function stripLayout(height, rowsPerStrip = DEFAULT_ROWS_PER_STRIP) {
  if (!(Number.isInteger(height) && height > 0)) throw new Error("The image has no rows.");
  if (!(Number.isInteger(rowsPerStrip) && rowsPerStrip > 0)) throw new Error("Rows per strip must be a positive integer.");
  const strips = [];
  for (let y0 = 0; y0 < height; y0 += rowsPerStrip) strips.push([y0, Math.min(rowsPerStrip, height - y0)]);
  return strips;
}

/**
 * The file's parts, in order, for a Blob: header, strips (with a pad byte after an odd one) and
 * the IFD block. `strips` are the compressed strips of `stripLayout(height, rowsPerStrip)`.
 * @param {{ width: number, height: number, rowsPerStrip: number, strips: Uint8Array[],
 *   pixelSizeUm?: [number, number] | null, description?: string, software?: string }} image
 * @returns {{ parts: Uint8Array[], bytes: number, ifdOffset: number, stripOffsets: number[] }}
 */
export function assembleStripedTiff({ width, height, rowsPerStrip, strips, pixelSizeUm = null, description = "", software = "" }) {
  if (!(Number.isInteger(width) && width > 0 && Number.isInteger(height) && height > 0)) throw new Error("The image has no size.");
  const expected = stripLayout(height, rowsPerStrip).length;
  if (strips.length !== expected) throw new Error(`The image needs ${expected} strips, not ${strips.length}.`);
  const parts = [];
  const header = new Uint8Array(8);
  parts.push(header);
  const stripOffsets = [];
  const stripCounts = [];
  let offset = 8;
  for (const strip of strips) {
    if (!(strip instanceof Uint8Array) || !strip.length) throw new Error("Every strip must hold compressed bytes.");
    stripOffsets.push(offset);
    stripCounts.push(strip.length);
    parts.push(strip);
    offset += strip.length;
    if (offset % 2) {
      parts.push(new Uint8Array(1));
      offset += 1;
    }
  }
  const ifdOffset = offset;

  const encoder = new TextEncoder();
  const text = (value) => (value ? encoder.encode(`${value}\0`) : null);
  const descriptionBytes = text(description);
  const softwareBytes = text(software);
  const resolution = pixelSizeUm ? [pixelsPerCm(pixelSizeUm[0]), pixelsPerCm(pixelSizeUm[1] ?? pixelSizeUm[0])] : null;
  const n = strips.length;
  // [tag, type, count, value or { bytes }], in ascending tag order as TIFF requires.
  const entries = [
    [254, LONG, 1, 0],
    [256, LONG, 1, width],
    [257, LONG, 1, height],
    [258, SHORT, 1, 8],
    [259, SHORT, 1, 8],
    [262, SHORT, 1, 1],
    ...(descriptionBytes ? [[270, ASCII, descriptionBytes.length, { bytes: descriptionBytes }]] : []),
    [273, LONG, n, n === 1 ? stripOffsets[0] : { longs: stripOffsets }],
    [277, SHORT, 1, 1],
    [278, LONG, 1, rowsPerStrip],
    [279, LONG, n, n === 1 ? stripCounts[0] : { longs: stripCounts }],
    ...(resolution ? [[282, RATIONAL, 1, { longs: resolution[0] }], [283, RATIONAL, 1, { longs: resolution[1] }]] : []),
    [284, SHORT, 1, 1],
    ...(resolution ? [[296, SHORT, 1, 3]] : []),
    ...(softwareBytes ? [[305, ASCII, softwareBytes.length, { bytes: softwareBytes }]] : []),
    [339, SHORT, 1, 1],
  ];
  const ifdBytes = 2 + 12 * entries.length + 4;
  // Out-of-line values follow the IFD, each on a word boundary.
  let extraBytes = 0;
  const placed = entries.map((entry) => {
    const value = entry[3];
    if (typeof value === "number") return null;
    const size = value.bytes ? value.bytes.length : 4 * value.longs.length;
    if (size <= 4) return null;
    const at = ifdOffset + ifdBytes + extraBytes;
    extraBytes += size + (size % 2);
    return at;
  });
  const total = ifdOffset + ifdBytes + extraBytes;
  if (total >= CLASSIC_TIFF_LIMIT) throw new Error(`The TIFF would be ${total} bytes, past the classic TIFF limit of 4 GiB.`);
  const block = new Uint8Array(ifdBytes + extraBytes);
  const view = new DataView(block.buffer);
  const local = (absolute) => absolute - ifdOffset;
  view.setUint16(0, entries.length, true);
  entries.forEach(([tag, type, count, value], index) => {
    const at = 2 + 12 * index;
    view.setUint16(at, tag, true);
    view.setUint16(at + 2, type, true);
    view.setUint32(at + 4, count, true);
    if (typeof value === "number") {
      if (type === SHORT) view.setUint16(at + 8, value, true);
      else view.setUint32(at + 8, value, true);
      return;
    }
    const target = placed[index];
    if (target === null) {
      // Four bytes or fewer sit in the entry itself.
      if (value.bytes) block.set(value.bytes, at + 8);
      else value.longs.forEach((v, k) => view.setUint32(at + 8 + 4 * k, v, true));
      return;
    }
    view.setUint32(at + 8, target, true);
    if (value.bytes) block.set(value.bytes, local(target));
    else value.longs.forEach((v, k) => view.setUint32(local(target) + 4 * k, v, true));
  });
  view.setUint32(2 + 12 * entries.length, 0, true);
  parts.push(block);

  const headerView = new DataView(header.buffer);
  header.set([0x49, 0x49]);
  headerView.setUint16(2, 42, true);
  headerView.setUint32(4, ifdOffset, true);
  return { parts, bytes: total, ifdOffset, stripOffsets };
}
