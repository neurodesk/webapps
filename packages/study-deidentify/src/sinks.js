import { inflateSync, Zip, ZipDeflate, ZipPassThrough } from 'fflate';
import { sanitizePath } from './plan.js';

const encoder = new TextEncoder();
const toBytes = data => typeof data === 'string' ? encoder.encode(data) : new Uint8Array(data.buffer ?? data, data.byteOffset, data.byteLength);
const limit = 0xffffffff;

export function createZipSink() {
  const chunks = [];
  const entries = new Map();
  let ended = false;
  let length = 0;
  let failure;
  let blob;
  const zip = new Zip((error, chunk, final) => {
    if (error) failure = error;
    else if ((length += chunk.length) > limit) failure = new Error('ZIP exceeds the 4 GiB limit.');
    else chunks.push(chunk);
    if (final && !failure) blob = new Blob(chunks, { type: 'application/zip' });
  });

  async function write(path, data) {
    sanitizePath(path);
    if (ended) throw new Error('ZIP sink is closed.');
    if (entries.has(path.toLowerCase())) throw new Error('Duplicate ZIP path.');
    const bytes = toBytes(data);
    if (entries.size >= 65535 || bytes.length > limit) throw new Error('ZIP32 limit exceeded.');
    const entry = path.endsWith('.nii.gz') ? new ZipPassThrough(path) : new ZipDeflate(path, { level: 6 });
    entry.mtime = new Date(1980, 0, 1, 0, 0, 0);
    const first = chunks.length;
    const offset = length;
    zip.add(entry);
    entry.push(bytes, true);
    if (failure) throw failure;
    // Each synchronous ZIP32 write emits a local header, payload and data descriptor.
    // Keep only offsets and chunk bounds so QC and pre-close verification can slice one payload
    // without copying the entire archive.
    entries.set(path.toLowerCase(), {
      path, start: offset + chunks[first].length, end: length - chunks.at(-1).length,
      firstChunk: first + 1, lastChunk: chunks.length - 1,
      compressed: entry instanceof ZipDeflate,
    });
  }

  async function close() {
    if (!ended) zip.end();
    ended = true;
    if (failure) throw failure;
    if (!blob) throw new Error('Incomplete ZIP archive.');
    chunks.length = 0;
    return blob;
  }

  return {
    kind: 'zip', write, close, finalize: close,
    async read(path) {
      const entry = entries.get(path.toLowerCase());
      if ((!blob && ended) || entry?.path !== path) throw new Error('Missing ZIP entry.');
      const bytes = blob
        ? new Uint8Array(await blob.slice(entry.start, entry.end).arrayBuffer())
        : new Uint8Array(await new Blob(chunks.slice(entry.firstChunk, entry.lastChunk)).arrayBuffer());
      return entry.compressed ? inflateSync(bytes) : bytes;
    },
    async abort() {
      if (!ended) zip.terminate();
      ended = true;
      entries.clear();
      chunks.length = 0;
      blob = null;
    },
  };
}

const allocatedByParent = new WeakMap();

function randomSuffix() {
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(4));
  return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
}

async function newDirectory(parent, now) {
  const stamp = now.toISOString().slice(0, 19).replace(/[-:]/g, '').replace('T', '-');
  const base = 'study-deidentify-' + stamp;
  let claimed = allocatedByParent.get(parent);
  if (!claimed) {
    claimed = new Set();
    allocatedByParent.set(parent, claimed);
  }
  for (let attempt = 0; attempt < 32; attempt++) {
    const name = base + '-' + randomSuffix();
    if (claimed.has(name)) continue;
    claimed.add(name);
    try {
      await parent.getDirectoryHandle(name);
      continue;
    } catch (error) {
      if (error.name === 'TypeMismatchError') continue;
      if (error.name !== 'NotFoundError') {
        claimed.delete(name);
        throw error;
      }
      try {
        return await parent.getDirectoryHandle(name, { create: true });
      } catch (createError) {
        claimed.delete(name);
        throw createError;
      }
    }
  }
  throw new Error('Could not create a unique output folder.');
}

export async function createFolderSink(parent, { now = new Date(), signal } = {}) {
  signal?.throwIfAborted();
  const root = await newDirectory(parent, now);
  const directories = new Set([root]);
  const names = new Set();
  const created = new Set();
  let active;
  let cleanup;
  let ended = false;
  async function locate(path, create) {
    const parts = sanitizePath(path).split('/');
    const file = parts.pop();
    let dir = root;
    for (const part of parts) {
      dir = await dir.getDirectoryHandle(part, { create });
      directories.add(dir);
    }
    return dir.getFileHandle(file, { create });
  }
  async function write(path, data) {
    if (ended) throw new Error('Folder sink is closed.');
    signal?.throwIfAborted();
    const key = path.toLowerCase();
    if (names.has(key) && !/^deidentification_report\.(json|tsv)$/.test(path)) throw new Error('Duplicate folder path.');
    const handle = await locate(path, true);
    created.add(key);
    active = await handle.createWritable();
    try {
      await active.write(toBytes(data));
      signal?.throwIfAborted();
      await active.close();
      names.add(key);
    } catch (error) {
      await active?.abort?.().catch(() => {});
      throw error;
    } finally {
      active = null;
    }
  }
  async function close() {
    ended = true;
    return root;
  }
  return {
    kind: 'folder', root, name: root.name, write, close, finalize: close,
    get cleanup() { return cleanup; },
    async read(path) {
      const file = await (await locate(path, false)).getFile();
      return new Uint8Array(await file.arrayBuffer());
    },
    async abort() {
      if (ended) return cleanup;
      ended = true;
      await active?.abort?.().catch(() => {});
      async function verifyOwned() {
        if (!parent.getDirectoryHandle) return { owned: false, missing: false };
        try {
          const current = await parent.getDirectoryHandle(root.name);
          return {
            owned: current === root || (typeof root.isSameEntry === 'function' && await root.isSameEntry(current)),
            missing: false,
          };
        } catch (error) {
          return { owned: false, missing: error.name === 'NotFoundError' };
        }
      }
      let cleaned = false;
      let uncertain = false;
      const initial = await verifyOwned();
      if (initial.missing) cleaned = true;
      if (initial.owned) {
        for (const dir of directories) {
          if (!dir.entries) continue;
          try {
            for await (const [name, handle] of dir.entries()) {
              if (handle.kind === 'file' && name.endsWith('.crswap')) await dir.removeEntry(name);
            }
          } catch {
            // A failed swap cleanup must not prevent recursive removal, but counts may be uncertain.
            uncertain = true;
          }
        }
        // Recheck ownership immediately before recursive deletion in case the directory was replaced during traversal.
        const beforeRemove = await verifyOwned();
        if (beforeRemove.missing) {
          cleaned = true;
        } else if (beforeRemove.owned && parent.removeEntry) {
          try {
            await parent.removeEntry(root.name, { recursive: true });
            cleaned = true;
          } catch (error) {
            cleaned = error.name === 'NotFoundError';
          }
        }
      }
      if (cleaned) allocatedByParent.get(parent)?.delete(root.name);
      cleanup = { cleaned, folderName: root.name, savedCount: created.size, ...(uncertain && !cleaned ? { uncertain: true } : {}) };
      return cleanup;
    },
  };
}
