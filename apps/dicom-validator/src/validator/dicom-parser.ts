import { findRawDeflateEnd, unwrapZlibRawSlice } from './deflate-bounds.ts';
import { isPrivateTag, lookupDictEntry, resolvePrimaryVr } from './spec-loader.ts';
import type {
  DicomDataset,
  DicomDictionary,
  DicomValue,
  ParsedDicomFile,
  PixelDataInfo,
} from './types.ts';

const TS_IMPLICIT_LE = '1.2.840.10008.1.2';
const TS_EXPLICIT_LE = '1.2.840.10008.1.2.1';
const TS_DEFLATED_LE = '1.2.840.10008.1.2.1.99';
const TS_EXPLICIT_BE = '1.2.840.10008.1.2.2';

const TAG_TRANSFER_SYNTAX = 0x00020010;
const TAG_SPECIFIC_CHAR_SET = 0x00080005;
const TAG_FLOAT_PIXEL_DATA = 0x7fe00008;
const TAG_DOUBLE_FLOAT_PIXEL_DATA = 0x7fe00009;
const TAG_PIXEL_DATA = 0x7fe00010;
const TAG_ITEM = 0xfffee000;
const TAG_ITEM_DELIM = 0xfffee00d;
const TAG_SEQ_DELIM = 0xfffee0dd;

const KNOWN_VRS = new Set([
  'AE', 'AS', 'AT', 'CS', 'DA', 'DS', 'DT', 'FL', 'FD', 'IS', 'LO', 'LT',
  'OB', 'OD', 'OF', 'OL', 'OV', 'OW', 'PN', 'SH', 'SL', 'SQ', 'SS', 'ST',
  'SV', 'TM', 'UC', 'UI', 'UL', 'UN', 'UR', 'US', 'UT', 'UV',
]);

const LONG_VRS = new Set([
  'OB', 'OD', 'OF', 'OL', 'OV', 'OW', 'SQ', 'SV', 'UC', 'UN', 'UR', 'UT', 'UV',
]);

const STRING_VRS = new Set([
  'AE', 'AS', 'CS', 'DA', 'DS', 'DT', 'IS', 'LO', 'LT', 'PN', 'SH', 'ST',
  'TM', 'UC', 'UI', 'UR', 'UT',
]);

const SINGLE_STRING_VRS = new Set(['LT', 'ST', 'UT', 'UR']);
const STRIP_BOTH_VRS = new Set(['AE', 'AS', 'CS', 'DA', 'DS', 'DT', 'IS', 'TM', 'UI']);
const NUMERIC_VRS = new Set(['US', 'SS', 'UL', 'SL', 'FL', 'FD', 'AT', 'SV', 'UV']);
const BINARY_VRS = new Set(['OB', 'OD', 'OF', 'OL', 'OV', 'OW', 'UN']);

const PIXEL_TAGS = new Set([TAG_FLOAT_PIXEL_DATA, TAG_DOUBLE_FLOAT_PIXEL_DATA, TAG_PIXEL_DATA]);

export class InvalidDicomError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidDicomError';
  }
}

interface ParseContext {
  bytes: Uint8Array;
  view: DataView;
  dictionary: DicomDictionary;
  isLittleEndian: boolean;
  isImplicitVr: boolean;
  encoding: string;
  activeCharsets: string[];
  specificCharacterSet: string[];
  pixelData: PixelDataInfo | null;
  transferSyntaxUid: string;
  truncated: boolean;
}

type G0Charset = 'ascii' | 'jis-roman' | 'jis-x0208' | 'jis-x0212';

function normalizeCharsetTerm(raw: string): string {
  return raw.trim().toUpperCase().replace(/\s+/g, ' ');
}

function mapSingleCharsetEncoding(term: string): string | null {
  if (!term || term === 'ISO_IR 6' || term === 'ISO IR 6' || term === 'ISO 2022 IR 6') return null;
  if (term === 'ISO_IR 192' || term === 'ISO IR 192' || term === 'UTF-8') return 'utf-8';
  if (term === 'ISO_IR 100' || term === 'ISO IR 100' || term === 'ISO 2022 IR 100') return 'iso-8859-1';
  if (term === 'ISO_IR 101' || term === 'ISO IR 101' || term === 'ISO 2022 IR 101') return 'iso-8859-2';
  if (term === 'ISO_IR 109' || term === 'ISO IR 109' || term === 'ISO 2022 IR 109') return 'iso-8859-3';
  if (term === 'ISO_IR 110' || term === 'ISO IR 110' || term === 'ISO 2022 IR 110') return 'iso-8859-4';
  if (term === 'ISO_IR 144' || term === 'ISO IR 144' || term === 'ISO 2022 IR 144') return 'iso-8859-5';
  if (term === 'ISO_IR 127' || term === 'ISO IR 127' || term === 'ISO 2022 IR 127') return 'iso-8859-6';
  if (term === 'ISO_IR 126' || term === 'ISO IR 126' || term === 'ISO 2022 IR 126') return 'iso-8859-7';
  if (term === 'ISO_IR 138' || term === 'ISO IR 138' || term === 'ISO 2022 IR 138') return 'iso-8859-8';
  if (term === 'ISO_IR 148' || term === 'ISO IR 148' || term === 'ISO 2022 IR 148') return 'iso-8859-9';
  if (term === 'ISO_IR 166' || term === 'ISO IR 166' || term === 'ISO 2022 IR 166') return 'windows-874';
  if (term === 'ISO_IR 13' || term === 'ISO IR 13' || term === 'ISO 2022 IR 13') return 'shift-jis';
  if (term === 'ISO 2022 IR 87' || term === 'ISO 2022 IR 159') return 'iso-2022-jp';
  if (term === 'ISO 2022 IR 149') return 'euc-kr';
  if (term === 'ISO 2022 IR 58' || term === 'GB18030' || term === 'GBK') return 'gb18030';
  return null;
}

function mapCharsetToEncoding(terms: string[]): string {
  for (const raw of terms) {
    const mapped = mapSingleCharsetEncoding(normalizeCharsetTerm(raw));
    if (mapped) return mapped;
  }
  return 'iso-8859-1';
}

function initialIso2022State(terms: string[]): { g0: G0Charset; g1: string } {
  const first = terms.length > 0 ? normalizeCharsetTerm(terms[0]) : '';
  if (first === 'ISO 2022 IR 13' || first === 'ISO_IR 13' || first === 'ISO IR 13') {
    return { g0: 'jis-roman', g1: 'shift-jis' };
  }
  const g1 = mapSingleCharsetEncoding(first) ?? 'iso-8859-1';
  return { g0: 'ascii', g1: g1 === 'iso-2022-jp' ? 'iso-8859-1' : g1 };
}

const ISO2022_G1_MAP: Record<number, string> = {
  0x41: 'iso-8859-1', // ESC - A (IR 100)
  0x42: 'iso-8859-2', // ESC - B (IR 101)
  0x43: 'iso-8859-3', // ESC - C (IR 109)
  0x44: 'iso-8859-4', // ESC - D (IR 110)
  0x4c: 'iso-8859-5', // ESC - L (IR 144)
  0x47: 'iso-8859-6', // ESC - G (IR 127)
  0x46: 'iso-8859-7', // ESC - F (IR 126)
  0x48: 'iso-8859-8', // ESC - H (IR 138)
  0x4d: 'iso-8859-9', // ESC - M (IR 148)
  0x54: 'windows-874', // ESC - T (IR 166)
};

function decodeIso2022Bytes(slice: Uint8Array, vr: string, terms: string[]): string {
  const init = initialIso2022State(terms);
  let g0: G0Charset = init.g0;
  let g1 = init.g1;
  let out = '';
  let i = 0;
  const len = slice.length;
  const allowBackslashReset = !SINGLE_STRING_VRS.has(vr);
  const isPn = vr === 'PN';

  while (i < len) {
    const b = slice[i];

    // ISO 2022 escape sequence (DICOM PS3.5 Table C.12-4)
    if (b === 0x1b && i + 2 < len) {
      const b1 = slice[i + 1];
      const b2 = slice[i + 2];
      if (b1 === 0x28 && b2 === 0x42) {
        g0 = 'ascii';
        i += 3;
        continue;
      }
      if (b1 === 0x28 && b2 === 0x4a) {
        g0 = 'jis-roman';
        i += 3;
        continue;
      }
      if (b1 === 0x29 && b2 === 0x49) {
        g1 = 'shift-jis';
        i += 3;
        continue;
      }
      if (b1 === 0x24 && (b2 === 0x42 || b2 === 0x40)) {
        g0 = 'jis-x0208';
        i += 3;
        continue;
      }
      if (b1 === 0x2d && ISO2022_G1_MAP[b2]) {
        g1 = ISO2022_G1_MAP[b2];
        i += 3;
        continue;
      }
      if (b1 === 0x24 && i + 3 < len) {
        const b3 = slice[i + 3];
        if (b2 === 0x28 && b3 === 0x44) {
          g0 = 'jis-x0212';
          i += 4;
          continue;
        }
        if (b2 === 0x28 && b3 === 0x42) {
          g0 = 'jis-x0208';
          i += 4;
          continue;
        }
        if (b2 === 0x29 && b3 === 0x43) {
          g1 = 'euc-kr';
          i += 4;
          continue;
        }
        if (b2 === 0x29 && b3 === 0x41) {
          g1 = 'gb18030';
          i += 4;
          continue;
        }
      }
    }

    // 2-byte G0 designations (JIS X 0208 / JIS X 0212): 0x21..0x7E pairs
    if (
      (g0 === 'jis-x0208' || g0 === 'jis-x0212') &&
      b >= 0x21 &&
      b <= 0x7e &&
      i + 1 < len &&
      slice[i + 1] >= 0x21 &&
      slice[i + 1] <= 0x7e
    ) {
      const start = i;
      while (i + 1 < len && slice[i] >= 0x21 && slice[i] <= 0x7e && slice[i + 1] >= 0x21 && slice[i + 1] <= 0x7e) {
        i += 2;
      }
      const pairBytes = slice.subarray(start, i);
      if (g0 === 'jis-x0208') {
        const wrapped = new Uint8Array(pairBytes.length + 6);
        wrapped[0] = 0x1b;
        wrapped[1] = 0x24;
        wrapped[2] = 0x42;
        wrapped.set(pairBytes, 3);
        wrapped[pairBytes.length + 3] = 0x1b;
        wrapped[pairBytes.length + 4] = 0x28;
        wrapped[pairBytes.length + 5] = 0x42;
        out += decodeTextBytes(wrapped, 'iso-2022-jp');
      } else {
        // JIS X 0212 (ISO 2022 IR 159) is not decoded by browser iso-2022-jp TextDecoder;
        // each valid 2-byte pair represents a single Supplementary Kanji code point.
        out += '\ufffd'.repeat(pairBytes.length / 2);
      }
      continue;
    }

    // High-bit bytes (>= 0x80) decode under active G1 designation
    if (b >= 0x80) {
      const start = i;
      while (i < len && slice[i] >= 0x80) {
        i += 1;
      }
      out += decodeTextBytes(slice.subarray(start, i), g1);
      continue;
    }

    // Single-byte G0 / control / delimiter character
    if (
      b === 0x09 ||
      b === 0x0a ||
      b === 0x0c ||
      b === 0x0d ||
      (allowBackslashReset && b === 0x5c) ||
      (isPn && (b === 0x5e || b === 0x3d))
    ) {
      g0 = init.g0;
      g1 = init.g1;
    }
    out += String.fromCharCode(b);
    i += 1;
  }

  return out;
}

const STANDALONE_CHARSETS = new Set(['ISO_IR 192', 'ISO IR 192', 'UTF-8', 'GB18030', 'GBK']);

const decoderCache = new Map<string, TextDecoder>();

function decodeTextBytes(slice: Uint8Array, encoding: string): string {
  let decoder = decoderCache.get(encoding);
  if (!decoder) {
    try {
      decoder = new TextDecoder(encoding, { fatal: false });
    } catch {
      decoder = new TextDecoder('iso-8859-1', { fatal: false });
    }
    decoderCache.set(encoding, decoder);
  }
  return decoder.decode(slice);
}

function stripTrailingNuls(text: string): string {
  let end = text.length;
  while (end > 0 && text.charCodeAt(end - 1) === 0) {
    end -= 1;
  }
  return end === text.length ? text : text.slice(0, end);
}

function stripTrailingSpacesAndNuls(text: string): string {
  let end = text.length;
  while (end > 0) {
    const code = text.charCodeAt(end - 1);
    if (code === 0 || code === 0x20) {
      end -= 1;
    } else {
      break;
    }
  }
  return end === text.length ? text : text.slice(0, end);
}

function decodeStringValue(
  slice: Uint8Array,
  vr: string,
  encoding: string,
  activeCharsets: string[],
): { value: DicomValue; rawStrings?: string[]; vm: number } {
  if (slice.length === 0) {
    if (vr === 'DS' || vr === 'IS') return { value: null, vm: 0 };
    return { value: '', vm: 0 };
  }
  const useAscii =
    vr === 'AE' ||
    vr === 'AS' ||
    vr === 'CS' ||
    vr === 'DA' ||
    vr === 'DS' ||
    vr === 'DT' ||
    vr === 'IS' ||
    vr === 'TM' ||
    vr === 'UI' ||
    vr === 'UR';
  let raw: string;
  if (useAscii) {
    raw = decodeTextBytes(slice, 'iso-8859-1');
  } else {
    const firstTerm = activeCharsets.length > 0 ? normalizeCharsetTerm(activeCharsets[0]) : '';
    const isStandalone = STANDALONE_CHARSETS.has(firstTerm);
    const hasEsc = slice.includes(0x1b);
    const hasIso2022 =
      !isStandalone &&
      (hasEsc ||
        activeCharsets.length > 1 ||
        activeCharsets.some((t) => normalizeCharsetTerm(t).startsWith('ISO 2022')));
    raw = hasIso2022 ? decodeIso2022Bytes(slice, vr, activeCharsets) : decodeTextBytes(slice, encoding);
  }
  const cleaned = stripTrailingNuls(raw);

  if (SINGLE_STRING_VRS.has(vr)) {
    const val = stripTrailingSpacesAndNuls(cleaned);
    return { value: val, vm: val.length > 0 ? 1 : 0 };
  }

  // Empty after padding removal
  const overallStripped = STRIP_BOTH_VRS.has(vr) ? cleaned.trim() : stripTrailingSpacesAndNuls(cleaned);
  if (overallStripped.length === 0 && !cleaned.includes('\\')) {
    if (vr === 'DS' || vr === 'IS') return { value: null, vm: 0 };
    return { value: '', vm: 0 };
  }

  const parts = cleaned.split('\\').map((part) => {
    const noNul = stripTrailingNuls(part);
    if (STRIP_BOTH_VRS.has(vr)) return noNul.trim();
    return stripTrailingSpacesAndNuls(noNul);
  });

  if (vr === 'DS' || vr === 'IS') {
    const parsed: Array<number | string> = parts.map((p) => {
      if (vr === 'IS') {
        if (/^[+-]?\d+$/.test(p)) {
          const n = Number.parseInt(p, 10);
          if (Number.isSafeInteger(n)) return n;
        }
        return p;
      }
      if (/^[+-]?(\d+|\d+\.\d*|\.\d+)([eE][+-]?\d+)?$/.test(p)) {
        const n = Number.parseFloat(p);
        if (Number.isFinite(n)) return n;
      }
      return p;
    });
    if (parts.length === 1) {
      return { value: parsed[0], rawStrings: parts, vm: parts[0].length > 0 ? 1 : 0 };
    }
    return { value: parsed, rawStrings: parts, vm: parts.length };
  }

  if (parts.length === 1) {
    return { value: parts[0], vm: parts[0].length > 0 ? 1 : 0 };
  }
  return { value: parts, vm: parts.length };
}

function decodeNumericValue(
  vr: string,
  view: DataView,
  offset: number,
  length: number,
  littleEndian: boolean,
): { value: DicomValue; vm: number } {
  if (length === 0) return { value: null, vm: 0 };
  const values: Array<number | bigint> = [];
  if (vr === 'US') {
    for (let i = 0; i + 2 <= length; i += 2) values.push(view.getUint16(offset + i, littleEndian));
  } else if (vr === 'SS') {
    for (let i = 0; i + 2 <= length; i += 2) values.push(view.getInt16(offset + i, littleEndian));
  } else if (vr === 'UL') {
    for (let i = 0; i + 4 <= length; i += 4) values.push(view.getUint32(offset + i, littleEndian));
  } else if (vr === 'SL') {
    for (let i = 0; i + 4 <= length; i += 4) values.push(view.getInt32(offset + i, littleEndian));
  } else if (vr === 'FL') {
    for (let i = 0; i + 4 <= length; i += 4) values.push(view.getFloat32(offset + i, littleEndian));
  } else if (vr === 'FD') {
    for (let i = 0; i + 8 <= length; i += 8) values.push(view.getFloat64(offset + i, littleEndian));
  } else if (vr === 'AT') {
    for (let i = 0; i + 4 <= length; i += 4) {
      const g = view.getUint16(offset + i, littleEndian);
      const e = view.getUint16(offset + i + 2, littleEndian);
      values.push(((g << 16) | e) >>> 0);
    }
  } else if (vr === 'UV') {
    for (let i = 0; i + 8 <= length; i += 8) values.push(view.getBigUint64(offset + i, littleEndian));
  } else if (vr === 'SV') {
    for (let i = 0; i + 8 <= length; i += 8) values.push(view.getBigInt64(offset + i, littleEndian));
  }
  if (values.length === 0) return { value: null, vm: 0 };
  if (values.length === 1) return { value: values[0], vm: 1 };
  return { value: values, vm: values.length };
}

function readTag(view: DataView, offset: number, littleEndian: boolean): number {
  const group = view.getUint16(offset, littleEndian);
  const elem = view.getUint16(offset + 2, littleEndian);
  return ((group << 16) | elem) >>> 0;
}

function isLikelyExplicitVrAt(
  view: DataView,
  bytes: Uint8Array,
  offset: number,
  end: number,
  littleEndian: boolean,
): boolean {
  if (offset + 8 > end) return false;
  const vr = String.fromCharCode(bytes[offset + 4], bytes[offset + 5]);
  if (!KNOWN_VRS.has(vr)) return false;
  if (LONG_VRS.has(vr)) {
    if (offset + 12 > end) return false;
    const reserved = view.getUint16(offset + 6, littleEndian);
    if (reserved !== 0) return false;
    const len = view.getUint32(offset + 8, littleEndian);
    return len === 0xffffffff || offset + 12 + len <= end;
  }
  const len = view.getUint16(offset + 6, littleEndian);
  return offset + 8 + len <= end;
}

function isLikelyImplicitVrAt(
  view: DataView,
  bytes: Uint8Array,
  offset: number,
  end: number,
  littleEndian: boolean,
): boolean {
  if (offset + 8 > end) return false;
  const tag = readTag(view, offset, littleEndian);
  if (tag === TAG_ITEM_DELIM || tag === TAG_SEQ_DELIM || tag === TAG_ITEM) return false;
  const firstVr = String.fromCharCode(bytes[offset + 4], bytes[offset + 5]);
  if (KNOWN_VRS.has(firstVr)) return false;
  const implicitLen = view.getUint32(offset + 4, littleEndian);
  return implicitLen === 0xffffffff || offset + 8 + implicitLen <= end;
}

function parseEncapsulatedFragments(
  view: DataView,
  bytes: Uint8Array,
  start: number,
  end: number,
  littleEndian: boolean,
): { next: number; fragments: Uint8Array[]; botOffsets: number[]; truncated: boolean } {
  let off = start;
  const fragments: Uint8Array[] = [];
  const botOffsets: number[] = [];
  let itemIndex = 0;
  let sawSeqDelim = false;

  while (off + 8 <= end) {
    const tag = readTag(view, off, littleEndian);
    const len = view.getUint32(off + 4, littleEndian);
    off += 8;

    if (tag === TAG_SEQ_DELIM) {
      sawSeqDelim = true;
      break;
    }
    if (tag !== TAG_ITEM) {
      off = skipToSequenceDelimiter(view, off - 8, end, littleEndian);
      sawSeqDelim = off <= end;
      break;
    }
    if (len === 0xffffffff) {
      off = skipToItemDelimiter(view, off, end, littleEndian);
      itemIndex += 1;
      continue;
    }
    if (off + len > end) {
      return { next: end, fragments, botOffsets, truncated: true };
    }
    const fragEnd = off + len;
    if (itemIndex === 0) {
      if (len >= 4 && len % 4 === 0) {
        for (let i = 0; i < len; i += 4) {
          botOffsets.push(view.getUint32(off + i, littleEndian));
        }
      }
    } else {
      fragments.push(bytes.subarray(off, fragEnd));
    }
    off = fragEnd;
    itemIndex += 1;
  }

  return { next: off, fragments, botOffsets, truncated: !sawSeqDelim };
}

function skipToSequenceDelimiter(view: DataView, start: number, end: number, littleEndian: boolean): number {
  for (let off = start; off + 8 <= end; off += 2) {
    if (readTag(view, off, littleEndian) === TAG_SEQ_DELIM) {
      return off + 8;
    }
  }
  return end;
}

function skipToItemDelimiter(view: DataView, start: number, end: number, littleEndian: boolean): number {
  for (let off = start; off + 8 <= end; off += 2) {
    if (readTag(view, off, littleEndian) === TAG_ITEM_DELIM) {
      return off + 8;
    }
  }
  return end;
}

function parseSequence(
  ctx: ParseContext,
  start: number,
  end: number,
  undefinedLength: boolean,
  forceImplicitLe = false,
): { items: DicomDataset[]; next: number } {
  const items: DicomDataset[] = [];
  const savedImplicit = ctx.isImplicitVr;
  const savedLe = ctx.isLittleEndian;
  if (forceImplicitLe) {
    ctx.isImplicitVr = true;
    ctx.isLittleEndian = true;
  }
  const { view, isLittleEndian } = ctx;
  let off = start;

  try {
    while (off + 8 <= end) {
      const tag = readTag(view, off, isLittleEndian);
      const len = view.getUint32(off + 4, isLittleEndian);
      off += 8;

      if (tag === TAG_SEQ_DELIM) {
        return { items, next: off };
      }
      if (tag !== TAG_ITEM) {
        return { items, next: undefinedLength ? off - 8 : end };
      }

      const savedEncoding = ctx.encoding;
      const savedCharsets = ctx.activeCharsets;
      const savedItemImplicit = ctx.isImplicitVr;
      try {
        if (len === 0xffffffff) {
          if (forceImplicitLe && isLikelyExplicitVrAt(view, ctx.bytes, off, end, true)) {
            ctx.isImplicitVr = false;
          } else if (!ctx.isImplicitVr && isLikelyImplicitVrAt(view, ctx.bytes, off, end, isLittleEndian)) {
            ctx.isImplicitVr = true;
          }
          const { dataset, next } = parseDatasetRange(ctx, off, end, { stopOnItemDelim: true, topLevel: false });
          items.push(dataset);
          off = next;
        } else {
          if (off + len > end) {
            ctx.truncated = true;
          }
          const itemEnd = Math.min(off + len, end);
          if (forceImplicitLe && isLikelyExplicitVrAt(view, ctx.bytes, off, itemEnd, true)) {
            ctx.isImplicitVr = false;
          } else if (!ctx.isImplicitVr && isLikelyImplicitVrAt(view, ctx.bytes, off, itemEnd, isLittleEndian)) {
            ctx.isImplicitVr = true;
          }
          const { dataset } = parseDatasetRange(ctx, off, itemEnd, { topLevel: false });
          items.push(dataset);
          off = itemEnd;
        }
      } finally {
        ctx.encoding = savedEncoding;
        ctx.activeCharsets = savedCharsets;
        ctx.isImplicitVr = savedItemImplicit;
      }
    }
    if (undefinedLength) {
      ctx.truncated = true;
    }
    return { items, next: undefinedLength ? off : end };
  } finally {
    ctx.isImplicitVr = savedImplicit;
    ctx.isLittleEndian = savedLe;
  }
}

interface RangeOptions {
  onlyGroup?: number;
  stopOnItemDelim?: boolean;
  topLevel: boolean;
}

function parseDatasetRange(
  ctx: ParseContext,
  start: number,
  end: number,
  options: RangeOptions,
): { dataset: DicomDataset; next: number } {
  const dataset: DicomDataset = new Map();
  let off = start;

  while (off + 8 <= end) {
    const { view, bytes, isLittleEndian, isImplicitVr } = ctx;
    const group = view.getUint16(off, isLittleEndian);
    const elem = view.getUint16(off + 2, isLittleEndian);
    const tag = ((group << 16) | elem) >>> 0;

    if (options.onlyGroup !== undefined && group !== options.onlyGroup) {
      return { dataset, next: off };
    }

    if (tag === TAG_ITEM_DELIM) {
      if (options.stopOnItemDelim) {
        return { dataset, next: off + 8 };
      }
      off += 8;
      continue;
    }

    if (tag === TAG_SEQ_DELIM) {
      return { dataset, next: off };
    }

    if (group === 0xfffe) {
      return { dataset, next: off };
    }

    off += 4;
    let vr: string;
    let length: number;
    let fromUnSequence = false;
    let valueLittleEndian = isLittleEndian;

    if (isImplicitVr) {
      length = view.getUint32(off, isLittleEndian);
      off += 4;
      const dictEntry = lookupDictEntry(tag, ctx.dictionary);
      vr = resolvePrimaryVr(dictEntry?.vr) ?? (length === 0xffffffff ? 'SQ' : 'UN');
      if (vr === 'UN' && length !== 0xffffffff && length >= 8 && off + 4 <= end) {
        if (readTag(view, off, isLittleEndian) === TAG_ITEM) {
          vr = 'SQ';
        }
      }
    } else {
      const rawVr = String.fromCharCode(bytes[off], bytes[off + 1]);
      off += 2;
      if (LONG_VRS.has(rawVr)) {
        if (off + 6 > end) {
          ctx.truncated = true;
          return { dataset, next: end };
        }
        off += 2; // reserved 2 bytes
        length = view.getUint32(off, isLittleEndian);
        off += 4;
        vr = rawVr;
      } else if (KNOWN_VRS.has(rawVr)) {
        length = view.getUint16(off, isLittleEndian);
        off += 2;
        vr = rawVr;
      } else {
        // Non-standard / bad VR in Explicit VR (like pydicom's badVR.dcm):
        length = view.getUint16(off, isLittleEndian);
        off += 2;
        const dictEntry = lookupDictEntry(tag, ctx.dictionary);
        vr = resolvePrimaryVr(dictEntry?.vr) ?? 'UN';
      }

      // PS3.5 Section 6.2.2 & pydicom parity (B1):
      // - Undefined-length UN is always an Implicit VR Little Endian sequence.
      // - Public UN tags with length < 0xFFFF are resolved to their PS3.6 dictionary VR
      //   (and decoded as Little Endian per DICOM PS3.5 UN encoding rules).
      if (vr === 'UN' && length === 0xffffffff) {
        vr = 'SQ';
        fromUnSequence = true;
      } else if (vr === 'UN' && !isPrivateTag(tag) && length < 0xffff) {
        const dictEntry = lookupDictEntry(tag, ctx.dictionary);
        const resolved = resolvePrimaryVr(dictEntry?.vr);
        if (resolved) {
          vr = resolved;
          valueLittleEndian = true;
          if (vr === 'SQ') {
            fromUnSequence = true;
          }
        }
      } else if (vr === 'UN' && length !== 0xffffffff && length >= 8 && off + 4 <= end) {
        const dictEntry = lookupDictEntry(tag, ctx.dictionary);
        if (dictEntry?.vr === 'SQ' && readTag(view, off, true) === TAG_ITEM) {
          vr = 'SQ';
          fromUnSequence = true;
        }
      }
    }

    // Sequences
    if (vr === 'SQ') {
      if (length !== 0xffffffff && off + length > end) {
        ctx.truncated = true;
      }
      const seqEnd = length === 0xffffffff ? end : Math.min(off + length, end);
      const { items, next } = parseSequence(ctx, off, seqEnd, length === 0xffffffff, fromUnSequence);
      dataset.set(tag, {
        tag,
        vr: 'SQ',
        value: items,
        vm: items.length,
        length,
        undefinedLength: length === 0xffffffff,
        dataOffset: off,
      });
      off = length === 0xffffffff ? next : Math.max(next, seqEnd);
      continue;
    }

    // Pixel data elements (skip payload copy, record metadata for preview, keep scanning for trailing tags)
    if (options.topLevel && PIXEL_TAGS.has(tag)) {
      if (length === 0xffffffff) {
        const enc = parseEncapsulatedFragments(view, bytes, off, end, isLittleEndian);
        if (enc.truncated) ctx.truncated = true;
        ctx.pixelData = {
          offset: off,
          length: enc.next - off,
          encapsulated: true,
          transferSyntaxUid: ctx.transferSyntaxUid,
          fragments: enc.fragments,
          botOffsets: enc.botOffsets,
        };
        dataset.set(tag, {
          tag,
          vr,
          value: new Uint8Array(0),
          vm: 1,
          length,
          undefinedLength: true,
          dataOffset: off,
        });
        off = enc.next;
        continue;
      }
      if (off + length > end) {
        ctx.truncated = true;
      }
      const valEnd = Math.min(off + length, end);
      ctx.pixelData = {
        offset: off,
        length: valEnd - off,
        encapsulated: false,
        transferSyntaxUid: ctx.transferSyntaxUid,
      };
      dataset.set(tag, {
        tag,
        vr,
        value: new Uint8Array(0),
        vm: length > 0 ? 1 : 0,
        length,
        dataOffset: off,
      });
      off = valEnd;
      continue;
    }

    // Undefined length non-SQ non-pixel element (e.g. encapsulated icon pixel data inside sequence)
    if (length === 0xffffffff) {
      const next = skipToSequenceDelimiter(view, off, end, isLittleEndian);
      dataset.set(tag, {
        tag,
        vr,
        value: new Uint8Array(0),
        vm: 1,
        length,
        undefinedLength: true,
        dataOffset: off,
      });
      off = next;
      continue;
    }

    if (off + length > end) {
      ctx.truncated = true;
      return { dataset, next: end };
    }

    let value: DicomValue;
    let rawStrings: string[] | undefined;
    let vm: number;

    if (STRING_VRS.has(vr)) {
      const slice = bytes.subarray(off, off + length);
      const decoded = decodeStringValue(slice, vr, ctx.encoding, ctx.activeCharsets);
      value = decoded.value;
      rawStrings = decoded.rawStrings;
      vm = decoded.vm;

      if (tag === TAG_SPECIFIC_CHAR_SET && value) {
        const terms = Array.isArray(value) ? value.map(String) : [String(value)];
        if (options.topLevel) {
          ctx.specificCharacterSet = terms;
        }
        ctx.activeCharsets = terms;
        ctx.encoding = mapCharsetToEncoding(terms);
      }
    } else if (NUMERIC_VRS.has(vr)) {
      const decoded = decodeNumericValue(vr, view, off, length, valueLittleEndian);
      value = decoded.value;
      vm = decoded.vm;
    } else if (BINARY_VRS.has(vr)) {
      const keepLen = Math.min(length, 4096);
      value = bytes.slice(off, off + keepLen);
      vm = length > 0 ? 1 : 0;
    } else {
      const keepLen = Math.min(length, 4096);
      value = bytes.slice(off, off + keepLen);
      vm = length > 0 ? 1 : 0;
    }

    dataset.set(tag, {
      tag,
      vr,
      value,
      rawStrings,
      vm,
      length,
      dataOffset: off,
    });
    off += length;
  }

  if (off < end && options.onlyGroup === undefined && !options.stopOnItemDelim) {
    ctx.truncated = true;
  }

  return { dataset, next: off };
}

async function runDecompressionStream(
  format: 'deflate-raw' | 'deflate',
  data: Uint8Array,
): Promise<Uint8Array> {
  const stream = new DecompressionStream(format);
  const writer = stream.writable.getWriter();
  const reader = stream.readable.getReader();
  const copy = new Uint8Array(data.byteLength);
  copy.set(data);

  const chunks: Uint8Array[] = [];
  let total = 0;

  let writeError: unknown = null;
  const writePromise = writer
    .write(copy)
    .then(() => writer.close())
    .catch((err) => {
      writeError = err;
    });

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value && value.byteLength > 0) {
        chunks.push(value);
        total += value.byteLength;
      }
    }
  } finally {
    await writePromise;
  }

  if (writeError) {
    throw writeError;
  }

  const out = new Uint8Array(total);
  let pos = 0;
  for (const chunk of chunks) {
    out.set(chunk, pos);
    pos += chunk.byteLength;
  }
  return out;
}

async function inflateRawBytes(compressed: Uint8Array): Promise<Uint8Array> {
  if (typeof DecompressionStream === 'undefined') {
    throw new InvalidDicomError('Deflated Explicit VR Little Endian is not supported in this runtime.');
  }
  const rawEnd = findRawDeflateEnd(compressed);
  if (rawEnd !== null) {
    try {
      return await runDecompressionStream('deflate-raw', compressed.subarray(0, rawEnd));
    } catch (err) {
      throw new InvalidDicomError(
        `Deflated DICOM stream is corrupt or truncated: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  const zlibSlice = unwrapZlibRawSlice(compressed);
  if (zlibSlice !== null) {
    try {
      return await runDecompressionStream('deflate-raw', zlibSlice);
    } catch (err) {
      throw new InvalidDicomError(
        `Deflated DICOM stream is corrupt or truncated: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  throw new InvalidDicomError('Deflated DICOM stream is corrupt or truncated.');
}

function looksLikeHeaderlessDicom(
  view: DataView,
  bytes: Uint8Array,
): { isLittleEndian: boolean; isImplicitVr: boolean } | null {
  if (bytes.length < 8) return null;
  const gLe = view.getUint16(0, true);
  const gBe = view.getUint16(0, false);

  if (
    gLe <= 0x0028 &&
    (gLe === 0x0002 || gLe === 0x0008 || gLe === 0x0010 || gLe === 0x0018 || gLe === 0x0020 || gLe === 0x0028)
  ) {
    if (isLikelyExplicitVrAt(view, bytes, 0, bytes.length, true)) {
      return { isLittleEndian: true, isImplicitVr: false };
    }
    const len = view.getUint32(4, true);
    if (len === 0xffffffff || 8 + len <= bytes.length) {
      return { isLittleEndian: true, isImplicitVr: true };
    }
  }
  if (
    gBe <= 0x0028 &&
    (gBe === 0x0002 || gBe === 0x0008 || gBe === 0x0010 || gBe === 0x0018 || gBe === 0x0020 || gBe === 0x0028)
  ) {
    if (isLikelyExplicitVrAt(view, bytes, 0, bytes.length, false)) {
      return { isLittleEndian: false, isImplicitVr: false };
    }
  }
  return null;
}

export async function parseDicomBuffer(
  buffer: ArrayBuffer | Uint8Array,
  dictionary: DicomDictionary,
  options: { forceRead?: boolean } = {},
): Promise<ParsedDicomFile> {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

  const hasPreamble =
    bytes.length >= 132 &&
    bytes[128] === 0x44 &&
    bytes[129] === 0x49 &&
    bytes[130] === 0x43 &&
    bytes[131] === 0x4d;

  if (!hasPreamble && !options.forceRead) {
    throw new InvalidDicomError('File is missing DICOM File Meta Information header (DICM preamble).');
  }

  let offset = hasPreamble ? 132 : 0;
  let fileMeta: DicomDataset = new Map();
  let transferSyntaxUid = TS_IMPLICIT_LE;
  let isLittleEndian = true;
  let isImplicitVr = true;
  let metaTruncated = false;

  if (hasPreamble) {
    const metaCtx: ParseContext = {
      bytes,
      view,
      dictionary,
      isLittleEndian: true,
      isImplicitVr: false,
      encoding: 'iso-8859-1',
      activeCharsets: [],
      specificCharacterSet: [],
      pixelData: null,
      transferSyntaxUid: TS_EXPLICIT_LE,
      truncated: false,
    };
    const metaRes = parseDatasetRange(metaCtx, offset, bytes.length, { onlyGroup: 0x0002, topLevel: false });
    fileMeta = metaRes.dataset;
    offset = metaRes.next;
    metaTruncated = metaCtx.truncated;

    const tsElem = fileMeta.get(TAG_TRANSFER_SYNTAX);
    const tsVal = typeof tsElem?.value === 'string' ? tsElem.value.trim() : '';

    if (tsVal) {
      transferSyntaxUid = tsVal;
      if (tsVal === TS_IMPLICIT_LE) {
        isLittleEndian = true;
        isImplicitVr = true;
      } else if (tsVal === TS_EXPLICIT_BE) {
        isLittleEndian = false;
        isImplicitVr = false;
      } else {
        isLittleEndian = true;
        isImplicitVr = false;
      }
    } else if (offset + 8 <= bytes.length) {
      isLittleEndian = true;
      isImplicitVr = !isLikelyExplicitVrAt(view, bytes, offset, bytes.length, true);
      transferSyntaxUid = isImplicitVr ? TS_IMPLICIT_LE : TS_EXPLICIT_LE;
    }
  } else {
    // Note: in forceRead mode, non-DICOM files (plain text, archives, etc.) intentionally
    // raise InvalidDicomError rather than producing a spurious MissingSOPClassUID result.
    const sniff = looksLikeHeaderlessDicom(view, bytes);
    if (!sniff) {
      throw new InvalidDicomError('File does not appear to be a valid DICOM dataset.');
    }
    if (view.getUint16(0, true) === 0x0002 && isLikelyExplicitVrAt(view, bytes, 0, bytes.length, true)) {
      const metaCtx: ParseContext = {
        bytes,
        view,
        dictionary,
        isLittleEndian: true,
        isImplicitVr: false,
        encoding: 'iso-8859-1',
        activeCharsets: [],
        specificCharacterSet: [],
        pixelData: null,
        transferSyntaxUid: TS_EXPLICIT_LE,
        truncated: false,
      };
      const metaRes = parseDatasetRange(metaCtx, 0, bytes.length, { onlyGroup: 0x0002, topLevel: false });
      fileMeta = metaRes.dataset;
      offset = metaRes.next;
      metaTruncated = metaCtx.truncated;
      const tsElem = fileMeta.get(TAG_TRANSFER_SYNTAX);
      const tsVal = typeof tsElem?.value === 'string' ? tsElem.value.trim() : '';
      if (tsVal) {
        transferSyntaxUid = tsVal;
        isLittleEndian = tsVal !== TS_EXPLICIT_BE;
        isImplicitVr = tsVal === TS_IMPLICIT_LE;
      } else {
        isLittleEndian = true;
        isImplicitVr = !isLikelyExplicitVrAt(view, bytes, offset, bytes.length, true);
        transferSyntaxUid = isImplicitVr ? TS_IMPLICIT_LE : TS_EXPLICIT_LE;
      }
    } else {
      isLittleEndian = sniff.isLittleEndian;
      isImplicitVr = sniff.isImplicitVr;
      transferSyntaxUid = isLittleEndian
        ? (isImplicitVr ? TS_IMPLICIT_LE : TS_EXPLICIT_LE)
        : TS_EXPLICIT_BE;
    }
  }

  let bodyBytes = bytes;
  let bodyView = view;
  let bodyStart = offset;
  let bodyEnd = bytes.length;
  let inflatedBody: Uint8Array | undefined;

  if (transferSyntaxUid === TS_DEFLATED_LE && offset < bytes.length) {
    const inflated = await inflateRawBytes(bytes.subarray(offset));
    inflatedBody = inflated;
    bodyBytes = inflated;
    bodyView = new DataView(inflated.buffer, inflated.byteOffset, inflated.byteLength);
    bodyStart = 0;
    bodyEnd = inflated.length;
    isLittleEndian = true;
    isImplicitVr = false;
  }

  // Fallback matching pydicom: if transfer syntax claims Explicit VR but first element is Implicit VR.
  if (!isImplicitVr && isLikelyImplicitVrAt(bodyView, bodyBytes, bodyStart, bodyEnd, isLittleEndian)) {
    isImplicitVr = true;
  }

  const ctx: ParseContext = {
    bytes: bodyBytes,
    view: bodyView,
    dictionary,
    isLittleEndian,
    isImplicitVr,
    encoding: 'iso-8859-1',
    activeCharsets: [],
    specificCharacterSet: [],
    pixelData: null,
    transferSyntaxUid,
    truncated: metaTruncated,
  };

  const { dataset } = parseDatasetRange(ctx, bodyStart, bodyEnd, { topLevel: true });

  return {
    fileMeta,
    dataset,
    transferSyntaxUid,
    isLittleEndian,
    isImplicitVr,
    hasPreamble,
    specificCharacterSet: ctx.specificCharacterSet,
    pixelData: ctx.pixelData,
    inflatedBody,
    truncated: ctx.truncated,
    byteLength: bytes.byteLength,
  };
}
