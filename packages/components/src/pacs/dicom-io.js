// Pure-JS, zero-dependency DICOM Part 10 parser & Explicit-VR-LE writer for
// classic single-frame MR, multi-frame BINARY DICOM SEG, and TID 1500 SR PACS
// workflows (browser + Node ESM compatible).
// See docs/architecture/pacs-transfer-protocol.md for the contract.

export const TS_IMPLICIT_VR_LE = '1.2.840.10008.1.2';
export const TS_EXPLICIT_VR_LE = '1.2.840.10008.1.2.1';
export const SOP_MR_IMAGE_STORAGE = '1.2.840.10008.5.1.4.1.1.4';
export const SOP_SEG_STORAGE = '1.2.840.10008.5.1.4.1.1.66.4';
export const SOP_ENHANCED_SR_STORAGE = '1.2.840.10008.5.1.4.1.1.88.22';
export const SOP_COMPREHENSIVE_SR_STORAGE = '1.2.840.10008.5.1.4.1.1.88.33';
export const IMPLEMENTATION_CLASS_UID = '1.2.826.0.1.3680043.10.1125.1';
export const IMPLEMENTATION_VERSION_NAME = 'NEURODESK_PACS_1';

const VR_LONG = new Set(['OB', 'OD', 'OF', 'OL', 'OV', 'OW', 'SQ', 'SV', 'UC', 'UN', 'UR', 'UT']);
const VR_ZERO_PAD = new Set(['UI', 'OB', 'OW', 'OF', 'OD', 'OL', 'OV', 'UN']);

const STANDARD_SQ_TAGS = new Set([
  '0008,1110', '0008,1111', '0008,1115', '0008,1120', '0008,1140', '0008,114a',
  '0008,1199', '0008,2112', '0008,2218', '0008,9124', '0008,9215',
  '0010,0024', '0010,1002',
  '0020,9111', '0020,9113', '0020,9116', '0020,9221', '0020,9222',
  '0028,9110',
  '0040,0275', '0040,08ea', '0040,a043', '0040,a168', '0040,a170',
  '0040,a300', '0040,a372', '0040,a375', '0040,a504', '0040,a730',
  '0062,0002', '0062,0003', '0062,000a', '0062,000f',
  '5200,9229', '5200,9230',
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

export const ALLOWED_SEG_TAGS = new Set([
  '0002,0000', '0002,0001', '0002,0002', '0002,0003', '0002,0010', '0002,0012', '0002,0013', '0002,0016',
  '0008,0005', '0008,0008', '0008,0016', '0008,0018', '0008,0020', '0008,0021', '0008,0023',
  '0008,0030', '0008,0031', '0008,0033', '0008,0050', '0008,0060', '0008,0070', '0008,0090',
  '0008,1030', '0008,103e', '0008,1090', '0008,1115',
  '0010,0010', '0010,0020', '0010,0021', '0010,0030', '0010,0040',
  '0018,1000', '0018,1020',
  '0020,000d', '0020,000e', '0020,0010', '0020,0011', '0020,0013', '0020,0052', '0020,1040',
  '0020,9221', '0020,9222',
  '0028,0002', '0028,0004', '0028,0008', '0028,0010', '0028,0011',
  '0028,0100', '0028,0101', '0028,0102', '0028,0103', '0028,2110',
  '0062,0001', '0062,0002',
  '0070,0080', '0070,0081', '0070,0084',
  '5200,9229', '5200,9230',
  '7fe0,0010',
]);

const CODE_SEQ_TAGS = new Set(['0008,0100', '0008,0102', '0008,0104']);

export const ALLOWED_SEG_NESTED_TAGS = new Map([
  ['0008,1115', new Set(['0008,114a', '0020,000e'])],
  ['0008,114a', new Set(['0008,1150', '0008,1155'])],
  ['0020,9221', new Set(['0020,9164'])],
  ['0020,9222', new Set(['0020,9164', '0020,9165', '0020,9167'])],
  ['0062,0002', new Set([
    '0008,2218', '0062,0003', '0062,0004', '0062,0005', '0062,0006',
    '0062,0008', '0062,0009', '0062,000d', '0062,000f', '0062,0020', '0062,0021',
  ])],
  ['0062,0003', CODE_SEQ_TAGS],
  ['0062,000f', CODE_SEQ_TAGS],
  ['0008,2218', CODE_SEQ_TAGS],
  ['5200,9229', new Set(['0020,9116', '0028,9110'])],
  ['5200,9230', new Set(['0008,9124', '0020,9111', '0020,9113', '0062,000a'])],
  ['0020,9116', new Set(['0020,0037'])],
  ['0028,9110', new Set(['0018,0050', '0018,0088', '0028,0030'])],
  ['0020,9111', new Set(['0020,9056', '0020,9057', '0020,9157'])],
  ['0020,9113', new Set(['0020,0032'])],
  ['0062,000a', new Set(['0062,000b'])],
  ['0008,9124', new Set(['0008,2111', '0008,2112', '0008,9215'])],
  ['0008,9215', CODE_SEQ_TAGS],
  ['0008,2112', new Set(['0008,1150', '0008,1155', '0008,1160', '0028,135a', '0040,a170'])],
  ['0040,a170', CODE_SEQ_TAGS],
]);

export const ALLOWED_SR_TAGS = new Set([
  '0002,0000', '0002,0001', '0002,0002', '0002,0003', '0002,0010', '0002,0012', '0002,0013', '0002,0016',
  '0008,0005', '0008,0016', '0008,0018', '0008,0020', '0008,0021', '0008,0023',
  '0008,0030', '0008,0031', '0008,0033', '0008,0050', '0008,0060', '0008,0070', '0008,0090',
  '0008,1030', '0008,103e', '0008,1090', '0008,1111',
  '0010,0010', '0010,0020', '0010,0021', '0010,0030', '0010,0040',
  '0018,1000', '0018,1020',
  '0020,000d', '0020,000e', '0020,0010', '0020,0011', '0020,0013',
  '0040,a040', '0040,a043', '0040,a050', '0040,a372', '0040,a375',
  '0040,a491', '0040,a493', '0040,a504', '0040,a730',
]);

export const ALLOWED_SR_NESTED_TAGS = new Map([
  ['0008,1111', new Set(['0008,1150', '0008,1155'])],
  ['0040,a043', CODE_SEQ_TAGS],
  ['0040,a168', CODE_SEQ_TAGS],
  ['0040,08ea', CODE_SEQ_TAGS],
  ['0040,a372', CODE_SEQ_TAGS],
  ['0040,a504', new Set(['0008,0105', '0040,db00'])],
  ['0040,a375', new Set(['0008,1115', '0020,000d'])],
  ['0008,1115', new Set(['0008,1199', '0020,000e'])],
  ['0008,1199', new Set(['0008,1150', '0008,1155', '0008,1160', '0062,000b'])],
  ['0040,a300', new Set(['0040,08ea', '0040,a161', '0040,a30a'])],
  ['0040,a730', new Set([
    '0008,1199', '0040,a010', '0040,a040', '0040,a043', '0040,a050',
    '0040,a123', '0040,a124', '0040,a160', '0040,a168', '0040,a300', '0040,a730',
  ])],
]);

export function isAllowedSegNestedTag(parentTag, childTag) {
  return Boolean(ALLOWED_SEG_NESTED_TAGS.get(parentTag)?.has(childTag));
}

export function isAllowedSrNestedTag(parentTag, childTag) {
  return Boolean(ALLOWED_SR_NESTED_TAGS.get(parentTag)?.has(childTag));
}

const UTF8_STRICT = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const UTF8_ENCODER = new TextEncoder();

export function toUint8Array(input) {
  if (input instanceof Uint8Array) return input;
  if (input instanceof ArrayBuffer) return new Uint8Array(input);
  if (ArrayBuffer.isView(input)) return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  throw new Error('Expected Uint8Array or ArrayBuffer');
}

export function tagKey(group, elem) {
  return `${group.toString(16).padStart(4, '0')},${elem.toString(16).padStart(4, '0')}`;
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

export function parseSpecificCharset(bytes) {
  const chars = new Array(bytes.length);
  for (let i = 0; i < bytes.length; i += 1) {
    if (bytes[i] >= 0x80 || bytes[i] === 0x1b) {
      throw new Error('Invalid non-ASCII byte in SpecificCharacterSet (0008,0005)');
    }
    chars[i] = String.fromCharCode(bytes[i]);
  }
  const raw = chars.join('').replace(/^[\0 ]+|[\0 ]+$/g, '');
  if (!raw) return { term: '', mode: 'ascii' };
  const terms = raw.split('\\').map(s => s.trim());
  if (terms.length > 1) {
    throw new Error(`Unsupported multi-valued SpecificCharacterSet '${raw}'`);
  }
  const term = terms[0];
  if (term === '' || term === 'ISO_IR 6' || term === 'ISO 2022 IR 6') return { term, mode: 'ascii' };
  if (term === 'ISO_IR 100') return { term, mode: 'latin1' };
  if (term === 'ISO_IR 192') return { term, mode: 'utf8' };
  throw new Error(`Unsupported SpecificCharacterSet '${term}'`);
}

/** Decode DICOM text strictly according to declared SpecificCharacterSet ('ascii' | 'latin1' | 'utf8'). */
export function decodeDicomText(bytes, charsetMode = 'ascii') {
  for (let i = 0; i < bytes.length; i += 1) {
    if (bytes[i] === 0x1b) {
      throw new Error('Unsupported ISO 2022 escape sequence in DICOM text');
    }
  }
  let str;
  if (charsetMode === 'utf8') {
    try {
      str = UTF8_STRICT.decode(bytes);
    } catch {
      throw new Error('Invalid UTF-8 bytes in ISO_IR 192 DICOM text');
    }
  } else if (charsetMode === 'latin1') {
    const chars = new Array(bytes.length);
    for (let i = 0; i < bytes.length; i += 1) chars[i] = String.fromCharCode(bytes[i]);
    str = chars.join('');
  } else {
    const chars = new Array(bytes.length);
    for (let i = 0; i < bytes.length; i += 1) {
      if (bytes[i] >= 0x80) {
        throw new Error('Non-ASCII byte in DICOM text without ISO_IR 100 or ISO_IR 192 SpecificCharacterSet');
      }
      chars[i] = String.fromCharCode(bytes[i]);
    }
    str = chars.join('');
  }
  return str.replace(/^[\0 ]+|[\0 ]+$/g, '');
}

function parseDs(bytes) {
  const s = decodeDicomText(bytes);
  if (!s) return null;
  const v = Number(s);
  return Number.isFinite(v) ? v : null;
}

function parseDsMulti(bytes) {
  const s = decodeDicomText(bytes);
  if (!s) return [];
  const parts = s.split('\\').map(p => Number(p.trim()));
  return parts.every(Number.isFinite) ? parts : [];
}

function parseIntTag(bytes) {
  const s = decodeDicomText(bytes);
  if (!s || !/^[+-]?\d+$/.test(s)) return null;
  const v = Number.parseInt(s, 10);
  return Number.isSafeInteger(v) ? v : null;
}

function parseAscconv(bytes) {
  let txt;
  try {
    txt = new TextDecoder('utf-8', { fatal: false }).decode(bytes);
  } catch {
    return {};
  }
  const start = txt.indexOf('ASCCONV BEGIN');
  if (start < 0) return {};
  const endIdx = txt.indexOf('ASCCONV END', start);
  const section = endIdx >= 0 ? txt.slice(start, endIdx) : txt.slice(start);
  const out = {};
  for (const line of section.split(/\r?\n/)) {
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    if (!key || key.startsWith('#')) continue;
    out[key] = line.slice(eq + 1).trim().replace(/^"+|"+$/g, '');
  }
  return out;
}

/** Extract MP2RAGE sequence parameters from Siemens CSA ASCCONV: [TR, TI1, TI2, FA1, FA2, NZ1, NZ2]. */
export function extractMp2rageAscconvParams(ascconv) {
  if (!ascconv || typeof ascconv !== 'object') return null;
  const getNum = key => {
    const raw = ascconv[key];
    if (raw == null) return null;
    if (raw.startsWith('0x') || raw.startsWith('0X')) {
      const parsed = Number.parseInt(raw.slice(2), 16);
      return Number.isFinite(parsed) ? parsed : null;
    }
    const parsed = Number(raw);
    return Number.isFinite(parsed) ? parsed : null;
  };
  const trUs = getNum('alTR[0]');
  const ti1Us = getNum('alTI[0]');
  const ti2Us = getNum('alTI[1]');
  const fa1 = getNum('adFlipAngleDegree[0]');
  const fa2 = getNum('adFlipAngleDegree[1]');
  const nSl = getNum('sKSpace.lImagesPerSlab') ?? getNum('sKSpace.lPartitions');
  if (trUs == null || ti1Us == null || ti2Us == null || fa1 == null || fa2 == null || nSl == null) {
    return null;
  }
  const pfCode = Math.trunc(getNum('sKSpace.ucSlicePartialFourier') ?? 16);
  const pf = pfCode === 1 ? 0.5 : pfCode === 2 ? 0.625 : pfCode === 4 ? 0.75 : pfCode === 8 ? 0.875 : 1.0;
  const acc = Math.max(1, getNum('sPat.lAccelFact3D') ?? 1);
  const nz1 = Math.round((nSl * (pf - 0.5)) / acc);
  const nz2 = Math.round((nSl * 0.5) / acc);
  return [trUs / 1e6, ti1Us / 1e6, ti2Us / 1e6, fa1, fa2, nz1, nz2];
}

export async function sha256Hex(bytes) {
  const u8 = toUint8Array(bytes);
  const digest = await crypto.subtle.digest('SHA-256', u8);
  const out = new Uint8Array(digest);
  let hex = '';
  for (let i = 0; i < out.length; i += 1) hex += out[i].toString(16).padStart(2, '0');
  return hex;
}

export function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map(k => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
}

export async function sha256JsonHex(value) {
  return sha256Hex(UTF8_ENCODER.encode(canonicalJson(value)));
}

function readElemHeader(view, bytes, pos, implicit) {
  if (pos + 8 > bytes.length) return null;
  const group = view.getUint16(pos, true);
  const elem = view.getUint16(pos + 2, true);
  pos += 4;
  if (group === 0xFFFE) {
    const len = view.getUint32(pos, true);
    pos += 4;
    return { group, elem, vr: 'UN', len, nextPos: pos };
  }
  if (implicit && group !== 0x0002) {
    const len = view.getUint32(pos, true);
    pos += 4;
    return { group, elem, vr: 'UN', len, nextPos: pos };
  }
  const c0 = bytes[pos];
  const c1 = bytes[pos + 1];
  if (c0 < 65 || c0 > 90 || c1 < 65 || c1 > 90) {
    throw new Error(`Invalid explicit VR bytes at offset ${pos}`);
  }
  const vr = String.fromCharCode(c0, c1);
  pos += 2;
  let len;
  if (VR_LONG.has(vr)) {
    if (pos + 6 > bytes.length) throw new Error('Truncated long-VR element header');
    pos += 2;
    len = view.getUint32(pos, true);
    pos += 4;
  } else {
    len = view.getUint16(pos, true);
    pos += 2;
  }
  return { group, elem, vr, len, nextPos: pos };
}

function parseSequence(view, bytes, startPos, seqLen, implicit, parentTag, out, depth) {
  if (depth > 16) throw new Error('DICOM sequence nesting too deep');
  const undefinedSeq = seqLen === 0xFFFFFFFF;
  const seqEnd = undefinedSeq ? bytes.length : startPos + seqLen;
  if (seqEnd > bytes.length) throw new Error('Truncated DICOM sequence');
  let pos = startPos;
  const parsedItems = [];
  while (pos < seqEnd) {
    if (pos + 8 > seqEnd) throw new Error('Truncated DICOM sequence item header');
    const ig = view.getUint16(pos, true);
    const ie = view.getUint16(pos + 2, true);
    const ilen = view.getUint32(pos + 4, true);
    pos += 8;
    if (ig === 0xFFFE && ie === 0xE0DD) {
      if (undefinedSeq) return { nextPos: pos, items: parsedItems };
      break;
    }
    if (!(ig === 0xFFFE && ie === 0xE000)) {
      throw new Error(`Unexpected tag (${tagKey(ig, ie)}) inside DICOM sequence`);
    }
    const undefinedItem = ilen === 0xFFFFFFFF;
    const itemEnd = undefinedItem ? seqEnd : pos + ilen;
    if (itemEnd > seqEnd) throw new Error('Truncated DICOM sequence item');
    const refEntry = parentTag === '0008,2112' ? { sopClassUid: '', sopInstanceUid: '', frameNumber: 1 } : null;
    const itemMap = new Map();
    const itemSeenTags = new Set();
    let sawItemDelim = false;
    while (pos < itemEnd) {
      const hdr = readElemHeader(view, bytes, pos, implicit);
      if (!hdr) throw new Error('Truncated element inside DICOM sequence item');
      pos = hdr.nextPos;
      if (hdr.group === 0xFFFE && hdr.elem === 0xE00D) {
        if (undefinedItem) {
          sawItemDelim = true;
          break;
        }
        throw new Error('Unexpected Item Delimitation Item inside defined-length DICOM sequence item');
      }
      if ((hdr.group & 1) === 1) out.hasPrivateTags = true;
      const childTag = tagKey(hdr.group, hdr.elem);
      if (itemSeenTags.has(childTag)) {
        throw new Error(`Duplicate DICOM tag (${childTag}) inside sequence (${parentTag})`);
      }
      itemSeenTags.add(childTag);
      out.nestedTags.add(`${parentTag}->${childTag}`);
      const isSq = hdr.vr === 'SQ' || hdr.len === 0xFFFFFFFF || (implicit && STANDARD_SQ_TAGS.has(childTag));
      if (isSq) {
        const childImplicit = implicit || (hdr.vr === 'UN' && hdr.len === 0xFFFFFFFF);
        const sub = parseSequence(view, bytes, pos, hdr.len, childImplicit, childTag, out, depth + 1);
        pos = sub.nextPos;
        itemMap.set(childTag, { vr: 'SQ', items: sub.items });
        continue;
      }
      if (hdr.len > itemEnd - pos) throw new Error('Truncated element value in DICOM sequence');
      const val = bytes.subarray(pos, pos + hdr.len);
      pos += hdr.len;
      itemMap.set(childTag, { vr: hdr.vr, raw: val });
      if (refEntry) {
        if (childTag === '0008,1150') refEntry.sopClassUid = decodeDicomText(val, 'ascii');
        else if (childTag === '0008,1155') refEntry.sopInstanceUid = decodeDicomText(val, 'ascii');
        else if (childTag === '0008,1160') refEntry.frameNumber = parseIntTag(val) ?? 1;
      }
    }
    if (undefinedItem && !sawItemDelim) {
      throw new Error(`Unterminated undefined-length DICOM sequence item inside (${parentTag})`);
    }
    parsedItems.push(itemMap);
    if (refEntry && refEntry.sopInstanceUid) {
      out.sourceImageReferences.push(refEntry);
    }
  }
  if (undefinedSeq) throw new Error('Unterminated undefined-length DICOM sequence');
  return { nextPos: seqEnd, items: parsedItems };
}

/**
 * Strictly parse a classic single-frame uncompressed DICOM Part 10 instance.
 * Rejects compressed transfer syntaxes, multi-frame instances, truncated
 * elements, duplicate top-level tags, and missing/truncated pixel data.
 */
export function parseDicomInstance(input) {
  const bytes = toUint8Array(input);
  if (bytes.length < 132 || bytes[128] !== 0x44 || bytes[129] !== 0x49 || bytes[130] !== 0x43 || bytes[131] !== 0x4D) {
    throw new Error('Missing DICOM Part 10 preamble (DICM)');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let pos = 132;
  let implicit = false;
  let metaSopClass = '';
  let metaSopInstance = '';

  const out = {
    transferSyntaxUid: TS_EXPLICIT_VR_LE,
    sopClassUid: '',
    sopInstanceUid: '',
    studyInstanceUid: '',
    seriesInstanceUid: '',
    frameOfReferenceUid: '',
    positionReferenceIndicator: '',
    patientId: '',
    issuerOfPatientId: '',
    originalAttributes: {
      patientName: '',
      patientBirthDate: '',
      patientSex: '',
      accessionNumber: '',
    },
    specificCharacterSet: '',
    studyDate: '',
    studyTime: '',
    studyDescription: '',
    studyId: '',
    referringPhysicianName: '',
    seriesDescription: '',
    seriesNumber: null,
    acquisitionNumber: null,
    instanceNumber: null,
    echoNumber: null,
    modality: '',
    manufacturer: '',
    manufacturerModelName: '',
    softwareVersions: '',
    scanningSequence: '',
    sequenceVariant: '',
    scanOptions: '',
    mrAcquisitionType: '',
    sliceThickness: null,
    spacingBetweenSlices: null,
    repetitionTime: null,
    echoTime: null,
    inversionTime: null,
    echoTrainLength: null,
    flipAngle: null,
    fieldStrength: null,
    patientPosition: '',
    sliceLocation: null,
    imageType: [],
    derivationDescription: '',
    sourceImageReferences: [],
    rows: 0,
    columns: 0,
    samplesPerPixel: 1,
    photometricInterpretation: '',
    bitsAllocated: 0,
    bitsStored: 0,
    highBit: 0,
    pixelRepresentation: 0,
    numberOfFrames: 1,
    pixelSpacing: null,
    imagePositionPatient: null,
    imageOrientationPatient: null,
    rescaleIntercept: null,
    rescaleSlope: null,
    rescaleType: '',
    windowCenter: null,
    windowWidth: null,
    hasPrivateTags: false,
    topLevelTags: new Set(),
    nestedTags: new Set(),
    sequences: new Map(),
    segmentationType: '',
    contentLabel: '',
    contentDescription: '',
    lossyImageCompression: '',
    completionFlag: '',
    verificationFlag: '',
    valueType: '',
    continuityOfContent: '',
    ascconv: {},
    pixels: null,
    rawPixels: null,
    binaryFrames: null,
  };

  // Phase 1: File Meta Information (group 0002, Explicit VR LE).
  while (pos < bytes.length) {
    const save = pos;
    const hdr = readElemHeader(view, bytes, pos, false);
    if (!hdr) throw new Error('Truncated DICOM file meta header');
    if (hdr.group !== 0x0002) {
      pos = save;
      break;
    }
    pos = hdr.nextPos;
    if (hdr.len === 0xFFFFFFFF || hdr.len > bytes.length - pos) {
      throw new Error('Invalid or truncated DICOM file meta element');
    }
    const key = tagKey(hdr.group, hdr.elem);
    if (out.topLevelTags.has(key)) throw new Error(`Duplicate DICOM meta tag (${key})`);
    out.topLevelTags.add(key);
    const val = bytes.subarray(pos, pos + hdr.len);
    pos += hdr.len;
    if (hdr.elem === 0x0002) metaSopClass = decodeDicomText(val);
    else if (hdr.elem === 0x0003) metaSopInstance = decodeDicomText(val);
    else if (hdr.elem === 0x0010) {
      const ts = decodeDicomText(val);
      out.transferSyntaxUid = ts;
      if (ts === TS_IMPLICIT_VR_LE) implicit = true;
      else if (ts !== TS_EXPLICIT_VR_LE) {
        throw new Error(`Unsupported or compressed DICOM TransferSyntaxUID '${ts}'`);
      }
    }
  }

  // Phase 2: Dataset elements.
  const csaChunks = [];
  let pixelRawSlice = null;
  let charsetMode = 'ascii';

  while (pos < bytes.length) {
    const hdr = readElemHeader(view, bytes, pos, implicit);
    if (!hdr) throw new Error('Truncated DICOM dataset element header');
    pos = hdr.nextPos;
    if (hdr.group === 0x0002) throw new Error('Group 0002 element found after file meta');
    if ((hdr.group & 1) === 1) out.hasPrivateTags = true;
    const key = tagKey(hdr.group, hdr.elem);
    if (out.topLevelTags.has(key)) throw new Error(`Duplicate DICOM top-level tag (${key})`);
    out.topLevelTags.add(key);

    const isSq = hdr.vr === 'SQ' || (hdr.len === 0xFFFFFFFF && key !== '7fe0,0010') || (implicit && STANDARD_SQ_TAGS.has(key));
    if (isSq) {
      const seqImplicit = implicit || (hdr.vr === 'UN' && hdr.len === 0xFFFFFFFF);
      const sub = parseSequence(view, bytes, pos, hdr.len, seqImplicit, key, out, 0);
      pos = sub.nextPos;
      out.sequences.set(key, sub.items);
      continue;
    }
    if (hdr.len === 0xFFFFFFFF) {
      throw new Error('Encapsulated / compressed PixelData is unsupported');
    }
    if (hdr.len > bytes.length - pos) {
      throw new Error(`Truncated DICOM element (${key})`);
    }
    const val = bytes.subarray(pos, pos + hdr.len);
    pos += hdr.len;

    switch (key) {
      case '0008,0005': {
        const parsedCs = parseSpecificCharset(val);
        out.specificCharacterSet = parsedCs.term;
        charsetMode = parsedCs.mode;
        break;
      }
      case '0008,0008': out.imageType = decodeDicomText(val, 'ascii').split('\\').map(s => s.trim()).filter(Boolean); break;
      case '0008,0016': out.sopClassUid = decodeDicomText(val, 'ascii'); break;
      case '0008,0018': out.sopInstanceUid = decodeDicomText(val, 'ascii'); break;
      case '0008,0020': out.studyDate = decodeDicomText(val, 'ascii'); break;
      case '0008,0021': out.seriesDate = decodeDicomText(val, 'ascii'); break;
      case '0008,0023': out.contentDate = decodeDicomText(val, 'ascii'); break;
      case '0008,0030': out.studyTime = decodeDicomText(val, 'ascii'); break;
      case '0008,0031': out.seriesTime = decodeDicomText(val, 'ascii'); break;
      case '0008,0033': out.contentTime = decodeDicomText(val, 'ascii'); break;
      case '0008,0050': out.originalAttributes.accessionNumber = decodeDicomText(val, charsetMode); break;
      case '0008,0060': out.modality = decodeDicomText(val, 'ascii'); break;
      case '0008,0070': out.manufacturer = decodeDicomText(val, charsetMode); break;
      case '0008,0090': out.referringPhysicianName = decodeDicomText(val, charsetMode); break;
      case '0008,1030': out.studyDescription = decodeDicomText(val, charsetMode); break;
      case '0008,103e': out.seriesDescription = decodeDicomText(val, charsetMode); break;
      case '0008,1090': out.manufacturerModelName = decodeDicomText(val, charsetMode); break;
      case '0008,2111': out.derivationDescription = decodeDicomText(val, charsetMode); break;
      case '0010,0010': out.originalAttributes.patientName = decodeDicomText(val, charsetMode); break;
      case '0010,0020': out.patientId = decodeDicomText(val, charsetMode); break;
      case '0010,0021': out.issuerOfPatientId = decodeDicomText(val, charsetMode); break;
      case '0010,0030': out.originalAttributes.patientBirthDate = decodeDicomText(val, 'ascii'); break;
      case '0010,0040': out.originalAttributes.patientSex = decodeDicomText(val, 'ascii'); break;
      case '0018,0020': out.scanningSequence = decodeDicomText(val, 'ascii'); break;
      case '0018,0021': out.sequenceVariant = decodeDicomText(val, 'ascii'); break;
      case '0018,0022': out.scanOptions = decodeDicomText(val, 'ascii'); break;
      case '0018,0023': out.mrAcquisitionType = decodeDicomText(val, 'ascii'); break;
      case '0018,0050': out.sliceThickness = parseDs(val); break;
      case '0018,0080': out.repetitionTime = parseDs(val); break;
      case '0018,0081': out.echoTime = parseDs(val); break;
      case '0018,0082': out.inversionTime = parseDs(val); break;
      case '0018,0086': out.echoNumber = parseIntTag(val); break;
      case '0018,0087': out.fieldStrength = parseDs(val); break;
      case '0018,0088': out.spacingBetweenSlices = parseDs(val); break;
      case '0018,0091': out.echoTrainLength = parseIntTag(val); break;
      case '0018,1020': out.softwareVersions = decodeDicomText(val, charsetMode); break;
      case '0018,1314': out.flipAngle = parseDs(val); break;
      case '0018,5100': out.patientPosition = decodeDicomText(val, 'ascii'); break;
      case '0020,000d': out.studyInstanceUid = decodeDicomText(val, 'ascii'); break;
      case '0020,000e': out.seriesInstanceUid = decodeDicomText(val, 'ascii'); break;
      case '0020,0010': out.studyId = decodeDicomText(val, charsetMode); break;
      case '0020,0011': out.seriesNumber = parseIntTag(val); break;
      case '0020,0012': out.acquisitionNumber = parseIntTag(val); break;
      case '0020,0013': out.instanceNumber = parseIntTag(val); break;
      case '0020,0032': {
        const a = parseDsMulti(val);
        if (a.length !== 3) throw new Error('Invalid ImagePositionPatient (0020,0032)');
        out.imagePositionPatient = a;
        break;
      }
      case '0020,0037': {
        const a = parseDsMulti(val);
        if (a.length !== 6) throw new Error('Invalid ImageOrientationPatient (0020,0037)');
        out.imageOrientationPatient = a;
        break;
      }
      case '0020,0052': out.frameOfReferenceUid = decodeDicomText(val, 'ascii'); break;
      case '0020,1040': out.positionReferenceIndicator = decodeDicomText(val, charsetMode); break;
      case '0020,1041': out.sliceLocation = parseDs(val); break;
      case '0028,0002': if (val.length >= 2) out.samplesPerPixel = new DataView(val.buffer, val.byteOffset, 2).getUint16(0, true); break;
      case '0028,0004': out.photometricInterpretation = decodeDicomText(val, 'ascii'); break;
      case '0028,0008': {
        const nf = parseIntTag(val);
        if (nf === null || nf < 1) throw new Error(`Invalid NumberOfFrames '${decodeDicomText(val, 'ascii')}'`);
        out.numberOfFrames = nf;
        break;
      }
      case '0028,0010': if (val.length >= 2) out.rows = new DataView(val.buffer, val.byteOffset, 2).getUint16(0, true); break;
      case '0028,0011': if (val.length >= 2) out.columns = new DataView(val.buffer, val.byteOffset, 2).getUint16(0, true); break;
      case '0028,0030': {
        const a = parseDsMulti(val);
        if (a.length !== 2 || a[0] <= 0 || a[1] <= 0) throw new Error('Invalid PixelSpacing (0028,0030)');
        out.pixelSpacing = a;
        break;
      }
      case '0028,0100': if (val.length >= 2) out.bitsAllocated = new DataView(val.buffer, val.byteOffset, 2).getUint16(0, true); break;
      case '0028,0101': if (val.length >= 2) out.bitsStored = new DataView(val.buffer, val.byteOffset, 2).getUint16(0, true); break;
      case '0028,0102': if (val.length >= 2) out.highBit = new DataView(val.buffer, val.byteOffset, 2).getUint16(0, true); break;
      case '0028,0103': if (val.length >= 2) out.pixelRepresentation = new DataView(val.buffer, val.byteOffset, 2).getUint16(0, true); break;
      case '0028,1050': out.windowCenter = parseDs(val); break;
      case '0028,1051': out.windowWidth = parseDs(val); break;
      case '0028,1052': out.rescaleIntercept = parseDs(val); break;
      case '0028,1053': out.rescaleSlope = parseDs(val); break;
      case '0028,1054': out.rescaleType = decodeDicomText(val, charsetMode); break;
      case '0028,2110': out.lossyImageCompression = decodeDicomText(val, 'ascii'); break;
      case '0040,a040': out.valueType = decodeDicomText(val, 'ascii'); break;
      case '0040,a050': out.continuityOfContent = decodeDicomText(val, 'ascii'); break;
      case '0040,a491': out.completionFlag = decodeDicomText(val, 'ascii'); break;
      case '0040,a493': out.verificationFlag = decodeDicomText(val, 'ascii'); break;
      case '0062,0001': out.segmentationType = decodeDicomText(val, 'ascii'); break;
      case '0070,0080': out.contentLabel = decodeDicomText(val, 'ascii'); break;
      case '0070,0081': out.contentDescription = decodeDicomText(val, charsetMode); break;
      case '0029,1010':
      case '0029,1020': csaChunks.push(val); break;
      case '7fe0,0010': pixelRawSlice = val; break;
      default: break;
    }
  }

  if (metaSopClass && out.sopClassUid && metaSopClass !== out.sopClassUid) {
    throw new Error('File meta MediaStorageSOPClassUID disagrees with dataset SOPClassUID');
  }
  if (metaSopInstance && out.sopInstanceUid && metaSopInstance !== out.sopInstanceUid) {
    throw new Error('File meta MediaStorageSOPInstanceUID disagrees with dataset SOPInstanceUID');
  }
  if (!out.sopClassUid) out.sopClassUid = metaSopClass;
  if (!out.sopInstanceUid) out.sopInstanceUid = metaSopInstance;
  if (!isValidUid(out.sopClassUid) || !isValidUid(out.sopInstanceUid) || !isValidUid(out.studyInstanceUid) || !isValidUid(out.seriesInstanceUid)) {
    throw new Error('Missing or invalid required DICOM UIDs');
  }

  const isSr = out.sopClassUid === SOP_ENHANCED_SR_STORAGE || out.sopClassUid === SOP_COMPREHENSIVE_SR_STORAGE;
  const isSeg = out.sopClassUid === SOP_SEG_STORAGE;

  if (isSr) {
    if (pixelRawSlice) throw new Error('Structured Report DICOM instance must not contain PixelData');
    return out;
  }

  if (isSeg) {
    if (!pixelRawSlice) throw new Error('Missing PixelData (7FE0,0010) in DICOM SEG');
    if (out.rows <= 0 || out.columns <= 0) throw new Error('Invalid DICOM SEG Rows/Columns');
    if (out.samplesPerPixel !== 1) throw new Error(`Unsupported SEG SamplesPerPixel=${out.samplesPerPixel}`);
    if (out.segmentationType !== 'BINARY') {
      throw new Error(`Unsupported SegmentationType '${out.segmentationType}' (expected BINARY)`);
    }
    if (out.bitsAllocated !== 1 || out.bitsStored !== 1 || out.highBit !== 0 || out.pixelRepresentation !== 0) {
      throw new Error('BINARY DICOM SEG requires BitsAllocated=1, BitsStored=1, HighBit=0, PixelRepresentation=0');
    }
    const framePixels = out.rows * out.columns;
    const totalBits = framePixels * out.numberOfFrames;
    const minBytes = Math.ceil(totalBits / 8);
    const maxBytes = minBytes + (minBytes % 2);
    if (pixelRawSlice.length < minBytes || pixelRawSlice.length > maxBytes) {
      throw new Error(`SEG PixelData byte count (${pixelRawSlice.length}) does not match ${out.numberOfFrames}x${out.rows}x${out.columns} 1-bit frames`);
    }
    const trailingBits = (minBytes * 8) - totalBits;
    if (trailingBits > 0) {
      const mask = 0xFF << (8 - trailingBits);
      if ((pixelRawSlice[minBytes - 1] & mask) !== 0) {
        throw new Error('SEG PixelData has non-zero unused padding bits');
      }
    }
    if (pixelRawSlice.length === minBytes + 1 && pixelRawSlice[minBytes] !== 0) {
      throw new Error('SEG PixelData has non-zero even-length trailing pad byte');
    }
    const unpacked = new Uint8Array(totalBits);
    for (let bitIdx = 0; bitIdx < totalBits; bitIdx += 1) {
      unpacked[bitIdx] = (pixelRawSlice[bitIdx >>> 3] >>> (bitIdx & 7)) & 1;
    }
    const binaryFrames = [];
    for (let f = 0; f < out.numberOfFrames; f += 1) {
      binaryFrames.push(unpacked.subarray(f * framePixels, (f + 1) * framePixels));
    }
    out.rawPixels = unpacked;
    out.pixels = unpacked;
    out.binaryFrames = binaryFrames;
    return out;
  }

  if (out.numberOfFrames !== 1) {
    throw new Error(`Unsupported NumberOfFrames '${out.numberOfFrames}' (only classic single-frame is supported)`);
  }
  if (!pixelRawSlice) throw new Error('Missing PixelData (7FE0,0010)');
  if (out.rows <= 0 || out.columns <= 0) throw new Error('Invalid image Rows/Columns');
  if (out.samplesPerPixel !== 1) throw new Error(`Unsupported SamplesPerPixel=${out.samplesPerPixel} (expected 1)`);
  if (out.bitsAllocated !== 8 && out.bitsAllocated !== 16) {
    throw new Error(`Unsupported BitsAllocated=${out.bitsAllocated} (expected 8 or 16)`);
  }
  if (out.pixelRepresentation !== 0 && out.pixelRepresentation !== 1) {
    throw new Error(`Unsupported PixelRepresentation=${out.pixelRepresentation} (expected 0 or 1)`);
  }
  const bitsStored = out.topLevelTags.has('0028,0101') ? out.bitsStored : out.bitsAllocated;
  if (bitsStored < 1 || bitsStored > out.bitsAllocated) {
    throw new Error(`Invalid BitsStored=${bitsStored} for BitsAllocated=${out.bitsAllocated}`);
  }
  const highBit = out.topLevelTags.has('0028,0102') ? out.highBit : (bitsStored - 1);
  if (highBit < bitsStored - 1 || highBit >= out.bitsAllocated) {
    throw new Error(`Invalid HighBit=${highBit} for BitsStored=${bitsStored}, BitsAllocated=${out.bitsAllocated}`);
  }
  out.bitsStored = bitsStored;
  out.highBit = highBit;

  const pixelCount = out.rows * out.columns;
  const bytesPerSample = out.bitsAllocated / 8;
  const expectedBytes = pixelCount * bytesPerSample;
  if (pixelRawSlice.length < expectedBytes || pixelRawSlice.length > expectedBytes + (expectedBytes % 2)) {
    throw new Error(`PixelData byte count (${pixelRawSlice.length}) does not match ${out.rows}x${out.columns}x${bytesPerSample}`);
  }

  const slope = out.rescaleSlope ?? 1;
  const intercept = out.rescaleIntercept ?? 0;
  const pixels = new Float64Array(pixelCount);
  const pxView = new DataView(pixelRawSlice.buffer, pixelRawSlice.byteOffset, pixelRawSlice.byteLength);
  const bitShift = highBit + 1 - bitsStored;
  const bitMask = (1 << bitsStored) - 1;
  const signBit = 1 << (bitsStored - 1);
  const signRange = 1 << bitsStored;

  if (out.bitsAllocated === 16) {
    if (out.pixelRepresentation === 1) {
      const raw = new Int16Array(pixelCount);
      for (let i = 0; i < pixelCount; i += 1) {
        let v = (pxView.getUint16(i * 2, true) >>> bitShift) & bitMask;
        if (v >= signBit) v -= signRange;
        raw[i] = v;
        pixels[i] = v * slope + intercept;
      }
      out.rawPixels = raw;
    } else {
      const raw = new Uint16Array(pixelCount);
      for (let i = 0; i < pixelCount; i += 1) {
        const v = (pxView.getUint16(i * 2, true) >>> bitShift) & bitMask;
        raw[i] = v;
        pixels[i] = v * slope + intercept;
      }
      out.rawPixels = raw;
    }
  } else if (out.pixelRepresentation === 1) {
    const raw = new Int8Array(pixelCount);
    for (let i = 0; i < pixelCount; i += 1) {
      let v = (pixelRawSlice[i] >>> bitShift) & bitMask;
      if (v >= signBit) v -= signRange;
      raw[i] = v;
      pixels[i] = v * slope + intercept;
    }
    out.rawPixels = raw;
  } else {
    const raw = new Uint8Array(pixelCount);
    for (let i = 0; i < pixelCount; i += 1) {
      const v = (pixelRawSlice[i] >>> bitShift) & bitMask;
      raw[i] = v;
      pixels[i] = v * slope + intercept;
    }
    out.rawPixels = raw;
  }
  out.pixels = pixels;

  if (csaChunks.length) {
    const total = csaChunks.reduce((sum, c) => sum + c.length, 0);
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const chunk of csaChunks) {
      merged.set(chunk, offset);
      offset += chunk.length;
    }
    out.ascconv = parseAscconv(merged);
  }

  return out;
}

function concatUint8(parts) {
  const total = parts.reduce((sum, p) => sum + p.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

export function u16Bytes(value) {
  const b = new Uint8Array(2);
  new DataView(b.buffer).setUint16(0, value, true);
  return b;
}

export function u16ArrayBytes(values) {
  const b = new Uint8Array(values.length * 2);
  const view = new DataView(b.buffer);
  for (let i = 0; i < values.length; i += 1) view.setUint16(i * 2, values[i], true);
  return b;
}

export function u32Bytes(value) {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, value, true);
  return b;
}

export function u32ArrayBytes(values) {
  const b = new Uint8Array(values.length * 4);
  const view = new DataView(b.buffer);
  for (let i = 0; i < values.length; i += 1) view.setUint32(i * 4, values[i], true);
  return b;
}

export function atBytes(group, elem) {
  const b = new Uint8Array(4);
  const view = new DataView(b.buffer);
  view.setUint16(0, group, true);
  view.setUint16(2, elem, true);
  return b;
}

export function f64Bytes(value) {
  const b = new Uint8Array(8);
  new DataView(b.buffer).setFloat64(0, value, true);
  return b;
}

export function encodeDicomElement(group, elem, vr, value) {
  if (vr === 'SQ' && Array.isArray(value)) {
    return encodeDicomSequence(group, elem, value);
  }
  const raw = typeof value === 'string' ? UTF8_ENCODER.encode(value) : toUint8Array(value);
  const pad = raw.length % 2 === 1 ? 1 : 0;
  const padByte = VR_ZERO_PAD.has(vr) ? 0x00 : 0x20;
  const paddedLen = raw.length + pad;
  const isLong = VR_LONG.has(vr);
  const headerLen = isLong ? 12 : 8;
  const out = new Uint8Array(headerLen + paddedLen);
  const view = new DataView(out.buffer);
  view.setUint16(0, group, true);
  view.setUint16(2, elem, true);
  out[4] = vr.charCodeAt(0);
  out[5] = vr.charCodeAt(1);
  if (isLong) {
    view.setUint16(6, 0, true);
    view.setUint32(8, paddedLen, true);
  } else {
    view.setUint16(6, paddedLen, true);
  }
  out.set(raw, headerLen);
  if (pad) out[headerLen + raw.length] = padByte;
  return out;
}

/** Encode a DICOM SQ element from an array of items, where each item is an array of { group, elem, vr, value } (recursively supporting nested SQs). */
export function encodeDicomSequence(group, elem, items) {
  const itemParts = [];
  for (const itemElements of items) {
    const sorted = [...itemElements].sort((a, b) => (a.group - b.group) || (a.elem - b.elem));
    const body = concatUint8(sorted.map(el => encodeDicomElement(el.group, el.elem, el.vr, el.value)));
    const itemHeader = new Uint8Array(8);
    const view = new DataView(itemHeader.buffer);
    view.setUint16(0, 0xFFFE, true);
    view.setUint16(2, 0xE000, true);
    view.setUint32(4, body.length, true);
    itemParts.push(itemHeader, body);
  }
  const raw = concatUint8(itemParts);
  const out = new Uint8Array(12 + raw.length);
  const view = new DataView(out.buffer);
  view.setUint16(0, group, true);
  view.setUint16(2, elem, true);
  out[4] = 0x53; // S
  out[5] = 0x51; // Q
  view.setUint16(6, 0, true);
  view.setUint32(8, raw.length, true);
  out.set(raw, 12);
  return out;
}

/**
 * Serialize a complete Explicit VR Little Endian DICOM Part 10 object.
 * Automatically sorts tags in strictly ascending (group, elem) order and computes
 * FileMetaInformationGroupLength (0002,0000).
 */
export function encodeDicomPart10({ metaElements, datasetElements }) {
  const metaSorted = [...metaElements]
    .filter(el => !(el.group === 0x0002 && el.elem === 0x0000))
    .sort((a, b) => (a.group - b.group) || (a.elem - b.elem));
  const metaBody = concatUint8(metaSorted.map(el => encodeDicomElement(el.group, el.elem, el.vr, el.value)));
  const groupLen = encodeDicomElement(0x0002, 0x0000, 'UL', u32Bytes(metaBody.length));

  const dsSorted = [...datasetElements].sort((a, b) => (a.group - b.group) || (a.elem - b.elem));
  const dsEncoded = dsSorted.map(el => (
    el.vr === 'SQ' && Array.isArray(el.value)
      ? encodeDicomSequence(el.group, el.elem, el.value)
      : encodeDicomElement(el.group, el.elem, el.vr, el.value)
  ));

  const preamble = new Uint8Array(132);
  preamble[128] = 0x44; // D
  preamble[129] = 0x49; // I
  preamble[130] = 0x43; // C
  preamble[131] = 0x4D; // M

  return concatUint8([preamble, groupLen, metaBody, ...dsEncoded]);
}
