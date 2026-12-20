/**
 * Reader for pre-referenced SimFCS .ref (uncompressed) and .r64 (zlib-compressed) FLIM phasor files.
 *
 * Wire format (verified against lfdfiles 2025.3.16 & phasorpy 0.6):
 *   .ref: 5 little-endian float32 square planes [intensity, phi1_deg, mod1, phi2_deg, mod2],
 *         standard size 5 x 256 x 256 x 4 = 1,310,720 bytes (generalized here to any square D in [2, 4096]).
 *   .r64: Entire file is a single zlib deflate stream (0x78 ...). After inflation:
 *         bytes 0..3 = little-endian int32/uint32 dimension D,
 *         bytes 4..  = 5 little-endian float32 planes (5 * D * D * 4 bytes).
 *
 * Raw float32 planes are promoted to float64 before polar-to-Cartesian conversion so downstream
 * phasor arithmetic runs in full IEEE-754 double precision.
 */

const MAX_DIM = 2048;
const MAX_INFLATED_BYTES = 128 * 1024 * 1024;
const DEG_TO_RAD = Math.PI / 180;

function decodeReferencedPlanes(bytes, byteOffset, dim) {
  const nPix = dim * dim;
  const expectedBytes = 5 * nPix * 4;
  if (bytes.byteLength - byteOffset !== expectedBytes) {
    throw new Error(
      `SimFCS payload size mismatch for ${dim}x${dim}: expected ${expectedBytes} bytes, got ${bytes.byteLength - byteOffset}.`,
    );
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset + byteOffset, expectedBytes);
  const intensity = new Float64Array(nPix);
  const g1 = new Float64Array(nPix);
  const s1 = new Float64Array(nPix);
  const g2 = new Float64Array(nPix);
  const s2 = new Float64Array(nPix);

  const stride = nPix * 4;
  let maxMod1 = 0;
  let maxMod2 = 0;

  for (let p = 0; p < nPix; p++) {
    const off = p * 4;
    const inten = view.getFloat32(off, true);
    const phi1Deg = view.getFloat32(stride + off, true);
    const mod1 = view.getFloat32(2 * stride + off, true);
    const phi2Deg = view.getFloat32(3 * stride + off, true);
    const mod2 = view.getFloat32(4 * stride + off, true);

    intensity[p] = Number.isFinite(inten) ? inten : Number.NaN;

    if (Number.isFinite(mod1) && Number.isFinite(phi1Deg)) {
      const a1 = phi1Deg * DEG_TO_RAD;
      g1[p] = mod1 * Math.cos(a1);
      s1[p] = mod1 * Math.sin(a1);
      if (Math.abs(mod1) > maxMod1) maxMod1 = Math.abs(mod1);
    } else {
      g1[p] = Number.NaN;
      s1[p] = Number.NaN;
    }

    if (Number.isFinite(mod2) && Number.isFinite(phi2Deg)) {
      const a2 = phi2Deg * DEG_TO_RAD;
      g2[p] = mod2 * Math.cos(a2);
      s2[p] = mod2 * Math.sin(a2);
      if (Math.abs(mod2) > maxMod2) maxMod2 = Math.abs(mod2);
    } else {
      g2[p] = Number.NaN;
      s2[p] = Number.NaN;
    }
  }

  return {
    height: dim,
    width: dim,
    intensity,
    harmonics: {
      1: { g: g1, s: s1 },
      2: { g: g2, s: s2 },
    },
    hasHarmonic1: maxMod1 > 1e-12,
    hasHarmonic2: maxMod2 > 1e-12,
    nonStandardDimension: dim !== 256,
  };
}

export function parseSimfcsRef(arrayBuffer) {
  const bytes = arrayBuffer instanceof Uint8Array
    ? arrayBuffer
    : new Uint8Array(arrayBuffer);
  if (bytes.byteLength < 80 || bytes.byteLength % 20 !== 0) {
    throw new Error(
      `Invalid SimFCS .ref file size (${bytes.byteLength} bytes). Expected 5 square float32 planes (e.g., 1,310,720 bytes for 256x256).`,
    );
  }
  const nPix = bytes.byteLength / 20;
  const dim = Math.round(Math.sqrt(nPix));
  if (dim * dim !== nPix || dim < 2 || dim > MAX_DIM) {
    throw new Error(`Invalid SimFCS .ref image dimensions (${bytes.byteLength} bytes is not 5*D*D*4 for D in [2..${MAX_DIM}]).`);
  }
  return decodeReferencedPlanes(bytes, 0, dim);
}

async function inflateZlibBounded(bytes, maxBytes = MAX_INFLATED_BYTES) {
  if (typeof DecompressionStream === "undefined") {
    throw new Error("DecompressionStream('deflate') is unavailable in this runtime for .r64 decoding.");
  }
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("deflate"));
  const reader = stream.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        throw new Error(`SimFCS .r64 decompressed payload exceeds safety limit (${maxBytes} bytes).`);
      }
      chunks.push(value);
    }
  } catch (err) {
    if (/exceeds safety limit/i.test(err?.message || "")) throw err;
    throw new Error(
      `File is not a valid zlib-compressed SimFCS .r64 stream${err?.message ? ` (${err.message})` : ""}.`,
    );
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

export async function parseSimfcsR64(arrayBuffer, { inflate } = {}) {
  const bytes = arrayBuffer instanceof Uint8Array
    ? arrayBuffer
    : new Uint8Array(arrayBuffer);
  if (bytes.byteLength < 8) {
    throw new Error(`Invalid SimFCS .r64 file: too small (${bytes.byteLength} bytes).`);
  }
  const inflated = inflate ? await inflate(bytes) : await inflateZlibBounded(bytes);
  const inflatedBytes = inflated instanceof Uint8Array ? inflated : new Uint8Array(inflated);
  if (inflatedBytes.byteLength < 84) {
    throw new Error(`Invalid SimFCS .r64 payload after decompression (${inflatedBytes.byteLength} bytes).`);
  }
  const headerView = new DataView(inflatedBytes.buffer, inflatedBytes.byteOffset, 4);
  const dim = headerView.getInt32(0, true);
  if (!Number.isInteger(dim) || dim < 2 || dim > MAX_DIM) {
    throw new Error(`Invalid SimFCS .r64 header dimension (${dim}). Expected integer in [2..${MAX_DIM}].`);
  }
  const expectedTotal = 4 + 5 * dim * dim * 4;
  if (inflatedBytes.byteLength !== expectedTotal) {
    throw new Error(
      `Invalid SimFCS .r64 decompressed length (${inflatedBytes.byteLength} bytes; expected ${expectedTotal} for ${dim}x${dim}).`,
    );
  }
  return decodeReferencedPlanes(inflatedBytes, 4, dim);
}
