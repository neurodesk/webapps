// IEEE-754 binary16 (float16) <-> float32 conversion with round-to-nearest-even
// and exact subnormal/carry handling. Pure JS (compatible with Node 22+ and all browsers).

const f32View = new Float32Array(1);
const u32View = new Uint32Array(f32View.buffer);

export const F16_TO_F32 = new Float32Array(65536);
for (let h = 0; h < 65536; h += 1) {
  const s = (h & 0x8000) >> 15;
  const e = (h & 0x7c00) >> 10;
  const m = h & 0x03ff;
  let value;
  if (e === 0) value = (s ? -1 : 1) * (m / 1024) * 2 ** -14;
  else if (e === 31) value = m ? NaN : (s ? -Infinity : Infinity);
  else value = (s ? -1 : 1) * (1 + m / 1024) * 2 ** (e - 15);
  F16_TO_F32[h] = value;
}

/** Convert a JS number to its IEEE-754 binary16 16-bit unsigned integer encoding (ties to even). */
export function f32ToF16(value) {
  f32View[0] = value;
  const bits = u32View[0];
  const sign = (bits >>> 16) & 0x8000;
  const exp = (bits >>> 23) & 0xff;
  const frac = bits & 0x007fffff;

  if (exp === 0xff) {
    return sign | 0x7c00 | (frac ? ((frac >>> 13) | 1) : 0);
  }

  let hExp = exp - 127 + 15;
  if (hExp >= 31) return sign | 0x7c00;

  if (hExp <= 0) {
    if (hExp < -10) return sign;
    const mant = 0x00800000 | frac;
    const shift = 14 - hExp;
    const half = 1 << (shift - 1);
    const mask = (1 << shift) - 1;
    let q = mant >>> shift;
    const rem = mant & mask;
    if (rem > half || (rem === half && (q & 1))) q += 1;
    return sign | q;
  }

  let q = frac >>> 13;
  const rem = frac & 0x1fff;
  if (rem > 0x1000 || (rem === 0x1000 && (q & 1))) q += 1;
  if (q === 0x0400) {
    q = 0;
    hExp += 1;
    if (hExp >= 31) return sign | 0x7c00;
  }
  return sign | (hExp << 10) | q;
}

/** Decode an IEEE-754 binary16 uint16 bit pattern to float32 via precomputed LUT. */
export function f16ToF32(bits) {
  return F16_TO_F32[bits & 0xffff];
}

/**
 * Round a JS number to the nearest IEEE-754 float16 value (ties to even),
 * matching `Math.f16round` and PyTorch half tensors.
 */
export function f16round(x) {
  const a = Math.abs(x);
  if (!Number.isFinite(x) || a === 0) return x;
  if (a >= 65520) return Math.sign(x) * Infinity;
  let e = Math.max(Math.floor(Math.log2(a)), -14);
  if (e > -14 && 2 ** e > a) e -= 1;
  else if (2 ** (e + 1) <= a) e += 1;
  const quantum = 2 ** (e - 10);
  const scaled = a / quantum;
  const floor = Math.floor(scaled);
  const rest = scaled - floor;
  const steps = rest > 0.5 || (rest === 0.5 && floor % 2 === 1) ? floor + 1 : floor;
  return Math.sign(x) * steps * quantum;
}

/** Encode a Float32Array/ArrayLike to a Uint16Array of IEEE-754 float16 bit patterns. */
export function float32ArrayToFloat16(src) {
  const out = new Uint16Array(src.length);
  for (let i = 0; i < src.length; i += 1) out[i] = f32ToF16(src[i]);
  return out;
}

/** Decode a Uint16Array of IEEE-754 float16 bit patterns to a Float32Array. */
export function float16ArrayToFloat32(src) {
  const out = new Float32Array(src.length);
  for (let i = 0; i < src.length; i += 1) out[i] = F16_TO_F32[src[i]];
  return out;
}
