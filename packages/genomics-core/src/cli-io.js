// Shared hardened Node.js CLI I/O, option validation, output locking, and atomic publication
// for portable Neurodesk Genomics standalone command-line tools.
// NOTE: This subpath (`@neurodesk/genomics-core/cli-io`) is Node-only and must never be
// imported by browser bundles or `src/index.js`.
import { randomUUID } from "node:crypto";
import {
  closeSync,
  fstatSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openAsBlob,
  openSync,
  readdirSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { lstat, open, readFile, rmdir, stat, unlink } from "node:fs/promises";
import { basename, join, resolve } from "node:path";

export const OUTPUT_LOCK_FILE = ".neurodesk-cli.lock";
const LINK_FALLBACK_CODES = new Set(["ENOTSUP", "EOPNOTSUPP", "EPERM", "ENOSYS", "EXDEV"]);
const DEFAULT_MAX_EAGER_BYTES = 128 * 1024 * 1024; // 128 MiB for eager in-memory inputs
const WINDOWS_RESERVED_NAME = /^(?:CON|PRN|AUX|NUL|COM[0-9]|LPT[0-9])$/i;
const LIKELY_INPUT_FILE_RE = /\.(?:bam|bai|bed|gff3?|gtf|vcf|fastq|fq|fasta|fa|fna|gb|gbk|gbff|ab1|tsv|csv|fai|genome|sizes)(?:\.gz)?$/i;

/** Validates that `values` is a plain object containing only keys in `allowedKeys`. */
export function assertPlainOptions(values, allowedKeys) {
  if (values === undefined) return {};
  if (values === null || typeof values !== "object" || Array.isArray(values)) {
    throw new TypeError("Options must be a plain object.");
  }
  const proto = Object.getPrototypeOf(values);
  if (proto !== Object.prototype && proto !== null) {
    throw new TypeError("Options must be a plain object.");
  }
  const allowed = allowedKeys instanceof Set ? allowedKeys : new Set(allowedKeys);
  for (const key of Object.keys(values)) {
    if (!allowed.has(key)) {
      throw new Error(`Unknown option '--${key}'.`);
    }
  }
  return values;
}

/** Rejects CLI string options that were passed empty or whitespace-only. */
export function rejectEmptyStringOptions(values) {
  for (const [key, value] of Object.entries(values)) {
    if (typeof value === "string" && !value.trim()) {
      throw new Error(`Option --${key} requires a non-empty value.`);
    }
  }
}

/** Rejects options not valid for a given subcommand (e.g. `self-check`). */
export function rejectDisallowedOptions(subcommand, values, allowed) {
  const allowedSet = new Set(allowed);
  for (const [key, value] of Object.entries(values)) {
    if (value !== undefined && !allowedSet.has(key)) {
      throw new Error(`Option --${key} is not valid for ${subcommand}.`);
    }
  }
}

/** Parses and validates a boolean CLI option. */
export function parseBooleanOption(values, name, defaultValue = false) {
  const raw = values[name];
  if (raw === undefined) return defaultValue;
  if (typeof raw !== "boolean") {
    throw new Error(`Option --${name} must be a boolean, got ${typeof raw}.`);
  }
  return raw;
}

/** Parses and validates a numeric CLI option (number or numeric string). */
export function parseNumericOption(
  values,
  name,
  { defaultValue, min = -Infinity, max = Infinity, integer = false, minExclusive = false } = {},
) {
  const raw = values[name];
  if (raw === undefined) return defaultValue;
  if (typeof raw !== "number" && typeof raw !== "string") {
    throw new Error(`Option --${name} must be a finite number, got ${typeof raw}.`);
  }
  const trimmed = String(raw).trim();
  if (!trimmed) {
    throw new Error(`Option --${name} requires a non-empty value.`);
  }
  const num = Number(trimmed);
  if (!Number.isFinite(num)) {
    throw new Error(`Option --${name} must be a finite number, got '${raw}'.`);
  }
  if (integer && !Number.isInteger(num)) {
    throw new Error(`Option --${name} must be an integer, got '${raw}'.`);
  }
  if (minExclusive ? num <= min : num < min) {
    throw new Error(`Option --${name} must be ${minExclusive ? ">" : ">="} ${min}, got '${raw}'.`);
  }
  if (num > max) {
    throw new Error(`Option --${name} must be <= ${max}, got '${raw}'.`);
  }
  return num;
}

/** Parses and validates a string CLI option against an allowlist (optional). */
export function parseStringOption(values, name, { defaultValue = "", allowed = null, caseInsensitive = false } = {}) {
  const raw = values[name];
  if (raw === undefined) return defaultValue;
  if (typeof raw !== "string") {
    throw new Error(`Option --${name} must be a string, got ${typeof raw}.`);
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error(`Option --${name} requires a non-empty value.`);
  }
  if (allowed) {
    const match = caseInsensitive
      ? allowed.find((item) => item.toLowerCase() === trimmed.toLowerCase())
      : allowed.find((item) => item === trimmed);
    if (match === undefined) {
      throw new Error(`Option --${name} must be one of ${allowed.join(", ")}, got '${raw}'.`);
    }
    return match;
  }
  return trimmed;
}

/** Validates optional `--cache-dir` passed to `self-check`. */
export function validateCacheDir(cacheDir) {
  if (cacheDir === undefined) return undefined;
  if (typeof cacheDir !== "string" || !cacheDir.trim()) {
    throw new Error("cacheDir must be a non-empty path.");
  }
  return resolve(cacheDir);
}

/** Guards against accidentally omitting OUTPUT_DIR so the last input file is not created as a directory. */
export function assertOutputDirNotInputFile(outputDir) {
  if (typeof outputDir !== "string" || !outputDir.trim()) return;
  const base = basename(outputDir.trim());
  if (LIKELY_INPUT_FILE_RE.test(base)) {
    throw new Error(
      `Output directory '${outputDir}' looks like an input file name. Provide a new or empty output directory as the final argument.`,
    );
  }
}

/** Rejects duplicate input file paths (after resolving) to prevent double-counting reads. */
export function assertDistinctPaths(paths, label = "Input") {
  const seen = new Set();
  for (const p of paths) {
    const resolved = resolve(String(p));
    if (seen.has(resolved)) {
      throw new Error(`Duplicate ${label.toLowerCase()} path '${p}'. Pass each input file once.`);
    }
    seen.add(resolved);
  }
}

/** Emits each warning string to `onLog` prefixed with `Warning: `. */
export function logWarnings(warnings, onLog) {
  if (!Array.isArray(warnings) || typeof onLog !== "function") return;
  for (const warning of warnings) {
    if (warning) onLog(`Warning: ${warning}`);
  }
}

/**
 * Sanitizes an input filename or sequence identifier into a portable single-segment
 * output filename stem safe across Linux, macOS, and Windows filesystems.
 */
export function safeOutputStem(fileName, stripRegex, fallback = "output", maxLength = 120) {
  const base = basename(String(fileName || ""));
  const stripped = stripRegex ? base.replace(stripRegex, "") : base;
  let asciiSafe = "";
  for (let i = 0; i < stripped.length; i += 1) {
    const code = stripped.charCodeAt(i);
    asciiSafe += code < 0x20 || code === 0x7f ? "_" : stripped[i];
  }
  let cleaned = asciiSafe
    .replace(/[<>:"/\\|?*]+/g, "_")
    .replace(/_+/g, "_")
    .replace(/^[.\s_]+|[.\s]+$/g, "");
  if (cleaned.length > maxLength) {
    cleaned = cleaned.slice(0, maxLength).replace(/[.\s]+$/g, "");
  }
  if (!cleaned) return fallback;
  const firstDot = cleaned.indexOf(".");
  const baseRaw = firstDot === -1 ? cleaned : cleaned.slice(0, firstDot);
  const baseTrimmed = baseRaw.replace(/\s+$/g, "");
  if (WINDOWS_RESERVED_NAME.test(baseTrimmed)) {
    const rest = firstDot === -1 ? "" : cleaned.slice(firstDot);
    cleaned = `${baseTrimmed}_out${rest}`;
  }
  if (cleaned.length > maxLength) {
    cleaned = cleaned.slice(0, maxLength).replace(/[.\s]+$/g, "");
  }
  const postDot = cleaned.indexOf(".");
  const postBase = (postDot === -1 ? cleaned : cleaned.slice(0, postDot)).replace(/\s+$/g, "");
  if (!cleaned || WINDOWS_RESERVED_NAME.test(postBase)) {
    const safePrefix = `_${baseTrimmed || fallback}`.slice(0, Math.max(1, maxLength)).replace(/[.\s]+$/g, "");
    cleaned = safePrefix || "_";
  }
  return cleaned;
}

/**
 * Validates and opens a regular input file on disk as a Web File/Blob-compatible object.
 * When `lazy` is true, uses `fs.openAsBlob` with no artificial file-size cap (unless `maxBytes`
 * is explicitly provided) so large streaming/indexed files (BAM+BAI, FASTQ.gz, VCF.gz) are
 * read via slices/streams without buffering the whole file into RAM.
 */
export async function readInputAsFile(
  filePath,
  { label = "Input", maxBytes = null, allowEmpty = false, lazy = false } = {},
) {
  if (typeof filePath !== "string" || !filePath.trim()) {
    throw new Error(`${label} path must be a non-empty string.`);
  }
  const resolved = resolve(filePath);
  const info = await stat(resolved);
  if (!info.isFile()) {
    throw new Error(`${label} '${filePath}' is not a regular file.`);
  }
  if (!allowEmpty && info.size === 0) {
    throw new Error(`${label} '${filePath}' is empty.`);
  }
  const limit = maxBytes ?? (lazy ? Infinity : DEFAULT_MAX_EAGER_BYTES);
  if (info.size > limit) {
    throw new Error(`${label} '${filePath}' (${info.size.toLocaleString()} bytes) exceeds the ${limit.toLocaleString()}-byte limit.`);
  }
  const name = basename(resolved);
  if (lazy) {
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
  const bytes = await readFile(resolved);
  return new File([bytes], name);
}

/** Formula-injection-safe CSV text cell escaping (trims leading whitespace before checking =/+/-/@). */
export function csvTextCell(value) {
  const s = value === null || value === undefined ? "" : String(value);
  const trimmed = s.trimStart();
  const safe = /^[=+\-@\t\r]/.test(trimmed) ? `'${s}` : s;
  return /[",\r\n]/.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe;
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
    return error.code === "ENOENT";
  }
}

function rollbackPublishSync(pub, claim = null) {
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
      // File creation is in flight or succeeded without stat() pinning (dev, ino):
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
  if (typeof outputDir !== "string" || !outputDir.trim()) {
    throw new Error("Output directory must be a non-empty path.");
  }
  const directory = resolve(outputDir);
  const lockPath = join(directory, OUTPUT_LOCK_FILE);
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
    process.off("SIGINT", onSigInt);
    process.off("SIGTERM", onSigTerm);
  };

  const handleSignal = (signal) => {
    unregisterSignals();
    let canReleaseLock = !rollbackFailed;
    if (activePublish && !activePublish.committed) {
      canReleaseLock = rollbackPublishSync(activePublish, { isDirectoryStillOwned: isDirectoryStillOwnedSync }) && canReleaseLock;
    }
    if (canReleaseLock) {
      releaseLockOwnedSync(!activePublish || !activePublish.committed);
    }
    if (process.platform === "win32") {
      process.exit(signal === "SIGINT" ? 130 : 143);
    }
    process.kill(process.pid, signal);
  };
  const onSigInt = () => handleSignal("SIGINT");
  const onSigTerm = () => handleSignal("SIGTERM");

  process.on("SIGINT", onSigInt);
  process.on("SIGTERM", onSigTerm);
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
      if (error.code !== "ENOENT") throw error;
      mkdirSync(directory, { recursive: true });
      createdDir = true;
      dirInfo = lstatSync(directory);
      if (dirInfo.isSymbolicLink() || !dirInfo.isDirectory()) {
        throw new Error(`Output path '${directory}' is not a regular directory.`);
      }
    }
    dirDev = dirInfo.dev;
    dirIno = dirInfo.ino;

    fd = openSync(lockPath, "wx");
    const lockStat = fstatSync(fd);
    lockDev = lockStat.dev;
    lockIno = lockStat.ino;
    lockOwned = true;
    writeFileSync(fd, `${process.pid}\n${new Date().toISOString()}\n`);
    closeSync(fd);
    fd = null;

    const entries = readdirSync(directory);
    if (entries.length !== 1 || entries[0] !== OUTPUT_LOCK_FILE) {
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
    if (error.code === "EEXIST") {
      throw new Error(
        `Output directory ${directory} already holds ${OUTPUT_LOCK_FILE} (in use by another run or left by an interrupted run). Choose a new or empty directory.`,
      );
    }
    throw error;
  }

  return {
    directory,
    createdDir,
    isDirectoryStillOwned: isDirectoryStillOwnedSync,
    verifyOwnership() {
      if (!isClaimStillOwnedSync()) {
        throw new Error(`Output directory '${directory}' or its lock file '${OUTPUT_LOCK_FILE}' was moved or replaced during execution.`);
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
    async release({ removeDirIfEmpty = false } = {}) {
      unregisterSignals();
      if (rollbackFailed) return;
      if (lockOwned) {
        lockOwned = false;
        if (isClaimStillOwnedSync()) {
          await unlink(lockPath).catch(() => {});
          if (removeDirIfEmpty && createdDir) {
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
 * Stages every output file to a `.partial` path first (`O_EXCL`), records `(dev, ino)`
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
    for (const { name, bytes } of files) {
      if (
        typeof name !== "string" ||
        !name ||
        name.includes("/") ||
        name.includes("\\") ||
        name.includes("\0") ||
        name === "." ||
        name === ".."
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
          await writeFileFn(partialPath, bytes, { flag: "wx" });
        } catch (error) {
          item.pendingCreate = false;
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
          handle = await openFn(partialPath, "wx");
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
        if (error.code === "EEXIST") {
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
    const rollbackClean = rollbackPublishSync(pub, claim);
    if (!rollbackClean) {
      claim?.markRollbackFailed?.();
    }
    throw error;
  } finally {
    claim?.detachPublish?.();
  }
}
