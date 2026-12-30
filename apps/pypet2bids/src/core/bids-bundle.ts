/**
 * BIDS PET dataset ZIP bundle generator and bounded input ZIP expander.
 */

import { strToU8, unzipSync, zipSync } from "fflate";
import { PYPET2BIDS_REFERENCE_VERSION, sanitizeBidsEntityValue } from "./pet-metadata.ts";

export interface BidsBundleInput {
  datasetName: string;
  subject: string;
  session?: string;
  petStem: string;
  niftiFilename: string;
  niftiBytes: Uint8Array;
  sidecarJson: Record<string, unknown>;
  /** Actual webapp version from package.json (e.g. "0.1.20261230"). */
  appVersion?: string;
  blood?: {
    recordingType: "manual" | "automatic";
    tsvText: string;
    json: Record<string, unknown>;
  } | null;
}

export interface BidsBundleOutput {
  zipFilename: string;
  zipBytes: Uint8Array;
  paths: string[];
}

export function buildPetBidsZip(input: BidsBundleInput): BidsBundleOutput {
  const sub = sanitizeBidsEntityValue(input.subject || "01") || "01";
  const ses = input.session ? sanitizeBidsEntityValue(input.session) : "";
  const petDir = ses ? `sub-${sub}/ses-${ses}/pet` : `sub-${sub}/pet`;

  const niftiExt = input.niftiFilename.toLowerCase().endsWith(".nii")
    ? ".nii"
    : ".nii.gz";
  const niftiPath = `${petDir}/${input.petStem}${niftiExt}`;
  const jsonPath = `${petDir}/${input.petStem}.json`;

  const datasetDescription = {
    Name: input.datasetName || "PET BIDS dataset",
    BIDSVersion: "1.10.0",
    DatasetType: "raw",
    GeneratedBy: [
      {
        Name: "PyPET2BIDS (Neurodesk Webapp)",
        Version: input.appVersion ?? PYPET2BIDS_REFERENCE_VERSION,
        ReferenceVersion: PYPET2BIDS_REFERENCE_VERSION,
        CodeURL: "https://github.com/openneuropet/PET2BIDS",
      },
    ],
  };

  const readme = [
    `${datasetDescription.Name}`,
    "",
    "Converted locally in the browser with PyPET2BIDS (OpenNeuroPET / Neurodesk).",
    `Subject: sub-${sub}${ses ? ` / Session: ses-${ses}` : ""}`,
    `Primary PET image: ${niftiPath}`,
    "",
  ].join("\n");

  const entries: Record<string, Uint8Array | [Uint8Array, { level: 0 }]> = {
    "dataset_description.json": strToU8(
      `${JSON.stringify(datasetDescription, null, 2)}\n`,
    ),
    README: strToU8(readme),
    [niftiPath]:
      niftiExt === ".nii.gz"
        ? [input.niftiBytes, { level: 0 }]
        : input.niftiBytes,
    [jsonPath]: strToU8(`${JSON.stringify(input.sidecarJson, null, 2)}\n`),
  };

  if (input.blood) {
    const bloodBase = input.petStem.replace(
      /_pet$/,
      `_recording-${input.blood.recordingType}_blood`,
    );
    entries[`${petDir}/${bloodBase}.tsv`] = strToU8(input.blood.tsvText);
    entries[`${petDir}/${bloodBase}.json`] = strToU8(
      `${JSON.stringify(input.blood.json, null, 2)}\n`,
    );
  }

  const zipBytes = zipSync(entries, { level: 6 });
  const zipFilename = ses
    ? `sub-${sub}_ses-${ses}_pet-bids.zip`
    : `sub-${sub}_pet-bids.zip`;

  return {
    zipFilename,
    zipBytes,
    paths: Object.keys(entries).sort(),
  };
}

export interface ExpandedInputEntry {
  name: string;
  relativePath: string;
  bytes: Uint8Array;
}

const SKIP_ZIP_ENTRIES = /(?:^|\/)(?:__MACOSX\/|\.DS_Store$|Thumbs\.db$)/i;

/**
 * Inspect ZIP Central Directory uncompressed sizes BEFORE inflating so oversized
 * archives or ZIP bombs fail fast without allocating memory.
 */
export function assertZipWithinLimit(
  raw: Uint8Array,
  maxExpandedBytes: number,
  currentBytes = 0,
): number {
  const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  // Locate End of Central Directory record (0x06054b50) scanning backwards (at most 65557 bytes)
  const searchStart = Math.max(0, raw.length - 65557);
  let eocdOffset = -1;
  for (let i = raw.length - 22; i >= searchStart; i -= 1) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) return currentBytes;

  const cdEntries = view.getUint16(eocdOffset + 10, true);
  const cdOffset = view.getUint32(eocdOffset + 16, true);
  if (cdEntries === 0xffff || cdOffset === 0xffffffff) {
    // ZIP64 archive — check conservatively
    throw new Error("ZIP64 archives larger than 4 GiB are not supported in the browser.");
  }

  let pos = cdOffset;
  let total = currentBytes;
  for (let n = 0; n < cdEntries; n += 1) {
    if (pos + 46 > raw.length || view.getUint32(pos, true) !== 0x02014b50) break;
    const uncompressedSize = view.getUint32(pos + 24, true);
    const nameLen = view.getUint16(pos + 28, true);
    const extraLen = view.getUint16(pos + 30, true);
    const commentLen = view.getUint16(pos + 32, true);
    if (uncompressedSize === 0xffffffff) {
      throw new Error("ZIP64 entries larger than 4 GiB are not supported in the browser.");
    }
    total += uncompressedSize;
    if (total > maxExpandedBytes) {
      throw new Error("Expanded archive exceeds the 1 GiB browser limit.");
    }
    pos += 46 + nameLen + extraLen + commentLen;
  }
  return total;
}

/**
 * Expand `.zip` archives into flat file entries while passing regular files
 * through untouched, enforcing the uncompressed byte budget before inflation.
 */
export async function expandUploadedFiles(
  files: readonly File[],
  maxExpandedBytes = 1024 * 1024 * 1024,
  signal?: AbortSignal,
): Promise<ExpandedInputEntry[]> {
  const out: ExpandedInputEntry[] = [];
  let totalBytes = 0;

  for (const file of files) {
    signal?.throwIfAborted();
    if (file.size > maxExpandedBytes) {
      throw new Error("Selected input file exceeds the 1 GiB browser limit.");
    }
    const raw = new Uint8Array(await file.arrayBuffer());
    signal?.throwIfAborted();

    const isZip =
      /\.zip$/i.test(file.name) ||
      (raw.length >= 4 &&
        raw[0] === 0x50 &&
        raw[1] === 0x4b &&
        raw[2] === 0x03 &&
        raw[3] === 0x04);

    if (isZip) {
      // Pre-flight Central Directory uncompressed size check before allocating
      assertZipWithinLimit(raw, maxExpandedBytes, totalBytes);
      let runningBudget = totalBytes;
      const unzipped = unzipSync(raw, {
        filter(entry) {
          if (entry.name.endsWith("/") || SKIP_ZIP_ENTRIES.test(entry.name)) return false;
          runningBudget += entry.originalSize;
          if (runningBudget > maxExpandedBytes) {
            throw new Error("Expanded archive exceeds the 1 GiB browser limit.");
          }
          return true;
        },
      });
      for (const [entryPath, entryBytes] of Object.entries(unzipped)) {
        if (entryPath.endsWith("/") || entryBytes.length === 0) continue;
        if (SKIP_ZIP_ENTRIES.test(entryPath)) continue;
        totalBytes += entryBytes.length;
        if (totalBytes > maxExpandedBytes) {
          throw new Error("Expanded archive exceeds the 1 GiB browser limit.");
        }
        const baseName = entryPath.split("/").pop() || entryPath;
        out.push({ name: baseName, relativePath: entryPath, bytes: entryBytes });
      }
    } else {
      totalBytes += raw.length;
      if (totalBytes > maxExpandedBytes) {
        throw new Error("Selected input files exceed the 1 GiB browser limit.");
      }
      const rel = file.webkitRelativePath || file.name;
      out.push({ name: file.name, relativePath: rel, bytes: raw });
    }
  }
  return out;
}
