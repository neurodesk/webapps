// Unified tractogram format detection, parsing, serialization, and SHA-256 hashing.
import { gunzipSync } from "fflate";
import { parseTck, writeTck } from "./tck.js";
import { parseTrk, writeTrk } from "./trk.js";
import { parseTrx, writeTrx } from "./trx.js";

export function isGzipBytes(bytes) {
  return bytes.byteLength >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b;
}

export function detectFileKind(filename) {
  const lower = String(filename || "").toLowerCase();
  if (/\.(tck)(\.gz)?$/.test(lower)) return { kind: "tractogram", format: "tck" };
  if (/\.(trk)(\.gz)?$/.test(lower)) return { kind: "tractogram", format: "trk" };
  if (/\.trx$/.test(lower)) return { kind: "tractogram", format: "trx" };
  if (/\.json$/.test(lower)) return { kind: "history", format: "json" };
  if (/\.(nii|nii\.gz|mgz|mgh)$/.test(lower)) return { kind: "volume", format: "nifti" };
  return { kind: "volume", format: "dicom-or-other" };
}

export async function sha256Hex(bufferLike) {
  const bytes =
    bufferLike instanceof Uint8Array
      ? bufferLike
      : bufferLike instanceof ArrayBuffer
        ? new Uint8Array(bufferLike)
        : new Uint8Array(bufferLike.buffer, bufferLike.byteOffset, bufferLike.byteLength);
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) {
    throw new Error("WebCrypto SubtleCrypto is required to compute SHA-256 provenance digests.");
  }
  const digest = await subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

export function parseTractogramBytes(bufferLike, filename = "") {
  let bytes =
    bufferLike instanceof Uint8Array
      ? bufferLike
      : bufferLike instanceof ArrayBuffer
        ? new Uint8Array(bufferLike)
        : new Uint8Array(bufferLike.buffer, bufferLike.byteOffset, bufferLike.byteLength);

  if (!bytes.byteLength) {
    throw new Error(`Tractogram file '${filename || "input"}' is empty.`);
  }

  let { format } = detectFileKind(filename);
  // Allow gzipped .tck.gz / .trk.gz transparently.
  if (isGzipBytes(bytes) && format !== "trx") {
    bytes = gunzipSync(bytes);
  }

  // Fallback to magic-byte inspection if extension was missing or generic.
  if (format !== "tck" && format !== "trk" && format !== "trx") {
    const head = new TextDecoder("latin1").decode(bytes.subarray(0, 16));
    if (head.startsWith("mrtrix tracks")) format = "tck";
    else if (head.startsWith("TRACK")) format = "trk";
    else if (bytes[0] === 0x50 && bytes[1] === 0x4b) format = "trx";
    else throw new Error(`Unsupported tractogram format for '${filename}'. Use .tck, .trk, or .trx.`);
  }

  if (format === "tck") return parseTck(bytes);
  if (format === "trk") return parseTrk(bytes);
  if (format === "trx") return parseTrx(bytes);
  throw new Error(`Unsupported tractogram format: ${format}`);
}

export function serializeTractogram(format, payload) {
  const fmt = String(format).toLowerCase();
  if (fmt === "tck") return writeTck(payload);
  if (fmt === "trk") return writeTrk(payload);
  if (fmt === "trx") return writeTrx(payload);
  throw new Error(`Unsupported export format: ${format}`);
}
