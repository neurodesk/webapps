// Lightweight pure-JS DICOM header inspection for immediate pre-conversion series summaries.
// Reads only a small prefix per file and never throws on non-DICOM or truncated files.

const HEADER_BYTES = 65536;
const LONG_VRS = new Set(["OB", "OD", "OF", "OL", "OV", "OW", "SQ", "SV", "UC", "UN", "UR", "UT", "UV"]);
const MAX_SEQUENCE_DEPTH = 64;
const ASCII = new TextDecoder("latin1");

function trimDicomText(bytes) {
  return ASCII.decode(bytes).replace(/\0+$/g, "").trim();
}

function readTagKey(view, offset, littleEndian) {
  const group = view.getUint16(offset, littleEndian);
  const element = view.getUint16(offset + 2, littleEndian);
  return ((group << 16) | element) >>> 0;
}

// Advance past an undefined-length item (FFFE,E000 with 0xFFFFFFFF) by walking
// its nested elements until the matching Item Delimitation Item (FFFE,E00D).
function skipUndefinedItem(view, start, encoding, depth) {
  if (depth > MAX_SEQUENCE_DEPTH) return view.byteLength;
  let offset = start;
  while (offset + 8 <= view.byteLength) {
    const group = view.getUint16(offset, encoding.littleEndian);
    const element = view.getUint16(offset + 2, encoding.littleEndian);
    if (group === 0xfffe) {
      if (element === 0xe00d) return offset + 8;
      if (element === 0xe0dd || element === 0xe000) return offset;
      return view.byteLength;
    }
    const tag = readElement(view, offset, encoding, depth);
    if (!tag || tag.next <= offset) return view.byteLength;
    offset = tag.next;
  }
  return view.byteLength;
}

// Advance past an undefined-length sequence or encapsulated value (0xFFFFFFFF)
// by walking its items until the matching Sequence Delimitation Item (FFFE,E0DD).
function skipUndefinedLength(view, start, { explicit, littleEndian, isUn = false }, depth = 0) {
  if (depth > MAX_SEQUENCE_DEPTH) return view.byteLength;
  // Per DICOM PS3.5 Section 6.2.2, undefined-length UN elements carry Implicit VR Little Endian items.
  const itemEncoding = isUn ? { explicit: false, littleEndian: true } : { explicit, littleEndian };
  let offset = start;
  while (offset + 8 <= view.byteLength) {
    const group = view.getUint16(offset, itemEncoding.littleEndian);
    const element = view.getUint16(offset + 2, itemEncoding.littleEndian);
    const length = view.getUint32(offset + 4, itemEncoding.littleEndian);
    if (group === 0xfffe && element === 0xe0dd) {
      return offset + 8;
    }
    if (group === 0xfffe && element === 0xe000) {
      offset += 8;
      if (length === 0xffffffff) {
        offset = skipUndefinedItem(view, offset, itemEncoding, depth + 1);
      } else {
        if (offset + length > view.byteLength) return view.byteLength;
        offset += length;
      }
      continue;
    }
    return view.byteLength;
  }
  return view.byteLength;
}

function readElement(view, offset, { explicit, littleEndian }, depth = 0) {
  if (offset + 8 > view.byteLength) return null;
  const group = view.getUint16(offset, littleEndian);
  const element = view.getUint16(offset + 2, littleEndian);
  if (group === 0xfffe) {
    const length = view.getUint32(offset + 4, littleEndian);
    const valueStart = offset + 8;
    const next = length === 0xffffffff ? valueStart : Math.min(valueStart + length, view.byteLength);
    return { group, element, vr: "", valueStart, length: 0, next };
  }
  let vr = "";
  let length = 0;
  let valueStart = offset + 8;
  if (explicit) {
    vr = String.fromCharCode(view.getUint8(offset + 4), view.getUint8(offset + 5));
    if (LONG_VRS.has(vr)) {
      if (offset + 12 > view.byteLength) return null;
      length = view.getUint32(offset + 8, littleEndian);
      valueStart = offset + 12;
    } else {
      length = view.getUint16(offset + 6, littleEndian);
    }
  } else {
    length = view.getUint32(offset + 4, littleEndian);
  }
  const next = length === 0xffffffff
    ? skipUndefinedLength(view, valueStart, { explicit, littleEndian, isUn: explicit && vr === "UN" }, depth + 1)
    : Math.min(valueStart + length, view.byteLength);
  return { group, element, vr, valueStart, length, next };
}

/**
 * Extract key series-level tags from a Part 10 DICOM buffer prefix.
 * Returns null if the buffer does not carry the standard DICM preamble.
 */
export function parseDicomSummaryHeader(bufferLike) {
  const bytes = bufferLike instanceof Uint8Array
    ? bufferLike
    : ArrayBuffer.isView(bufferLike)
      ? new Uint8Array(bufferLike.buffer, bufferLike.byteOffset, bufferLike.byteLength)
      : new Uint8Array(bufferLike);
  if (bytes.byteLength < 132) return null;
  if (bytes[128] !== 0x44 || bytes[129] !== 0x49 || bytes[130] !== 0x43 || bytes[131] !== 0x4d) {
    return null;
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 132;
  let transferSyntax = "";
  let metaEnd = 132;

  // Group 0002 (File Meta Information) is always Explicit VR Little Endian.
  while (offset + 8 <= view.byteLength) {
    const group = view.getUint16(offset, true);
    if (group !== 0x0002) break;
    const tag = readElement(view, offset, { explicit: true, littleEndian: true });
    if (!tag || tag.next <= offset) break;
    if (tag.element === 0x0000 && tag.length === 4 && tag.valueStart + 4 <= view.byteLength) {
      metaEnd = tag.next + view.getUint32(tag.valueStart, true);
    } else if (tag.element === 0x0010 && tag.length > 0 && tag.valueStart + tag.length <= view.byteLength) {
      transferSyntax = trimDicomText(bytes.subarray(tag.valueStart, tag.valueStart + tag.length));
    }
    offset = tag.next;
  }
  if (metaEnd > offset && metaEnd <= view.byteLength) {
    const peekGroup = view.getUint16(offset, true);
    if (peekGroup === 0x0002) offset = metaEnd;
  }

  const littleEndian = transferSyntax !== "1.2.840.10008.1.2.2";
  const explicit = transferSyntax !== "1.2.840.10008.1.2";

  const info = {
    dicom: true,
    modality: "",
    seriesDescription: "",
    protocolName: "",
    seriesUid: "",
    seriesNumber: null,
    rows: null,
    cols: null,
  };

  while (offset + 8 <= view.byteLength) {
    const key = readTagKey(view, offset, littleEndian);
    const group = key >>> 16;
    if (group > 0x0028) break;
    const tag = readElement(view, offset, { explicit, littleEndian });
    if (!tag || tag.next <= offset) break;
    if (tag.length !== 0xffffffff && tag.valueStart + tag.length <= view.byteLength) {
      const valueBytes = bytes.subarray(tag.valueStart, tag.valueStart + tag.length);
      if (key === 0x00080060) info.modality = trimDicomText(valueBytes);
      else if (key === 0x0008103e) info.seriesDescription = trimDicomText(valueBytes);
      else if (key === 0x00181030) info.protocolName = trimDicomText(valueBytes);
      else if (key === 0x0020000e) info.seriesUid = trimDicomText(valueBytes);
      else if (key === 0x00200011) {
        const parsed = Number.parseInt(trimDicomText(valueBytes), 10);
        if (Number.isFinite(parsed)) info.seriesNumber = parsed;
      } else if (key === 0x00280010 && tag.length >= 2) {
        info.rows = view.getUint16(tag.valueStart, littleEndian);
      } else if (key === 0x00280011 && tag.length >= 2) {
        info.cols = view.getUint16(tag.valueStart, littleEndian);
      }
    }
    offset = tag.next;
  }

  return info;
}

function parentFolder(file) {
  const rel = file?.webkitRelativePath || file?.name || "";
  const parts = rel.split("/").filter(Boolean);
  return parts.length > 1 ? parts[parts.length - 2] : "";
}

/**
 * Inspect selected files and group them into discovered DICOM series.
 * Handles non-DICOM or placeholder files gracefully without throwing.
 */
export async function summarizeDicomFiles(files) {
  const groups = new Map();
  let dicomFiles = 0;
  let unparsedFiles = 0;

  for (const file of files) {
    let header = null;
    try {
      const prefix = await file.slice(0, HEADER_BYTES).arrayBuffer();
      header = parseDicomSummaryHeader(prefix);
    } catch {
      header = null;
    }

    const folder = parentFolder(file);
    if (header) {
      dicomFiles += 1;
      const description = header.seriesDescription || header.protocolName || folder || "Unnamed series";
      const key = header.seriesUid
        ? `uid:${header.seriesUid}`
        : `hdr:${header.seriesNumber ?? ""}:${description}:${header.modality}`;
      const existing = groups.get(key);
      if (existing) {
        existing.count += 1;
        if (!existing.rows && header.rows) existing.rows = header.rows;
        if (!existing.cols && header.cols) existing.cols = header.cols;
        if (!existing.modality && header.modality) existing.modality = header.modality;
        if (existing.seriesNumber === null && header.seriesNumber !== null) existing.seriesNumber = header.seriesNumber;
      } else {
        groups.set(key, {
          key,
          dicom: true,
          seriesNumber: header.seriesNumber,
          description,
          modality: header.modality || "—",
          rows: header.rows,
          cols: header.cols,
          count: 1,
          sampleName: file.name,
        });
      }
    } else {
      unparsedFiles += 1;
      const label = folder || "Selected files";
      const key = `other:${label}`;
      const existing = groups.get(key);
      if (existing) {
        existing.count += 1;
      } else {
        groups.set(key, {
          key,
          dicom: false,
          seriesNumber: null,
          description: label,
          modality: "—",
          rows: null,
          cols: null,
          count: 1,
          sampleName: file.name,
        });
      }
    }
  }

  const series = [...groups.values()].sort((a, b) => {
    if (a.dicom !== b.dicom) return a.dicom ? -1 : 1;
    const numA = a.seriesNumber ?? Number.MAX_SAFE_INTEGER;
    const numB = b.seriesNumber ?? Number.MAX_SAFE_INTEGER;
    if (numA !== numB) return numA - numB;
    return a.description.localeCompare(b.description);
  });

  return {
    totalFiles: files.length,
    dicomFiles,
    unparsedFiles,
    series,
  };
}
