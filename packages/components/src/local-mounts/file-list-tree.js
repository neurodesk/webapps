// Read-only directory tree over `<input type="file" webkitdirectory>` File objects.
// Enables browsing and subtree selection in browsers without `showDirectoryPicker()`
// (Firefox, Safari) without copying file bytes into RAM.

import { parseBrowseSubpath } from './paths.js';

const SKIPPED_WALK_DIRS = new Set(['.git', '.datalad']);

function createDirNode() {
  return { kind: 'dir', dirs: new Map(), files: new Map() };
}

function stampRelativePath(file, relativePath) {
  if (file.webkitRelativePath === relativePath && file._webkitRelativePath === relativePath) {
    return file;
  }
  const clone = new File([file], file.name, {
    type: file.type,
    lastModified: file.lastModified,
  });
  clone._webkitRelativePath = relativePath;
  try {
    Object.defineProperty(clone, 'webkitRelativePath', { value: relativePath });
  } catch {
    // Keep _webkitRelativePath when webkitRelativePath is non-configurable.
  }
  return clone;
}

export class FileListTree {
  constructor(files, fallbackName = 'local_folder') {
    this.root = createDirNode();
    let detectedRoot = '';
    let skipped = 0;

    for (const file of files || []) {
      const rel = String(file.webkitRelativePath || file._webkitRelativePath || '')
        .replace(/\\/g, '/')
        .replace(/^\/+/, '');
      const first = rel.split('/')[0];
      if (first && first !== '.' && first !== '..') {
        detectedRoot = first;
        break;
      }
    }
    this.rootName = detectedRoot || fallbackName;

    for (const file of files || []) {
      const rawRel = String(file.webkitRelativePath || file._webkitRelativePath || file.name || '')
        .replace(/\\/g, '/')
        .replace(/^\/+/, '');
      const segs = rawRel.split('/').filter(Boolean);
      if (!segs.length || segs.some((seg) => seg === '.' || seg === '..' || seg.includes('\0'))) {
        skipped++;
        continue;
      }
      const inner = detectedRoot && segs.length > 1 && segs[0] === detectedRoot ? segs.slice(1) : segs;
      if (!inner.length) {
        skipped++;
        continue;
      }
      let cur = this.root;
      let valid = true;
      for (let i = 0; i < inner.length - 1; i++) {
        const part = inner[i];
        if (cur.files.has(part)) {
          skipped++;
          valid = false;
          break;
        }
        let next = cur.dirs.get(part);
        if (!next) {
          next = createDirNode();
          cur.dirs.set(part, next);
        }
        cur = next;
      }
      if (!valid) continue;
      const leaf = inner[inner.length - 1];
      if (cur.dirs.has(leaf)) {
        skipped++;
        continue;
      }
      cur.files.set(leaf, file);
    }
    this.skippedCount = skipped;
  }

  #resolve(relPath = '') {
    const segs = parseBrowseSubpath(relPath);
    let cur = this.root;
    for (let i = 0; i < segs.length; i++) {
      const seg = segs[i];
      const dir = cur.dirs.get(seg);
      if (dir) {
        cur = dir;
        continue;
      }
      if (i === segs.length - 1 && cur.files.has(seg)) {
        return cur.files.get(seg);
      }
      return null;
    }
    return cur;
  }

  hasPath(relPath) {
    try {
      return this.#resolve(relPath) !== null;
    } catch {
      return false;
    }
  }

  listDir(relPath = '', { maxEntries = 10000 } = {}) {
    const segs = parseBrowseSubpath(relPath);
    const node = this.#resolve(relPath);
    if (!node || node.kind !== 'dir') {
      throw new DOMException(`Directory not found: ${relPath || '/'}`, 'NotFoundError');
    }
    const prefix = segs.length ? `${segs.join('/')}/` : '';
    const dirs = [...node.dirs.keys()]
      .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
      .map((name) => ({ name, kind: 'directory', path: `${prefix}${name}` }));
    const files = [...node.files.entries()]
      .sort(([a], [b]) => a.localeCompare(b, undefined, { numeric: true }))
      .map(([name, file]) => ({
        name,
        kind: 'file',
        path: `${prefix}${name}`,
        size: file.size,
        lastModified: file.lastModified,
      }));
    const combined = [...dirs, ...files];
    const truncated = combined.length > maxEntries;
    const out = truncated ? combined.slice(0, maxEntries) : combined;
    return Object.assign(out, { truncated });
  }

  getFile(relPath, { subtreePrefix = '' } = {}) {
    const segs = parseBrowseSubpath(relPath);
    const node = this.#resolve(relPath);
    if (!node || node.kind === 'dir') {
      throw new DOMException(`File not found: ${relPath}`, 'NotFoundError');
    }
    const stampedPath = subtreePrefix ? `${subtreePrefix}/${segs.at(-1)}` : segs.at(-1);
    return stampRelativePath(node, stampedPath);
  }

  /**
   * Collects files under `relPath`, stamping `webkitRelativePath` relative to the
   * selected subtree root so ancestor folder names outside the selection are not exposed.
   */
  collectFiles(relPath = '', { maxFiles = 20000, maxDepth = 32, signal } = {}) {
    const segs = parseBrowseSubpath(relPath);
    const start = this.#resolve(relPath);
    if (!start) {
      throw new DOMException(`Path not found: ${relPath || '/'}`, 'NotFoundError');
    }
    const rootLabel = segs.length ? segs.at(-1) : this.rootName;
    if (start.kind !== 'dir') {
      return Object.assign([stampRelativePath(start, start.name)], { truncated: false });
    }
    const out = [];
    let truncated = false;
    const walk = (dir, prefix, depth) => {
      signal?.throwIfAborted?.();
      if (depth > maxDepth) {
        truncated = true;
        return;
      }
      const dirNames = [...dir.dirs.keys()].sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
      const fileNames = [...dir.files.keys()].sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
      for (const name of fileNames) {
        signal?.throwIfAborted?.();
        if (out.length >= maxFiles) {
          truncated = true;
          return;
        }
        const file = dir.files.get(name);
        out.push(stampRelativePath(file, `${prefix}${name}`));
      }
      for (const name of dirNames) {
        if (SKIPPED_WALK_DIRS.has(name)) continue;
        if (out.length >= maxFiles) {
          truncated = true;
          return;
        }
        walk(dir.dirs.get(name), `${prefix}${name}/`, depth + 1);
      }
    };
    walk(start, `${rootLabel}/`, 0);
    return Object.assign(out, { truncated });
  }
}
