// Expanding `.zip` archives (such as multi-file Bruker ParaVision scan
// directories) into flat `{ name, bytes, head, ... }` entries. Kept separate
// from `inputs.js` so scripts executed before `pnpm install` stay free of
// third-party imports.
import { unzipSync } from "fflate";
import { textHead } from "./inputs.js";

const MAX_ZIP_FILES = 2048;
const MAX_ZIP_BYTES = 256 * 1024 * 1024;

function isZipBytes(bytes) {
  return bytes.length >= 4
    && bytes[0] === 0x50
    && bytes[1] === 0x4b
    && ((bytes[2] === 0x03 && bytes[3] === 0x04) || (bytes[2] === 0x05 && bytes[3] === 0x06));
}

function normalizeZipPath(rawPath, archiveName) {
  const normalized = String(rawPath).replace(/\\/g, "/");
  if (!normalized || normalized.endsWith("/")) return null;
  if (normalized.startsWith("/") || /^[a-zA-Z]:/.test(normalized)) {
    throw new Error(`Archive ${archiveName} contains an absolute path: ${rawPath}`);
  }
  const parts = normalized.split("/");
  if (parts.some((p) => p === "" || p === "." || p === "..")) {
    throw new Error(`Archive ${archiveName} contains an unsafe path: ${rawPath}`);
  }
  if (parts[0] === "__MACOSX" || parts[parts.length - 1] === ".DS_Store") return null;
  return parts.join("/");
}

/**
 * Expand `.zip` archives in a list of `{ name, bytes, head?, ... }` entries
 * (used for multi-file Bruker ParaVision scan directories and zipped datasets).
 * Non-zip entries pass through unchanged. Rejects path traversal and caps
 * extracted count and size.
 */
export function expandArchives(entries, { maxFiles = MAX_ZIP_FILES, maxBytes = MAX_ZIP_BYTES } = {}) {
  const out = [];
  let batchFiles = 0;
  let batchBytes = 0;
  const usedStems = new Map();
  for (const entry of entries) {
    if (!/\.zip$/i.test(entry.name) || !isZipBytes(entry.bytes)) {
      out.push(entry);
      continue;
    }
    let files;
    let declaredFiles = batchFiles;
    let declaredBytes = batchBytes;
    try {
      files = unzipSync(entry.bytes, {
        filter: (file) => {
          const clean = normalizeZipPath(file.name, entry.name);
          if (!clean) return false;
          declaredFiles += 1;
          if (declaredFiles > maxFiles) {
            throw new Error(`Archive ${entry.name} exceeds the ${maxFiles}-file limit.`);
          }
          declaredBytes += file.originalSize || 0;
          if (declaredBytes > maxBytes) {
            throw new Error(`Archive ${entry.name} exceeds the ${Math.round(maxBytes / (1024 * 1024))} MB size limit.`);
          }
          return true;
        },
      });
    } catch (error) {
      if (error instanceof Error && error.message.startsWith(`Archive ${entry.name} `)) throw error;
      throw new Error(`Could not unpack ${entry.name}: ${error?.message ?? error}`);
    }
    const seen = new Set();
    const slash = entry.name.lastIndexOf("/");
    const dirPrefix = slash >= 0 ? entry.name.slice(0, slash + 1) : "";
    const baseName = slash >= 0 ? entry.name.slice(slash + 1) : entry.name;
    const rawStem = baseName.replace(/\.zip$/i, "") || "archive";
    const stemKey = `${dirPrefix}${rawStem}`;
    const count = (usedStems.get(stemKey) ?? 0) + 1;
    usedStems.set(stemKey, count);
    const nsStem = count === 1 ? rawStem : `${rawStem}_${count}`;
    const prefix = `${dirPrefix}${nsStem}/`;
    for (const [rawPath, bytes] of Object.entries(files)) {
      const clean = normalizeZipPath(rawPath, entry.name);
      if (!clean) continue;
      batchFiles += 1;
      if (batchFiles > maxFiles) {
        throw new Error(`Archive ${entry.name} exceeds the ${maxFiles}-file limit.`);
      }
      batchBytes += bytes.byteLength;
      if (batchBytes > maxBytes) {
        throw new Error(`Archive ${entry.name} exceeds the ${Math.round(maxBytes / (1024 * 1024))} MB size limit.`);
      }
      const name = `${prefix}${clean}`;
      if (seen.has(name)) throw new Error(`Archive ${entry.name} contains duplicate entry ${clean}.`);
      seen.add(name);
      out.push({ ...entry, name, bytes, head: textHead(bytes), archiveEntry: clean, archiveName: entry.name });
    }
  }
  return out;
}
