// Node-only helpers (kept out of the main entry so that browser bundles stay DOM- and fs-free).

import { open, readFile } from 'node:fs/promises';
import { throwIfAborted } from './slide-tile-source.js';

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
