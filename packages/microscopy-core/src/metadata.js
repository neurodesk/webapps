// Pure zero-dependency microscopy metadata & text decoding helpers shared across
// Node TIFF codecs, browser I/O, and workers.

export const SECONDS_PER_UNIT = Object.freeze({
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
});

export function normaliseUnit(unit) {
  return String(unit ?? '').trim().replace(/\\u00b5/gi, 'µ').replace(/μ/g, 'µ').toLowerCase();
}

export function secondsPerUnit(unit) {
  return SECONDS_PER_UNIT[normaliseUnit(unit)] ?? null;
}

/**
 * Parse per-plane OME `<Plane TheZ="0" TheC="0" TheT="k" DeltaT="..." DeltaTUnit="..."/>` timestamps.
 * Returns a strictly increasing Float64Array of seconds (length `expectedFrames`), or null when absent
 * or incomplete. Throws if TheT indices are duplicated/gapped or timestamps are non-increasing.
 */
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

/**
 * Decode UTF-8 or BOM-marked UTF-16LE/UTF-16BE text while rejecting BOM-less UTF-16 or binary payloads.
 */
export function decodeTextAutoEncoding(input, fileName = 'input') {
  const bytes = input instanceof Uint8Array
    ? input
    : ArrayBuffer.isView(input)
      ? new Uint8Array(input.buffer, input.byteOffset, input.byteLength)
      : new Uint8Array(input);
  if (bytes.byteLength >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    return new TextDecoder('utf-16le').decode(bytes.subarray(2));
  }
  if (bytes.byteLength >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    return new TextDecoder('utf-16be').decode(bytes.subarray(2));
  }
  const sampleLen = Math.min(bytes.byteLength, 512);
  let nulCount = 0;
  for (let i = 0; i < sampleLen; i += 1) {
    if (bytes[i] === 0) nulCount += 1;
  }
  if (nulCount > 4) {
    throw new Error(
      `${fileName} appears to be UTF-16 without a byte-order mark (or binary). Save as UTF-8 or UTF-16 with BOM.`,
    );
  }
  return new TextDecoder('utf-8').decode(bytes);
}

/** Strip common microscopy image extensions (`.ome.tif(f)`, `.tif(f)`, `.png`, `.nii(.gz)`). */
export function stemName(fileName, fallback = 'image') {
  return String(fileName || fallback)
    .replace(/(\.ome)?\.tiff?$/i, '')
    .replace(/\.png$/i, '')
    .replace(/\.nii(\.gz)?$/i, '') || fallback;
}
