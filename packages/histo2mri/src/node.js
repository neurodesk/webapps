// Node-only helpers (kept out of the main entry so that browser bundles stay DOM- and fs-free).

import { open, readFile } from 'node:fs/promises';
import { Worker as NodeWorker } from 'node:worker_threads';
import { RegistrationEngine } from './engine.js';
import { throwIfAborted } from './slide-tile-source.js';
import { DEFAULT_WASM_URL, compileHmmModule as compileBrowserModule } from './wasm.js';

/**
 * Compile the WebAssembly module in Node (supports `file:` URLs via `node:fs/promises`).
 * @param {WebAssembly.Module|ArrayBuffer|Uint8Array|URL|string} [source]
 * @returns {Promise<WebAssembly.Module>}
 */
export async function compileHmmModule(source = DEFAULT_WASM_URL) {
  if (source instanceof WebAssembly.Module) return source;
  if (typeof source === 'string') source = new URL(source, import.meta.url);
  if (source instanceof URL && source.protocol === 'file:') {
    return WebAssembly.compile(await readFile(source));
  }
  return compileBrowserModule(source);
}

/** Worker factory backed by Node `worker_threads`. */
export async function nodeWorkerFactory() {
  const w = new NodeWorker(new URL('./node-shortlist-worker.js', import.meta.url));
  return {
    post: (m, t) => w.postMessage(m, t),
    onMessage: (fn) => w.on('message', fn),
    onError: (fn) => w.on('error', fn),
    terminate: () => w.terminate(),
  };
}

/** Create a RegistrationEngine configured for Node (local WASM file + `worker_threads`). */
export async function createNodeEngine(options = {}) {
  const wasm = await compileHmmModule(options.wasm);
  return RegistrationEngine.create({ workerFactory: nodeWorkerFactory, ...options, wasm });
}

/**
 * Random-access bytes of a file on disk (for TiffSlideSource in Node).
 * @param {string} path
 */
export async function fileByteSource(path) {
  const fh = await open(path, 'r');
  const { size } = await fh.stat();
  return {
    size,
    async read(offset, length, { signal } = {}) {
      throwIfAborted(signal);
      const buf = new Uint8Array(length);
      let got = 0;
      while (got < length) {
        const { bytesRead } = await fh.read(buf, got, length - got, offset + got);
        if (bytesRead === 0) throw new Error(`${path}: unexpected end of file`);
        got += bytesRead;
      }
      throwIfAborted(signal);
      return buf;
    },
    close: () => fh.close(),
  };
}

export async function readBytes(path) {
  return new Uint8Array(await readFile(path));
}

/** Peak resident set size of this process in MiB (Linux; null elsewhere). */
export async function peakRssMiB() {
  try {
    const s = await readFile('/proc/self/status', 'utf8');
    const m = s.match(/VmHWM:\s+(\d+)\s+kB/);
    return m ? Number(m[1]) / 1024 : null;
  } catch {
    return null;
  }
}
