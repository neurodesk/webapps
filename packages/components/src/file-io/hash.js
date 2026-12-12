const K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

const STREAM_THRESHOLD_BYTES = 64 * 1024 * 1024;
const STREAM_CHUNK_BYTES = 1024 * 1024;

/** Incremental FIPS 180-4 SHA-256 hasher for chunked streaming without full-file buffering. */
export function createSha256() {
  const h = new Uint32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
    0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ]);
  const block = new Uint8Array(64);
  const w = new Uint32Array(64);
  let blockLength = 0;
  let totalBytes = 0n;
  let finished = false;

  function compress(source, offset) {
    for (let i = 0; i < 16; i++) {
      const p = offset + i * 4;
      w[i] = ((source[p] << 24) | (source[p + 1] << 16) | (source[p + 2] << 8) | source[p + 3]) >>> 0;
    }
    for (let i = 16; i < 64; i++) {
      const s0 = ((w[i - 15] >>> 7) | (w[i - 15] << 25)) ^ ((w[i - 15] >>> 18) | (w[i - 15] << 14)) ^ (w[i - 15] >>> 3);
      const s1 = ((w[i - 2] >>> 17) | (w[i - 2] << 15)) ^ ((w[i - 2] >>> 19) | (w[i - 2] << 13)) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let a = h[0];
    let b = h[1];
    let c = h[2];
    let d = h[3];
    let e = h[4];
    let f = h[5];
    let g = h[6];
    let hh = h[7];
    for (let i = 0; i < 64; i++) {
      const s1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const t1 = (hh + s1 + ch + K[i] + w[i]) >>> 0;
      const s0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (s0 + maj) >>> 0;
      hh = g;
      g = f;
      f = e;
      e = (d + t1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (t1 + t2) >>> 0;
    }
    h[0] = (h[0] + a) >>> 0;
    h[1] = (h[1] + b) >>> 0;
    h[2] = (h[2] + c) >>> 0;
    h[3] = (h[3] + d) >>> 0;
    h[4] = (h[4] + e) >>> 0;
    h[5] = (h[5] + f) >>> 0;
    h[6] = (h[6] + g) >>> 0;
    h[7] = (h[7] + hh) >>> 0;
  }

  return {
    update(input) {
      if (finished) throw new Error('SHA-256 hasher already finalized');
      const bytes = input instanceof Uint8Array
        ? input
        : ArrayBuffer.isView(input)
          ? new Uint8Array(input.buffer, input.byteOffset, input.byteLength)
          : new Uint8Array(input);
      let offset = 0;
      totalBytes += BigInt(bytes.byteLength);
      if (blockLength > 0) {
        const take = Math.min(64 - blockLength, bytes.byteLength);
        block.set(bytes.subarray(0, take), blockLength);
        blockLength += take;
        offset += take;
        if (blockLength === 64) {
          compress(block, 0);
          blockLength = 0;
        }
      }
      while (offset + 64 <= bytes.byteLength) {
        compress(bytes, offset);
        offset += 64;
      }
      if (offset < bytes.byteLength) {
        block.set(bytes.subarray(offset), 0);
        blockLength = bytes.byteLength - offset;
      }
    },
    hex() {
      if (!finished) {
        finished = true;
        const bitLength = totalBytes * 8n;
        block[blockLength++] = 0x80;
        if (blockLength > 56) {
          block.fill(0, blockLength, 64);
          compress(block, 0);
          blockLength = 0;
        }
        block.fill(0, blockLength, 56);
        const view = new DataView(block.buffer);
        view.setBigUint64(56, bitLength, false);
        compress(block, 0);
      }
      let out = '';
      for (let i = 0; i < 8; i++) out += h[i].toString(16).padStart(8, '0');
      return out;
    },
  };
}

/** SHA-256 of in-memory bytes, with cancellation checked around the digest. */
export async function sha256(bytes, signal) {
  signal?.throwIfAborted();
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  signal?.throwIfAborted();
  return Array.from(new Uint8Array(digest), value => value.toString(16).padStart(2, '0')).join('');
}

/**
 * SHA-256 of a Blob or File. Small blobs use WebCrypto directly; larger blobs
 * stream in bounded chunks so gigabyte-scale genomic inputs never materialize
 * into a single ArrayBuffer.
 */
export async function sha256File(file, signal, { streamThreshold = STREAM_THRESHOLD_BYTES, chunkBytes = STREAM_CHUNK_BYTES } = {}) {
  signal?.throwIfAborted();
  if (!Number.isSafeInteger(chunkBytes) || chunkBytes <= 0) {
    throw new RangeError(`chunkBytes must be a positive safe integer, received ${chunkBytes}`);
  }
  if (file.size <= streamThreshold && typeof file.arrayBuffer === 'function') {
    const buffer = await file.arrayBuffer();
    return sha256(buffer, signal);
  }
  const hasher = createSha256();
  if (typeof file.stream === 'function') {
    const reader = file.stream().getReader();
    let onAbort = null;
    let abortPromise = null;
    if (signal) {
      abortPromise = new Promise((_, reject) => {
        onAbort = () => {
          reader.cancel().catch(() => {});
          reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
        };
        if (signal.aborted) onAbort();
        else signal.addEventListener('abort', onAbort, { once: true });
      });
      abortPromise.catch(() => {});
    }
    try {
      while (true) {
        signal?.throwIfAborted();
        const readPromise = reader.read();
        const { done, value } = abortPromise
          ? await Promise.race([readPromise, abortPromise])
          : await readPromise;
        signal?.throwIfAborted();
        if (done) break;
        if (value?.byteLength) hasher.update(value);
      }
    } finally {
      if (signal && onAbort) signal.removeEventListener('abort', onAbort);
      if (signal?.aborted) await reader.cancel().catch(() => {});
      reader.releaseLock();
    }
    return hasher.hex();
  }
  for (let offset = 0; offset < file.size; offset += chunkBytes) {
    signal?.throwIfAborted();
    const slice = file.slice(offset, Math.min(file.size, offset + chunkBytes));
    const chunk = new Uint8Array(await slice.arrayBuffer());
    signal?.throwIfAborted();
    hasher.update(chunk);
  }
  return hasher.hex();
}
