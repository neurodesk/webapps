// Node-only helpers (kept out of the main entry so that browser bundles stay DOM- and fs-free).

import { open, readFile } from 'node:fs/promises';
import { Worker as NodeWorker } from 'node:worker_threads';
import { RegistrationEngine } from './engine.js';
import { throwIfAborted } from './slide-tile-source.js';
import { DEFAULT_WASM_URL, compileHmmModule } from './wasm.js';

/** Compile the committed (or given) WebAssembly module from a file URL or buffer in Node. */
export async function compileHmmModuleNode(source = DEFAULT_WASM_URL) {
  if (source instanceof WebAssembly.Module) return source;
  if (typeof source === 'string') source = new URL(source, import.meta.url);
  if (source instanceof URL && source.protocol === 'file:') {
    return compileHmmModule(await readFile(source));
  }
  return compileHmmModule(source);
}

/** Node worker_threads factory for WorkerPool. */
export async function nodeWorkerFactory() {
  const w = new NodeWorker(new URL('./node-shortlist-worker.js', import.meta.url));
  return {
    post: (m, t) => w.postMessage(m, t),
    onMessage: (fn) => w.on('message', fn),
    onError: (fn) => w.on('error', fn),
    terminate: () => w.terminate(),
  };
}

/** Create a RegistrationEngine backed by Node fs loading and worker_threads. */
export async function createNodeEngine(options = {}) {
  return RegistrationEngine.create({
    ...options,
    wasm: await compileHmmModuleNode(options.wasm),
    workerFactory: options.workerFactory ?? nodeWorkerFactory,
  });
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
