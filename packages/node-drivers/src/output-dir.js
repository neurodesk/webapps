// Exclusive output-directory lock, bounded input reading, portable filename stems,
// and atomic multi-file publication with rollback for Node CLIs.
// - Acquires ONE shared O_EXCL ('wx') lock file (.neurodesk-cli.lock) BEFORE processing
//   so concurrent runs of the same or different CLIs cannot collide.
// - Registers synchronous SIGINT/SIGTERM cleanup handlers while a lock is held.
// - Tracks `.partial` paths before writing so disk-full/EFBIG failures clean up cleanly.
// - Checks destinations with lstat (refusing directories, handling/refusing symlinks per policy).
// - Rolls back already-renamed outputs (and restores backups if overwriting) on failure.
import { randomBytes, randomUUID } from 'node:crypto';
import {
  closeSync,
  constants as fsConstants,
  copyFileSync,
  existsSync,
  fstatSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openAsBlob,
  openSync,
  readdirSync,
  renameSync,
  rmSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { copyFile, link, lstat, mkdir, open, readdir, rename, rm, rmdir, stat, unlink, writeFile } from 'node:fs/promises';
import { hostname } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { assertPlainOptions, parseBooleanFlag } from './cli.js';

export const LOCK_FILENAME = '.neurodesk-cli.lock';

const LINK_FALLBACK_CODES = new Set(['EXDEV', 'EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EINVAL']);
const DEFAULT_MAX_EAGER_BYTES = 128 * 1024 * 1024;
const WINDOWS_RESERVED_NAME = /^(?:CON|PRN|AUX|NUL|COM[0-9]|LPT[0-9])$/i;

function lstatExistsSync(filePath) {
  try {
    lstatSync(filePath);
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

function sameFileIdentity(info, dev, ino) {
  return info.isFile() && !info.isSymbolicLink() && info.dev === dev && info.ino === ino;
}

function sameDirIdentity(info, dev, ino) {
  return info.isDirectory() && !info.isSymbolicLink() && info.dev === dev && info.ino === ino;
}

function unlinkOwnedFileSync(targetPath, dev, ino) {
  try {
    const info = lstatSync(targetPath);
    if (sameFileIdentity(info, dev, ino)) {
      unlinkSync(targetPath);
      return true;
    }
    return false;
  } catch (error) {
    return error.code === 'ENOENT';
  }
}

function createMissingDirsSync(leafDir, createdDirs) {
  const toCreate = [];
  let current = resolve(leafDir);
  while (!lstatExistsSync(current)) {
    toCreate.push(current);
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  for (let i = toCreate.length - 1; i >= 0; i -= 1) {
    const dir = toCreate[i];
    try {
      mkdirSync(dir);
      createdDirs.unshift(dir);
    } catch (error) {
      if (error.code === 'EEXIST') {
        const info = lstatSync(dir);
        if (!info.isDirectory()) throw error;
        continue;
      }
      throw error;
    }
  }
}

async function removeCreatedDirs(dirs) {
  for (const dir of dirs) {
    try {
      await rmdir(dir);
    } catch {
      break;
    }
  }
}

function removeCreatedDirsSync(dirs) {
  for (const dir of dirs) {
    try {
      rmdirSync(dir);
    } catch {
      break;
    }
  }
}

function validateEntryName(name) {
  if (typeof name !== 'string' || !name.trim()) {
    throw new Error('Output filename must be a non-empty string.');
  }
  if (name.includes('/') || name.includes('\\') || name.includes('\0') || name === '.' || name === '..') {
    throw new Error(`Invalid output filename: ${name}`);
  }
}

/**
 * Verifies that `directory` does not exist or is currently empty.
 */
export async function assertNewOutput(directory) {
  let entries;
  try {
    entries = await readdir(directory);
  } catch (error) {
    if (error.code === 'ENOENT') return;
    throw error;
  }
  if (entries.length) {
    throw new Error(`Output directory ${directory} is not empty. Choose a new or empty directory.`);
  }
}

/**
 * Atomically writes `bytes` to `filePath` via an exclusive `.partial` sibling file.
 * By default publishes via `rename` (replacing any existing target). With `noOverwrite: true`,
 * publishes via `link()` (failing with `EEXIST` if the target already exists), optionally falling
 * back to `copyFile(..., COPYFILE_EXCL)` when `allowCopyFallback: true` on filesystems without
 * hard links (FAT/exFAT).
 */
export async function writeAtomically(
  filePath,
  bytes,
  { noOverwrite = false, allowCopyFallback = false, linkFile = link } = {},
) {
  const partial = `${filePath}.${randomUUID()}.partial`;
  try {
    await writeFile(partial, bytes, { flag: 'wx' });
    if (noOverwrite) {
      try {
        await linkFile(partial, filePath);
      } catch (error) {
        if (!allowCopyFallback || !LINK_FALLBACK_CODES.has(error.code)) throw error;
        await copyFile(partial, filePath, fsConstants.COPYFILE_EXCL);
      }
      await rm(partial, { force: true });
    } else {
      await rename(partial, filePath);
    }
  } catch (error) {
    await rm(partial, { force: true }).catch(() => {});
    throw error;
  }
}

function trimEndDotsAndSpace(value) {
  let end = value.length;
  while (end > 0 && (value[end - 1] === '.' || /\s/.test(value[end - 1]))) end -= 1;
  return end === value.length ? value : value.slice(0, end);
}

function trimEdgeStemChars(value) {
  let start = 0;
  while (start < value.length && (value[start] === '.' || value[start] === '_' || /\s/.test(value[start]))) {
    start += 1;
  }
  let end = value.length;
  while (end > start && (value[end - 1] === '.' || /\s/.test(value[end - 1]))) {
    end -= 1;
  }
  return value.slice(start, end);
}

/**
 * Sanitizes an input filename or identifier into a portable single-segment output filename
 * stem safe across Linux, macOS, and Windows filesystems.
 */
export function safeOutputStem(fileName, stripRegex, fallback = 'output', maxLength = 120) {
  const base = basename(String(fileName || ''));
  const stripped = stripRegex ? base.replace(stripRegex, '') : base;
  let asciiSafe = '';
  for (let i = 0; i < stripped.length; i += 1) {
    const code = stripped.charCodeAt(i);
    asciiSafe += code < 0x20 || code === 0x7f ? '_' : stripped[i];
  }
  let cleaned = trimEdgeStemChars(
    asciiSafe
      .replace(/[<>:"/\\|?*]+/g, '_')
      .replace(/_+/g, '_'),
  );
  if (cleaned.length > maxLength) {
    cleaned = trimEndDotsAndSpace(cleaned.slice(0, maxLength));
  }
  if (!cleaned) return fallback;
  const firstDot = cleaned.indexOf('.');
  const baseRaw = firstDot === -1 ? cleaned : cleaned.slice(0, firstDot);
  const baseTrimmed = baseRaw.trimEnd();
  if (WINDOWS_RESERVED_NAME.test(baseTrimmed)) {
    const rest = firstDot === -1 ? '' : cleaned.slice(firstDot);
    cleaned = `${baseTrimmed}_out${rest}`;
  }
  if (cleaned.length > maxLength) {
    cleaned = trimEndDotsAndSpace(cleaned.slice(0, maxLength));
  }
  const postDot = cleaned.indexOf('.');
  const postBase = (postDot === -1 ? cleaned : cleaned.slice(0, postDot)).trimEnd();
  if (!cleaned || WINDOWS_RESERVED_NAME.test(postBase)) {
    const safePrefix = trimEndDotsAndSpace(`_${baseTrimmed || fallback}`.slice(0, Math.max(1, maxLength)));
    cleaned = safePrefix || '_';
  }
  return cleaned;
}

/**
 * Opens and validates a regular input file on disk with strict size bounds and `O_NONBLOCK`
 * protection against FIFOs/devices (or lazy `fs.openAsBlob` slicing when `lazy: true`).
 */
export async function readBoundedInputFile(
  filePath,
  {
    label = null,
    maxBytes = null,
    allowEmpty = false,
    lazy = false,
    asFile = false,
    tooLargeError = null,
  } = {},
) {
  if (typeof filePath !== 'string' || !filePath.trim()) {
    throw new Error(`${label ?? 'Input'} path must be a non-empty string.`);
  }
  const resolved = resolve(filePath);
  const name = basename(resolved);
  const limit = maxBytes ?? (lazy ? Infinity : DEFAULT_MAX_EAGER_BYTES);
  const makeTooLarge = (size) => (
    tooLargeError
      ? tooLargeError(size, limit, name)
      : new Error(
        `${label ? `${label} '${filePath}'` : name} (${size.toLocaleString()} bytes) exceeds the ${limit.toLocaleString()}-byte limit.`,
      )
  );

  if (lazy) {
    const info = await stat(resolved);
    if (!info.isFile()) {
      throw new Error(`${label ? `${label} '${filePath}'` : name} is not a regular file.`);
    }
    if (!allowEmpty && info.size === 0) {
      throw new Error(`${label ? `${label} '${filePath}'` : name} is empty.`);
    }
    if (info.size > limit) {
      throw makeTooLarge(info.size);
    }
    const blob = await openAsBlob(resolved);
    return {
      name,
      size: info.size,
      slice: (start, end, type) => blob.slice(start, end, type),
      stream: () => blob.stream(),
      arrayBuffer: () => blob.arrayBuffer(),
      text: () => blob.text(),
    };
  }

  const flags = fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK ?? 0);
  const fh = await open(resolved, flags);
  try {
    const info = await fh.stat();
    if (!info.isFile()) {
      throw new Error(`${label ? `${label} '${filePath}'` : name} is not a regular file.`);
    }
    if (!allowEmpty && info.size === 0) {
      throw new Error(`${label ? `${label} '${filePath}'` : name} is empty.`);
    }
    if (info.size > limit) {
      throw makeTooLarge(info.size);
    }
    const chunks = [];
    let total = 0;
    const chunkSize = Math.min(Math.max(1, info.size + 1), 4 * 1024 * 1024);
    while (true) {
      const buf = Buffer.allocUnsafe(chunkSize);
      const { bytesRead } = await fh.read(buf, 0, chunkSize, null);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > limit) {
        throw makeTooLarge(total);
      }
      chunks.push(bytesRead === buf.length ? buf : buf.subarray(0, bytesRead));
    }
    const combined = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, total);
    if (asFile) {
      const bytes = new Uint8Array(combined.buffer, combined.byteOffset, combined.byteLength);
      return new File([bytes], name);
    }
    return {
      name,
      size: total,
      bytes: new Uint8Array(combined.buffer, combined.byteOffset, combined.byteLength),
      buffer: combined.buffer.slice(combined.byteOffset, combined.byteOffset + combined.byteLength),
    };
  } finally {
    await fh.close();
  }
}

/**
 * Convenience alias reading a bounded input file into a Web `File` object.
 */
export function readInputAsFile(filePath, options = {}) {
  return readBoundedInputFile(filePath, { label: 'Input', asFile: true, ...options });
}

// ---------------------------------------------------------------------------
// Core rollback engine for `commitOutputs` (refuses symlinks/dirs even on overwrite)
// ---------------------------------------------------------------------------

function rollbackCommitStateSync(pubState) {
  if (!pubState || pubState.committed) return true;
  let ok = true;
  const renameRollback = pubState.renameSyncFn ?? renameSync;

  if (pubState.pendingPublish && !pubState.pendingPublish.hadBackup) {
    const { target, partialPath, kind } = pubState.pendingPublish;
    if (!partialPath || !existsSync(partialPath)) {
      try {
        lstatSync(target);
        rmSync(target, { recursive: kind === 'dir', force: true });
      } catch (error) {
        if (error.code !== 'ENOENT') ok = false;
      }
    }
  }
  pubState.pendingPublish = null;

  while (pubState.published.length > 0) {
    const entry = pubState.published[pubState.published.length - 1];
    if (!entry.hadBackup) {
      try {
        rmSync(entry.target, { recursive: entry.kind === 'dir', force: true });
        pubState.published.pop();
      } catch (error) {
        if (error.code === 'ENOENT') pubState.published.pop();
        else {
          ok = false;
          break;
        }
      }
    } else {
      pubState.published.pop();
    }
  }

  if (pubState.pendingBackup) {
    const { target, backup } = pubState.pendingBackup;
    let backupExists = false;
    let targetInfo = null;
    try {
      lstatSync(backup);
      backupExists = true;
    } catch (statError) {
      if (statError.code !== 'ENOENT') ok = false;
    }
    try {
      targetInfo = lstatSync(target);
    } catch (statError) {
      if (statError.code !== 'ENOENT') ok = false;
    }
    if (backupExists) {
      if (targetInfo) {
        ok = false;
      } else {
        try {
          renameRollback(backup, target);
        } catch {
          ok = false;
        }
      }
    } else if (!targetInfo) {
      ok = false;
    }
    pubState.pendingBackup = null;
  }

  const remainingBackups = [];
  while (pubState.backups.length > 0) {
    const entry = pubState.backups.pop();
    try {
      let targetInfo = null;
      try {
        targetInfo = lstatSync(entry.target);
      } catch (statError) {
        if (statError.code !== 'ENOENT') throw statError;
      }
      if (targetInfo && (targetInfo.isSymbolicLink() || targetInfo.isDirectory())) {
        ok = false;
        remainingBackups.push(entry);
        continue;
      }
      renameRollback(entry.backup, entry.target);
    } catch {
      ok = false;
      remainingBackups.push(entry);
    }
  }
  for (let i = remainingBackups.length - 1; i >= 0; i -= 1) {
    pubState.backups.push(remainingBackups[i]);
  }

  for (const item of pubState.staged) {
    if (!item.partialPath) continue;
    try {
      rmSync(item.partialPath, { recursive: true, force: true });
    } catch (error) {
      if (error.code !== 'ENOENT') ok = false;
    }
  }
  return ok;
}

function publishDirectoryAtomicallySync(partialDir, finalDir, pubState, { mkdirFn, renameSyncFn }) {
  const doMkdir = mkdirFn ?? mkdirSync;
  const doRename = renameSyncFn ?? renameSync;
  try {
    doMkdir(finalDir);
  } catch (error) {
    if (error.code === 'EEXIST') {
      throw new Error(
        `Cannot overwrite existing path '${finalDir}' with a directory store. Choose a new output directory or remove '${finalDir}' first.`,
      );
    }
    throw error;
  }
  pubState.published.push({ target: finalDir, hadBackup: false, kind: 'dir' });
  const children = readdirSync(partialDir);
  for (const child of children) {
    doRename(join(partialDir, child), join(finalDir, child));
  }
  try {
    rmdirSync(partialDir);
  } catch {
    // Ignore if already removed.
  }
}

function publishFileNonOverwriteSync(partialPath, finalPath, pubState, { linkFn, unlinkFn }) {
  const doLink = linkFn ?? linkSync;
  const doUnlink = unlinkFn ?? unlinkSync;
  try {
    doLink(partialPath, finalPath);
  } catch (error) {
    if (error.code === 'EEXIST') {
      throw new Error(`Output file '${finalPath}' already exists. Choose a new directory or pass --overwrite.`);
    }
    if (LINK_FALLBACK_CODES.has(error.code)) {
      throw new Error(
        `Atomic non-overwrite output publication requires hard-link support for '${finalPath}' (${error.code}).`,
        { cause: error },
      );
    }
    throw error;
  }
  pubState.published.push({ target: finalPath, hadBackup: false, kind: 'file' });
  try {
    doUnlink(partialPath);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

function assertBackupNotSpecialSync(backupPath, finalPath, pubState) {
  const movedInfo = lstatSync(backupPath);
  if (movedInfo.isSymbolicLink() || movedInfo.isDirectory()) {
    const kindLabel = movedInfo.isSymbolicLink() ? 'symbolic link' : 'existing directory';
    try {
      renameSync(backupPath, finalPath);
    } catch {
      pubState.backups.push({ target: finalPath, backup: backupPath });
      pubState.pendingBackup = null;
      throw new Error(`Cannot overwrite ${kindLabel} '${finalPath}'.`);
    }
    pubState.pendingBackup = null;
    throw new Error(`Cannot overwrite ${kindLabel} '${finalPath}'.`);
  }
}

function assertTargetNotSpecialSync(finalPath) {
  try {
    const info = lstatSync(finalPath);
    if (info.isDirectory()) throw new Error(`Cannot overwrite existing directory '${finalPath}'.`);
    if (info.isSymbolicLink()) throw new Error(`Cannot overwrite symbolic link '${finalPath}'.`);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

const COMMIT_OPTION_KEYS = new Set([
  'overwrite',
  'renameFn',
  'writeFileFn',
  'linkFn',
  'unlinkFn',
  'mkdirFn',
  'trackPartial',
  'untrackPartial',
  'claim',
]);

/**
 * Stages every file (or directory entry `kind: 'dir' | 'staged-dir'`) to a `.partial` path
 * (`O_EXCL`), refuses symlinks and directories even when `overwrite: true`, enforces atomic
 * hard-link non-overwrite publication when `overwrite: false`, and rolls back/restores backups
 * synchronously on failure or signal.
 *
 * Accepts entries shaped `{ name, data }`, `{ name, bytes }`, `{ kind: 'dir', name, entries }`,
 * or `{ kind: 'staged-dir', name, stagedPath }`.
 * Returns an array of full published destination paths (`join(dir, name)`).
 */
/**
 * Checks every destination entry via `lstat` before staging/computation, refusing directories,
 * symlinks, existing directory-store targets, and existing files when `overwrite` is false.
 */
export async function assertTargetsWritable(dir, items, overwrite = false) {
  for (const item of items) {
    validateEntryName(item.name);
    const target = join(dir, item.name);
    try {
      const info = await lstat(target);
      if (item.kind === 'dir' || item.kind === 'staged-dir') {
        throw new Error(
          `Cannot overwrite existing path '${target}' with a directory store. Choose a new output directory or remove '${target}' first.`,
        );
      }
      if (info.isDirectory()) throw new Error(`Cannot write '${item.name}' because '${target}' is a directory.`);
      if (info.isSymbolicLink()) {
        throw new Error(`Cannot overwrite symbolic link '${target}'. Remove the symlink or choose a new output directory.`);
      }
      if (!overwrite) {
        throw new Error(`Output file '${target}' already exists. Choose a new directory or pass --overwrite.`);
      }
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
}

export async function commitOutputs(dir, files, options) {
  const opts = assertPlainOptions(options, COMMIT_OPTION_KEYS, 'commitOutputs options');
  const overwrite = parseBooleanFlag(opts.overwrite, 'overwrite');
  const hasCustomRename = opts.renameFn !== undefined && opts.renameFn !== rename;
  const renameFn = opts.renameFn ?? rename;
  const writeFileFn = opts.writeFileFn ?? writeFile;
  const linkFn = opts.linkFn;
  const unlinkFn = opts.unlinkFn;
  const mkdirFn = opts.mkdirFn;
  const claim = opts.claim;
  const trackPartial = opts.trackPartial ?? claim?.trackPartial;
  const untrackPartial = opts.untrackPartial ?? claim?.untrackPartial;

  const token = randomBytes(6).toString('hex');
  await assertTargetsWritable(dir, files, overwrite);

  const pubState = {
    kind: 'commit',
    staged: [],
    published: [],
    backups: [],
    pendingBackup: null,
    pendingPublish: null,
    committed: false,
    renameSyncFn: renameSync,
  };
  claim?.beginPublish?.(pubState);

  try {
    for (const file of files) {
      if (file.kind === 'staged-dir') {
        pubState.staged.push({ kind: 'dir', name: file.name, partialPath: file.stagedPath, finalPath: join(dir, file.name) });
        continue;
      }
      const partialPath = join(dir, `.${file.name}.${token}.partial`);
      const entry = { kind: file.kind ?? 'file', name: file.name, partialPath, finalPath: join(dir, file.name) };
      pubState.staged.push(entry);
      trackPartial?.(partialPath);
      if (file.kind === 'dir') {
        await mkdir(partialPath, { recursive: false });
        for (const [key, bytes] of file.entries) {
          const dest = join(partialPath, ...key.split('/'));
          await mkdir(dirname(dest), { recursive: true });
          await writeFileFn(dest, bytes, { flag: 'wx' });
        }
      } else {
        await writeFileFn(partialPath, file.data ?? file.bytes, { flag: 'wx' });
      }
    }

    const backedUpSet = new Set();
    if (overwrite) {
      for (const entry of pubState.staged) {
        if (entry.kind === 'dir') continue;
        let info = null;
        try {
          info = lstatSync(entry.finalPath);
        } catch (error) {
          if (error.code !== 'ENOENT') throw error;
        }
        if (info) {
          if (info.isDirectory()) throw new Error(`Cannot overwrite existing directory '${entry.finalPath}'.`);
          if (info.isSymbolicLink()) throw new Error(`Cannot overwrite symbolic link '${entry.finalPath}'.`);
          const backupPath = join(dir, `.${entry.name}.${token}.backup`);
          pubState.pendingBackup = { target: entry.finalPath, backup: backupPath };
          if (hasCustomRename) {
            await renameFn(entry.finalPath, backupPath);
          } else {
            renameSync(entry.finalPath, backupPath);
          }
          assertBackupNotSpecialSync(backupPath, entry.finalPath, pubState);
          pubState.backups.push({ target: entry.finalPath, backup: backupPath });
          backedUpSet.add(entry.finalPath);
          pubState.pendingBackup = null;
        }
      }
    }

    for (const entry of pubState.staged) {
      let hadBackup = backedUpSet.has(entry.finalPath);
      if (entry.kind === 'dir') {
        publishDirectoryAtomicallySync(entry.partialPath, entry.finalPath, pubState, { mkdirFn, renameSyncFn: renameSync });
        untrackPartial?.(entry.partialPath);
      } else if (!overwrite) {
        publishFileNonOverwriteSync(entry.partialPath, entry.finalPath, pubState, { linkFn, unlinkFn });
        untrackPartial?.(entry.partialPath);
      } else if (!hasCustomRename) {
        const doLink = linkFn ?? linkSync;
        const doUnlink = unlinkFn ?? unlinkSync;
        let linked = false;
        try {
          doLink(entry.partialPath, entry.finalPath);
          linked = true;
        } catch (error) {
          if (error.code === 'EEXIST') {
            if (!hadBackup) {
              const backupPath = join(dir, `.${entry.name}.${token}.backup`);
              pubState.pendingBackup = { target: entry.finalPath, backup: backupPath };
              renameSync(entry.finalPath, backupPath);
              assertBackupNotSpecialSync(backupPath, entry.finalPath, pubState);
              pubState.backups.push({ target: entry.finalPath, backup: backupPath });
              backedUpSet.add(entry.finalPath);
              hadBackup = true;
              pubState.pendingBackup = null;
            } else {
              assertTargetNotSpecialSync(entry.finalPath);
            }
          } else if (LINK_FALLBACK_CODES.has(error.code)) {
            assertTargetNotSpecialSync(entry.finalPath);
          } else {
            throw error;
          }
        }
        if (linked) {
          pubState.published.push({ target: entry.finalPath, hadBackup, kind: 'file' });
          try {
            doUnlink(entry.partialPath);
          } catch (error) {
            if (error.code !== 'ENOENT') throw error;
          }
          untrackPartial?.(entry.partialPath);
        } else {
          pubState.pendingPublish = { target: entry.finalPath, partialPath: entry.partialPath, hadBackup, kind: 'file' };
          renameSync(entry.partialPath, entry.finalPath);
          pubState.published.push({ target: entry.finalPath, hadBackup, kind: 'file' });
          pubState.pendingPublish = null;
          untrackPartial?.(entry.partialPath);
        }
      } else {
        assertTargetNotSpecialSync(entry.finalPath);
        pubState.pendingPublish = { target: entry.finalPath, partialPath: entry.partialPath, hadBackup, kind: 'file' };
        await renameFn(entry.partialPath, entry.finalPath);
        pubState.published.push({ target: entry.finalPath, hadBackup, kind: 'file' });
        pubState.pendingPublish = null;
        untrackPartial?.(entry.partialPath);
      }
    }
    pubState.committed = true;
  } catch (error) {
    const ok = rollbackCommitStateSync(pubState);
    if (!ok) claim?.markRollbackFailed?.();
    for (const entry of pubState.staged) {
      untrackPartial?.(entry.partialPath);
    }
    claim?.endPublish?.(pubState);
    throw error;
  }

  for (const backup of pubState.backups) await rm(backup.backup, { force: true }).catch(() => {});
  claim?.endPublish?.(pubState);
  return pubState.staged.map((entry) => entry.finalPath);
}

// ---------------------------------------------------------------------------
// Primary `claimOutputDir` (shared by brainchomp, brainchop, aurora, gliomoda,
// limbstack, openads, tumour-report, microscopy, and dermatology CLIs)
// ---------------------------------------------------------------------------

export async function claimOutputDir(
  outputDir,
  {
    overwrite = false,
    tool = 'neurodesk',
    openFn = open,
    readdirFn = readdir,
    writeLockMetadata = null,
    lockMode = undefined,
    includeHost = false,
    strictOverwriteBool = false,
    lockedMessage = null,
  } = {},
) {
  if (strictOverwriteBool) {
    overwrite = parseBooleanFlag(overwrite, 'overwrite');
  }
  if (typeof outputDir !== 'string' || !outputDir.trim()) {
    throw new Error('Output directory must be a non-empty path.');
  }
  const resolvedDir = resolve(outputDir);
  const existingStat = await lstat(resolvedDir).catch((error) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (existingStat && !existingStat.isDirectory()) {
    throw new Error(`Output path exists and is not a directory: ${outputDir}`);
  }

  const createdDirs = [];
  const lockName = LOCK_FILENAME;
  const lockPath = join(resolvedDir, lockName);

  let lockHandle = null;
  let lockFd = null;
  let lockOwned = false;
  let rollbackFailed = false;
  let acquiringLock = false;
  let deferredSignal = null;
  let committed = false;
  let released = false;
  let signalRegistered = false;
  let activePublish = null;
  const activePartials = new Set();

  const unregisterSignals = () => {
    if (!signalRegistered) return;
    signalRegistered = false;
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
  };

  function rollbackPublishSync(state) {
    if (state?.kind === 'commit') {
      const ok = rollbackCommitStateSync(state);
      if (!ok) rollbackFailed = true;
      return ok;
    }
    let rollbackOk = true;
    const { staged, published, backups, pendingBackup, pendingRename } = state;
    if (pendingRename && !published.includes(pendingRename)) {
      try {
        if (!lstatExistsSync(pendingRename.partial) && lstatExistsSync(pendingRename.dest)) {
          published.push(pendingRename);
        }
      } catch {
        rollbackOk = false;
      }
    }
    state.pendingRename = null;
    if (pendingBackup && !pendingBackup.item.backup) {
      try {
        if (lstatExistsSync(pendingBackup.backupPath)) {
          pendingBackup.item.backup = pendingBackup.backupPath;
          backups.push(pendingBackup.item);
        }
      } catch {
        rollbackOk = false;
      }
    }
    state.pendingBackup = null;

    while (published.length > 0) {
      const item = published[published.length - 1];
      try {
        unlinkSync(item.dest);
      } catch (error) {
        if (error.code !== 'ENOENT') rollbackOk = false;
      }
      if (item.backup) {
        try {
          renameSync(item.backup, item.dest);
          item.backup = null;
        } catch {
          rollbackOk = false;
        }
      }
      published.pop();
    }
    while (backups.length > 0) {
      const item = backups[backups.length - 1];
      if (item.backup) {
        try {
          renameSync(item.backup, item.dest);
          item.backup = null;
        } catch {
          rollbackOk = false;
        }
      }
      backups.pop();
    }
    for (const item of staged) {
      try {
        rmSync(item.partial, { force: true });
      } catch {
        // Best-effort cleanup of staged partials during rollback.
      }
      activePartials.delete(item.partial);
    }
    if (!rollbackOk) rollbackFailed = true;
    return rollbackOk;
  }

  function cleanupAndTerminateSync(signal) {
    unregisterSignals();
    let rollbackOk = !rollbackFailed;

    if (activePublish) {
      if (!activePublish.committed) {
        if (!rollbackPublishSync(activePublish)) rollbackOk = false;
      } else if (activePublish.kind !== 'commit') {
        for (const item of activePublish.backups) {
          if (item.backup) {
            try {
              rmSync(item.backup, { force: true });
              item.backup = null;
            } catch {
              // Best-effort cleanup of post-commit backups.
            }
          }
        }
      }
    }

    for (const partial of activePartials) {
      try {
        rmSync(partial, { recursive: true, force: true });
      } catch {
        // Best-effort cleanup during termination.
      }
    }
    activePartials.clear();

    if (lockFd !== null) {
      const fd = lockFd;
      lockFd = null;
      try {
        closeSync(fd);
      } catch {
        // Ignore close errors during termination.
      }
    }
    if (lockHandle) {
      const h = lockHandle;
      lockHandle = null;
      try {
        if (typeof h.fd === 'number' && h.fd >= 0) closeSync(h.fd);
      } catch {
        // Ignore close errors during termination.
      }
    }

    // Keep the lock on disk if an interrupted publication could not roll back cleanly.
    if (lockOwned && rollbackOk) {
      lockOwned = false;
      try {
        rmSync(lockPath, { force: true });
      } catch {
        // Best-effort cleanup during termination.
      }
    }
    if (!committed && rollbackOk && createdDirs.length > 0) {
      removeCreatedDirsSync(createdDirs);
    }
    released = true;
    if (process.platform === 'win32') {
      process.exit(signal === 'SIGINT' ? 130 : 143);
    }
    process.kill(process.pid, signal);
  }

  function onSignal(signal) {
    if (acquiringLock) {
      deferredSignal = signal;
      return;
    }
    cleanupAndTerminateSync(signal);
  }

  const release = async (releaseOpts = {}) => {
    if (released) return;
    released = true;
    unregisterSignals();
    if (lockFd !== null) {
      const fd = lockFd;
      lockFd = null;
      try {
        closeSync(fd);
      } catch {
        // Ignore close errors during release.
      }
    }
    if (lockHandle) {
      const h = lockHandle;
      lockHandle = null;
      await h.close().catch(() => {});
    }
    if (lockOwned && !rollbackFailed) {
      lockOwned = false;
      await unlink(lockPath).catch(() => {});
    }
    const removeRequested = releaseOpts?.removeCreated ?? releaseOpts?.removeIfEmpty ?? releaseOpts?.removeDirIfEmpty;
    const shouldRemove = removeRequested !== undefined ? Boolean(removeRequested) : !committed;
    if (shouldRemove && !rollbackFailed && createdDirs.length > 0) {
      await removeCreatedDirs(createdDirs);
    }
  };

  // Install signal handlers BEFORE creating directories or acquiring the lock so
  // SIGINT/SIGTERM arriving around open(O_EXCL) can never leave a stale lock behind.
  signalRegistered = true;
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);

  try {
    if (!existingStat) {
      createMissingDirsSync(resolvedDir, createdDirs);
    }

    const payload = JSON.stringify({
      pid: process.pid,
      tool,
      ...(includeHost ? { host: hostname() } : {}),
      startedAt: new Date().toISOString(),
    });

    try {
      if (openFn === open && !writeLockMetadata) {
        // Synchronous open+write+close closes the async window between creating
        // the lock file and setting lockOwned = true.
        lockFd = lockMode !== undefined ? openSync(lockPath, 'wx', lockMode) : openSync(lockPath, 'wx');
        lockOwned = true;
        writeFileSync(lockFd, `${payload}\n`, 'utf8');
        closeSync(lockFd);
        lockFd = null;
      } else {
        acquiringLock = true;
        try {
          lockHandle = lockMode !== undefined
            ? await openFn(lockPath, fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY, lockMode)
            : await openFn(lockPath, 'wx');
          lockOwned = true;
        } finally {
          acquiringLock = false;
        }
        if (deferredSignal) {
          const sig = deferredSignal;
          deferredSignal = null;
          cleanupAndTerminateSync(sig);
        }
        if (writeLockMetadata) {
          await writeLockMetadata(lockHandle, payload);
        } else {
          await lockHandle.writeFile(`${payload}\n`, 'utf8');
        }
        await lockHandle.close();
        lockHandle = null;
      }
    } catch (error) {
      if (deferredSignal) {
        const sig = deferredSignal;
        deferredSignal = null;
        cleanupAndTerminateSync(sig);
      }
      if (error.code === 'EEXIST') {
        throw new Error(
          lockedMessage
            ? lockedMessage(outputDir, lockName, resolvedDir)
            : `Output directory is locked by another process (${lockName}): ${resolvedDir}`,
        );
      }
      throw error;
    }

    if (!overwrite) {
      const entries = await readdirFn(resolvedDir);
      const others = entries.filter((name) => name !== lockName);
      if (others.length > 0) {
        throw new Error(`Output directory is not empty: ${outputDir} (pass --overwrite to allow)`);
      }
    }
  } catch (error) {
    await release({ removeCreated: true });
    throw error;
  }

  const publish = async (entries, { renameFn = rename, writeFileFn = writeFile, linkFn = linkSync } = {}) => {
    if (!lockOwned || released) {
      throw new Error('Cannot publish outputs after the output directory lock was released.');
    }
    const seenNames = new Set();
    for (const entry of entries) {
      validateEntryName(entry.name);
      if (seenNames.has(entry.name)) {
        throw new Error(`Duplicate output filename: ${entry.name}`);
      }
      seenNames.add(entry.name);
    }

    const runId = randomUUID();
    const staged = [];

    // Phase 1: Track every .partial path BEFORE writing so failed/partial writes are cleaned up.
    try {
      for (const entry of entries) {
        const partial = join(resolvedDir, `.${entry.name}.${runId}.partial`);
        const item = {
          name: entry.name,
          partial,
          dest: join(resolvedDir, entry.name),
          backup: null,
        };
        staged.push(item);
        activePartials.add(partial);
        await writeFileFn(partial, entry.data ?? entry.bytes, { flag: 'wx' });
      }
    } catch (error) {
      for (const item of staged) {
        await rm(item.partial, { force: true }).catch(() => {});
        activePartials.delete(item.partial);
      }
      throw error;
    }

    // Phase 2: Inspect every destination via lstat (never following symlinks), refuse directories,
    // back up existing files/symlinks when overwrite=true, and rename all staged files.
    // Roll back every renamed file and restore backups if ANY rename fails or a signal arrives.
    const published = [];
    const backups = [];
    const publishState = {
      staged,
      published,
      backups,
      pendingBackup: null,
      pendingRename: null,
      committed: false,
    };
    activePublish = publishState;
    const useSyncRename = renameFn === rename;
    try {
      for (const item of staged) {
        const destStat = await lstat(item.dest).catch((error) => {
          if (error.code === 'ENOENT') return null;
          throw error;
        });
        if (destStat?.isDirectory()) {
          throw new Error(`Refusing to overwrite directory: ${item.dest}`);
        }
        if (!overwrite && destStat) {
          throw new Error(`Refusing to overwrite existing output: ${item.dest}`);
        }
      }

      for (const item of staged) {
        if (overwrite) {
          const destStat = await lstat(item.dest).catch((error) => {
            if (error.code === 'ENOENT') return null;
            throw error;
          });
          if (destStat?.isDirectory()) {
            throw new Error(`Refusing to overwrite directory: ${item.dest}`);
          }
          if (destStat) {
            const backupPath = join(resolvedDir, `.${basename(item.dest)}.${runId}.backup`);
            if (useSyncRename) {
              renameSync(item.dest, backupPath);
              item.backup = backupPath;
              backups.push(item);
            } else {
              publishState.pendingBackup = { item, backupPath };
              await renameFn(item.dest, backupPath);
              item.backup = backupPath;
              backups.push(item);
              publishState.pendingBackup = null;
            }
          }
        }
        if (useSyncRename) {
          if (!overwrite) {
            try {
              // Atomic hard link refuses any destination created since lstat (no TOCTOU overwrite).
              linkFn(item.partial, item.dest);
              published.push(item);
              try {
                unlinkSync(item.partial);
                activePartials.delete(item.partial);
              } catch (unlinkErr) {
                if (unlinkErr.code !== 'ENOENT') throw unlinkErr;
                activePartials.delete(item.partial);
              }
            } catch (linkErr) {
              if (linkErr.code === 'EEXIST') {
                throw new Error(`Refusing to overwrite existing output: ${item.dest}`);
              }
              if (LINK_FALLBACK_CODES.has(linkErr.code)) {
                // Atomic O_CREAT|O_EXCL copy fallback when hard links are unsupported:
                // still refuses any destination created after lstat without clobbering it.
                try {
                  copyFileSync(item.partial, item.dest, fsConstants.COPYFILE_EXCL);
                } catch (copyErr) {
                  if (copyErr.code === 'EEXIST') {
                    throw new Error(`Refusing to overwrite existing output: ${item.dest}`);
                  }
                  throw copyErr;
                }
                published.push(item);
                try {
                  unlinkSync(item.partial);
                  activePartials.delete(item.partial);
                } catch (unlinkErr) {
                  if (unlinkErr.code !== 'ENOENT') throw unlinkErr;
                  activePartials.delete(item.partial);
                }
              } else {
                throw linkErr;
              }
            }
          } else {
            renameSync(item.partial, item.dest);
            activePartials.delete(item.partial);
            published.push(item);
          }
        } else {
          publishState.pendingRename = item;
          await renameFn(item.partial, item.dest);
          activePartials.delete(item.partial);
          published.push(item);
          publishState.pendingRename = null;
        }
      }
      publishState.committed = true;
      committed = true;
    } catch (error) {
      // Synchronous rollback closes the async window where SIGTERM could arrive
      // after popping a backup and before its restoration completed.
      rollbackPublishSync(publishState);
      activePublish = null;
      throw error;
    }

    for (const item of backups) {
      if (item.backup) {
        await rm(item.backup, { force: true }).catch(() => {});
        item.backup = null;
      }
    }
    activePublish = null;

    return staged.map((item) => item.name);
  };

  return {
    dir: resolvedDir,
    directory: resolvedDir,
    lockPath,
    createdDir: createdDirs.length > 0,
    createdDirs,
    trackPartial: (p) => { activePartials.add(p); },
    untrackPartial: (p) => { activePartials.delete(p); },
    beginPublish: (pubState) => { activePublish = pubState; },
    endPublish: (pubState) => {
      if (pubState?.committed) committed = true;
      if (activePublish === pubState) activePublish = null;
    },
    markRollbackFailed: () => { rollbackFailed = true; },
    publish,
    release,
  };
}

const TOOL_CLAIM_OPTION_KEYS = new Set(['overwrite', 'readdirFn', 'openFn']);

/**
 * Creates a strict per-tool `claimOutputDir(outputDir, options)` bound to `tool`
 * with `0o600` lock permissions, host metadata, and strict plain-options validation.
 */
export function createClaimOutputDir(tool) {
  return (outputDir, options) => {
    const opts = assertPlainOptions(options, TOOL_CLAIM_OPTION_KEYS, 'claimOutputDir options');
    return claimOutputDir(outputDir, {
      tool,
      lockMode: 0o600,
      includeHost: true,
      strictOverwriteBool: true,
      lockedMessage: (dir, lockName) => `Output directory '${dir}' is locked by another running CLI process (or contains ${lockName}).`,
      ...opts,
    });
  };
}

// ---------------------------------------------------------------------------
// Inode-pinned `claimOutputDirectory` + `writeStagedOutputs`
// (shared by genomics CLIs and calcium-imaging/lightsheet-atlas/
// microscope-qc/neuromorph/stitching)
// ---------------------------------------------------------------------------

function rollbackStagedSync(pub, claim = null) {
  if (claim?.isDirectoryStillOwned && !claim.isDirectoryStillOwned()) {
    // Directory was moved or replaced underneath us: do NOT unlink anything by pathname.
    return false;
  }
  let clean = true;
  if (pub.pendingLink) {
    const { finalPath, dev, ino } = pub.pendingLink;
    if (!unlinkOwnedFileSync(finalPath, dev, ino)) clean = false;
  }
  for (const item of [...pub.published].reverse()) {
    if (!unlinkOwnedFileSync(item.finalPath, item.dev, item.ino)) clean = false;
  }
  for (const item of [...pub.staged].reverse()) {
    if (item.owned) {
      if (!unlinkOwnedFileSync(item.partialPath, item.dev, item.ino)) clean = false;
    } else if (item.created || item.pendingCreate) {
      // Creation is in flight or succeeded without stat() pinning (dev, ino):
      // cannot safely unlink by pathname without identity, so retain lock.
      clean = false;
    }
  }
  return clean;
}

/**
 * Exclusively claims `outputDir` with `.neurodesk-cli.lock` (`O_EXCL`), registering
 * SIGINT/SIGTERM handlers BEFORE creating the directory/lock, refusing symlinks and non-empty
 * directories, pinning `(dev, ino)` ownership of both the directory and the lock file across
 * publication/rollback/release, and keeping `.neurodesk-cli.lock` on disk if rollback fails.
 */
export async function claimOutputDirectory(outputDir) {
  if (typeof outputDir !== 'string' || !outputDir.trim()) {
    throw new Error('Output directory must be a non-empty path.');
  }
  const directory = resolve(outputDir);
  const lockPath = join(directory, LOCK_FILENAME);
  let createdDir = false;
  let dirDev = null;
  let dirIno = null;
  let lockOwned = false;
  let lockDev = null;
  let lockIno = null;
  let signalsRegistered = false;
  let activePublish = null;
  let rollbackFailed = false;

  const isDirectoryStillOwnedSync = () => {
    if (dirDev === null || dirIno === null) return false;
    try {
      const currentDir = lstatSync(directory);
      return sameDirIdentity(currentDir, dirDev, dirIno);
    } catch {
      return false;
    }
  };

  const isClaimStillOwnedSync = () => {
    if (!isDirectoryStillOwnedSync() || lockDev === null || lockIno === null) return false;
    try {
      const currentLock = lstatSync(lockPath);
      return sameFileIdentity(currentLock, lockDev, lockIno);
    } catch {
      return false;
    }
  };

  const releaseLockOwnedSync = (removeDir) => {
    if (!lockOwned) return;
    lockOwned = false;
    if (lockDev !== null && lockIno !== null && isClaimStillOwnedSync()) {
      try {
        unlinkSync(lockPath);
      } catch {
        // ignore
      }
      if (removeDir && createdDir && dirDev !== null && dirIno !== null) {
        try {
          const info = lstatSync(directory);
          if (sameDirIdentity(info, dirDev, dirIno)) {
            rmdirSync(directory);
          }
        } catch {
          // leave non-empty or replaced directory intact
        }
      }
    }
  };

  const unregisterSignals = () => {
    if (!signalsRegistered) return;
    signalsRegistered = false;
    process.off('SIGINT', onSigInt);
    process.off('SIGTERM', onSigTerm);
  };

  const handleSignal = (signal) => {
    unregisterSignals();
    let canReleaseLock = !rollbackFailed;
    if (activePublish && !activePublish.committed) {
      canReleaseLock = rollbackStagedSync(activePublish, { isDirectoryStillOwned: isDirectoryStillOwnedSync }) && canReleaseLock;
    }
    if (canReleaseLock) {
      releaseLockOwnedSync(!activePublish || !activePublish.committed);
    }
    if (process.platform === 'win32') {
      process.exit(signal === 'SIGINT' ? 130 : 143);
    }
    process.kill(process.pid, signal);
  };
  const onSigInt = () => handleSignal('SIGINT');
  const onSigTerm = () => handleSignal('SIGTERM');

  process.on('SIGINT', onSigInt);
  process.on('SIGTERM', onSigTerm);
  signalsRegistered = true;

  let fd = null;
  try {
    let dirInfo;
    try {
      dirInfo = lstatSync(directory);
      if (dirInfo.isSymbolicLink()) {
        throw new Error(`Output path '${directory}' must not be a symbolic link.`);
      }
      if (!dirInfo.isDirectory()) {
        throw new Error(`Output path '${directory}' exists and is not a directory.`);
      }
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      mkdirSync(directory, { recursive: true });
      createdDir = true;
      dirInfo = lstatSync(directory);
      if (dirInfo.isSymbolicLink() || !dirInfo.isDirectory()) {
        throw new Error(`Output path '${directory}' is not a regular directory.`);
      }
    }
    dirDev = dirInfo.dev;
    dirIno = dirInfo.ino;

    fd = openSync(lockPath, 'wx');
    const lockStat = fstatSync(fd);
    lockDev = lockStat.dev;
    lockIno = lockStat.ino;
    lockOwned = true;
    writeFileSync(fd, `${process.pid}\n${new Date().toISOString()}\n`);
    closeSync(fd);
    fd = null;

    const entries = readdirSync(directory);
    if (entries.length !== 1 || entries[0] !== LOCK_FILENAME) {
      throw new Error(`Output directory ${directory} is not empty. Choose a new or empty directory.`);
    }
  } catch (error) {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // ignore
      }
    }
    unregisterSignals();
    releaseLockOwnedSync(true);
    if (error.code === 'EEXIST') {
      throw new Error(
        `Output directory ${directory} already holds ${LOCK_FILENAME} (already in use by another run or left by an interrupted run). Choose a new or empty directory.`,
      );
    }
    throw error;
  }

  return {
    directory,
    dir: directory,
    lockPath,
    createdDir,
    isDirectoryStillOwned: isDirectoryStillOwnedSync,
    verifyOwnership() {
      if (!isClaimStillOwnedSync()) {
        throw new Error(`Output directory '${directory}' or its lock file '${LOCK_FILENAME}' was moved or replaced during execution.`);
      }
    },
    attachPublish(state) {
      activePublish = state;
    },
    detachPublish() {
      activePublish = null;
    },
    markRollbackFailed() {
      rollbackFailed = true;
    },
    async release({ removeDirIfEmpty = false, removeIfEmpty = false } = {}) {
      unregisterSignals();
      if (rollbackFailed) return;
      if (lockOwned) {
        lockOwned = false;
        if (isClaimStillOwnedSync()) {
          await unlink(lockPath).catch(() => {});
          if ((removeDirIfEmpty || removeIfEmpty) && createdDir) {
            try {
              const info = await lstat(directory);
              if (sameDirIdentity(info, dirDev, dirIno)) {
                await rmdir(directory);
              }
            } catch {
              // ignore non-empty or replaced directory
            }
          }
        }
      }
    },
  };
}

/**
 * Stages every output file to a `.partial` path (`O_EXCL`), records `(dev, ino)`
 * ownership only after exclusive creation succeeds, verifies directory & lock ownership
 * before publication, then atomically publishes via hard link (`linkSync` + `unlinkSync`,
 * failing with `EEXIST` without overwriting and refusing non-atomic fallback).
 * Rolls back ONLY files created by this run (verified by `lstat` `dev`/`ino`), keeping
 * `.neurodesk-cli.lock` on incomplete rollback.
 */
export async function writeStagedOutputs(
  directory,
  files,
  { claim = null, linkFn = linkSync, writeFileFn = null, openFn = open } = {},
) {
  const runId = randomUUID().slice(0, 8);
  const pub = {
    staged: [],
    published: [],
    pendingLink: null,
    committed: false,
  };
  const seenNames = new Set();
  claim?.attachPublish?.(pub);
  try {
    claim?.verifyOwnership?.();
    for (const file of files) {
      const name = file.name;
      const bytes = file.bytes ?? file.data;
      if (
        typeof name !== 'string'
        || !name
        || name.includes('/')
        || name.includes('\\')
        || name.includes('\0')
        || name === '.'
        || name === '..'
      ) {
        throw new Error(`Invalid output filename '${name}'.`);
      }
      const lower = name.toLowerCase();
      if (seenNames.has(lower)) {
        throw new Error(`Duplicate output filename '${name}'.`);
      }
      seenNames.add(lower);

      claim?.verifyOwnership?.();
      const partialPath = join(directory, `.${name}.${runId}.partial`);
      const finalPath = join(directory, name);
      const item = { name, partialPath, finalPath, dev: null, ino: null, pendingCreate: false, created: false, owned: false };
      pub.staged.push(item);

      if (writeFileFn) {
        item.pendingCreate = true;
        try {
          await writeFileFn(partialPath, bytes, { flag: 'wx' });
        } catch (error) {
          item.pendingCreate = false;
          if (error?.code !== 'EEXIST') {
            const partialInfo = await lstat(partialPath).catch(() => null);
            if (partialInfo?.isFile() && !partialInfo.isSymbolicLink()) {
              item.created = true;
              item.dev = partialInfo.dev;
              item.ino = partialInfo.ino;
              item.owned = true;
            }
          }
          throw error;
        }
        item.pendingCreate = false;
        item.created = true;
        const stagedInfo = await lstat(partialPath);
        if (!stagedInfo.isFile() || stagedInfo.isSymbolicLink()) {
          throw new Error(`Staged output '${name}' is not a regular file.`);
        }
        item.dev = stagedInfo.dev;
        item.ino = stagedInfo.ino;
        item.owned = true;
      } else {
        // Track pendingCreate conservatively BEFORE open("wx") so a signal arriving while the
        // exclusive open is in flight retains the lock instead of leaving an unlocked partial.
        item.pendingCreate = true;
        let handle;
        try {
          handle = await openFn(partialPath, 'wx');
        } catch (error) {
          item.pendingCreate = false;
          throw error;
        }
        item.pendingCreate = false;
        item.created = true;
        let writeFailed = false;
        try {
          const fdInfo = await handle.stat();
          if (!fdInfo.isFile()) {
            throw new Error(`Staged output '${name}' is not a regular file.`);
          }
          item.dev = fdInfo.dev;
          item.ino = fdInfo.ino;
          item.owned = true;
          await handle.writeFile(bytes);
        } catch (error) {
          writeFailed = true;
          throw error;
        } finally {
          if (writeFailed) {
            await handle.close().catch(() => {});
          } else {
            await handle.close();
          }
        }
      }
    }

    claim?.verifyOwnership?.();
    const useSyncLink = linkFn === linkSync;
    for (const item of pub.staged) {
      claim?.verifyOwnership?.();
      const currentStaged = lstatSync(item.partialPath);
      if (!sameFileIdentity(currentStaged, item.dev, item.ino)) {
        throw new Error(`Staged output '${item.name}' was modified or replaced before publication.`);
      }
      pub.pendingLink = { finalPath: item.finalPath, dev: item.dev, ino: item.ino };
      try {
        if (useSyncLink) {
          linkSync(item.partialPath, item.finalPath);
        } else {
          await linkFn(item.partialPath, item.finalPath);
        }
        pub.published.push({ finalPath: item.finalPath, dev: item.dev, ino: item.ino });
        pub.pendingLink = null;
        unlinkOwnedFileSync(item.partialPath, item.dev, item.ino);
      } catch (error) {
        pub.pendingLink = null;
        if (error.code === 'EEXIST') {
          throw new Error(`Refusing to overwrite existing output '${item.name}'.`, { cause: error });
        }
        if (LINK_FALLBACK_CODES.has(error.code)) {
          throw new Error(
            `Atomic non-overwrite output publication requires hard-link support on '${directory}' (${error.code}).`,
            { cause: error },
          );
        }
        throw error;
      }
    }
    pub.committed = true;
    return pub.staged.map((item) => item.name);
  } catch (error) {
    const rollbackClean = rollbackStagedSync(pub, claim);
    if (!rollbackClean) {
      claim?.markRollbackFailed?.();
    }
    throw error;
  } finally {
    claim?.detachPublish?.();
  }
}

// ---------------------------------------------------------------------------
// Compatibility helpers for dermatology CLIs (`reserveOutputDir` / `publishOutputs`)
// ---------------------------------------------------------------------------

/**
 * Reserves `outputDir` using the shared `.neurodesk-cli.lock` exclusive claim.
 */
export function reserveOutputDir(outputDir, { overwrite = false, tool = 'neurodesk' } = {}) {
  return claimOutputDir(outputDir, { overwrite, tool });
}

/**
 * Atomically stages and publishes `{ name, bytes }` files into `dir`, rolling back on failure
 * (and preserving dangling symlinks on non-overwrite failure).
 */
export async function publishOutputs(
  dir,
  files,
  { overwrite = false, writeFileImpl = writeFile, renameImpl = rename } = {},
) {
  const token = randomUUID();
  const staged = [];
  const backups = [];
  const committed = [];

  try {
    for (const file of files) {
      validateEntryName(file.name);
      const target = join(dir, file.name);
      const partial = join(dir, `.${file.name}.${token}.partial`);
      const item = { name: file.name, target, partial, moved: false };
      staged.push(item);
      await writeFileImpl(partial, file.bytes ?? file.data, { flag: 'wx' });
    }

    for (const item of staged) {
      let existingInfo = null;
      try {
        existingInfo = await lstat(item.target);
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
      if (existingInfo) {
        if (existingInfo.isDirectory()) {
          throw new Error(`Output file path ${item.target} is a directory.`);
        }
        if (!overwrite) {
          throw new Error(`Output file ${item.target} already exists. Pass --overwrite to replace it.`);
        }
        const backup = join(dir, `.${item.name}.${token}.backup`);
        await renameImpl(item.target, backup);
        backups.push({ target: item.target, backup });
      }
      await renameImpl(item.partial, item.target);
      item.moved = true;
      committed.push(item.target);
    }

    for (const { backup } of backups) {
      await rm(backup, { force: true }).catch(() => {});
    }
    return committed;
  } catch (error) {
    const backedUpTargets = new Set(backups.map((b) => b.target));
    for (const target of [...committed].reverse()) {
      if (!backedUpTargets.has(target)) {
        await rm(target, { force: true }).catch(() => {});
      }
    }
    for (const { target, backup } of [...backups].reverse()) {
      await renameImpl(backup, target).catch(() => {});
    }
    for (const item of staged) {
      if (!item.moved) {
        await rm(item.partial, { force: true }).catch(() => {});
      }
    }
    throw error;
  }
}
