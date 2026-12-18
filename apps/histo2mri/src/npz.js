// Reads NumPy .npz archives (a ZIP of .npy files, as np.savez and np.savez_compressed write
// them) without a dependency: the ZIP directory is parsed here, including the zip64 fields
// NumPy always writes, and deflated members go through DecompressionStream("deflate-raw").
// DOM-free, so it runs in the result worker and under Node's test runner.

const CENTRAL = 0x02014b50;
const LOCAL = 0x04034b50;
const END = 0x06054b50;
const ZIP64_END = 0x06064b50;
const ZIP64_LOCATOR = 0x07064b50;
const U32_MAX = 0xffffffff;
const MAX_MEMBER_BYTES = 512 * 1024 * 1024;

const TYPED = {
  f4: Float32Array,
  f8: Float64Array,
  u1: Uint8Array,
  i1: Int8Array,
  b1: Uint8Array,
  i2: Int16Array,
  u2: Uint16Array,
  i4: Int32Array,
  u4: Uint32Array,
};

function bigToNumber(value, what) {
  const number = Number(value);
  if (!Number.isSafeInteger(number)) throw new Error(`${what} is too large to read.`);
  return number;
}

/** Inflate raw DEFLATE bytes with the platform's DecompressionStream, bounded by `maxBytes`. */
export async function inflateRaw(bytes, maxBytes = MAX_MEMBER_BYTES) {
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
  const reader = stream.getReader();
  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw new Error(`Decompressed ZIP entry exceeds its ${maxBytes}-byte limit.`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

function endOfDirectory(view) {
  const last = Math.max(0, view.byteLength - 22 - 65535);
  for (let offset = view.byteLength - 22; offset >= last; offset--) {
    if (view.getUint32(offset, true) === END) return offset;
  }
  throw new Error("Not a ZIP archive: no end-of-directory record.");
}

/**
 * The members of a ZIP archive: name, compression method, sizes and data offset.
 * @param {Uint8Array} bytes
 */
export function listZip(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const end = endOfDirectory(view);
  let count = view.getUint16(end + 10, true);
  let offset = view.getUint32(end + 16, true);
  if (count === 0xffff || offset === U32_MAX) {
    const locator = end - 20;
    if (locator < 0 || view.getUint32(locator, true) !== ZIP64_LOCATOR) throw new Error("ZIP64 archive without its locator.");
    const record = bigToNumber(view.getBigUint64(locator + 8, true), "ZIP64 directory offset");
    if (record + 56 > view.byteLength || view.getUint32(record, true) !== ZIP64_END) throw new Error("ZIP64 end record is missing.");
    count = bigToNumber(view.getBigUint64(record + 32, true), "ZIP entry count");
    offset = bigToNumber(view.getBigUint64(record + 48, true), "ZIP directory offset");
  }
  const decoder = new TextDecoder();
  const entries = [];
  for (let n = 0; n < count; n++) {
    if (offset + 46 > view.byteLength || view.getUint32(offset, true) !== CENTRAL) throw new Error("Damaged ZIP directory.");
    const method = view.getUint16(offset + 10, true);
    let compressedSize = view.getUint32(offset + 20, true);
    let size = view.getUint32(offset + 24, true);
    const nameLength = view.getUint16(offset + 28, true);
    const extraLength = view.getUint16(offset + 30, true);
    const commentLength = view.getUint16(offset + 32, true);
    let localOffset = view.getUint32(offset + 42, true);
    const name = decoder.decode(bytes.subarray(offset + 46, offset + 46 + nameLength));
    // ZIP64 extended information: only the fields whose 32-bit value is saturated, in order.
    let extra = offset + 46 + nameLength;
    const extraEnd = extra + extraLength;
    if (extraEnd + commentLength > view.byteLength) throw new Error("Damaged ZIP directory.");
    while (extra + 4 <= extraEnd) {
      const id = view.getUint16(extra, true);
      const length = view.getUint16(extra + 2, true);
      if (id === 0x0001) {
        let field = extra + 4;
        const fieldEnd = Math.min(extraEnd, field + length);
        const next = () => {
          if (field + 8 > fieldEnd) throw new Error(`Damaged ZIP64 extra field in ${name}.`);
          const value = bigToNumber(view.getBigUint64(field, true), `${name} size`);
          field += 8;
          return value;
        };
        if (size === U32_MAX) size = next();
        if (compressedSize === U32_MAX) compressedSize = next();
        if (localOffset === U32_MAX) localOffset = next();
      }
      extra += 4 + length;
    }
    if (localOffset + 30 > view.byteLength || view.getUint32(localOffset, true) !== LOCAL) throw new Error(`Damaged ZIP entry ${name}.`);
    const dataOffset = localOffset + 30 + view.getUint16(localOffset + 26, true) + view.getUint16(localOffset + 28, true);
    if (dataOffset > bytes.byteLength || compressedSize > bytes.byteLength - dataOffset) throw new Error(`ZIP entry ${name} is truncated.`);
    entries.push({ name, method, size, compressedSize, dataOffset });
    offset += 46 + nameLength + extraLength + commentLength;
  }
  return entries;
}

function parseHeaderDict(text) {
  const descr = text.match(/['"]descr['"]\s*:\s*['"]([^'"]+)['"]/)?.[1];
  const fortran = text.match(/['"]fortran_order['"]\s*:\s*(True|False)/)?.[1];
  const shapeText = text.match(/['"]shape['"]\s*:\s*\(([^)]*)\)/)?.[1];
  if (!descr || !fortran || shapeText === undefined) throw new Error("Unreadable .npy header.");
  const shape = shapeText.split(",").map((part) => part.trim()).filter(Boolean).map(Number);
  if (shape.some((value) => !Number.isSafeInteger(value) || value < 0)) throw new Error("Unreadable .npy shape.");
  return { descr, fortran: fortran === "True", shape };
}

/**
 * One .npy array. Numeric types become typed arrays (int64 as Float64Array of exact integers,
 * bool as Uint8Array 0/1); unicode strings become JS strings (a 0-d array gives one string).
 * @param {Uint8Array} bytes
 * @returns {{ dtype: string, shape: number[], data: ArrayLike<number> | string | string[] }}
 */
export function parseNpy(bytes, name = "array") {
  if (bytes.length < 10 || bytes[0] !== 0x93 || String.fromCharCode(...bytes.subarray(1, 6)) !== "NUMPY") {
    throw new Error(`${name} is not a .npy array.`);
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const major = bytes[6];
  if (major !== 1 && bytes.length < 12) throw new Error(`${name}: truncated .npy header.`);
  const headerLength = major === 1 ? view.getUint16(8, true) : view.getUint32(8, true);
  const start = major === 1 ? 10 : 12;
  if (start + headerLength > bytes.length) throw new Error(`${name}: truncated .npy header.`);
  const header = parseHeaderDict(new TextDecoder(major >= 3 ? "utf-8" : "latin1").decode(bytes.subarray(start, start + headerLength)));
  const { descr, shape } = header;
  let count = 1;
  for (const dim of shape) {
    if (dim > 0 && count > Math.floor(Number.MAX_SAFE_INTEGER / dim)) throw new Error(`${name}: .npy shape is too large.`);
    count *= dim;
  }
  if (header.fortran && shape.filter((value) => value > 1).length > 1) throw new Error(`${name} is stored in Fortran order, which this reader does not take.`);
  const order = descr[0];
  const code = descr.slice(1);
  if (order === ">" && !/^[a-z]1$/.test(code)) throw new Error(`${name} is big-endian (${descr}).`);
  // A fresh copy: aligned for the typed views, and never a view into a larger (pooled) buffer.
  const body = new Uint8Array(bytes.subarray(start + headerLength));
  if (code[0] === "U") {
    const width = Number(code.slice(1));
    if (!Number.isSafeInteger(width) || width < 0 || (width > 0 && count > Math.floor(Number.MAX_SAFE_INTEGER / (width * 4))) || body.length < count * width * 4) {
      throw new Error(`${name}: truncated string data.`);
    }
    const words = new DataView(body.buffer);
    const strings = [];
    for (let i = 0; i < count; i++) {
      let text = "";
      for (let k = 0; k < width; k++) {
        const point = words.getUint32((i * width + k) * 4, true);
        if (point === 0) break;
        text += String.fromCodePoint(point);
      }
      strings.push(text);
    }
    return { dtype: descr, shape, data: shape.length === 0 ? strings[0] : strings };
  }
  if (code === "i8" || code === "u8") {
    if (body.length < count * 8) throw new Error(`${name}: truncated data.`);
    const words = new DataView(body.buffer);
    const data = new Float64Array(count);
    for (let i = 0; i < count; i++) {
      data[i] = bigToNumber(code === "i8" ? words.getBigInt64(i * 8, true) : words.getBigUint64(i * 8, true), name);
    }
    return { dtype: descr, shape, data };
  }
  const Type = TYPED[code];
  if (!Type) throw new Error(`${name} has the unsupported type ${descr}.`);
  if (body.length < count * Type.BYTES_PER_ELEMENT) throw new Error(`${name}: truncated data.`);
  return { dtype: descr, shape, data: new Type(body.buffer, 0, count) };
}

/**
 * Every array in an .npz archive, keyed by name without ".npy".
 * @param {ArrayBuffer | Uint8Array} input
 * @returns {Promise<Record<string, ReturnType<typeof parseNpy>>>}
 */
export async function readNpz(input, { inflate = inflateRaw, maxMemberBytes = MAX_MEMBER_BYTES } = {}) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  const arrays = {};
  for (const entry of listZip(bytes)) {
    if (!entry.name.endsWith(".npy")) continue;
    if (entry.size > maxMemberBytes) throw new Error(`${entry.name} exceeds the ${maxMemberBytes}-byte size limit.`);
    const raw = bytes.subarray(entry.dataOffset, entry.dataOffset + entry.compressedSize);
    let member;
    if (entry.method === 0) member = raw;
    else if (entry.method === 8) member = await inflate(raw, entry.size);
    else throw new Error(`${entry.name} uses ZIP compression method ${entry.method}.`);
    if (member.length !== entry.size) throw new Error(`${entry.name} did not decompress to its recorded size.`);
    const key = entry.name.slice(0, -4);
    arrays[key] = parseNpy(member, key);
  }
  return arrays;
}
