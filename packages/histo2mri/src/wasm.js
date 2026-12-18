// Loader and thin wrapper around the histo2mri WebAssembly module (plain C ABI, no
// wasm-bindgen). The same module is instantiated once on the main thread (the engine) and once
// per shortlist worker.

const decoder = new TextDecoder();
const encoder = new TextEncoder();

/** Default location of the built module (see `pnpm build:wasm`). */
export const DEFAULT_WASM_URL = new URL('../wasm/histo2mri.wasm', import.meta.url);

async function fetchBytes(url) {
  if (url.protocol === 'file:') {
    const { readFile } = await import('node:fs/promises');
    return readFile(url);
  }
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Cannot load ${url}: HTTP ${res.status}`);
  return new Uint8Array(await res.arrayBuffer());
}

/**
 * Compile the module once; the result can be posted to workers.
 * @param {WebAssembly.Module|ArrayBuffer|Uint8Array|URL|string} [source]
 * @returns {Promise<WebAssembly.Module>}
 */
export async function compileHmmModule(source = DEFAULT_WASM_URL) {
  if (source instanceof WebAssembly.Module) return source;
  if (typeof source === 'string') source = new URL(source, import.meta.url);
  if (source instanceof URL) source = await fetchBytes(source);
  return WebAssembly.compile(source);
}

export class HmmError extends Error {
  constructor(fn, message) {
    super(message);
    this.name = 'HmmError';
    this.fn = fn;
  }
}

/** One instance of the module, with helpers to move bytes in and out. */
export class HmmWasm {
  /** @param {WebAssembly.Instance} instance */
  constructor(instance) {
    this.instance = instance;
    this.x = instance.exports;
  }

  /** @param {WebAssembly.Module} module */
  static async instantiate(module) {
    const instance = await WebAssembly.instantiate(module, {});
    return new HmmWasm(instance);
  }

  get memoryBytes() {
    return this.x.memory.buffer.byteLength;
  }

  u8(ptr, len) {
    return new Uint8Array(this.x.memory.buffer, ptr >>> 0, len >>> 0);
  }

  /** Copy bytes into module memory; returns { ptr, len } to be released with `free`. */
  put(bytes) {
    const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes.buffer ?? bytes, bytes.byteOffset ?? 0, bytes.byteLength);
    const ptr = this.x.hmm_alloc(view.byteLength) >>> 0;
    this.u8(ptr, view.byteLength).set(view);
    return { ptr, len: view.byteLength };
  }

  free(block) {
    if (block) this.x.hmm_free(block.ptr, block.len);
  }

  /** Call an export; throws HmmError with the module's message on failure. */
  call(fn, ...args) {
    const rc = this.x[fn](...args);
    if (rc !== 0) throw new HmmError(fn, decoder.decode(this.outBytes()));
  }

  /** Copy of the last output buffer. */
  outBytes() {
    const ptr = this.x.hmm_out_ptr() >>> 0;
    const len = this.x.hmm_out_len() >>> 0;
    return this.u8(ptr, len).slice();
  }

  outJson() {
    return JSON.parse(decoder.decode(this.outBytes()));
  }

  /** Call with byte arguments copied in for the duration of the call. */
  callWith(fn, buffers, build) {
    const blocks = [];
    try {
      for (const b of buffers) blocks.push(this.put(b));
      this.call(fn, ...build(blocks));
    } finally {
      for (const b of blocks) this.free(b);
    }
  }

  json(obj) {
    return encoder.encode(JSON.stringify(obj));
  }
}
