// Store-only ZIP for "Download all outputs": no compression (the TIFFs are Deflate-striped, the
// overlay is gzipped before it goes in), so the archive is a Blob of headers around the entries'
// own Blobs and no entry is copied. Only the CRC-32 reads each entry, chunk by chunk. No DOM.

const CRC_TABLE = new Uint32Array(256).map((_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c;
});

/** CRC-32 (ISO-HDLC, as ZIP and gzip use it) of `bytes`, continuing from `crc` when given. */
export function crc32(bytes, crc = 0) {
  let c = ~crc >>> 0;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return ~c >>> 0;
}

const ZIP32_MAX = 0xffffffff;
const ENTRIES_MAX = 0xffff;

/**
 * A safe, unique archive name per entry: path separators and characters Windows refuses become
 * "_", leading dots and spaces are dropped, and a repeated name gets "_2", "_3"… before its
 * extension (case-insensitive, as on Windows and macOS file systems).
 */
export function zipNames(names) {
  const used = new Set();
  return names.map((raw) => {
    const cleaned = Array.from(String(raw ?? ""), (ch) => (ch.charCodeAt(0) < 32 || '\\/:*?"<>|'.includes(ch) ? "_" : ch)).join("");
    let name = cleaned.replace(/^[.\s]+/, "").trim() || "file";
    const dot = name.lastIndexOf(".");
    // Keep a double extension such as .nii.gz together.
    const ext = /\.nii\.gz$/i.test(name) ? name.slice(-7) : dot > 0 ? name.slice(dot) : "";
    const base = name.slice(0, name.length - ext.length);
    for (let n = 2; used.has(name.toLowerCase()); n++) name = `${base}_${n}${ext}`;
    used.add(name.toLowerCase());
    return name;
  });
}

function dosDateTime(date) {
  const year = Math.min(2107, Math.max(1980, date.getFullYear()));
  return {
    time: (date.getHours() << 11) | (date.getMinutes() << 5) | (date.getSeconds() >> 1),
    day: ((year - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate(),
  };
}

const asBlob = (data) => (data instanceof Blob ? data : new Blob([data]));

async function blobCrc32(blob, signal, onBytes) {
  let crc = 0;
  const reader = blob.stream().getReader();
  try {
    for (;;) {
      signal?.throwIfAborted();
      const { done, value } = await reader.read();
      if (done) return crc;
      crc = crc32(value, crc);
      onBytes?.(value.length);
    }
  } finally {
    reader.releaseLock();
  }
}

/**
 * A ZIP archive (stored, UTF-8 names, ZIP32) of `entries` `{ name, data }`, where `data` is a
 * Blob/File, ArrayBuffer or typed array. Names go through zipNames. `date` stamps every entry
 * (default now). `onProgress(fraction)` follows the CRC pass; `signal` stops it.
 * Resolves to a Blob of type application/zip.
 */
export async function buildZip(entries, { date = new Date(), signal, onProgress } = {}) {
  if (entries.length > ENTRIES_MAX) throw new Error(`A ZIP archive holds at most ${ENTRIES_MAX} files.`);
  const encoder = new TextEncoder();
  const names = zipNames(entries.map((entry) => entry.name));
  const blobs = entries.map((entry) => asBlob(entry.data));
  const total = blobs.reduce((sum, blob) => sum + blob.size, 0);
  const { time, day } = dosDateTime(date);
  let read = 0;
  onProgress?.(0);
  const parts = [];
  const central = [];
  let offset = 0;
  for (let i = 0; i < blobs.length; i++) {
    const blob = blobs[i];
    const name = encoder.encode(names[i]);
    if (blob.size > ZIP32_MAX || offset > ZIP32_MAX) throw new Error("The outputs are too large for one ZIP archive (4 GiB).");
    const crc = await blobCrc32(blob, signal, (bytes) => {
      read += bytes;
      onProgress?.(total ? read / total : 1);
    });
    const local = new Uint8Array(30 + name.length);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true); // version needed: 2.0
    lv.setUint16(6, 0x0800, true); // UTF-8 names
    lv.setUint16(8, 0, true); // stored
    lv.setUint16(10, time, true);
    lv.setUint16(12, day, true);
    lv.setUint32(14, crc, true);
    lv.setUint32(18, blob.size, true);
    lv.setUint32(22, blob.size, true);
    lv.setUint16(26, name.length, true);
    lv.setUint16(28, 0, true);
    local.set(name, 30);
    const head = new Uint8Array(46 + name.length);
    const cv = new DataView(head.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, (3 << 8) | 20, true); // made by: Unix, 2.0
    cv.setUint16(6, 20, true);
    cv.setUint16(8, 0x0800, true);
    cv.setUint16(10, 0, true);
    cv.setUint16(12, time, true);
    cv.setUint16(14, day, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, blob.size, true);
    cv.setUint32(24, blob.size, true);
    cv.setUint16(28, name.length, true);
    // extra, comment, disk, internal attributes: 0
    cv.setUint32(38, (0o100644 << 16) >>> 0, true); // external: regular file, rw-r--r--
    cv.setUint32(42, offset, true);
    head.set(name, 46);
    parts.push(local, blob);
    central.push(head);
    offset += local.length + blob.size;
  }
  const directorySize = central.reduce((sum, head) => sum + head.length, 0);
  if (offset > ZIP32_MAX || offset + directorySize > ZIP32_MAX) throw new Error("The outputs are too large for one ZIP archive (4 GiB).");
  const end = new Uint8Array(22);
  const ev = new DataView(end.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, blobs.length, true);
  ev.setUint16(10, blobs.length, true);
  ev.setUint32(12, directorySize, true);
  ev.setUint32(16, offset, true);
  onProgress?.(1);
  return new Blob([...parts, ...central, end], { type: "application/zip" });
}
