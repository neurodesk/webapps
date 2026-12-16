// Pure-JS deterministic DICOM Part 10 generator and strict reader for PACS
// protocol conformance and two-Orthanc integration tests. Zero external deps.
import { randomBytes } from 'node:crypto';

export const TS_IMPLICIT_VR_LE = '1.2.840.10008.1.2';
export const TS_EXPLICIT_VR_LE = '1.2.840.10008.1.2.1';
export const SOP_MR_IMAGE_STORAGE = '1.2.840.10008.5.1.4.1.1.4';

const VR_LONG = new Set(['OB', 'OD', 'OF', 'OL', 'OV', 'OW', 'SQ', 'SV', 'UC', 'UN', 'UR', 'UT']);

const STANDARD_SQ_TAGS = new Set([
  '0008,1110', '0008,1111', '0008,1115', '0008,1120', '0008,1140', '0008,114a',
  '0008,2112', '0008,2218', '0008,9215', '0010,0024', '0010,1002',
  '0040,0275', '0040,a170', '0040,a730', '5200,9229', '5200,9230',
]);

export const ALLOWED_DERIVED_MR_TAGS = new Set([
  '0002,0000', '0002,0001', '0002,0002', '0002,0003', '0002,0010', '0002,0012', '0002,0013', '0002,0016',
  '0008,0005', '0008,0008', '0008,0016', '0008,0018', '0008,0020', '0008,0021', '0008,0022', '0008,0023',
  '0008,0030', '0008,0031', '0008,0032', '0008,0033', '0008,0050', '0008,0060', '0008,0070', '0008,0090',
  '0008,1030', '0008,103e', '0008,1090', '0008,2111', '0008,2112',
  '0010,0010', '0010,0020', '0010,0021', '0010,0030', '0010,0040',
  '0018,0020', '0018,0021', '0018,0022', '0018,0023', '0018,0050', '0018,0080', '0018,0081', '0018,0082',
  '0018,0088', '0018,0091', '0018,1020', '0018,1314', '0018,5100',
  '0020,000d', '0020,000e', '0020,0010', '0020,0011', '0020,0012', '0020,0013', '0020,0032', '0020,0037',
  '0020,0052', '0020,1040', '0020,1041',
  '0028,0002', '0028,0004', '0028,0010', '0028,0011', '0028,0030', '0028,0100', '0028,0101', '0028,0102',
  '0028,0103', '0028,1050', '0028,1051', '0028,1052', '0028,1053', '0028,1054',
  '7fe0,0010',
]);

export const ALLOWED_SOURCE_IMAGE_SEQ_TAGS = new Set(['0008,1150', '0008,1155', '0008,1160']);

export function isAllowedDerivedMrNestedTag(parentTag, childTag) {
  return parentTag === '0008,2112' && ALLOWED_SOURCE_IMAGE_SEQ_TAGS.has(childTag);
}

export function newDicomUid() {
  const bytes = randomBytes(16);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  let value = 0n;
  for (const b of bytes) value = (value << 8n) | BigInt(b);
  return `2.25.${value.toString(10)}`;
}

export function isValidUid(uid) {
  return typeof uid === 'string'
    && uid.length >= 1
    && uid.length <= 64
    && !uid.startsWith('.')
    && !uid.endsWith('.')
    && !uid.includes('..')
    && /^[0-9.]+$/.test(uid);
}

export function encodeElement(group, elem, vr, raw) {
  const data = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
  const pad = data.length % 2 === 1 ? 1 : 0;
  const padByte = (vr === 'UI' || vr === 'OB' || vr === 'OW') ? 0 : 0x20;
  const total = data.length + pad;
  const long = VR_LONG.has(vr);
  const header = Buffer.alloc(long ? 12 : 8);
  header.writeUInt16LE(group, 0);
  header.writeUInt16LE(elem, 2);
  header.write(vr, 4, 2, 'ascii');
  if (long) {
    header.writeUInt16LE(0, 6);
    header.writeUInt32LE(total, 8);
  } else {
    header.writeUInt16LE(total, 6);
  }
  return pad ? Buffer.concat([header, data, Buffer.from([padByte])]) : Buffer.concat([header, data]);
}

function u16Buf(v) {
  const b = Buffer.alloc(2);
  b.writeUInt16LE(v, 0);
  return b;
}

function u32Buf(v) {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(v, 0);
  return b;
}

/**
 * Build a minimal valid Explicit VR Little Endian classic single-frame MR DICOM Part 10 buffer.
 */
export function buildSyntheticMrDicom({
  patientId = 'PAT001',
  issuerOfPatientId = 'HOSP',
  patientName = 'DOE^JANE',
  patientBirthDate = '19800101',
  patientSex = 'F',
  accessionNumber = 'ACC001',
  studyDate = '20260101',
  studyDescription = 'Brain MP2RAGE',
  seriesDescription = 'UNI_Images',
  seriesNumber = 1,
  instanceNumber = 1,
  modality = 'MR',
  studyInstanceUid = '1.2.826.0.1.3680043.10.511.1',
  seriesInstanceUid = '1.2.826.0.1.3680043.10.511.2',
  sopInstanceUid = '1.2.826.0.1.3680043.10.511.3',
  metaSopInstanceUid = null,
  sopClassUid = SOP_MR_IMAGE_STORAGE,
  transferSyntaxUid = TS_EXPLICIT_VR_LE,
  frameOfReferenceUid = '1.2.826.0.1.3680043.10.511.99',
  imageType = 'ORIGINAL\\PRIMARY',
  derivationDescription = null,
  sourceSopInstanceUids = [],
  nestedDisallowedTag = false,
  rows = 4,
  columns = 4,
  zMm = 0,
  pixelSpacing = '1\\1',
  imageOrientation = '1\\0\\0\\0\\1\\0',
  rescaleIntercept = '0',
  rescaleSlope = '1',
  rescaleType = 'ms',
  pixelValueOffset = 100,
  includePrivateTag = false,
  disallowedTag = false,
  extraElements = [],
} = {}) {
  const metaParts = [
    encodeElement(0x0002, 0x0001, 'OB', Buffer.from([0x00, 0x01])),
    encodeElement(0x0002, 0x0002, 'UI', sopClassUid),
    encodeElement(0x0002, 0x0003, 'UI', metaSopInstanceUid || sopInstanceUid),
    encodeElement(0x0002, 0x0010, 'UI', transferSyntaxUid),
    encodeElement(0x0002, 0x0012, 'UI', '1.2.826.0.1.3680043.10.511'),
  ];
  const metaBody = Buffer.concat(metaParts);
  const preamble = Buffer.alloc(128, 0);
  const parts = [
    preamble,
    Buffer.from('DICM', 'ascii'),
    encodeElement(0x0002, 0x0000, 'UL', u32Buf(metaBody.length)),
    metaBody,
    encodeElement(0x0008, 0x0008, 'CS', imageType),
    encodeElement(0x0008, 0x0016, 'UI', sopClassUid),
    encodeElement(0x0008, 0x0018, 'UI', sopInstanceUid),
    encodeElement(0x0008, 0x0020, 'DA', studyDate),
    encodeElement(0x0008, 0x0050, 'SH', accessionNumber),
    encodeElement(0x0008, 0x0060, 'CS', modality),
    encodeElement(0x0008, 0x1030, 'LO', studyDescription),
    encodeElement(0x0008, 0x103E, 'LO', seriesDescription),
  ];
  if (derivationDescription) {
    parts.push(encodeElement(0x0008, 0x2111, 'ST', derivationDescription));
  }
  if (sourceSopInstanceUids.length) {
    const items = sourceSopInstanceUids.map(uid => {
      const inner = [
        encodeElement(0x0008, 0x1150, 'UI', SOP_MR_IMAGE_STORAGE),
        encodeElement(0x0008, 0x1155, 'UI', uid),
      ];
      if (nestedDisallowedTag) inner.push(encodeElement(0x0010, 0x0010, 'PN', 'SNEAKY^NAME'));
      const body = Buffer.concat(inner);
      const itemHdr = Buffer.alloc(8);
      itemHdr.writeUInt16LE(0xFFFE, 0);
      itemHdr.writeUInt16LE(0xE000, 2);
      itemHdr.writeUInt32LE(body.length, 4);
      return Buffer.concat([itemHdr, body]);
    });
    parts.push(encodeElement(0x0008, 0x2112, 'SQ', Buffer.concat(items)));
  }
  parts.push(
    encodeElement(0x0010, 0x0010, 'PN', patientName),
    encodeElement(0x0010, 0x0020, 'LO', patientId),
    encodeElement(0x0010, 0x0021, 'LO', issuerOfPatientId),
    encodeElement(0x0010, 0x0030, 'DA', patientBirthDate),
    encodeElement(0x0010, 0x0040, 'CS', patientSex),
  );
  if (disallowedTag) {
    parts.push(encodeElement(0x0012, 0x0010, 'LO', 'UNEXPECTED_TRIAL_SPONSOR'));
  }
  if (includePrivateTag) {
    parts.push(encodeElement(0x0019, 0x0010, 'LO', 'PRIVATE_CREATOR'));
  }
  parts.push(
    encodeElement(0x0020, 0x000D, 'UI', studyInstanceUid),
    encodeElement(0x0020, 0x000E, 'UI', seriesInstanceUid),
    encodeElement(0x0020, 0x0011, 'IS', String(seriesNumber)),
    encodeElement(0x0020, 0x0013, 'IS', String(instanceNumber)),
    encodeElement(0x0020, 0x0032, 'DS', `0\\0\\${Number(zMm).toFixed(3)}`),
    encodeElement(0x0020, 0x0037, 'DS', imageOrientation),
    encodeElement(0x0020, 0x0052, 'UI', frameOfReferenceUid),
    encodeElement(0x0028, 0x0002, 'US', u16Buf(1)),
    encodeElement(0x0028, 0x0004, 'CS', 'MONOCHROME2'),
    encodeElement(0x0028, 0x0010, 'US', u16Buf(rows)),
    encodeElement(0x0028, 0x0011, 'US', u16Buf(columns)),
    encodeElement(0x0028, 0x0030, 'DS', pixelSpacing),
    encodeElement(0x0028, 0x0100, 'US', u16Buf(16)),
    encodeElement(0x0028, 0x0101, 'US', u16Buf(16)),
    encodeElement(0x0028, 0x0102, 'US', u16Buf(15)),
    encodeElement(0x0028, 0x0103, 'US', u16Buf(0)),
  );
  if (rescaleIntercept !== null) parts.push(encodeElement(0x0028, 0x1052, 'DS', String(rescaleIntercept)));
  if (rescaleSlope !== null) parts.push(encodeElement(0x0028, 0x1053, 'DS', String(rescaleSlope)));
  if (rescaleType !== null) parts.push(encodeElement(0x0028, 0x1054, 'LO', String(rescaleType)));
  for (const el of extraElements) parts.push(el);
  const px = Buffer.alloc(rows * columns * 2);
  for (let i = 0; i < rows * columns; i += 1) {
    px.writeUInt16LE((pixelValueOffset + instanceNumber + i) & 0xffff, i * 2);
  }
  parts.push(encodeElement(0x7FE0, 0x0010, 'OW', px));
  return Buffer.concat(parts);
}

const UTF8_STRICT = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function parseSpecificCharset(buf) {
  const raw = buf.toString('ascii').replace(/^[\0 ]+|[\0 ]+$/g, '');
  if (!raw) return 'ascii';
  const terms = raw.split('\\').map(s => s.trim());
  if (terms.length > 1) throw new Error('unsupported multi-valued SpecificCharacterSet');
  const term = terms[0];
  if (term === '' || term === 'ISO_IR 6' || term === 'ISO 2022 IR 6') return 'ascii';
  if (term === 'ISO_IR 100') return 'latin1';
  if (term === 'ISO_IR 192') return 'utf8';
  throw new Error('unsupported SpecificCharacterSet');
}

function decodeTextByCharset(buf, charset) {
  for (let i = 0; i < buf.length; i += 1) {
    if (buf[i] === 0x1b) throw new Error('unsupported ISO 2022 escape sequence in DICOM text');
  }
  let decoded;
  if (charset === 'ascii') {
    for (let i = 0; i < buf.length; i += 1) {
      if (buf[i] >= 0x80) throw new Error('non-ASCII byte in ASCII SpecificCharacterSet');
    }
    decoded = buf.toString('ascii');
  } else if (charset === 'latin1') {
    decoded = buf.toString('latin1');
  } else if (charset === 'utf8') {
    try {
      decoded = UTF8_STRICT.decode(buf);
    } catch {
      throw new Error('invalid UTF-8 bytes in ISO_IR 192 DICOM text');
    }
  } else {
    throw new Error(`unsupported DICOM charset mode '${charset}'`);
  }
  return decoded.replace(/[\0 ]+$/g, '').replace(/^[\0 ]+/g, '');
}

function asciiTrim(buf) {
  let decoded;
  try {
    decoded = UTF8_STRICT.decode(buf);
  } catch {
    decoded = buf.toString('latin1');
  }
  return decoded.replace(/[\0 ]+$/g, '').replace(/^[\0 ]+/g, '');
}

const STRICT_DECIMAL_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;

function parseStrictFloat(buf) {
  const s = asciiTrim(buf);
  if (!s || !STRICT_DECIMAL_RE.test(s)) return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

function parseStrictDsVec(buf, expectedLen) {
  const raw = asciiTrim(buf);
  if (!raw) return null;
  const parts = raw.split('\\');
  if (parts.length !== expectedLen) return null;
  const out = [];
  for (const part of parts) {
    const t = part.trim();
    if (!t || !STRICT_DECIMAL_RE.test(t)) return null;
    const n = Number(t);
    if (!Number.isFinite(n)) return null;
    out.push(n);
  }
  return out;
}

function trimDicomPadding(buf) {
  let start = 0;
  let end = buf.length;
  while (start < end && (buf[start] === 0x00 || buf[start] === 0x20)) start += 1;
  while (end > start && (buf[end - 1] === 0x00 || buf[end - 1] === 0x20)) end -= 1;
  return buf.subarray(start, end);
}

function tagKey(g, e) {
  return `${g.toString(16).padStart(4, '0')},${e.toString(16).padStart(4, '0')}`;
}

function looksLikeImplicitSequence(val) {
  if (val.length < 8) return false;
  if (val.readUInt16LE(0) !== 0xFFFE || val.readUInt16LE(2) !== 0xE000) return false;
  const itemLen = val.readUInt32LE(4);
  return itemLen === 0xFFFFFFFF || itemLen <= val.length - 8;
}

/**
 * Parse a DICOM Part 10 buffer (Explicit or Implicit VR Little Endian).
 */
export function parseDicom(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input);
  if (buf.length < 132 || buf.toString('ascii', 128, 132) !== 'DICM') {
    throw new Error('missing DICOM Part 10 preamble/DICM magic');
  }
  let pos = 132;
  let implicit = false;
  let metaSopClass = null;
  let metaSopInstance = null;
  const out = {
    transferSyntaxUid: TS_EXPLICIT_VR_LE,
    sopClassUid: '',
    sopInstanceUid: '',
    studyInstanceUid: '',
    seriesInstanceUid: '',
    frameOfReferenceUid: '',
    patientId: '',
    issuerOfPatientId: '',
    originalAttributes: {
      patientName: '',
      patientBirthDate: '',
      patientSex: '',
      accessionNumber: '',
    },
    studyDate: '',
    studyDescription: '',
    seriesDescription: '',
    seriesNumber: null,
    instanceNumber: null,
    modality: '',
    specificCharacterSet: '',
    manufacturer: '',
    institutionName: '',
    stationName: '',
    softwareVersions: '',
    imageType: [],
    derivationDescription: '',
    rows: 0,
    columns: 0,
    samplesPerPixel: 1,
    photometricInterpretation: '',
    bitsAllocated: 16,
    bitsStored: null,
    highBit: null,
    pixelRepresentation: 0,
    numberOfFrames: 1,
    sliceThickness: null,
    spacingBetweenSlices: null,
    pixelSpacing: null,
    imagePositionPatient: null,
    imageOrientationPatient: null,
    rescaleIntercept: null,
    rescaleSlope: null,
    rescaleType: '',
    invalidNumericTags: [],
    datasetElements: new Map(),
    sourceImageSopUids: [],
    sourceImageItems: [],
    hasPrivateTags: false,
    hasPixelData: false,
    pixelDataOffset: null,
    pixelDataBytes: 0,
    topLevelTags: new Set(),
    nestedTags: [],
  };

  const readHeader = isImplicit => {
    if (pos >= buf.length) return null;
    if (buf.length - pos < 8) throw new Error('truncated DICOM element header');
    const g = buf.readUInt16LE(pos);
    const e = buf.readUInt16LE(pos + 2);
    pos += 4;
    if (g === 0xFFFE && (e === 0xE000 || e === 0xE00D || e === 0xE0DD)) {
      const len = buf.readUInt32LE(pos);
      pos += 4;
      return { g, e, vr: '  ', len };
    }
    if (isImplicit && g !== 0x0002) {
      const len = buf.readUInt32LE(pos);
      pos += 4;
      return { g, e, vr: 'UN', len };
    }
    const vr = buf.toString('ascii', pos, pos + 2);
    pos += 2;
    if (VR_LONG.has(vr)) {
      if (buf.length - pos < 6) throw new Error('truncated long-VR DICOM header');
      pos += 2;
      const len = buf.readUInt32LE(pos);
      pos += 4;
      return { g, e, vr, len };
    }
    const len = buf.readUInt16LE(pos);
    pos += 2;
    return { g, e, vr, len };
  };

  const parseSeq = (parentTag, seqLen, captureSource, seqImplicit = implicit, depth = 0) => {
    if (depth > 16) throw new Error('DICOM sequence nesting exceeds limit');
    const end = seqLen === 0xFFFFFFFF ? buf.length : pos + seqLen;
    if (end > buf.length) throw new Error('truncated DICOM sequence');
    while (pos < end) {
      const hdr = readHeader(true);
      if (!hdr) break;
      if (hdr.g === 0xFFFE && hdr.e === 0xE0DD) return;
      if (hdr.g !== 0xFFFE || hdr.e !== 0xE000) throw new Error('expected sequence item tag');
      const undefinedItem = hdr.len === 0xFFFFFFFF;
      const itemEnd = undefinedItem ? end : pos + hdr.len;
      if (itemEnd > end) throw new Error('truncated sequence item');
      const seenItemTags = new Set();
      const itemFields = captureSource ? new Map() : null;
      let sawItemDelim = false;
      while (pos < itemEnd) {
        const inner = readHeader(seqImplicit);
        if (!inner) break;
        if (inner.g === 0xFFFE && inner.e === 0xE00D) {
          if (undefinedItem) {
            sawItemDelim = true;
            break;
          }
          throw new Error('unexpected Item Delimitation Item inside defined-length sequence item');
        }
        const innerKey = tagKey(inner.g, inner.e);
        if (seenItemTags.has(innerKey)) throw new Error(`duplicate DICOM tag (${innerKey}) inside sequence`);
        seenItemTags.add(innerKey);
        out.nestedTags.push([parentTag, innerKey]);
        if (inner.g % 2 === 1) out.hasPrivateTags = true;
        const isNestedSq = inner.vr === 'SQ'
          || inner.len === 0xFFFFFFFF
          || (seqImplicit && (STANDARD_SQ_TAGS.has(innerKey) || (pos + inner.len <= itemEnd && looksLikeImplicitSequence(buf.subarray(pos, pos + inner.len)))));
        if (isNestedSq) {
          const nestedStart = pos;
          const childImplicit = seqImplicit || (inner.vr === 'UN' && inner.len === 0xFFFFFFFF);
          parseSeq(innerKey, inner.len, false, childImplicit, depth + 1);
          if (itemFields) itemFields.set(innerKey, buf.subarray(nestedStart, pos).toString('hex'));
          continue;
        }
        if (pos + inner.len > itemEnd) throw new Error('truncated sequence element');
        const val = buf.subarray(pos, pos + inner.len);
        if (captureSource) {
          if (inner.g === 0x0008 && inner.e === 0x1155) {
            const uid = asciiTrim(val);
            if (uid) out.sourceImageSopUids.push(uid);
          }
          itemFields.set(innerKey, trimDicomPadding(val).toString('hex'));
        }
        pos += inner.len;
      }
      if (undefinedItem && !sawItemDelim) {
        throw new Error('unterminated undefined-length DICOM sequence item');
      }
      if (itemFields) {
        out.sourceImageItems.push([...itemFields.entries()].sort(([a], [b]) => a.localeCompare(b)));
      }
    }
    if (seqLen === 0xFFFFFFFF) {
      throw new Error('unterminated undefined-length DICOM sequence');
    }
  };

  // File Meta group 0002.
  while (pos < buf.length) {
    const save = pos;
    const hdr = readHeader(false);
    if (!hdr) break;
    if (hdr.g !== 0x0002) {
      pos = save;
      break;
    }
    const metaKey = tagKey(hdr.g, hdr.e);
    if (out.topLevelTags.has(metaKey)) throw new Error(`duplicate DICOM file meta tag (${metaKey})`);
    out.topLevelTags.add(metaKey);
    if (hdr.len === 0xFFFFFFFF || pos + hdr.len > buf.length) throw new Error('invalid file meta element');
    if (hdr.e === 0x0002) metaSopClass = asciiTrim(buf.subarray(pos, pos + hdr.len));
    else if (hdr.e === 0x0003) metaSopInstance = asciiTrim(buf.subarray(pos, pos + hdr.len));
    else if (hdr.e === 0x0010) {
      out.transferSyntaxUid = asciiTrim(buf.subarray(pos, pos + hdr.len));
      if (out.transferSyntaxUid === TS_IMPLICIT_VR_LE) implicit = true;
    }
    pos += hdr.len;
  }

  // Dataset.
  let charset = 'ascii';
  while (pos < buf.length) {
    const hdr = readHeader(implicit);
    if (!hdr) break;
    if (hdr.g === 0xFFFE) continue;
    const key = tagKey(hdr.g, hdr.e);
    if (out.topLevelTags.has(key)) throw new Error(`duplicate DICOM tag (${key}) in dataset`);
    out.topLevelTags.add(key);
    if (hdr.g % 2 === 1) out.hasPrivateTags = true;
    if (hdr.g === 0x7FE0 && hdr.e === 0x0010) {
      out.hasPixelData = true;
      if (hdr.len === 0xFFFFFFFF) {
        let total = 0;
        while (pos < buf.length) {
          const frag = readHeader(true);
          if (!frag) throw new Error('unterminated encapsulated pixel data');
          if (frag.g === 0xFFFE && frag.e === 0xE0DD) break;
          if (frag.g !== 0xFFFE || frag.e !== 0xE000 || pos + frag.len > buf.length) {
            throw new Error('invalid encapsulated pixel fragment');
          }
          total += frag.len;
          pos += frag.len;
        }
        out.pixelDataBytes = total;
      } else {
        if (pos + hdr.len > buf.length) throw new Error('truncated pixel data');
        out.pixelDataOffset = pos;
        out.pixelDataBytes = hdr.len;
        pos += hdr.len;
      }
      continue;
    }
    const isSeq = hdr.vr === 'SQ'
      || hdr.len === 0xFFFFFFFF
      || (implicit && (STANDARD_SQ_TAGS.has(key) || (pos + hdr.len <= buf.length && looksLikeImplicitSequence(buf.subarray(pos, pos + hdr.len)))));
    if (isSeq) {
      const seqStart = pos;
      const seqImplicit = implicit || (hdr.vr === 'UN' && hdr.len === 0xFFFFFFFF);
      parseSeq(key, hdr.len, key === '0008,2112', seqImplicit);
      if (hdr.g >= 0x0008) {
        out.datasetElements.set(key, buf.subarray(seqStart, pos));
      }
      continue;
    }
    if (pos + hdr.len > buf.length) throw new Error(`truncated DICOM element ${key}`);
    const v = buf.subarray(pos, pos + hdr.len);
    if (hdr.g >= 0x0008) {
      out.datasetElements.set(key, v);
    }
    if (key === '0008,0005') {
      charset = parseSpecificCharset(v);
      out.specificCharacterSet = asciiTrim(v);
    } else if (key === '0008,0008') out.imageType = asciiTrim(v).split('\\').map(s => s.trim()).filter(Boolean);
    else if (key === '0008,0016') out.sopClassUid = asciiTrim(v);
    else if (key === '0008,0018') out.sopInstanceUid = asciiTrim(v);
    else if (key === '0008,0020') out.studyDate = asciiTrim(v);
    else if (key === '0008,0050') out.originalAttributes.accessionNumber = decodeTextByCharset(v, charset);
    else if (key === '0008,0060') out.modality = asciiTrim(v);
    else if (key === '0008,0070') out.manufacturer = decodeTextByCharset(v, charset);
    else if (key === '0008,0080') out.institutionName = decodeTextByCharset(v, charset);
    else if (key === '0008,1010') out.stationName = decodeTextByCharset(v, charset);
    else if (key === '0008,1030') out.studyDescription = decodeTextByCharset(v, charset);
    else if (key === '0008,103e') out.seriesDescription = decodeTextByCharset(v, charset);
    else if (key === '0008,2111') out.derivationDescription = decodeTextByCharset(v, charset);
    else if (key === '0010,0010') out.originalAttributes.patientName = decodeTextByCharset(v, charset);
    else if (key === '0010,0020') out.patientId = decodeTextByCharset(v, charset);
    else if (key === '0010,0021') out.issuerOfPatientId = decodeTextByCharset(v, charset);
    else if (key === '0010,0030') out.originalAttributes.patientBirthDate = asciiTrim(v);
    else if (key === '0010,0040') out.originalAttributes.patientSex = asciiTrim(v);
    else if (key === '0018,0050') {
      const n = parseStrictFloat(v);
      if (n !== null) out.sliceThickness = n;
      else out.invalidNumericTags.push('SliceThickness');
    } else if (key === '0018,0088') {
      const n = parseStrictFloat(v);
      if (n !== null) out.spacingBetweenSlices = n;
      else out.invalidNumericTags.push('SpacingBetweenSlices');
    } else if (key === '0018,1020') out.softwareVersions = decodeTextByCharset(v, charset);
    else if (key === '0020,000d') out.studyInstanceUid = asciiTrim(v);
    else if (key === '0020,000e') out.seriesInstanceUid = asciiTrim(v);
    else if (key === '0020,0011') {
      const n = Number.parseInt(asciiTrim(v), 10);
      if (Number.isFinite(n)) out.seriesNumber = n;
    } else if (key === '0020,0013') {
      const n = Number.parseInt(asciiTrim(v), 10);
      if (Number.isFinite(n)) out.instanceNumber = n;
    } else if (key === '0020,0032') {
      const a = parseStrictDsVec(v, 3);
      if (a) out.imagePositionPatient = a;
      else out.invalidNumericTags.push('ImagePositionPatient');
    } else if (key === '0020,0037') {
      const a = parseStrictDsVec(v, 6);
      if (a) out.imageOrientationPatient = a;
      else out.invalidNumericTags.push('ImageOrientationPatient');
    } else if (key === '0020,0052') out.frameOfReferenceUid = asciiTrim(v);
    else if (key === '0028,0002' && v.length >= 2) out.samplesPerPixel = v.readUInt16LE(0);
    else if (key === '0028,0004') out.photometricInterpretation = asciiTrim(v);
    else if (key === '0028,0008') {
      const n = Number(asciiTrim(v));
      if (!Number.isInteger(n) || n !== 1) {
        throw new Error(`unsupported multiframe DICOM (NumberOfFrames=${asciiTrim(v)}; only classic single-frame is supported)`);
      }
      out.numberOfFrames = 1;
    } else if (key === '0028,0010' && v.length >= 2) out.rows = v.readUInt16LE(0);
    else if (key === '0028,0011' && v.length >= 2) out.columns = v.readUInt16LE(0);
    else if (key === '0028,0030') {
      const a = parseStrictDsVec(v, 2);
      if (a) out.pixelSpacing = a;
      else out.invalidNumericTags.push('PixelSpacing');
    } else if (key === '0028,0100' && v.length >= 2) out.bitsAllocated = v.readUInt16LE(0);
    else if (key === '0028,0101' && v.length >= 2) out.bitsStored = v.readUInt16LE(0);
    else if (key === '0028,0102' && v.length >= 2) out.highBit = v.readUInt16LE(0);
    else if (key === '0028,0103' && v.length >= 2) out.pixelRepresentation = v.readUInt16LE(0);
    else if (key === '0028,1052') {
      const n = parseStrictFloat(v);
      if (n !== null) out.rescaleIntercept = n;
      else out.invalidNumericTags.push('RescaleIntercept');
    } else if (key === '0028,1053') {
      const n = parseStrictFloat(v);
      if (n !== null) out.rescaleSlope = n;
      else out.invalidNumericTags.push('RescaleSlope');
    } else if (key === '0028,1054') out.rescaleType = asciiTrim(v);
    pos += hdr.len;
  }

  if (!isValidUid(out.sopInstanceUid)) throw new Error('missing or invalid SOPInstanceUID');
  if (!isValidUid(out.seriesInstanceUid)) throw new Error('missing or invalid SeriesInstanceUID');
  if (!isValidUid(out.studyInstanceUid)) throw new Error('missing or invalid StudyInstanceUID');
  if (!isValidUid(out.sopClassUid)) throw new Error('missing or invalid SOPClassUID');
  if (metaSopInstance !== null && metaSopInstance !== out.sopInstanceUid) {
    throw new Error('MediaStorageSOPInstanceUID does not match SOPInstanceUID');
  }
  if (metaSopClass !== null && metaSopClass !== out.sopClassUid) {
    throw new Error('MediaStorageSOPClassUID does not match SOPClassUID');
  }
  if (out.hasPixelData && (out.transferSyntaxUid === TS_EXPLICIT_VR_LE || out.transferSyntaxUid === TS_IMPLICIT_VR_LE)) {
    if (!out.rows || !out.columns || !out.samplesPerPixel || !out.bitsAllocated) {
      throw new Error('invalid image pixel dimensions or bits allocated');
    }
    const expected = out.rows * out.columns * out.samplesPerPixel * Math.ceil(out.bitsAllocated / 8);
    const maxExpected = expected + (expected % 2);
    if (out.pixelDataBytes < expected) {
      throw new Error(`pixel data truncated (${out.pixelDataBytes} < ${expected})`);
    }
    if (out.pixelDataBytes > maxExpected) {
      throw new Error(`pixel data has unexpected trailing bytes (${out.pixelDataBytes} > ${maxExpected})`);
    }
  }
  return out;
}

export const IMMUTABLE_READBACK_ATTRIBUTES = [
  'SOPClassUID',
  'SOPInstanceUID',
  'SeriesInstanceUID',
  'StudyInstanceUID',
  'PatientID',
  'IssuerOfPatientID',
  'Modality',
  'FrameOfReferenceUID',
  'Rows',
  'Columns',
  'SamplesPerPixel',
  'PhotometricInterpretation',
  'BitsAllocated',
  'BitsStored',
  'HighBit',
  'PixelRepresentation',
  'PixelSpacing',
  'ImagePositionPatient',
  'ImageOrientationPatient',
  'SliceThickness',
  'SpacingBetweenSlices',
  'RescaleSlope',
  'RescaleIntercept',
  'RescaleType',
  'ImageType',
  'SourceImageSequence',
  'PixelData',
];

export const COERCIBLE_READBACK_ATTRIBUTES = [
  'PatientName',
  'PatientBirthDate',
  'PatientSex',
  'AccessionNumber',
  'SpecificCharacterSet',
  'StudyDate',
  'StudyTime',
  'StudyDescription',
  'ReferringPhysicianName',
  'SeriesDate',
  'SeriesTime',
  'SeriesDescription',
  'SeriesNumber',
  'InstanceNumber',
  'Manufacturer',
  'ManufacturerModelName',
  'InstitutionName',
  'StationName',
  'SoftwareVersions',
  'DerivationDescription',
  'WindowCenter',
  'WindowWidth',
  'TransferSyntaxUID',
  'PrivateTags',
];

const ORIENTATION_COSINE_TOLERANCE = 1e-4;

const EXPLICIT_IMMUTABLE_TAG_NAMES = new Map([
  ['0008,0008', 'ImageType'],
  ['0008,0016', 'SOPClassUID'],
  ['0008,0018', 'SOPInstanceUID'],
  ['0008,0060', 'Modality'],
  ['0008,2112', 'SourceImageSequence'],
  ['0010,0020', 'PatientID'],
  ['0010,0021', 'IssuerOfPatientID'],
  ['0018,0050', 'SliceThickness'],
  ['0018,0088', 'SpacingBetweenSlices'],
  ['0020,000d', 'StudyInstanceUID'],
  ['0020,000e', 'SeriesInstanceUID'],
  ['0020,0032', 'ImagePositionPatient'],
  ['0020,0037', 'ImageOrientationPatient'],
  ['0020,0052', 'FrameOfReferenceUID'],
  ['0028,0002', 'SamplesPerPixel'],
  ['0028,0004', 'PhotometricInterpretation'],
  ['0028,0010', 'Rows'],
  ['0028,0011', 'Columns'],
  ['0028,0030', 'PixelSpacing'],
  ['0028,0100', 'BitsAllocated'],
  ['0028,0101', 'BitsStored'],
  ['0028,0102', 'HighBit'],
  ['0028,0103', 'PixelRepresentation'],
  ['0028,1052', 'RescaleIntercept'],
  ['0028,1053', 'RescaleSlope'],
  ['0028,1054', 'RescaleType'],
]);
const EXPLICIT_IMMUTABLE_TAGS = new Set(EXPLICIT_IMMUTABLE_TAG_NAMES.keys());

const COERCIBLE_TAG_MAP = new Map([
  ['0008,0005', 'SpecificCharacterSet'],
  ['0008,0020', 'StudyDate'],
  ['0008,0021', 'SeriesDate'],
  ['0008,0030', 'StudyTime'],
  ['0008,0031', 'SeriesTime'],
  ['0008,0050', 'AccessionNumber'],
  ['0008,0070', 'Manufacturer'],
  ['0008,0080', 'InstitutionName'],
  ['0008,0090', 'ReferringPhysicianName'],
  ['0008,1010', 'StationName'],
  ['0008,1030', 'StudyDescription'],
  ['0008,103e', 'SeriesDescription'],
  ['0008,1090', 'ManufacturerModelName'],
  ['0008,2111', 'DerivationDescription'],
  ['0010,0010', 'PatientName'],
  ['0010,0030', 'PatientBirthDate'],
  ['0010,0040', 'PatientSex'],
  ['0018,1020', 'SoftwareVersions'],
  ['0020,0011', 'SeriesNumber'],
  ['0020,0013', 'InstanceNumber'],
  ['0028,1050', 'WindowCenter'],
  ['0028,1051', 'WindowWidth'],
]);

export function decodeScaledPixels(input, parsed) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input);
  if (!parsed.hasPixelData) throw new Error('DICOM object has no PixelData');
  if (parsed.transferSyntaxUid !== TS_EXPLICIT_VR_LE && parsed.transferSyntaxUid !== TS_IMPLICIT_VR_LE) {
    throw new Error('unsupported transfer syntax for read-back pixel decode');
  }
  if (parsed.pixelDataOffset === null) {
    throw new Error('compressed or undefined-length PixelData not supported for read-back');
  }
  const bitsAlloc = parsed.bitsAllocated;
  if (bitsAlloc !== 8 && bitsAlloc !== 16) {
    throw new Error(`unsupported BitsAllocated=${bitsAlloc} for read-back pixel decode`);
  }
  const bitsStored = parsed.bitsStored ?? bitsAlloc;
  if (bitsStored <= 0 || bitsStored > bitsAlloc) {
    throw new Error(`invalid BitsStored=${bitsStored} for BitsAllocated=${bitsAlloc}`);
  }
  const highBit = parsed.highBit ?? (bitsStored - 1);
  if (highBit < bitsStored - 1 || highBit >= bitsAlloc) {
    throw new Error(`invalid HighBit=${highBit} for BitsStored=${bitsStored}, BitsAllocated=${bitsAlloc}`);
  }
  const count = parsed.rows * parsed.columns * parsed.samplesPerPixel;
  const bytesPerSample = bitsAlloc / 8;
  const needed = count * bytesPerSample;
  if (parsed.pixelDataOffset + needed > buf.length || needed > parsed.pixelDataBytes) {
    throw new Error('pixel data truncated during read-back decode');
  }
  const shift = highBit + 1 - bitsStored;
  const mask = (1 << bitsStored) - 1;
  const signBit = 1 << (bitsStored - 1);
  const signedMod = 1 << bitsStored;
  const signed = parsed.pixelRepresentation === 1;
  const slope = parsed.rescaleSlope ?? 1.0;
  const intercept = parsed.rescaleIntercept ?? 0.0;
  if (!Number.isFinite(slope) || !Number.isFinite(intercept)) {
    throw new Error('non-finite RescaleSlope or RescaleIntercept during read-back decode');
  }
  const out = new Float64Array(count);
  for (let i = 0; i < count; i += 1) {
    const word = bitsAlloc === 16
      ? buf.readUInt16LE(parsed.pixelDataOffset + i * 2)
      : buf[parsed.pixelDataOffset + i];
    const masked = (word >>> shift) & mask;
    const sample = signed && (masked & signBit) !== 0 ? masked - signedMod : masked;
    const v = sample * slope + intercept;
    if (!Number.isFinite(v)) {
      throw new Error('non-finite scaled pixel value during read-back decode');
    }
    out[i] = v;
  }
  return out;
}

export function compareReadBack(sealedBytes, remoteBytes, allowedCoercions = [], pixelTol = 1e-3, geomTolMm = 1e-3) {
  const coercions = [];
  const escalations = [];
  let maxPixelDelta = 0;
  let maxGeometryDeltaMm = 0;
  let sealed;
  let remote;
  try {
    sealed = parseDicom(sealedBytes);
  } catch (err) {
    escalations.push({ attribute: 'LocalObject', kind: 'local-unparseable', detail: err.message });
    return { verified: false, maxPixelDelta, maxGeometryDeltaMm, coercions, escalations };
  }
  try {
    remote = parseDicom(remoteBytes);
  } catch {
    escalations.push({ attribute: 'RemoteObject', kind: 'remote-unparseable', detail: 'read-back DICOM object could not be parsed' });
    return { verified: false, maxPixelDelta, maxGeometryDeltaMm, coercions, escalations };
  }

  const escalate = (attribute, kind, detail) => escalations.push({ attribute, kind, detail });
  for (const attr of sealed.invalidNumericTags) {
    escalate(attr, 'invalid-numeric-attribute', 'sealed object contains non-finite or malformed numeric attribute');
  }
  for (const attr of remote.invalidNumericTags) {
    escalate(attr, 'invalid-numeric-attribute', 'read-back object contains non-finite or malformed numeric attribute');
  }

  // Presence parity for every skip-listed immutable tag (catches dropped required tags
  // such as BitsAllocated/SamplesPerPixel/PixelRepresentation whose defaults would match).
  for (const [tag, attrName] of EXPLICIT_IMMUTABLE_TAG_NAMES.entries()) {
    if (sealed.datasetElements.has(tag) !== remote.datasetElements.has(tag)) {
      escalate(attrName, 'immutable-attribute-presence-mismatch', `${attrName} added or removed on read-back`);
    }
  }

  if (sealed.sopClassUid !== remote.sopClassUid) escalate('SOPClassUID', 'identity-mismatch', 'SOPClassUID differs on read-back');
  if (sealed.sopInstanceUid !== remote.sopInstanceUid) escalate('SOPInstanceUID', 'identity-mismatch', 'SOPInstanceUID differs on read-back');
  if (sealed.seriesInstanceUid !== remote.seriesInstanceUid) escalate('SeriesInstanceUID', 'identity-mismatch', 'SeriesInstanceUID differs on read-back');
  if (sealed.studyInstanceUid !== remote.studyInstanceUid) escalate('StudyInstanceUID', 'identity-mismatch', 'StudyInstanceUID differs on read-back');
  if (sealed.patientId !== remote.patientId) escalate('PatientID', 'identity-mismatch', 'PatientID differs on read-back');
  if (sealed.issuerOfPatientId !== remote.issuerOfPatientId) escalate('IssuerOfPatientID', 'identity-mismatch', 'IssuerOfPatientID differs on read-back');
  if (sealed.modality.toLowerCase() !== remote.modality.toLowerCase()) escalate('Modality', 'identity-mismatch', 'Modality differs on read-back');
  if (sealed.frameOfReferenceUid !== remote.frameOfReferenceUid) escalate('FrameOfReferenceUID', 'geometry-mismatch', 'FrameOfReferenceUID differs on read-back');
  if (sealed.rows !== remote.rows || sealed.columns !== remote.columns || sealed.samplesPerPixel !== remote.samplesPerPixel) {
    escalate('ImageMatrix', 'geometry-mismatch', `matrix ${sealed.rows}x${sealed.columns}x${sealed.samplesPerPixel} vs ${remote.rows}x${remote.columns}x${remote.samplesPerPixel}`);
  }
  if (sealed.photometricInterpretation.toLowerCase() !== remote.photometricInterpretation.toLowerCase()) {
    escalate('PhotometricInterpretation', 'pixel-mismatch', 'PhotometricInterpretation differs on read-back');
  }
  if (sealed.bitsAllocated !== remote.bitsAllocated) escalate('BitsAllocated', 'pixel-mismatch', 'BitsAllocated differs on read-back');
  if (sealed.bitsStored !== remote.bitsStored) escalate('BitsStored', 'pixel-mismatch', 'BitsStored differs on read-back');
  if (sealed.highBit !== remote.highBit) escalate('HighBit', 'pixel-mismatch', 'HighBit differs on read-back');
  if (sealed.pixelRepresentation !== remote.pixelRepresentation) escalate('PixelRepresentation', 'pixel-mismatch', 'PixelRepresentation differs on read-back');
  if (JSON.stringify(sealed.imageType) !== JSON.stringify(remote.imageType)) {
    escalate('ImageType', 'derivation-mismatch', 'ImageType differs on read-back');
  }

  const checkExactScalar = (attr, kind, a, b, tol) => {
    if (a !== null && b !== null) {
      const d = Math.abs(a - b);
      if (!Number.isFinite(d) || d > tol) {
        escalate(attr, kind, `${attr} differs on read-back`);
      }
    } else if (a !== null || b !== null) {
      escalate(attr, kind, `${attr} missing or added on read-back`);
    }
  };
  checkExactScalar('RescaleSlope', 'units-mismatch', sealed.rescaleSlope, remote.rescaleSlope, 1e-9);
  checkExactScalar('RescaleIntercept', 'units-mismatch', sealed.rescaleIntercept, remote.rescaleIntercept, 1e-9);
  if (sealed.rescaleType.toLowerCase() !== remote.rescaleType.toLowerCase()) {
    // Do NOT echo arbitrary remote free text into transfer snapshots/audit.
    escalate('RescaleType', 'units-mismatch', 'RescaleType differs on read-back');
  }

  const checkMmVec = (attr, a, b) => {
    if (a && b && a.length === b.length) {
      let maxD = 0;
      let nonFinite = false;
      for (let i = 0; i < a.length; i += 1) {
        const d = Math.abs(a[i] - b[i]);
        if (!Number.isFinite(d)) {
          nonFinite = true;
          break;
        }
        if (d > maxD) maxD = d;
      }
      if (nonFinite) {
        escalate(attr, 'geometry-mismatch', `${attr} contains non-finite value`);
      } else {
        if (maxD > maxGeometryDeltaMm) maxGeometryDeltaMm = maxD;
        if (maxD > geomTolMm) escalate(attr, 'geometry-mismatch', `max delta ${maxD.toFixed(6)} exceeds tolerance ${geomTolMm}`);
      }
    } else if (a || b) {
      escalate(attr, 'geometry-mismatch', `${attr} missing or altered on read-back`);
    }
  };
  checkMmVec('ImagePositionPatient', sealed.imagePositionPatient, remote.imagePositionPatient);
  checkMmVec('PixelSpacing', sealed.pixelSpacing, remote.pixelSpacing);

  // Unitless direction cosines use a dedicated angular/cosine tolerance, NOT geometryToleranceMm!
  if (sealed.imageOrientationPatient && remote.imageOrientationPatient) {
    let maxCosD = 0;
    let nonFinite = false;
    for (let i = 0; i < 6; i += 1) {
      const d = Math.abs(sealed.imageOrientationPatient[i] - remote.imageOrientationPatient[i]);
      if (!Number.isFinite(d)) {
        nonFinite = true;
        break;
      }
      if (d > maxCosD) maxCosD = d;
    }
    if (nonFinite || maxCosD > ORIENTATION_COSINE_TOLERANCE) {
      escalate('ImageOrientationPatient', 'geometry-mismatch', `direction cosine delta ${maxCosD.toFixed(6)} exceeds tolerance ${ORIENTATION_COSINE_TOLERANCE}`);
    }
  } else if (sealed.imageOrientationPatient || remote.imageOrientationPatient) {
    escalate('ImageOrientationPatient', 'geometry-mismatch', 'ImageOrientationPatient missing or altered on read-back');
  }

  const checkMmScalar = (attr, a, b) => {
    if (a !== null && b !== null) {
      const d = Math.abs(a - b);
      if (!Number.isFinite(d)) {
        escalate(attr, 'geometry-mismatch', `${attr} contains non-finite value`);
      } else {
        if (d > maxGeometryDeltaMm) maxGeometryDeltaMm = d;
        if (d > geomTolMm) escalate(attr, 'geometry-mismatch', `delta ${d.toFixed(6)} exceeds tolerance ${geomTolMm}`);
      }
    } else if (a !== null || b !== null) {
      escalate(attr, 'geometry-mismatch', `${attr} missing or altered on read-back`);
    }
  };
  checkMmScalar('SliceThickness', sealed.sliceThickness, remote.sliceThickness);
  checkMmScalar('SpacingBetweenSlices', sealed.spacingBetweenSlices, remote.spacingBetweenSlices);

  const sealedItems = sealed.sourceImageItems.map(item => JSON.stringify(item)).sort();
  const remoteItems = remote.sourceImageItems.map(item => JSON.stringify(item)).sort();
  if (JSON.stringify(sealedItems) !== JSON.stringify(remoteItems)) {
    escalate('SourceImageSequence', 'reference-mismatch', `source image sequence items differ (sealed ${sealedItems.length} vs read-back ${remoteItems.length})`);
  }

  try {
    const sp = decodeScaledPixels(sealedBytes, sealed);
    const rp = decodeScaledPixels(remoteBytes, remote);
    if (sp.length !== rp.length) {
      escalate('PixelData', 'pixel-mismatch', `pixel count ${sp.length} vs ${rp.length}`);
    } else {
      let maxD = 0;
      let nonFinite = false;
      for (let i = 0; i < sp.length; i += 1) {
        const d = Math.abs(sp[i] - rp[i]);
        if (!Number.isFinite(d)) {
          nonFinite = true;
          break;
        }
        if (d > maxD) maxD = d;
      }
      if (nonFinite) {
        escalate('PixelData', 'pixel-mismatch', 'non-finite pixel delta on read-back');
      } else {
        maxPixelDelta = maxD;
        if (maxD > pixelTol) {
          escalate('PixelData', 'pixel-mismatch', `max physical pixel delta ${maxD.toFixed(6)} exceeds tolerance ${pixelTol}`);
        }
      }
    }
  } catch {
    escalate('PixelData', 'pixel-decode-error', 'read-back pixel data could not be decoded');
  }

  const allowedSet = new Set(allowedCoercions.map(a => String(a).trim().toLowerCase()));
  const recordCoercible = attribute => {
    if (allowedSet.has(attribute.toLowerCase())) {
      coercions.push({ attribute, kind: 'permitted-coercion', detail: 'attribute coerced within destination allowedCoercions policy' });
    } else {
      escalations.push({ attribute, kind: 'unexpected-coercion', detail: 'attribute altered outside destination allowedCoercions policy' });
    }
  };

  if (sealed.transferSyntaxUid !== remote.transferSyntaxUid) {
    recordCoercible('TransferSyntaxUID');
  }

  const allTags = [...new Set([...sealed.datasetElements.keys(), ...remote.datasetElements.keys()])].sort();
  let privateTagsChanged = false;
  for (const tag of allTags) {
    if (EXPLICIT_IMMUTABLE_TAGS.has(tag)) continue;
    const sRaw = sealed.datasetElements.get(tag);
    const rRaw = remote.datasetElements.get(tag);
    const sTrim = sRaw ? trimDicomPadding(sRaw) : null;
    const rTrim = rRaw ? trimDicomPadding(rRaw) : null;
    if (sTrim && rTrim && sTrim.equals(rTrim)) continue;
    const group = Number.parseInt(tag.slice(0, 4), 16);
    if (group % 2 === 1) {
      privateTagsChanged = true;
      continue;
    }
    const coercibleName = COERCIBLE_TAG_MAP.get(tag);
    if (coercibleName) {
      recordCoercible(coercibleName);
    } else {
      escalations.push({
        attribute: `(${tag.toUpperCase()})`,
        kind: 'unexpected-tag-change',
        detail: 'dataset attribute added, removed, or altered on read-back',
      });
    }
  }
  if (privateTagsChanged || remote.hasPrivateTags !== sealed.hasPrivateTags) {
    recordCoercible('PrivateTags');
  }

  return { verified: escalations.length === 0, maxPixelDelta, maxGeometryDeltaMm, coercions, escalations };
}
