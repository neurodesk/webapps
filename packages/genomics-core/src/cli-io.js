// Shared hardened Node.js CLI I/O, option validation, output locking, and atomic publication
// for portable Neurodesk Genomics standalone command-line tools.
// NOTE: This subpath (`@neurodesk/genomics-core/cli-io`) is Node-only and must never be
// imported by browser bundles or `src/index.js`.
import { randomUUID } from "node:crypto";
import {
  closeSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openAsBlob,
  openSync,
  readdirSync,
  renameSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { lstat, readFile, rm, rmdir, stat, unlink, writeFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";

export const OUTPUT_LOCK_FILE = ".neurodesk-cli.lock";
const LINK_FALLBACK_CODES = new Set(["ENOTSUP", "EOPNOTSUPP", "EPERM", "ENOSYS", "EXDEV"]);
const DEFAULT_MAX_INPUT_BYTES = 2 * 1024 * 1024 * 1024; // 2 GiB for streaming/indexed inputs
const DEFAULT_MAX_EAGER_BYTES = 128 * 1024 * 1024; // 128 MiB for in-memory inputs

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

/** Sanitizes an input filename into a single-segment safe output stem. */
export function safeOutputStem(fileName, stripRegex, fallback = "output") {
  const base = basename(String(fileName || ""));
  const stripped = stripRegex ? base.replace(stripRegex, "") : base;
  const cleaned = stripped
    .replace(/[\0/\\]+/g, "_")
    .replace(/^\.+/, "")
    .trim();
  return cleaned || fallback;
}

/**
 * Validates and opens a regular input file on disk as a Web File/Blob-compatible object.
 * When `lazy` is true, uses `fs.openAsBlob` so large streaming/indexed files (FASTQ.gz, VCF.gz,
 * BAM+BAI) are sliced/streamed without buffering the entire file in memory.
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
  const limit = maxBytes ?? (lazy ? DEFAULT_MAX_INPUT_BYTES : DEFAULT_MAX_EAGER_BYTES);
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

function rollbackPublishSync(pub) {
  let clean = true;
  if (pub.pendingRename) {
    const { finalPath, dev, ino } = pub.pendingRename;
    try {
      const info = lstatSync(finalPath);
      if (info.isFile() && !info.isSymbolicLink() && info.dev === dev && info.ino === ino) {
        unlinkSync(finalPath);
      }
    } catch (error) {
      if (error.code !== "ENOENT") clean = false;
    }
  }
  for (const item of [...pub.published].reverse()) {
    try {
      const info = lstatSync(item.finalPath);
      if (info.isFile() && !info.isSymbolicLink() && info.dev === item.dev && info.ino === item.ino) {
        unlinkSync(item.finalPath);
      }
    } catch (error) {
      if (error.code !== "ENOENT") clean = false;
    }
  }
  for (const backup of [...pub.backups].reverse()) {
    try {
      renameSync(backup.backupPath, backup.targetPath);
    } catch (error) {
      if (error.code !== "ENOENT") clean = false;
    }
  }
  for (const item of pub.staged) {
    try {
      const info = lstatSync(item.partialPath);
      if (info.isFile() && !info.isSymbolicLink()) {
        unlinkSync(item.partialPath);
      }
    } catch (error) {
      if (error.code !== "ENOENT") clean = false;
    }
  }
  return clean;
}

/**
 * Exclusively claims `outputDir` with `.neurodesk-cli.lock` (`O_EXCL`), registering
 * SIGINT/SIGTERM handlers BEFORE creating the directory/lock, refusing symlinks and non-empty
 * directories, rolling back mid-publication on signal, and keeping `.neurodesk-cli.lock` on disk
 * if rollback fails.
 */
export async function claimOutputDirectory(outputDir) {
  if (typeof outputDir !== "string" || !outputDir.trim()) {
    throw new Error("Output directory must be a non-empty path.");
  }
  const directory = resolve(outputDir);
  const lockPath = join(directory, OUTPUT_LOCK_FILE);
  let createdDir = false;
  let lockOwned = false;
  let signalsRegistered = false;
  let activePublish = null;
  let rollbackFailed = false;

  const unregisterSignals = () => {
    if (!signalsRegistered) return;
    signalsRegistered = false;
    process.off("SIGINT", onSigInt);
    process.off("SIGTERM", onSigTerm);
  };

  const handleSignal = (signal) => {
    unregisterSignals();
    let canReleaseLock = !rollbackFailed;
    if (activePublish) {
      if (!activePublish.committed) {
        canReleaseLock = rollbackPublishSync(activePublish) && canReleaseLock;
      } else {
        for (const backup of activePublish.backups) {
          try {
            unlinkSync(backup.backupPath);
          } catch {
            // ignore
          }
        }
      }
    }
    if (canReleaseLock && lockOwned) {
      lockOwned = false;
      try {
        unlinkSync(lockPath);
      } catch {
        // ignore
      }
      if (createdDir && (!activePublish || !activePublish.committed)) {
        try {
          rmdirSync(directory);
        } catch {
          // leave non-empty directory intact
        }
      }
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
    try {
      const info = lstatSync(directory);
      if (info.isSymbolicLink()) {
        throw new Error(`Output path '${directory}' must not be a symbolic link.`);
      }
      if (!info.isDirectory()) {
        throw new Error(`Output path '${directory}' exists and is not a directory.`);
      }
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      mkdirSync(directory, { recursive: true });
      createdDir = true;
      const createdInfo = lstatSync(directory);
      if (createdInfo.isSymbolicLink() || !createdInfo.isDirectory()) {
        throw new Error(`Output path '${directory}' is not a regular directory.`);
      }
    }

    fd = openSync(lockPath, "wx");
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
    if (lockOwned) {
      lockOwned = false;
      try {
        unlinkSync(lockPath);
      } catch {
        // ignore
      }
    }
    if (createdDir) {
      try {
        rmdirSync(directory);
      } catch {
        // ignore
      }
    }
    if (error.code === "EEXIST") {
      throw new Error(`Output directory ${directory} is already in use by another run or not empty. Choose a new or empty directory.`);
    }
    throw error;
  }

  return {
    directory,
    createdDir,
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
        await rm(lockPath, { force: true }).catch(() => {});
      }
      if (removeDirIfEmpty && createdDir) {
        await rmdir(directory).catch(() => {});
      }
    },
  };
}

/**
 * Stages every output file to a `.partial` path first (registering BEFORE `writeFile`),
 * then atomically publishes via hard link (`linkSync` + `unlinkSync`, failing with `EEXIST`
 * without overwriting and refusing non-atomic fallback). Rolls back ONLY files created by this
 * run (verified by `lstat` `dev`/`ino`), keeping `.neurodesk-cli.lock` on incomplete rollback.
 */
export async function writeStagedOutputs(
  directory,
  files,
  { claim = null, linkFn = linkSync, writeFileFn = writeFile } = {},
) {
  const runId = randomUUID().slice(0, 8);
  const pub = {
    staged: [],
    published: [],
    backups: [],
    pendingRename: null,
    committed: false,
  };
  const seenNames = new Set();
  claim?.attachPublish?.(pub);
  try {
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

      const partialPath = join(directory, `.${name}.${runId}.partial`);
      const finalPath = join(directory, name);
      const item = { name, partialPath, finalPath, dev: null, ino: null };
      pub.staged.push(item);
      await writeFileFn(partialPath, bytes, { flag: "wx" });
      const stagedInfo = await lstat(partialPath);
      item.dev = stagedInfo.dev;
      item.ino = stagedInfo.ino;
    }
    const useSyncLink = linkFn === linkSync;
    for (const item of pub.staged) {
      pub.pendingRename = { finalPath: item.finalPath, dev: item.dev, ino: item.ino };
      try {
        if (useSyncLink) {
          linkSync(item.partialPath, item.finalPath);
          pub.published.push({ finalPath: item.finalPath, dev: item.dev, ino: item.ino });
          pub.pendingRename = null;
          unlinkSync(item.partialPath);
        } else {
          await linkFn(item.partialPath, item.finalPath);
          pub.published.push({ finalPath: item.finalPath, dev: item.dev, ino: item.ino });
          pub.pendingRename = null;
          await unlink(item.partialPath);
        }
      } catch (error) {
        pub.pendingRename = null;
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
    for (const backup of pub.backups) {
      await unlink(backup.backupPath).catch(() => {});
    }
    return pub.staged.map((item) => item.name);
  } catch (error) {
    const rollbackClean = rollbackPublishSync(pub);
    if (!rollbackClean) {
      claim?.markRollbackFailed?.();
    }
    throw error;
  } finally {
    claim?.detachPublish?.();
  }
}
