// Pure, zero-network DICOM TID 1500 Measurement Report SR serializer,
// trusted-app self-verifier, and PACS read-back verifier.
// Supports Comprehensive SR (1.2.840.10008.5.1.4.1.1.88.33, default) and
// Enhanced SR (1.2.840.10008.5.1.4.1.1.88.22).
// See docs/architecture/pacs-transfer-protocol.md and issue #988 Stage 4.

import {
  ALLOWED_SR_TAGS,
  IMPLEMENTATION_CLASS_UID,
  IMPLEMENTATION_VERSION_NAME,
  SOP_COMPREHENSIVE_SR_STORAGE,
  SOP_ENHANCED_SR_STORAGE,
  SOP_MR_IMAGE_STORAGE,
  SOP_SEG_STORAGE,
  TS_EXPLICIT_VR_LE,
  decodeDicomText,
  encodeDicomPart10,
  f64Bytes,
  isAllowedSrNestedTag,
  isValidUid,
  parseDicomInstance,
  sha256Hex,
  sha256JsonHex,
  toUint8Array,
  u16Bytes,
} from './dicom-io.js';
import { formatDs } from './derived-mr-exporter.js';

export const SR_CODE_IMAGING_MEASUREMENT_REPORT = Object.freeze({
  codeValue: '126000',
  codingSchemeDesignator: 'DCM',
  codeMeaning: 'Imaging Measurement Report',
});

export const SR_CODE_VOLUME = Object.freeze({
  codeValue: '118565006',
  codingSchemeDesignator: 'SCT',
  codeMeaning: 'Volume',
});

export const SR_UNIT_MM3 = Object.freeze({
  codeValue: 'mm3',
  codingSchemeDesignator: 'UCUM',
  codeMeaning: 'cubic millimeter',
});

export const SR_UNIT_CM3 = Object.freeze({
  codeValue: 'cm3',
  codingSchemeDesignator: 'UCUM',
  codeMeaning: 'cubic centimeter',
});

export const SR_METHOD_SUM_OF_SEGMENTED_VOXEL_VOLUMES = Object.freeze({
  codeValue: '126030',
  codingSchemeDesignator: 'DCM',
  codeMeaning: 'Sum of segmented voxel volumes',
});

function hasNonAscii(str) {
  for (let i = 0; i < str.length; i += 1) {
    if (str.charCodeAt(i) > 0x7F) return true;
  }
  return false;
}

function clampString(str, maxLen) {
  const s = String(str ?? '').trim();
  return (s.length > maxLen ? s.slice(0, maxLen) : s).trim();
}

function sameOriginalAttributes(a, b) {
  return (a?.patientName || '') === (b?.patientName || '')
    && (a?.patientBirthDate || '') === (b?.patientBirthDate || '')
    && (a?.patientSex || '') === (b?.patientSex || '')
    && (a?.accessionNumber || '') === (b?.accessionNumber || '');
}

function encodeCodeSeqItem(code) {
  if (!code || !code.codeValue || !code.codingSchemeDesignator || !code.codeMeaning) {
    throw new Error('DICOM SR coded entry requires codeValue, codingSchemeDesignator, and codeMeaning');
  }
  const codeValue = String(code.codeValue).trim();
  const scheme = String(code.codingSchemeDesignator).trim();
  const meaning = String(code.codeMeaning).trim();
  if (!codeValue || codeValue.length > 16) {
    throw new Error(`DICOM CodeValue '${codeValue}' must be 1–16 characters (SH VR)`);
  }
  if (!scheme || scheme.length > 16) {
    throw new Error(`DICOM CodingSchemeDesignator '${scheme}' must be 1–16 characters (SH VR)`);
  }
  if (!meaning) {
    throw new Error('DICOM CodeMeaning must be non-empty');
  }
  return [
    { group: 0x0008, elem: 0x0100, vr: 'SH', value: codeValue },
    { group: 0x0008, elem: 0x0102, vr: 'SH', value: scheme },
    { group: 0x0008, elem: 0x0104, vr: 'LO', value: clampString(meaning, 64) },
  ];
}

function isValidDicomDate(s) {
  if (typeof s !== 'string' || !/^\d{8}$/.test(s)) return false;
  const year = Number(s.slice(0, 4));
  const month = Number(s.slice(4, 6));
  const day = Number(s.slice(6, 8));
  if (year < 1900 || month < 1 || month > 12 || day < 1) return false;
  const dt = new Date(Date.UTC(year, month - 1, day));
  return dt.getUTCFullYear() === year && dt.getUTCMonth() === month - 1 && dt.getUTCDate() === day;
}

function isValidDicomTime(s) {
  if (typeof s !== 'string' || !/^\d{6}(\.\d{1,6})?$/.test(s)) return false;
  const hour = Number(s.slice(0, 2));
  const minute = Number(s.slice(2, 4));
  const second = Number(s.slice(4, 6));
  return hour <= 23 && minute <= 59 && second <= 60;
}

function resolveDicomDateTime({ contentDate, contentTime, createdAt, contextLabel }) {
  let effDate = contentDate ? String(contentDate).trim() : null;
  let effTime = contentTime ? String(contentTime).trim() : null;
  if ((!effDate || !effTime) && createdAt) {
    const parsedTs = new Date(createdAt);
    if (!Number.isNaN(parsedTs.getTime())) {
      const pad2 = n => String(n).padStart(2, '0');
      if (!effDate) {
        effDate = `${parsedTs.getUTCFullYear()}${pad2(parsedTs.getUTCMonth() + 1)}${pad2(parsedTs.getUTCDate())}`;
      }
      if (!effTime) {
        effTime = `${pad2(parsedTs.getUTCHours())}${pad2(parsedTs.getUTCMinutes())}${pad2(parsedTs.getUTCSeconds())}`;
      }
    }
  }
  if (!isValidDicomDate(effDate)) {
    throw new Error(`${contextLabel} requires a valid Type 1 ContentDate (YYYYMMDD) via contentDate or reservation.createdAt`);
  }
  if (!isValidDicomTime(effTime)) {
    throw new Error(`${contextLabel} requires a valid Type 1 ContentTime (HHMMSS) via contentTime or reservation.createdAt`);
  }
  return { effDate, effTime };
}

function makeCodeItem(relationshipType, conceptName, conceptCode, children = []) {
  return [
    { group: 0x0040, elem: 0xA010, vr: 'CS', value: relationshipType },
    { group: 0x0040, elem: 0xA040, vr: 'CS', value: 'CODE' },
    { group: 0x0040, elem: 0xA043, vr: 'SQ', value: [encodeCodeSeqItem(conceptName)] },
    { group: 0x0040, elem: 0xA168, vr: 'SQ', value: [encodeCodeSeqItem(conceptCode)] },
    ...(children.length ? [{ group: 0x0040, elem: 0xA730, vr: 'SQ', value: children }] : []),
  ];
}

function makeTextItem(relationshipType, conceptName, textValue, children = []) {
  return [
    { group: 0x0040, elem: 0xA010, vr: 'CS', value: relationshipType },
    { group: 0x0040, elem: 0xA040, vr: 'CS', value: 'TEXT' },
    { group: 0x0040, elem: 0xA043, vr: 'SQ', value: [encodeCodeSeqItem(conceptName)] },
    { group: 0x0040, elem: 0xA160, vr: 'UT', value: String(textValue) },
    ...(children.length ? [{ group: 0x0040, elem: 0xA730, vr: 'SQ', value: children }] : []),
  ];
}

function makeUidRefItem(relationshipType, conceptName, uidValue) {
  if (!isValidUid(uidValue)) throw new Error(`Invalid SR UIDREF value '${uidValue}'`);
  return [
    { group: 0x0040, elem: 0xA010, vr: 'CS', value: relationshipType },
    { group: 0x0040, elem: 0xA040, vr: 'CS', value: 'UIDREF' },
    { group: 0x0040, elem: 0xA043, vr: 'SQ', value: [encodeCodeSeqItem(conceptName)] },
    { group: 0x0040, elem: 0xA124, vr: 'UI', value: uidValue },
  ];
}

function makeImageRefItem(relationshipType, conceptName, sopRefs) {
  const refItems = sopRefs.map(ref => [
    { group: 0x0008, elem: 0x1150, vr: 'UI', value: ref.sopClassUid },
    { group: 0x0008, elem: 0x1155, vr: 'UI', value: ref.sopInstanceUid },
    ...(ref.referencedSegmentNumber != null
      ? [{ group: 0x0062, elem: 0x000B, vr: 'US', value: u16Bytes(ref.referencedSegmentNumber) }]
      : []),
  ]);
  return [
    { group: 0x0008, elem: 0x1199, vr: 'SQ', value: refItems },
    { group: 0x0040, elem: 0xA010, vr: 'CS', value: relationshipType },
    { group: 0x0040, elem: 0xA040, vr: 'CS', value: 'IMAGE' },
    ...(conceptName ? [{ group: 0x0040, elem: 0xA043, vr: 'SQ', value: [encodeCodeSeqItem(conceptName)] }] : []),
  ];
}

function makeNumItem(relationshipType, conceptName, numericValue, unit, children = []) {
  if (!Number.isFinite(numericValue)) {
    throw new Error(`SR measurement '${conceptName.codeMeaning}' value must be finite`);
  }
  return [
    { group: 0x0040, elem: 0xA010, vr: 'CS', value: relationshipType },
    { group: 0x0040, elem: 0xA040, vr: 'CS', value: 'NUM' },
    { group: 0x0040, elem: 0xA043, vr: 'SQ', value: [encodeCodeSeqItem(conceptName)] },
    {
      group: 0x0040,
      elem: 0xA300,
      vr: 'SQ',
      value: [[
        { group: 0x0040, elem: 0x08EA, vr: 'SQ', value: [encodeCodeSeqItem(unit)] },
        { group: 0x0040, elem: 0xA161, vr: 'FD', value: f64Bytes(numericValue) },
        { group: 0x0040, elem: 0xA30A, vr: 'DS', value: formatDs(numericValue) },
      ]],
    },
    ...(children.length ? [{ group: 0x0040, elem: 0xA730, vr: 'SQ', value: children }] : []),
  ];
}

function makeContainerItem(relationshipType, conceptName, children = []) {
  return [
    { group: 0x0040, elem: 0xA010, vr: 'CS', value: relationshipType },
    { group: 0x0040, elem: 0xA040, vr: 'CS', value: 'CONTAINER' },
    { group: 0x0040, elem: 0xA043, vr: 'SQ', value: [encodeCodeSeqItem(conceptName)] },
    { group: 0x0040, elem: 0xA050, vr: 'CS', value: 'SEPARATE' },
    ...(children.length ? [{ group: 0x0040, elem: 0xA730, vr: 'SQ', value: children }] : []),
  ];
}

/** Deterministically derive a valid 2.25.* tracking UID from a SHA-256 hex string. */
function uidFromSha256Hex(hex) {
  const bytes = new Uint8Array(16);
  for (let i = 0; i < 16; i += 1) {
    bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  let value = 0n;
  for (const b of bytes) value = (value << 8n) | BigInt(b);
  return `2.25.${value.toString(10)}`;
}

async function normalizeMeasurementGroups(measurementGroups, seed) {
  if (!Array.isArray(measurementGroups) || measurementGroups.length === 0) {
    throw new Error('At least one TID 1500 measurement group is required');
  }
  const normalized = [];
  for (let g = 0; g < measurementGroups.length; g += 1) {
    const grp = measurementGroups[g];
    const trackingId = clampString(grp.trackingId || `Group ${g + 1}`, 256);
    if (!trackingId) throw new Error(`Measurement group ${g} requires trackingId`);
    const trackingUid = grp.trackingUid && isValidUid(grp.trackingUid)
      ? grp.trackingUid
      : uidFromSha256Hex(await sha256JsonHex({ seed, g, trackingId }));
    if (!Array.isArray(grp.measurements) || grp.measurements.length === 0) {
      throw new Error(`Measurement group '${trackingId}' must contain at least one measurement`);
    }
    const measurements = grp.measurements.map((m, idx) => {
      if (!Number.isFinite(m.value)) {
        throw new Error(`Measurement ${idx} in group '${trackingId}' must have a finite numeric value`);
      }
      if (!m.quantity?.codeValue || !m.quantity?.codingSchemeDesignator || !m.quantity?.codeMeaning) {
        throw new Error(`Measurement ${idx} in group '${trackingId}' requires a coded quantity`);
      }
      if (!m.unit?.codeValue || !m.unit?.codingSchemeDesignator || !m.unit?.codeMeaning) {
        throw new Error(`Measurement ${idx} in group '${trackingId}' requires a coded UCUM unit`);
      }
      return {
        quantity: m.quantity,
        value: Number(m.value),
        unit: m.unit,
        measurementMethod: m.measurementMethod || SR_METHOD_SUM_OF_SEGMENTED_VOXEL_VOLUMES,
      };
    });
    normalized.push({
      trackingId,
      trackingUid,
      finding: grp.finding || null,
      findingSite: grp.findingSite || null,
      referencedSegmentNumber: grp.referencedSegmentNumber ?? null,
      measurements,
    });
  }
  return normalized;
}

/**
 * Compute a deterministic canonical SHA-256 digest of a TID 1500 measurement SR
 * specification, binding measurement values, UCUM units, codes, method, and
 * companion SEG reference (if any).
 */
export async function computeSrResultDigest({
  measurementGroups,
  method = { app: 'neurodesk', version: '1' },
  referencedSeg = null,
  sopClassUid = SOP_COMPREHENSIVE_SR_STORAGE,
}) {
  if (!Array.isArray(measurementGroups) || measurementGroups.length === 0) {
    throw new Error('computeSrResultDigest requires non-empty measurementGroups');
  }
  const canonicalGroups = measurementGroups.map(g => ({
    trackingId: String(g.trackingId || ''),
    trackingUid: g.trackingUid ? String(g.trackingUid) : null,
    finding: g.finding || null,
    findingSite: g.findingSite || null,
    referencedSegmentNumber: g.referencedSegmentNumber ?? null,
    measurements: (g.measurements || []).map(m => {
      const num = Number(m.value);
      if (!Number.isFinite(num)) {
        throw new Error(`computeSrResultDigest received non-finite measurement value '${m.value}'`);
      }
      return {
        quantity: m.quantity,
        value: Object.is(num, -0) ? 0 : num,
        unit: m.unit,
        measurementMethod: m.measurementMethod || SR_METHOD_SUM_OF_SEGMENTED_VOXEL_VOLUMES,
      };
    }),
  }));
  return sha256JsonHex({
    template: 'TID1500',
    sopClassUid,
    method,
    referencedSeg: referencedSeg
      ? {
          seriesInstanceUid: referencedSeg.seriesInstanceUid,
          sopInstanceUid: referencedSeg.sopInstanceUid,
        }
      : null,
    measurementGroups: canonicalGroups,
  });
}

function readSeqText(item, tag, charsetMode = 'utf8') {
  const el = item?.get(tag);
  if (!el?.raw) return '';
  return decodeDicomText(el.raw, charsetMode);
}

function readSeqF64(item, tag) {
  const el = item?.get(tag);
  if (!el?.raw || el.raw.length < 8) return null;
  return new DataView(el.raw.buffer, el.raw.byteOffset, 8).getFloat64(0, true);
}

function readSeqU16(item, tag) {
  const el = item?.get(tag);
  if (!el?.raw || el.raw.length < 2) return null;
  return new DataView(el.raw.buffer, el.raw.byteOffset, 2).getUint16(0, true);
}

function readCode(seqItems) {
  if (!Array.isArray(seqItems) || seqItems.length !== 1) return null;
  return {
    codeValue: readSeqText(seqItems[0], '0008,0100', 'ascii'),
    codingSchemeDesignator: readSeqText(seqItems[0], '0008,0102', 'ascii'),
    codeMeaning: readSeqText(seqItems[0], '0008,0104', 'utf8'),
  };
}

function collectNumericItems(contentItems, out = []) {
  for (const item of contentItems || []) {
    const vt = readSeqText(item, '0040,a040', 'ascii');
    if (vt === 'NUM') {
      const concept = readCode(item.get('0040,a043')?.items);
      const mv = item.get('0040,a300')?.items?.[0];
      const dsText = readSeqText(mv, '0040,a30a', 'ascii');
      const dsNum = dsText ? Number(dsText) : NaN;
      const fdNum = readSeqF64(mv, '0040,a161');
      const unit = readCode(mv?.get('0040,08ea')?.items);
      out.push({ concept, dsNum, fdNum, unit });
    }
    const children = item.get('0040,a730')?.items;
    if (Array.isArray(children) && children.length) {
      collectNumericItems(children, out);
    }
  }
  return out;
}

function collectReferencedSopsInContent(contentItems, out = []) {
  for (const item of contentItems || []) {
    const refs = item.get('0008,1199')?.items || [];
    for (const r of refs) {
      const sopClassUid = readSeqText(r, '0008,1150', 'ascii');
      const sopInstanceUid = readSeqText(r, '0008,1155', 'ascii');
      const referencedSegmentNumber = readSeqU16(r, '0062,000b');
      if (sopInstanceUid) out.push({ sopClassUid, sopInstanceUid, referencedSegmentNumber });
    }
    const children = item.get('0040,a730')?.items;
    if (Array.isArray(children) && children.length) {
      collectReferencedSopsInContent(children, out);
    }
  }
  return out;
}

/**
 * Verify a serialized TID 1500 Measurement Report DICOM SR by parsing it back
 * and checking allowlists, identity, TID 1500 header/template, evidence
 * references, and every coded numeric measurement & UCUM unit.
 */
export function verifySerializedSr({
  bytes,
  expectedMeta,
  expectedMeasurements,
  expectedEvidenceUids,
  numericTolerance = 1e-6,
}) {
  const decoded = parseDicomInstance(bytes);
  if (decoded.hasPrivateTags) {
    throw new Error('Serialized DICOM SR contains private DICOM tags');
  }
  for (const tag of decoded.topLevelTags) {
    if (!ALLOWED_SR_TAGS.has(tag)) {
      throw new Error(`Serialized DICOM SR contains disallowed DICOM tag (${tag})`);
    }
  }
  for (const nested of decoded.nestedTags) {
    const [parent, child] = nested.split('->');
    if (!isAllowedSrNestedTag(parent, child)) {
      throw new Error(`Serialized DICOM SR contains disallowed nested tag (${nested})`);
    }
  }
  if (decoded.sopClassUid !== expectedMeta.sopClassUid) {
    throw new Error(`Unexpected SR SOPClassUID '${decoded.sopClassUid}'`);
  }
  if (decoded.transferSyntaxUid !== TS_EXPLICIT_VR_LE) {
    throw new Error(`Unexpected SR TransferSyntaxUID '${decoded.transferSyntaxUid}'`);
  }
  if (decoded.modality !== 'SR') {
    throw new Error(`Unexpected SR Modality '${decoded.modality}'`);
  }
  if (decoded.seriesInstanceUid !== expectedMeta.seriesInstanceUid) {
    throw new Error('Decoded SR SeriesInstanceUID does not match reserved export UID');
  }
  if (decoded.sopInstanceUid !== expectedMeta.sopInstanceUid) {
    throw new Error('Decoded SR SOPInstanceUID does not match reserved slot UID');
  }
  if (
    decoded.studyInstanceUid !== expectedMeta.studyInstanceUid
    || decoded.patientId !== expectedMeta.patientId
    || decoded.issuerOfPatientId !== expectedMeta.issuerOfPatientId
    || !sameOriginalAttributes(decoded.originalAttributes, expectedMeta.originalAttributes)
  ) {
    throw new Error('Decoded SR patient/study identity does not match validated SourceContext');
  }
  if (decoded.valueType !== 'CONTAINER' || decoded.continuityOfContent !== 'SEPARATE') {
    throw new Error('Decoded SR root must be ValueType=CONTAINER, ContinuityOfContent=SEPARATE');
  }
  if (decoded.completionFlag !== 'COMPLETE' || decoded.verificationFlag !== 'UNVERIFIED') {
    throw new Error('Decoded SR requires CompletionFlag=COMPLETE and VerificationFlag=UNVERIFIED');
  }
  const rootConcept = readCode(decoded.sequences.get('0040,a043'));
  if (!rootConcept || rootConcept.codeValue !== '126000' || rootConcept.codingSchemeDesignator !== 'DCM') {
    throw new Error('Decoded SR ConceptNameCodeSequence must be (126000, DCM, Imaging Measurement Report)');
  }
  const tpl = decoded.sequences.get('0040,a504')?.[0];
  if (readSeqText(tpl, '0008,0105', 'ascii') !== 'DCMR' || readSeqText(tpl, '0040,db00', 'ascii') !== '1500') {
    throw new Error('Decoded SR ContentTemplateSequence must declare MappingResource=DCMR, TemplateIdentifier=1500');
  }

  if (!isValidDicomDate(decoded.contentDate)) {
    throw new Error('Decoded SR is missing valid Type 1 ContentDate (0008,0023)');
  }
  if (!isValidDicomTime(decoded.contentTime)) {
    throw new Error('Decoded SR is missing valid Type 1 ContentTime (0008,0033)');
  }
  if (expectedMeta.contentDate && decoded.contentDate !== expectedMeta.contentDate) {
    throw new Error(`Decoded SR ContentDate '${decoded.contentDate}' !== expected '${expectedMeta.contentDate}'`);
  }
  if (expectedMeta.contentTime && decoded.contentTime !== expectedMeta.contentTime) {
    throw new Error(`Decoded SR ContentTime '${decoded.contentTime}' !== expected '${expectedMeta.contentTime}'`);
  }

  // Verify CurrentRequestedProcedureEvidenceSequence contains all expected SOPInstanceUIDs.
  const evidenceSops = new Set();
  for (const studyItem of decoded.sequences.get('0040,a375') || []) {
    if (readSeqText(studyItem, '0020,000d', 'ascii') !== expectedMeta.studyInstanceUid) {
      throw new Error('Decoded SR evidence references mismatched StudyInstanceUID');
    }
    for (const serItem of studyItem.get('0008,1115')?.items || []) {
      for (const sopItem of serItem.get('0008,1199')?.items || []) {
        const uid = readSeqText(sopItem, '0008,1155', 'ascii');
        if (uid) evidenceSops.add(uid);
      }
    }
  }
  for (const uid of expectedEvidenceUids || []) {
    if (!evidenceSops.has(uid)) {
      throw new Error(`Decoded SR CurrentRequestedProcedureEvidenceSequence is missing expected SOPInstanceUID '${uid}'`);
    }
  }

  const charsetMode = decoded.specificCharacterSet === 'ISO_IR 192' ? 'utf8' : 'ascii';
  const contentItems = decoded.sequences.get('0040,a730') || [];
  const findChild = (items, rel, vt, codeValue, scheme) => (items || []).find(item => {
    if (rel && readSeqText(item, '0040,a010', 'ascii') !== rel) return false;
    if (vt && readSeqText(item, '0040,a040', 'ascii') !== vt) return false;
    const cn = readCode(item.get('0040,a043')?.items);
    return cn && cn.codeValue === codeValue && cn.codingSchemeDesignator === scheme;
  });

  // Verify TID 1500 Imaging Measurements -> Measurement Group hierarchy and relationships.
  const imgMeasContainer = findChild(contentItems, 'CONTAINS', 'CONTAINER', '126010', 'DCM');
  if (!imgMeasContainer) {
    throw new Error('Decoded SR is missing CONTAINS Imaging Measurements (126010, DCM) container');
  }
  const groupContainers = (imgMeasContainer.get('0040,a730')?.items || []).filter(item => {
    const cn = readCode(item.get('0040,a043')?.items);
    return readSeqText(item, '0040,a010', 'ascii') === 'CONTAINS'
      && readSeqText(item, '0040,a040', 'ascii') === 'CONTAINER'
      && cn?.codeValue === '125007'
      && cn?.codingSchemeDesignator === 'DCM';
  });
  if (groupContainers.length === 0) {
    throw new Error('Decoded SR Imaging Measurements contains no Measurement Group (125007, DCM)');
  }

  const expectedGroups = expectedMeta.expectedGroups || null;
  if (expectedGroups && groupContainers.length !== expectedGroups.length) {
    throw new Error(`Decoded SR Measurement Group count (${groupContainers.length}) !== expected (${expectedGroups.length})`);
  }

  const expAlgName = expectedMeta.algorithmName ?? null;
  const expAlgVersion = expectedMeta.algorithmVersion ?? null;
  const expAlgParams = expectedMeta.algorithmParameters ?? null;

  for (let gi = 0; gi < groupContainers.length; gi += 1) {
    const gChildren = groupContainers[gi].get('0040,a730')?.items || [];
    const trkIdItem = findChild(gChildren, 'HAS OBS CONTEXT', 'TEXT', '112039', 'DCM');
    const trkUidItem = findChild(gChildren, 'HAS OBS CONTEXT', 'UIDREF', '112040', 'DCM');
    if (!trkIdItem || !readSeqText(trkIdItem, '0040,a160', charsetMode)) {
      throw new Error(`Decoded SR Measurement Group ${gi} missing Tracking Identifier (112039, DCM)`);
    }
    if (!trkUidItem || !isValidUid(readSeqText(trkUidItem, '0040,a124', 'ascii'))) {
      throw new Error(`Decoded SR Measurement Group ${gi} missing valid Tracking Unique Identifier (112040, DCM)`);
    }
    const srcSerItem = findChild(gChildren, 'CONTAINS', 'UIDREF', '121232', 'DCM');
    if (expectedMeta.referencedSegSopUid) {
      if (!srcSerItem || !isValidUid(readSeqText(srcSerItem, '0040,a124', 'ascii'))) {
        throw new Error(`Decoded SR Measurement Group ${gi} missing Source series for segmentation (121232, DCM)`);
      }
      const segRefItem = findChild(gChildren, 'CONTAINS', 'IMAGE', '121191', 'DCM');
      const segRefSop = segRefItem?.get('0008,1199')?.items?.[0];
      if (
        !segRefSop
        || readSeqText(segRefSop, '0008,1150', 'ascii') !== SOP_SEG_STORAGE
        || readSeqText(segRefSop, '0008,1155', 'ascii') !== expectedMeta.referencedSegSopUid
      ) {
        throw new Error(`Decoded SR Measurement Group ${gi} missing Referenced Segment (121191, DCM) for companion SEG`);
      }
      const segNumRaw = segRefSop.get('0062,000b')?.raw;
      if (!segNumRaw || segNumRaw.length === 0 || (segNumRaw.length % 2) !== 0) {
        throw new Error(`Decoded SR Measurement Group ${gi} missing or invalid ReferencedSegmentNumber`);
      }
      const segNumView = new DataView(segNumRaw.buffer, segNumRaw.byteOffset, segNumRaw.byteLength);
      const segNums = [];
      for (let off = 0; off < segNumRaw.length; off += 2) {
        segNums.push(segNumView.getUint16(off, true));
      }
      if (expectedGroups?.[gi]) {
        const expSegNum = expectedGroups[gi].referencedSegmentNumber ?? 1;
        if (segNums.length !== 1 || segNums[0] !== expSegNum) {
          throw new Error(`Decoded SR Measurement Group ${gi} ReferencedSegmentNumber mismatch`);
        }
      }
    } else if (srcSerItem) {
      throw new Error(`Decoded SR Measurement Group ${gi} emitted Source series for segmentation (121232, DCM) without a Referenced Segment`);
    }

    // Verify Finding Site relationship is HAS CONCEPT MOD (never CONTAINS).
    for (const child of gChildren) {
      const cn = readCode(child.get('0040,a043')?.items);
      if (cn?.codeValue === '363698007' && cn?.codingSchemeDesignator === 'SCT') {
        if (readSeqText(child, '0040,a010', 'ascii') !== 'HAS CONCEPT MOD') {
          throw new Error(`Decoded SR Measurement Group ${gi} Finding Site must use relationship HAS CONCEPT MOD`);
        }
      }
    }

    if (expectedGroups?.[gi]) {
      const expGrp = expectedGroups[gi];
      if (readSeqText(trkIdItem, '0040,a160', charsetMode) !== expGrp.trackingId) {
        throw new Error(`Decoded SR Measurement Group ${gi} Tracking Identifier mismatch`);
      }
      if (expGrp.trackingUid && readSeqText(trkUidItem, '0040,a124', 'ascii') !== expGrp.trackingUid) {
        throw new Error(`Decoded SR Measurement Group ${gi} Tracking Unique Identifier mismatch`);
      }
      if (expGrp.finding) {
        const fItem = findChild(gChildren, 'CONTAINS', 'CODE', '121071', 'DCM');
        const fCode = readCode(fItem?.get('0040,a168')?.items);
        if (!fCode || fCode.codeValue !== expGrp.finding.codeValue || fCode.codingSchemeDesignator !== expGrp.finding.codingSchemeDesignator) {
          throw new Error(`Decoded SR Measurement Group ${gi} Finding (121071, DCM) mismatch`);
        }
      }
      if (expGrp.findingSite) {
        const fsItem = findChild(gChildren, 'HAS CONCEPT MOD', 'CODE', '363698007', 'SCT');
        const fsCode = readCode(fsItem?.get('0040,a168')?.items);
        if (!fsCode || fsCode.codeValue !== expGrp.findingSite.codeValue || fsCode.codingSchemeDesignator !== expGrp.findingSite.codingSchemeDesignator) {
          throw new Error(`Decoded SR Measurement Group ${gi} Finding Site (363698007, SCT) mismatch`);
        }
      }
    }

    // Verify every NUM item's algorithm modifiers use HAS CONCEPT MOD and match expected method/algorithm.
    const numItems = gChildren.filter(item => readSeqText(item, '0040,a040', 'ascii') === 'NUM');
    if (expectedGroups?.[gi] && numItems.length !== expectedGroups[gi].measurements.length) {
      throw new Error(`Decoded SR Measurement Group ${gi} NUM count mismatch`);
    }
    for (let mi = 0; mi < numItems.length; mi += 1) {
      const nChildren = numItems[mi].get('0040,a730')?.items || [];
      const mmItem = findChild(nChildren, 'HAS CONCEPT MOD', 'CODE', '370129005', 'SCT');
      const algNameItem = findChild(nChildren, 'HAS CONCEPT MOD', 'TEXT', '111001', 'DCM');
      const algVerItem = findChild(nChildren, 'HAS CONCEPT MOD', 'TEXT', '111003', 'DCM');
      if (!mmItem) {
        throw new Error(`Decoded SR Measurement Group ${gi} NUM ${mi} missing HAS CONCEPT MOD Measurement Method`);
      }
      if (!algNameItem || !readSeqText(algNameItem, '0040,a160', charsetMode)) {
        throw new Error(`Decoded SR Measurement Group ${gi} NUM ${mi} missing HAS CONCEPT MOD Algorithm Name (111001, DCM)`);
      }
      if (!algVerItem || !readSeqText(algVerItem, '0040,a160', charsetMode)) {
        throw new Error(`Decoded SR Measurement Group ${gi} NUM ${mi} missing HAS CONCEPT MOD Algorithm Version (111003, DCM)`);
      }
      if (expAlgName !== null && readSeqText(algNameItem, '0040,a160', charsetMode) !== expAlgName) {
        throw new Error(`Decoded SR Measurement Group ${gi} NUM ${mi} Algorithm Name mismatch`);
      }
      if (expAlgVersion !== null && readSeqText(algVerItem, '0040,a160', charsetMode) !== expAlgVersion) {
        throw new Error(`Decoded SR Measurement Group ${gi} NUM ${mi} Algorithm Version mismatch`);
      }
      if (expAlgParams) {
        const algParamItem = findChild(nChildren, 'HAS CONCEPT MOD', 'TEXT', '111002', 'DCM');
        if (!algParamItem || readSeqText(algParamItem, '0040,a160', charsetMode) !== expAlgParams) {
          throw new Error(`Decoded SR Measurement Group ${gi} NUM ${mi} Algorithm Parameters mismatch`);
        }
      }
      if (expectedGroups?.[gi]) {
        const expMethod = expectedGroups[gi].measurements[mi].measurementMethod || SR_METHOD_SUM_OF_SEGMENTED_VOXEL_VOLUMES;
        const mmCode = readCode(mmItem.get('0040,a168')?.items);
        if (!mmCode || mmCode.codeValue !== expMethod.codeValue || mmCode.codingSchemeDesignator !== expMethod.codingSchemeDesignator) {
          throw new Error(`Decoded SR Measurement Group ${gi} NUM ${mi} Measurement Method code mismatch`);
        }
      }
    }
  }

  const foundNums = collectNumericItems(contentItems);
  if (foundNums.length !== expectedMeasurements.length) {
    throw new Error(`Decoded SR numeric measurement count (${foundNums.length}) !== expected (${expectedMeasurements.length})`);
  }
  for (let i = 0; i < expectedMeasurements.length; i += 1) {
    const exp = expectedMeasurements[i];
    const got = foundNums[i];
    if (!got.concept || got.concept.codeValue !== exp.quantity.codeValue || got.concept.codingSchemeDesignator !== exp.quantity.codingSchemeDesignator) {
      throw new Error(`Decoded SR measurement ${i} quantity code mismatch`);
    }
    if (!got.unit || got.unit.codeValue !== exp.unit.codeValue || got.unit.codingSchemeDesignator !== exp.unit.codingSchemeDesignator) {
      throw new Error(`Decoded SR measurement ${i} UCUM unit mismatch`);
    }
    const tol = Math.max(numericTolerance, Math.abs(exp.value) * 1e-6);
    if (!Number.isFinite(got.dsNum) || Math.abs(got.dsNum - exp.value) > tol) {
      throw new Error(`Decoded SR measurement ${i} NumericValue (${got.dsNum}) !== expected (${exp.value})`);
    }
    if (!Number.isFinite(got.fdNum) || Math.abs(got.fdNum - exp.value) > 1e-9) {
      throw new Error(`Decoded SR measurement ${i} FloatingPointValue (${got.fdNum}) !== expected (${exp.value})`);
    }
  }

  const contentRefs = collectReferencedSopsInContent(contentItems);
  for (const ref of contentRefs) {
    if (!evidenceSops.has(ref.sopInstanceUid)) {
      throw new Error(`Decoded SR ContentSequence references SOPInstanceUID '${ref.sopInstanceUid}' absent from CurrentRequestedProcedureEvidenceSequence`);
    }
  }
  if (expectedMeta.referencedSegSopUid) {
    const hasSegRef = contentRefs.some(
      r => r.sopInstanceUid === expectedMeta.referencedSegSopUid && r.sopClassUid === SOP_SEG_STORAGE,
    );
    if (!hasSegRef) {
      throw new Error('Decoded SR ContentSequence does not reference companion DICOM SEG instance');
    }
  }

  return { decoded, measurementCount: foundNums.length, evidenceCount: evidenceSops.size };
}

/**
 * Pure, zero-network serializer for a DICOM TID 1500 Measurement Report SR
 * (Comprehensive SR 1.2.840.10008.5.1.4.1.1.88.33 by default, or Enhanced SR).
 */
export async function serializeMeasurementSr({
  sourceContext,
  spatialReferenceRole,
  reservation,
  measurementGroups,
  referencedSeg = null,
  method = { app: 'neurodesk', version: '1', algorithmName: 'Neurodesk', parameters: '' },
  sopClassUid = SOP_COMPREHENSIVE_SR_STORAGE,
  seriesDescription = 'Quantitative Measurements (TID 1500 SR) - Neurodesk',
  seriesNumber = 9020,
  contentDate = null,
  contentTime = null,
}) {
  if (sopClassUid !== SOP_COMPREHENSIVE_SR_STORAGE && sopClassUid !== SOP_ENHANCED_SR_STORAGE) {
    throw new Error(`Unsupported SR SOPClassUID '${sopClassUid}'`);
  }
  if (!sourceContext?.roles?.[spatialReferenceRole]) {
    throw new Error(`Spatial reference role '${spatialReferenceRole}' is missing from SourceContext`);
  }
  if (!reservation || !isValidUid(reservation.seriesInstanceUid) || !Array.isArray(reservation.slots) || reservation.slots.length !== 1) {
    throw new Error('DICOM SR export requires a valid gateway reservation with exactly 1 object slot');
  }
  const slotRec = reservation.slots[0];
  if (!slotRec || !isValidUid(slotRec.sopInstanceUid)) {
    throw new Error('Missing or invalid reserved SOPInstanceUID for DICOM SR slot 0');
  }
  if (referencedSeg) {
    if (!isValidUid(referencedSeg.seriesInstanceUid) || !isValidUid(referencedSeg.sopInstanceUid)) {
      throw new Error('referencedSeg requires valid seriesInstanceUid and sopInstanceUid');
    }
  }

  const forbiddenUids = new Set([sourceContext.studyInstanceUid]);
  for (const roleInfo of Object.values(sourceContext.roles)) {
    forbiddenUids.add(roleInfo.seriesInstanceUid);
    for (const u of roleInfo.allSopInstanceUids) forbiddenUids.add(u);
  }
  if (referencedSeg) {
    forbiddenUids.add(referencedSeg.seriesInstanceUid);
    forbiddenUids.add(referencedSeg.sopInstanceUid);
  }
  if (forbiddenUids.has(reservation.seriesInstanceUid) || forbiddenUids.has(slotRec.sopInstanceUid)) {
    throw new Error('SR export reservation reuses a source or companion SEG DICOM UID');
  }

  const refSeries = sourceContext.roles[spatialReferenceRole];
  const refSlice0 = refSeries.slices[0];
  const normGroups = await normalizeMeasurementGroups(measurementGroups, slotRec.sopInstanceUid);

  const appName = clampString(method?.app || 'neurodesk', 64);
  const appVersion = clampString(method?.version || '1', 64);
  const algorithmName = clampString(method?.algorithmName || appName, 64);
  const algorithmParams = method?.parameters ? String(method.parameters).trim() : '';
  const softwareVersions = clampString(`${appName} ${appVersion}`, 64);
  const cleanSeriesDescription = clampString(seriesDescription, 64);
  const studyDescVal = refSlice0.studyDescription ? clampString(refSlice0.studyDescription, 64) : '';
  const studyIdVal = refSlice0.studyId || '';

  const { effDate, effTime } = resolveDicomDateTime({
    contentDate,
    contentTime,
    createdAt: reservation.createdAt,
    contextLabel: 'DICOM SR export',
  });

  // Evidence sequence: source MR series + optional companion SEG series.
  const sourceSopRefs = refSeries.slices.map(s => ({
    sopClassUid: s.sopClassUid || SOP_MR_IMAGE_STORAGE,
    sopInstanceUid: s.sopInstanceUid,
  }));
  const evidenceSeriesItems = [
    [
      {
        group: 0x0008,
        elem: 0x1199,
        vr: 'SQ',
        value: sourceSopRefs.map(r => [
          { group: 0x0008, elem: 0x1150, vr: 'UI', value: r.sopClassUid },
          { group: 0x0008, elem: 0x1155, vr: 'UI', value: r.sopInstanceUid },
        ]),
      },
      { group: 0x0020, elem: 0x000E, vr: 'UI', value: refSeries.seriesInstanceUid },
    ],
  ];
  const expectedEvidenceUids = sourceSopRefs.map(r => r.sopInstanceUid);
  if (referencedSeg) {
    evidenceSeriesItems.push([
      {
        group: 0x0008,
        elem: 0x1199,
        vr: 'SQ',
        value: [[
          { group: 0x0008, elem: 0x1150, vr: 'UI', value: SOP_SEG_STORAGE },
          { group: 0x0008, elem: 0x1155, vr: 'UI', value: referencedSeg.sopInstanceUid },
        ]],
      },
      { group: 0x0020, elem: 0x000E, vr: 'UI', value: referencedSeg.seriesInstanceUid },
    ]);
    expectedEvidenceUids.push(referencedSeg.sopInstanceUid);
  }

  // Build TID 1500 ContentSequence tree.
  const imageLibraryEntries = [
    makeCodeItem(
      'HAS ACQ CONTEXT',
      { codeValue: '121139', codingSchemeDesignator: 'DCM', codeMeaning: 'Modality' },
      { codeValue: refSeries.modality || 'MR', codingSchemeDesignator: 'DCM', codeMeaning: 'Magnetic Resonance' },
    ),
    ...sourceSopRefs.map(ref => makeImageRefItem('CONTAINS', null, [ref])),
  ];

  const expectedMeasurements = [];
  const measurementGroupContainers = normGroups.map(grp => {
    const groupChildren = [
      makeTextItem(
        'HAS OBS CONTEXT',
        { codeValue: '112039', codingSchemeDesignator: 'DCM', codeMeaning: 'Tracking Identifier' },
        grp.trackingId,
      ),
      makeUidRefItem(
        'HAS OBS CONTEXT',
        { codeValue: '112040', codingSchemeDesignator: 'DCM', codeMeaning: 'Tracking Unique Identifier' },
        grp.trackingUid,
      ),
    ];
    if (referencedSeg) {
      // TID 1411 row 12: Source series for segmentation (121232) applies only when a Referenced Segment is present.
      groupChildren.push(
        makeUidRefItem(
          'CONTAINS',
          { codeValue: '121232', codingSchemeDesignator: 'DCM', codeMeaning: 'Source series for segmentation' },
          refSeries.seriesInstanceUid,
        ),
        makeImageRefItem(
          'CONTAINS',
          { codeValue: '121191', codingSchemeDesignator: 'DCM', codeMeaning: 'Referenced Segment' },
          [{
            sopClassUid: SOP_SEG_STORAGE,
            sopInstanceUid: referencedSeg.sopInstanceUid,
            referencedSegmentNumber: grp.referencedSegmentNumber ?? 1,
          }],
        ),
      );
    }
    if (grp.finding) {
      groupChildren.push(
        makeCodeItem(
          'CONTAINS',
          { codeValue: '121071', codingSchemeDesignator: 'DCM', codeMeaning: 'Finding' },
          grp.finding,
        ),
      );
    }
    if (grp.findingSite) {
      groupChildren.push(
        makeCodeItem(
          'HAS CONCEPT MOD',
          { codeValue: '363698007', codingSchemeDesignator: 'SCT', codeMeaning: 'Finding Site' },
          grp.findingSite,
        ),
      );
    }
    for (const m of grp.measurements) {
      expectedMeasurements.push(m);
      const numChildren = [
        makeCodeItem(
          'HAS CONCEPT MOD',
          { codeValue: '370129005', codingSchemeDesignator: 'SCT', codeMeaning: 'Measurement Method' },
          m.measurementMethod,
        ),
        makeTextItem(
          'HAS CONCEPT MOD',
          { codeValue: '111001', codingSchemeDesignator: 'DCM', codeMeaning: 'Algorithm Name' },
          algorithmName,
        ),
        makeTextItem(
          'HAS CONCEPT MOD',
          { codeValue: '111003', codingSchemeDesignator: 'DCM', codeMeaning: 'Algorithm Version' },
          appVersion,
        ),
        ...(algorithmParams
          ? [makeTextItem(
              'HAS CONCEPT MOD',
              { codeValue: '111002', codingSchemeDesignator: 'DCM', codeMeaning: 'Algorithm Parameters' },
              algorithmParams,
            )]
          : []),
      ];
      groupChildren.push(makeNumItem('CONTAINS', m.quantity, m.value, m.unit, numChildren));
    }
    return makeContainerItem(
      'CONTAINS',
      { codeValue: '125007', codingSchemeDesignator: 'DCM', codeMeaning: 'Measurement Group' },
      groupChildren,
    );
  });

  const rootContentSequence = [
    makeCodeItem(
      'HAS CONCEPT MOD',
      { codeValue: '121049', codingSchemeDesignator: 'DCM', codeMeaning: 'Language of Content Item and Descendants' },
      { codeValue: 'en', codingSchemeDesignator: 'RFC5646', codeMeaning: 'English' },
    ),
    makeCodeItem(
      'HAS OBS CONTEXT',
      { codeValue: '121005', codingSchemeDesignator: 'DCM', codeMeaning: 'Observer Type' },
      { codeValue: '121007', codingSchemeDesignator: 'DCM', codeMeaning: 'Device' },
    ),
    makeUidRefItem(
      'HAS OBS CONTEXT',
      { codeValue: '121012', codingSchemeDesignator: 'DCM', codeMeaning: 'Device Observer UID' },
      IMPLEMENTATION_CLASS_UID,
    ),
    makeTextItem(
      'HAS OBS CONTEXT',
      { codeValue: '121013', codingSchemeDesignator: 'DCM', codeMeaning: 'Device Observer Name' },
      appName,
    ),
    makeTextItem(
      'HAS OBS CONTEXT',
      { codeValue: '121014', codingSchemeDesignator: 'DCM', codeMeaning: 'Device Observer Manufacturer' },
      'Neurodesk',
    ),
    makeTextItem(
      'HAS OBS CONTEXT',
      { codeValue: '121015', codingSchemeDesignator: 'DCM', codeMeaning: 'Device Observer Model Name' },
      softwareVersions,
    ),
    makeCodeItem(
      'HAS CONCEPT MOD',
      { codeValue: '121058', codingSchemeDesignator: 'DCM', codeMeaning: 'Procedure reported' },
      { codeValue: '363679005', codingSchemeDesignator: 'SCT', codeMeaning: 'Imaging' },
    ),
    makeContainerItem(
      'CONTAINS',
      { codeValue: '111028', codingSchemeDesignator: 'DCM', codeMeaning: 'Image Library' },
      [
        makeContainerItem(
          'CONTAINS',
          { codeValue: '126200', codingSchemeDesignator: 'DCM', codeMeaning: 'Image Library Group' },
          imageLibraryEntries,
        ),
      ],
    ),
    makeContainerItem(
      'CONTAINS',
      { codeValue: '126010', codingSchemeDesignator: 'DCM', codeMeaning: 'Imaging Measurements' },
      measurementGroupContainers,
    ),
  ];

  const textValues = [
    sourceContext.originalAttributes.patientName,
    sourceContext.patientId,
    sourceContext.issuerOfPatientId,
    sourceContext.originalAttributes.accessionNumber,
    studyDescVal,
    studyIdVal,
    refSlice0.referringPhysicianName,
    cleanSeriesDescription,
    appName,
    appVersion,
    clampString(method?.deviceSerialNumber || 'NEURODESK-WEBAPP', 64),
    softwareVersions,
    algorithmName,
    algorithmParams,
    ...normGroups.flatMap(g => [
      g.trackingId,
      g.finding?.codeMeaning || '',
      g.findingSite?.codeMeaning || '',
      ...g.measurements.flatMap(m => [
        m.quantity.codeMeaning,
        m.unit.codeMeaning,
        m.measurementMethod?.codeMeaning || '',
      ]),
    ]),
  ];
  const needUtf8Charset = refSlice0.specificCharacterSet === 'ISO_IR 192' || textValues.some(v => v && hasNonAscii(v));

  const metaElements = [
    { group: 0x0002, elem: 0x0001, vr: 'OB', value: new Uint8Array([0x00, 0x01]) },
    { group: 0x0002, elem: 0x0002, vr: 'UI', value: sopClassUid },
    { group: 0x0002, elem: 0x0003, vr: 'UI', value: slotRec.sopInstanceUid },
    { group: 0x0002, elem: 0x0010, vr: 'UI', value: TS_EXPLICIT_VR_LE },
    { group: 0x0002, elem: 0x0012, vr: 'UI', value: IMPLEMENTATION_CLASS_UID },
    { group: 0x0002, elem: 0x0013, vr: 'SH', value: IMPLEMENTATION_VERSION_NAME },
  ];

  const datasetElements = [
    ...(needUtf8Charset ? [{ group: 0x0008, elem: 0x0005, vr: 'CS', value: 'ISO_IR 192' }] : []),
    { group: 0x0008, elem: 0x0016, vr: 'UI', value: sopClassUid },
    { group: 0x0008, elem: 0x0018, vr: 'UI', value: slotRec.sopInstanceUid },
    { group: 0x0008, elem: 0x0020, vr: 'DA', value: refSlice0.studyDate || '' },
    ...(effDate ? [{ group: 0x0008, elem: 0x0021, vr: 'DA', value: effDate }] : []),
    ...(effDate ? [{ group: 0x0008, elem: 0x0023, vr: 'DA', value: effDate }] : []),
    { group: 0x0008, elem: 0x0030, vr: 'TM', value: refSlice0.studyTime || '' },
    ...(effTime ? [{ group: 0x0008, elem: 0x0031, vr: 'TM', value: effTime }] : []),
    ...(effTime ? [{ group: 0x0008, elem: 0x0033, vr: 'TM', value: effTime }] : []),
    { group: 0x0008, elem: 0x0050, vr: 'SH', value: sourceContext.originalAttributes.accessionNumber || '' },
    { group: 0x0008, elem: 0x0060, vr: 'CS', value: 'SR' },
    { group: 0x0008, elem: 0x0070, vr: 'LO', value: 'Neurodesk' },
    { group: 0x0008, elem: 0x0090, vr: 'PN', value: refSlice0.referringPhysicianName || '' },
    ...(studyDescVal ? [{ group: 0x0008, elem: 0x1030, vr: 'LO', value: studyDescVal }] : []),
    { group: 0x0008, elem: 0x103E, vr: 'LO', value: cleanSeriesDescription },
    { group: 0x0008, elem: 0x1090, vr: 'LO', value: appName },
    { group: 0x0008, elem: 0x1111, vr: 'SQ', value: [] },
    { group: 0x0010, elem: 0x0010, vr: 'PN', value: sourceContext.originalAttributes.patientName || '' },
    { group: 0x0010, elem: 0x0020, vr: 'LO', value: sourceContext.patientId || '' },
    ...(sourceContext.issuerOfPatientId ? [{ group: 0x0010, elem: 0x0021, vr: 'LO', value: sourceContext.issuerOfPatientId }] : []),
    { group: 0x0010, elem: 0x0030, vr: 'DA', value: sourceContext.originalAttributes.patientBirthDate || '' },
    { group: 0x0010, elem: 0x0040, vr: 'CS', value: sourceContext.originalAttributes.patientSex || '' },
    { group: 0x0018, elem: 0x1000, vr: 'LO', value: clampString(method?.deviceSerialNumber || 'NEURODESK-WEBAPP', 64) },
    { group: 0x0018, elem: 0x1020, vr: 'LO', value: softwareVersions },
    { group: 0x0020, elem: 0x000D, vr: 'UI', value: sourceContext.studyInstanceUid },
    { group: 0x0020, elem: 0x000E, vr: 'UI', value: reservation.seriesInstanceUid },
    { group: 0x0020, elem: 0x0010, vr: 'SH', value: studyIdVal },
    { group: 0x0020, elem: 0x0011, vr: 'IS', value: String(seriesNumber) },
    { group: 0x0020, elem: 0x0013, vr: 'IS', value: '1' },
    { group: 0x0040, elem: 0xA040, vr: 'CS', value: 'CONTAINER' },
    { group: 0x0040, elem: 0xA043, vr: 'SQ', value: [encodeCodeSeqItem(SR_CODE_IMAGING_MEASUREMENT_REPORT)] },
    { group: 0x0040, elem: 0xA050, vr: 'CS', value: 'SEPARATE' },
    { group: 0x0040, elem: 0xA372, vr: 'SQ', value: [] },
    {
      group: 0x0040,
      elem: 0xA375,
      vr: 'SQ',
      value: [[
        { group: 0x0008, elem: 0x1115, vr: 'SQ', value: evidenceSeriesItems },
        { group: 0x0020, elem: 0x000D, vr: 'UI', value: sourceContext.studyInstanceUid },
      ]],
    },
    { group: 0x0040, elem: 0xA491, vr: 'CS', value: 'COMPLETE' },
    { group: 0x0040, elem: 0xA493, vr: 'CS', value: 'UNVERIFIED' },
    {
      group: 0x0040,
      elem: 0xA504,
      vr: 'SQ',
      value: [[
        { group: 0x0008, elem: 0x0105, vr: 'CS', value: 'DCMR' },
        { group: 0x0040, elem: 0xDB00, vr: 'CS', value: '1500' },
      ]],
    },
    { group: 0x0040, elem: 0xA730, vr: 'SQ', value: rootContentSequence },
  ];

  const bytes = encodeDicomPart10({ metaElements, datasetElements });

  // Mandatory trusted-app round-trip self-check before upload!
  const check = verifySerializedSr({
    bytes,
    expectedMeta: {
      sopClassUid,
      seriesInstanceUid: reservation.seriesInstanceUid,
      sopInstanceUid: slotRec.sopInstanceUid,
      studyInstanceUid: sourceContext.studyInstanceUid,
      patientId: sourceContext.patientId,
      issuerOfPatientId: sourceContext.issuerOfPatientId,
      originalAttributes: sourceContext.originalAttributes,
      referencedSegSopUid: referencedSeg?.sopInstanceUid || null,
      contentDate: effDate,
      contentTime: effTime,
      expectedGroups: normGroups,
      algorithmName,
      algorithmVersion: appVersion,
      algorithmParameters: algorithmParams || null,
    },
    expectedMeasurements,
    expectedEvidenceUids,
  });

  const sha256 = await sha256Hex(bytes);

  return {
    seriesInstanceUid: reservation.seriesInstanceUid,
    sopInstanceUid: slotRec.sopInstanceUid,
    sopClassUid,
    seriesDescription: cleanSeriesDescription,
    measurementCount: check.measurementCount,
    evidenceCount: check.evidenceCount,
    measurementGroups: normGroups,
    slots: [{
      slot: 0,
      sopInstanceUid: slotRec.sopInstanceUid,
      bytes,
      sha256,
      sourceImageSopUids: expectedEvidenceUids,
    }],
  };
}

/**
 * Independently verify a DICOM SR document read back from a PACS archive.
 */
export function verifyReadBackSr({
  retrievedBytes,
  sourceContext,
  spatialReferenceRole,
  expectedMeasurements,
  expectedGroups = null,
  expectedMethod = null,
  referencedSeg = null,
  expectedSopClassUid = SOP_COMPREHENSIVE_SR_STORAGE,
  expectedSeriesUid = null,
  expectedSopUid = null,
  numericTolerance = 1e-6,
}) {
  const raw = toUint8Array(retrievedBytes);
  const parsed = parseDicomInstance(raw);
  const refSeries = sourceContext.roles[spatialReferenceRole];
  const expectedEvidenceUids = refSeries.slices.map(s => s.sopInstanceUid);
  if (referencedSeg?.sopInstanceUid) expectedEvidenceUids.push(referencedSeg.sopInstanceUid);

  const flatMeasurements = expectedMeasurements
    || (expectedGroups ? expectedGroups.flatMap(g => g.measurements || []) : []);

  return verifySerializedSr({
    bytes: raw,
    expectedMeta: {
      sopClassUid: expectedSopClassUid,
      seriesInstanceUid: expectedSeriesUid || parsed.seriesInstanceUid,
      sopInstanceUid: expectedSopUid || parsed.sopInstanceUid,
      studyInstanceUid: sourceContext.studyInstanceUid,
      patientId: sourceContext.patientId,
      issuerOfPatientId: sourceContext.issuerOfPatientId,
      originalAttributes: sourceContext.originalAttributes,
      referencedSegSopUid: referencedSeg?.sopInstanceUid || null,
      expectedGroups,
      algorithmName: expectedMethod?.algorithmName ? clampString(expectedMethod.algorithmName, 64) : (expectedMethod?.app ? clampString(expectedMethod.app, 64) : null),
      algorithmVersion: expectedMethod?.version ? clampString(expectedMethod.version, 64) : null,
      algorithmParameters: expectedMethod?.parameters ? String(expectedMethod.parameters).trim() : null,
    },
    expectedMeasurements: flatMeasurements,
    expectedEvidenceUids,
    numericTolerance,
  });
}
