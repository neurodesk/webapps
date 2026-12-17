// Pure, zero-network source-frame DICOM SEG (1.2.840.10008.5.1.4.1.1.66.4)
// serializer, volumetric calculator, trusted-app bit-exact verifier, and PACS
// read-back verifier (PS3.3 §A.51 BINARY Segmentation IOD).
// See docs/architecture/pacs-transfer-protocol.md and issue #988 Stage 4.

import {
  ALLOWED_SEG_TAGS,
  IMPLEMENTATION_CLASS_UID,
  IMPLEMENTATION_VERSION_NAME,
  SOP_MR_IMAGE_STORAGE,
  SOP_SEG_STORAGE,
  TS_EXPLICIT_VR_LE,
  atBytes,
  decodeDicomText,
  encodeDicomPart10,
  isAllowedSegNestedTag,
  isValidUid,
  parseDicomInstance,
  sha256Hex,
  sha256JsonHex,
  toUint8Array,
  u16ArrayBytes,
  u16Bytes,
  u32ArrayBytes,
  u32Bytes,
} from './dicom-io.js';
import {
  DEFAULT_GEOMETRY_TOLERANCE_MM,
  DEFAULT_ORIENTATION_TOLERANCE,
  extractMappedPlane,
  mapVolumeToSourcePlanes,
} from './source-context.js';
import { formatDs } from './derived-mr-exporter.js';

export const DEFAULT_BRAIN_SEGMENT = Object.freeze({
  segmentNumber: 1,
  labelValue: 1,
  label: 'Brain',
  description: 'Extracted brain parenchyma mask',
  category: { codeValue: '123037004', codingSchemeDesignator: 'SCT', codeMeaning: 'Anatomical Structure' },
  type: { codeValue: '12738006', codingSchemeDesignator: 'SCT', codeMeaning: 'Brain' },
  anatomicRegion: { codeValue: '12738006', codingSchemeDesignator: 'SCT', codeMeaning: 'Brain' },
  algorithmType: 'AUTOMATIC',
  algorithmName: 'Neurodesk Brain Extraction',
  recommendedDisplayCIELabValue: [34816, 48128, 41984],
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

function sanitizeContentLabel(str) {
  const cleaned = String(str ?? 'SEGMENTATION')
    .toUpperCase()
    .replace(/[^A-Z0-9_ ]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .trim();
  return (cleaned || 'SEGMENTATION').slice(0, 16);
}

function approxEq(a, b, tol) {
  return Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) <= tol;
}

function approxEqArray(a, b, tol) {
  return Array.isArray(a) && Array.isArray(b) && a.length === b.length
    && a.every((v, i) => approxEq(v, b[i], tol));
}

function sameOriginalAttributes(a, b) {
  return (a?.patientName || '') === (b?.patientName || '')
    && (a?.patientBirthDate || '') === (b?.patientBirthDate || '')
    && (a?.patientSex || '') === (b?.patientSex || '')
    && (a?.accessionNumber || '') === (b?.accessionNumber || '');
}

function encodeCodeSeqItem(code) {
  if (!code || !code.codeValue || !code.codingSchemeDesignator || !code.codeMeaning) {
    throw new Error('DICOM coded entry requires codeValue, codingSchemeDesignator, and codeMeaning');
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

function deriveDimensionOrgUid(sopInstanceUid, hashHex) {
  const numeric = BigInt(`0x${hashHex.slice(0, 24)}`).toString(10);
  const uid = `${IMPLEMENTATION_CLASS_UID}.8.${numeric}`;
  if (!isValidUid(uid) || uid === sopInstanceUid) {
    throw new Error('Failed to derive valid DimensionOrganizationUID');
  }
  return uid;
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

function normalizeAffine16(affine) {
  if (!affine) throw new Error('A 4x4 RAS affine is required');
  if (Array.isArray(affine) && affine.length === 4 && Array.isArray(affine[0])) {
    return Float32Array.from([
      affine[0][0], affine[0][1], affine[0][2], affine[0][3],
      affine[1][0], affine[1][1], affine[1][2], affine[1][3],
      affine[2][0], affine[2][1], affine[2][2], affine[2][3],
      affine[3][0], affine[3][1], affine[3][2], affine[3][3],
    ]);
  }
  if (affine.length === 16) return Float32Array.from(affine);
  throw new Error('Affine must be a 4x4 matrix or flat length-16 array');
}

/** Absolute determinant of the upper-left 3x3 affine gives exact physical voxel volume in mm^3. */
export function voxelVolumeMm3(affine) {
  const m = normalizeAffine16(affine);
  const det = m[0] * (m[5] * m[10] - m[6] * m[9])
    - m[1] * (m[4] * m[10] - m[6] * m[8])
    + m[2] * (m[4] * m[9] - m[5] * m[8]);
  const vol = Math.abs(det);
  if (!Number.isFinite(vol) || vol <= 0) {
    throw new Error('Affine determinant is non-positive or non-finite');
  }
  return vol;
}

function normalizeSegments(segments) {
  if (!Array.isArray(segments) || segments.length === 0) {
    throw new Error('At least one segment specification is required for DICOM SEG export');
  }
  const seenNumbers = new Set();
  const normalized = segments.map((seg, idx) => {
    const segmentNumber = Number(seg.segmentNumber ?? (idx + 1));
    if (!Number.isInteger(segmentNumber) || segmentNumber < 1 || segmentNumber > 65535) {
      throw new Error(`Invalid SegmentNumber '${seg.segmentNumber}'`);
    }
    if (seenNumbers.has(segmentNumber)) {
      throw new Error(`Duplicate SegmentNumber ${segmentNumber}`);
    }
    seenNumbers.add(segmentNumber);
    const label = clampString(seg.label, 64);
    if (!label) throw new Error(`Segment ${segmentNumber} requires a non-empty label`);
    const algorithmType = String(seg.algorithmType || 'AUTOMATIC').toUpperCase();
    if (!['AUTOMATIC', 'SEMIAUTOMATIC', 'MANUAL'].includes(algorithmType)) {
      throw new Error(`Invalid SegmentAlgorithmType '${algorithmType}'`);
    }
    const algorithmName = clampString(seg.algorithmName || 'Neurodesk', 64);
    if (algorithmType !== 'MANUAL' && !algorithmName) {
      throw new Error(`Segment ${segmentNumber} requires SegmentAlgorithmName for ${algorithmType} segmentation`);
    }
    const labelValue = seg.labelValue ?? segmentNumber;
    if (!Number.isFinite(labelValue) || labelValue <= 0) {
      throw new Error(`Segment ${segmentNumber} requires a positive labelValue`);
    }
    const cielab = Array.isArray(seg.recommendedDisplayCIELabValue) && seg.recommendedDisplayCIELabValue.length === 3
      ? seg.recommendedDisplayCIELabValue.map(v => Math.max(0, Math.min(65535, Math.round(Number(v)))))
      : [34816, 48128, 41984];
    return {
      segmentNumber,
      labelValue,
      matchPredicate: typeof seg.match === 'function'
        ? seg.match
        : (typeof seg.matchPredicate === 'function' ? seg.matchPredicate : null),
      label,
      description: clampString(seg.description || '', 1024),
      category: seg.category || DEFAULT_BRAIN_SEGMENT.category,
      type: seg.type || DEFAULT_BRAIN_SEGMENT.type,
      anatomicRegion: seg.anatomicRegion || null,
      algorithmType,
      algorithmName,
      recommendedDisplayCIELabValue: cielab,
      trackingId: seg.trackingId ? clampString(seg.trackingId, 256) : null,
      trackingUid: seg.trackingUid && isValidUid(seg.trackingUid) ? seg.trackingUid : null,
    };
  });
  normalized.sort((a, b) => a.segmentNumber - b.segmentNumber);
  for (let i = 0; i < normalized.length; i += 1) {
    if (normalized[i].segmentNumber !== i + 1) {
      throw new Error(`SegmentNumber values must be contiguous starting at 1 (expected ${i + 1}, got ${normalized[i].segmentNumber})`);
    }
  }
  return normalized;
}

function matchesSegment(voxelValue, seg) {
  if (seg.matchPredicate) return Boolean(seg.matchPredicate(voxelValue));
  if (!Number.isFinite(voxelValue)) return false;
  if (seg.labelValue === 1 && seg._binarySingle) return voxelValue > 0.5;
  return Math.round(voxelValue) === Math.round(seg.labelValue);
}

/**
 * Compute exact voxel counts and physical volumes (mm^3 and cm^3) per segment
 * using the volume's 4x4 RAS affine determinant.
 */
export function computeSegmentVolumes({ data, dims, affine, segments = [DEFAULT_BRAIN_SEGMENT] }) {
  if (!data || !dims || !affine) throw new Error('computeSegmentVolumes requires data, dims, and affine');
  const nx = Number(dims[0]);
  const ny = Number(dims[1]);
  const nz = Number(dims[2]);
  const totalVoxels = nx * ny * nz;
  if (data.length !== totalVoxels) {
    throw new Error(`Mask data length (${data.length}) does not match dims [${nx}x${ny}x${nz}]`);
  }
  const voxVol = voxelVolumeMm3(affine);
  const normSegs = normalizeSegments(segments);
  const singleBinary = normSegs.length === 1 && normSegs[0].labelValue === 1 && !normSegs[0].matchPredicate;
  if (singleBinary) normSegs[0]._binarySingle = true;

  const counts = new Array(normSegs.length).fill(0);
  for (let i = 0; i < totalVoxels; i += 1) {
    const val = data[i];
    if (val === 0) continue;
    for (let s = 0; s < normSegs.length; s += 1) {
      if (matchesSegment(val, normSegs[s])) counts[s] += 1;
    }
  }

  return {
    voxelVolumeMm3: voxVol,
    totalVoxels,
    segments: normSegs.map((seg, idx) => {
      const voxelCount = counts[idx];
      const volumeMm3 = voxelCount * voxVol;
      return {
        segmentNumber: seg.segmentNumber,
        label: seg.label,
        category: seg.category,
        type: seg.type,
        anatomicRegion: seg.anatomicRegion,
        voxelCount,
        volumeMm3,
        volumeCm3: volumeMm3 / 1000,
      };
    }),
  };
}

/**
 * Compute a deterministic canonical SHA-256 digest of a segmentation result,
 * binding dimensions, RAS affine, segment labels/codes, and exact binary mask bits.
 */
export async function computeSegResultDigest({ data, dims, affine, segments = [DEFAULT_BRAIN_SEGMENT] }) {
  if (!data || !dims || !affine) throw new Error('computeSegResultDigest requires data, dims, and affine');
  const nx = Number(dims[0]);
  const ny = Number(dims[1]);
  const nz = Number(dims[2]);
  const expectedLen = nx * ny * nz;
  if (data.length !== expectedLen) {
    throw new Error(`Mask data length (${data.length}) does not match dims [${nx}x${ny}x${nz}]`);
  }
  const aff16 = normalizeAffine16(affine);
  const normSegs = normalizeSegments(segments);
  const singleBinary = normSegs.length === 1 && normSegs[0].labelValue === 1 && !normSegs[0].matchPredicate;
  if (singleBinary) normSegs[0]._binarySingle = true;

  const segmentDigests = [];
  for (const seg of normSegs) {
    const packed = new Uint8Array(Math.ceil(expectedLen / 8));
    for (let i = 0; i < expectedLen; i += 1) {
      if (matchesSegment(data[i], seg)) {
        packed[i >>> 3] |= (1 << (i & 7));
      }
    }
    const maskSha256 = await sha256Hex(packed);
    segmentDigests.push({
      segmentNumber: seg.segmentNumber,
      label: seg.label,
      category: seg.category,
      type: seg.type,
      anatomicRegion: seg.anatomicRegion,
      algorithmType: seg.algorithmType,
      algorithmName: seg.algorithmName,
      maskSha256,
    });
  }
  const roundedAffine = Array.from(aff16, v => Math.round(Number(v) * 1e6) / 1e6);
  return sha256JsonHex({
    dims: [nx, ny, nz],
    affine: roundedAffine,
    segments: segmentDigests,
  });
}

function readSeqDsArray(item, tag) {
  const el = item?.get(tag);
  if (!el?.raw) return null;
  const txt = decodeDicomText(el.raw, 'ascii');
  if (!txt) return null;
  const nums = txt.split('\\').map(s => Number(s.trim()));
  return nums.every(Number.isFinite) ? nums : null;
}

function readSeqU16(item, tag) {
  const el = item?.get(tag);
  if (!el?.raw || el.raw.length < 2) return null;
  return new DataView(el.raw.buffer, el.raw.byteOffset, 2).getUint16(0, true);
}

function readSeqText(item, tag, charsetMode = 'utf8') {
  const el = item?.get(tag);
  if (!el?.raw) return '';
  return decodeDicomText(el.raw, charsetMode);
}

function readCodeTriplet(seqItems) {
  if (!Array.isArray(seqItems) || seqItems.length !== 1) return null;
  const item = seqItems[0];
  return {
    codeValue: readSeqText(item, '0008,0100', 'ascii'),
    codingSchemeDesignator: readSeqText(item, '0008,0102', 'ascii'),
    codeMeaning: readSeqText(item, '0008,0104', 'utf8'),
  };
}

/**
 * Verify a serialized DICOM SEG object by parsing it back and checking every
 * allowlist rule, identity tag, segment code, shared/per-frame functional group,
 * source-frame reference, and every single binary pixel bit across all frames.
 */
export function verifySerializedSeg({
  bytes,
  expectedFrames,
  expectedSegments,
  expectedMeta,
  geometryToleranceMm = 1e-3,
  orientationTolerance = DEFAULT_ORIENTATION_TOLERANCE,
}) {
  const decoded = parseDicomInstance(bytes);
  if (decoded.hasPrivateTags) {
    throw new Error('Serialized DICOM SEG contains private DICOM tags');
  }
  for (const tag of decoded.topLevelTags) {
    if (!ALLOWED_SEG_TAGS.has(tag)) {
      throw new Error(`Serialized DICOM SEG contains disallowed DICOM tag (${tag})`);
    }
  }
  for (const nested of decoded.nestedTags) {
    const [parent, child] = nested.split('->');
    if (!isAllowedSegNestedTag(parent, child)) {
      throw new Error(`Serialized DICOM SEG contains disallowed nested tag (${nested})`);
    }
  }
  if (decoded.sopClassUid !== SOP_SEG_STORAGE) {
    throw new Error(`Unexpected SEG SOPClassUID '${decoded.sopClassUid}'`);
  }
  if (decoded.transferSyntaxUid !== TS_EXPLICIT_VR_LE) {
    throw new Error(`Unexpected SEG TransferSyntaxUID '${decoded.transferSyntaxUid}'`);
  }
  if (decoded.modality !== 'SEG') {
    throw new Error(`Unexpected SEG Modality '${decoded.modality}'`);
  }
  if (decoded.segmentationType !== 'BINARY') {
    throw new Error(`Unexpected SegmentationType '${decoded.segmentationType}'`);
  }
  if (decoded.seriesInstanceUid !== expectedMeta.seriesInstanceUid) {
    throw new Error('Decoded SEG SeriesInstanceUID does not match reserved export UID');
  }
  if (decoded.sopInstanceUid !== expectedMeta.sopInstanceUid) {
    throw new Error('Decoded SEG SOPInstanceUID does not match reserved slot UID');
  }
  if (
    decoded.studyInstanceUid !== expectedMeta.studyInstanceUid
    || decoded.patientId !== expectedMeta.patientId
    || decoded.issuerOfPatientId !== expectedMeta.issuerOfPatientId
    || !sameOriginalAttributes(decoded.originalAttributes, expectedMeta.originalAttributes)
  ) {
    throw new Error('Decoded SEG patient/study identity does not match validated SourceContext');
  }
  if (decoded.frameOfReferenceUid !== expectedMeta.frameOfReferenceUid) {
    throw new Error('Decoded SEG FrameOfReferenceUID does not match spatial reference series');
  }
  if (decoded.rows !== expectedMeta.rows || decoded.columns !== expectedMeta.columns) {
    throw new Error(`Decoded SEG dimensions ${decoded.columns}x${decoded.rows} do not match ${expectedMeta.columns}x${expectedMeta.rows}`);
  }
  if (decoded.numberOfFrames !== expectedFrames.length) {
    throw new Error(`Decoded SEG NumberOfFrames (${decoded.numberOfFrames}) !== expected (${expectedFrames.length})`);
  }

  if (!isValidDicomDate(decoded.contentDate)) {
    throw new Error('Decoded SEG is missing valid Type 1 ContentDate (0008,0023)');
  }
  if (!isValidDicomTime(decoded.contentTime)) {
    throw new Error('Decoded SEG is missing valid Type 1 ContentTime (0008,0033)');
  }
  if (expectedMeta.contentDate && decoded.contentDate !== expectedMeta.contentDate) {
    throw new Error(`Decoded SEG ContentDate '${decoded.contentDate}' !== expected '${expectedMeta.contentDate}'`);
  }
  if (expectedMeta.contentTime && decoded.contentTime !== expectedMeta.contentTime) {
    throw new Error(`Decoded SEG ContentTime '${decoded.contentTime}' !== expected '${expectedMeta.contentTime}'`);
  }

  // Verify SegmentSequence.
  const segSeq = decoded.sequences.get('0062,0002') || [];
  if (segSeq.length !== expectedSegments.length) {
    throw new Error(`Decoded SegmentSequence length (${segSeq.length}) !== expected (${expectedSegments.length})`);
  }
  const charsetMode = decoded.specificCharacterSet === 'ISO_IR 192' ? 'utf8' : 'ascii';
  for (let i = 0; i < expectedSegments.length; i += 1) {
    const exp = expectedSegments[i];
    const item = segSeq[i];
    if (readSeqU16(item, '0062,0004') !== exp.segmentNumber) {
      throw new Error(`Decoded SegmentNumber mismatch at index ${i}`);
    }
    if (readSeqText(item, '0062,0005', charsetMode) !== exp.label) {
      throw new Error(`Decoded SegmentLabel mismatch for segment ${exp.segmentNumber}`);
    }
    if (exp.description && readSeqText(item, '0062,0006', charsetMode) !== exp.description) {
      throw new Error(`Decoded SegmentDescription mismatch for segment ${exp.segmentNumber}`);
    }
    const algType = readSeqText(item, '0062,0008', 'ascii');
    if (algType !== exp.algorithmType) {
      throw new Error(`Decoded SegmentAlgorithmType '${algType}' !== expected '${exp.algorithmType}' for segment ${exp.segmentNumber}`);
    }
    if (exp.algorithmType !== 'MANUAL') {
      const algName = readSeqText(item, '0062,0009', charsetMode);
      if (algName !== exp.algorithmName) {
        throw new Error(`Decoded SegmentAlgorithmName '${algName}' !== expected '${exp.algorithmName}' for segment ${exp.segmentNumber}`);
      }
    }
    const cat = readCodeTriplet(item.get('0062,0003')?.items);
    if (!cat || cat.codeValue !== exp.category.codeValue || cat.codingSchemeDesignator !== exp.category.codingSchemeDesignator) {
      throw new Error(`Decoded SegmentedPropertyCategoryCodeSequence mismatch for segment ${exp.segmentNumber}`);
    }
    const typ = readCodeTriplet(item.get('0062,000f')?.items);
    if (!typ || typ.codeValue !== exp.type.codeValue || typ.codingSchemeDesignator !== exp.type.codingSchemeDesignator) {
      throw new Error(`Decoded SegmentedPropertyTypeCodeSequence mismatch for segment ${exp.segmentNumber}`);
    }
    if (exp.anatomicRegion) {
      const anat = readCodeTriplet(item.get('0008,2218')?.items);
      if (!anat || anat.codeValue !== exp.anatomicRegion.codeValue || anat.codingSchemeDesignator !== exp.anatomicRegion.codingSchemeDesignator) {
        throw new Error(`Decoded AnatomicRegionSequence mismatch for segment ${exp.segmentNumber}`);
      }
    }
    if (exp.trackingId && readSeqText(item, '0062,0020', charsetMode) !== exp.trackingId) {
      throw new Error(`Decoded TrackingID mismatch for segment ${exp.segmentNumber}`);
    }
    if (exp.trackingUid && readSeqText(item, '0062,0021', 'ascii') !== exp.trackingUid) {
      throw new Error(`Decoded TrackingUID mismatch for segment ${exp.segmentNumber}`);
    }
  }

  // Verify DimensionOrganizationSequence.
  const dimOrgItems = decoded.sequences.get('0020,9221') || [];
  const dimOrgUid = readSeqText(dimOrgItems[0], '0020,9164', 'ascii');
  if (!isValidUid(dimOrgUid)) {
    throw new Error('Decoded SEG is missing valid DimensionOrganizationUID');
  }
  if (expectedMeta.dimensionOrgUid && dimOrgUid !== expectedMeta.dimensionOrgUid) {
    throw new Error('Decoded SEG DimensionOrganizationUID mismatch');
  }

  // Verify SharedFunctionalGroupsSequence geometry.
  const shared = decoded.sequences.get('5200,9229') || [];
  if (shared.length !== 1) throw new Error('Decoded SEG must contain exactly 1 SharedFunctionalGroupsSequence item');
  const iop = readSeqDsArray(shared[0].get('0020,9116')?.items?.[0], '0020,0037');
  const pmItem = shared[0].get('0028,9110')?.items?.[0];
  const ps = readSeqDsArray(pmItem, '0028,0030');
  if (!approxEqArray(iop, expectedMeta.imageOrientationPatient, orientationTolerance)) {
    throw new Error('Decoded SEG SharedFunctionalGroups ImageOrientationPatient mismatch');
  }
  if (!approxEqArray(ps, expectedMeta.pixelSpacing, 1e-4)) {
    throw new Error('Decoded SEG SharedFunctionalGroups PixelSpacing mismatch');
  }
  if (Number.isFinite(expectedMeta.sliceThickness)) {
    const st = readSeqDsArray(pmItem, '0018,0050');
    if (!st || st.length !== 1 || !approxEq(st[0], expectedMeta.sliceThickness, Math.max(1e-3, geometryToleranceMm))) {
      throw new Error('Decoded SEG SharedFunctionalGroups SliceThickness mismatch');
    }
  }

  // Verify PerFrameFunctionalGroupsSequence and every bit of every binary frame.
  const perFrame = decoded.sequences.get('5200,9230') || [];
  if (perFrame.length !== expectedFrames.length) {
    throw new Error(`Decoded PerFrameFunctionalGroupsSequence length (${perFrame.length}) !== expected (${expectedFrames.length})`);
  }
  let totalForegroundVoxels = 0;
  for (let f = 0; f < expectedFrames.length; f += 1) {
    const expFrame = expectedFrames[f];
    const pf = perFrame[f];
    const ipp = readSeqDsArray(pf.get('0020,9113')?.items?.[0], '0020,0032');
    if (!approxEqArray(ipp, expFrame.imagePositionPatient, geometryToleranceMm)) {
      throw new Error(`Decoded SEG frame ${f} ImagePositionPatient mismatch`);
    }
    const refSegNum = readSeqU16(pf.get('0062,000a')?.items?.[0], '0062,000b');
    if (refSegNum !== expFrame.segmentNumber) {
      throw new Error(`Decoded SEG frame ${f} ReferencedSegmentNumber (${refSegNum}) !== expected (${expFrame.segmentNumber})`);
    }
    if (Number.isInteger(expFrame.inStackPositionNumber)) {
      const fc = pf.get('0020,9111')?.items?.[0];
      const divEl = fc?.get('0020,9157')?.raw;
      if (!divEl || divEl.length < 8) {
        throw new Error(`Decoded SEG frame ${f} missing DimensionIndexValues`);
      }
      const dv = new DataView(divEl.buffer, divEl.byteOffset, divEl.byteLength);
      const d0 = dv.getUint32(0, true);
      const d1 = dv.getUint32(4, true);
      if (d0 !== expFrame.segmentNumber || d1 !== expFrame.inStackPositionNumber) {
        throw new Error(`Decoded SEG frame ${f} DimensionIndexValues [${d0}, ${d1}] !== [${expFrame.segmentNumber}, ${expFrame.inStackPositionNumber}]`);
      }
    }
    const derivItems = pf.get('0008,9124')?.items || [];
    const srcItems = derivItems[0]?.get('0008,2112')?.items || [];
    const srcUid = readSeqText(srcItems[0], '0008,1155', 'ascii');
    if (srcUid !== expFrame.sourceSopInstanceUid) {
      throw new Error(`Decoded SEG frame ${f} SourceImageSequence does not reference expected source SOPInstanceUID`);
    }
    if (readSeqText(srcItems[0], '0028,135a', 'ascii') !== 'YES') {
      throw new Error(`Decoded SEG frame ${f} SourceImageSequence must declare SpatialLocationsPreserved=YES`);
    }

    const gotBits = decoded.binaryFrames[f];
    const expBits = expFrame.bits;
    if (gotBits.length !== expBits.length) {
      throw new Error(`Decoded SEG frame ${f} pixel length mismatch`);
    }
    for (let p = 0; p < expBits.length; p += 1) {
      if (gotBits[p] !== expBits[p]) {
        const row = Math.floor(p / decoded.columns);
        const col = p % decoded.columns;
        throw new Error(`Decoded SEG pixel bit mismatch at frame ${f} (row=${row}, col=${col}): got=${gotBits[p]} expected=${expBits[p]}`);
      }
      totalForegroundVoxels += gotBits[p];
    }
  }

  return { decoded, frameCount: expectedFrames.length, totalForegroundVoxels };
}

/**
 * Pure, zero-network serializer for a source-frame multi-frame BINARY DICOM SEG
 * instance (1.2.840.10008.5.1.4.1.1.66.4).
 *
 * 1. Validates the mask/label volume against SourceContext via affine plane mapping.
 * 2. Uses the gateway's pre-reserved SeriesInstanceUID and slot-0 SOPInstanceUID.
 * 3. Emits an allowlisted, PS3.3 §A.51 Explicit VR LE Part 10 BINARY SEG object.
 * 4. Decodes the serialized object and checks EVERY header, segment code, source
 *    reference, and binary pixel bit before returning.
 */
export async function serializeDicomSeg({
  data,
  dims,
  affine,
  sourceContext,
  spatialReferenceRole,
  reservation,
  segments = [DEFAULT_BRAIN_SEGMENT],
  method = { app: 'neurodesk', version: '1' },
  seriesDescription = 'Brain Segmentation - Neurodesk',
  seriesNumber = 9010,
  contentLabel = 'BRAIN_MASK',
  contentDescription = 'Derived binary segmentation mask',
  contentCreatorName = 'Neurodesk',
  omitEmptyFrames = true,
  geometryToleranceMm = 0.05,
  orientationTolerance = DEFAULT_ORIENTATION_TOLERANCE,
  contentDate = null,
  contentTime = null,
}) {
  if (!reservation || !isValidUid(reservation.seriesInstanceUid) || !Array.isArray(reservation.slots) || reservation.slots.length !== 1) {
    throw new Error('DICOM SEG export requires a valid gateway reservation with exactly 1 object slot');
  }
  const slotRec = reservation.slots[0];
  if (!slotRec || !isValidUid(slotRec.sopInstanceUid)) {
    throw new Error('Missing or invalid reserved SOPInstanceUID for DICOM SEG slot 0');
  }

  const aff16 = normalizeAffine16(affine);
  const mapped = mapVolumeToSourcePlanes({
    dims,
    affine: aff16,
    sourceContext,
    spatialReferenceRole,
    geometryToleranceMm,
    orientationTolerance,
  });

  // Ensure reserved UIDs never collide with any source UID.
  const forbiddenUids = new Set([sourceContext.studyInstanceUid]);
  for (const roleInfo of Object.values(sourceContext.roles)) {
    forbiddenUids.add(roleInfo.seriesInstanceUid);
    for (const u of roleInfo.allSopInstanceUids) forbiddenUids.add(u);
  }
  if (forbiddenUids.has(reservation.seriesInstanceUid) || forbiddenUids.has(slotRec.sopInstanceUid)) {
    throw new Error('Export reservation reuses a source DICOM UID');
  }

  const refSeries = sourceContext.roles[spatialReferenceRole];
  const refSlice0 = refSeries.slices[0];
  const normSegs = normalizeSegments(segments);
  const singleBinary = normSegs.length === 1 && normSegs[0].labelValue === 1 && !normSegs[0].matchPredicate;
  if (singleBinary) normSegs[0]._binarySingle = true;

  // Extract mapped planes once and build per-segment binary frames.
  const mappedPlanes = mapped.planes.map(plane => ({
    plane,
    values: extractMappedPlane(data, mapped.dims, plane),
  }));

  const frames = [];
  const referencedSourceMap = new Map(); // sopInstanceUid -> sopClassUid
  const segmentVoxelCounts = new Map();
  const activePlaneIndices = new Set();

  for (const seg of normSegs) {
    let segVoxels = 0;
    for (let k = 0; k < mappedPlanes.length; k += 1) {
      const { plane, values } = mappedPlanes[k];
      const src = plane.sourceSlice;
      const bits = new Uint8Array(values.length);
      let nonZero = 0;
      for (let p = 0; p < values.length; p += 1) {
        if (matchesSegment(values[p], seg)) {
          bits[p] = 1;
          nonZero += 1;
        }
      }
      segVoxels += nonZero;
      if (omitEmptyFrames && nonZero === 0) continue;
      activePlaneIndices.add(k);
      referencedSourceMap.set(src.sopInstanceUid, src.sopClassUid || SOP_MR_IMAGE_STORAGE);
      frames.push({
        segmentNumber: seg.segmentNumber,
        sourcePlaneIndex: k,
        inStackPositionNumber: 0,
        imagePositionPatient: [...src.imagePositionPatient],
        sourceSopClassUid: src.sopClassUid || SOP_MR_IMAGE_STORAGE,
        sourceSopInstanceUid: src.sopInstanceUid,
        bits,
      });
    }
    segmentVoxelCounts.set(seg.segmentNumber, segVoxels);
  }

  // Assign contiguous 1-based InStackPositionNumber across active planes per PS3.3 C.7.6.17.
  const sortedActivePlanes = [...activePlaneIndices].sort((a, b) => a - b);
  const planeRank = new Map(sortedActivePlanes.map((k, idx) => [k, idx + 1]));
  for (const frame of frames) {
    frame.inStackPositionNumber = planeRank.get(frame.sourcePlaneIndex);
  }

  if (frames.length === 0) {
    throw new Error('Segmentation mask is completely empty (0 foreground voxels); cannot serialize an empty DICOM SEG');
  }

  // Pack all binary frames continuously bit-by-bit (LSB first) per DICOM PS3.5 §8.1.1.
  const framePixels = refSlice0.rows * refSlice0.columns;
  const totalBits = framePixels * frames.length;
  const minBytes = Math.ceil(totalBits / 8);
  const paddedBytes = minBytes + (minBytes % 2);
  const packedPixels = new Uint8Array(paddedBytes);
  let bitOffset = 0;
  for (const frame of frames) {
    const bits = frame.bits;
    for (let p = 0; p < framePixels; p += 1) {
      if (bits[p]) {
        packedPixels[bitOffset >>> 3] |= (1 << (bitOffset & 7));
      }
      bitOffset += 1;
    }
  }

  const appName = clampString(method?.app || 'neurodesk', 64);
  const appVersion = clampString(method?.version || '1', 64);
  const softwareVersions = clampString(`${appName} ${appVersion}`, 64);
  const manufacturerVal = 'Neurodesk';
  const modelNameVal = clampString(appName, 64);
  const deviceSerialVal = clampString(method?.deviceSerialNumber || 'NEURODESK-WEBAPP', 64);
  const cleanSeriesDescription = clampString(seriesDescription, 64);
  const cleanContentLabel = sanitizeContentLabel(contentLabel);
  const cleanContentDescription = clampString(contentDescription, 64);
  const cleanContentCreator = clampString(contentCreatorName, 64);
  const studyDescVal = refSlice0.studyDescription ? clampString(refSlice0.studyDescription, 64) : '';
  const studyIdVal = refSlice0.studyId || '';
  const posRefVal = refSlice0.positionReferenceIndicator || '';
  const dimensionOrgUid = deriveDimensionOrgUid(
    slotRec.sopInstanceUid,
    await sha256Hex(new TextEncoder().encode(`dim-org:${slotRec.sopInstanceUid}`)),
  );

  // Derive deterministic mandatory Type 1 ContentDate/ContentTime from caller or reservation.createdAt.
  const { effDate, effTime } = resolveDicomDateTime({
    contentDate,
    contentTime,
    createdAt: reservation.createdAt,
    contextLabel: 'DICOM SEG export',
  });

  const textValues = [
    sourceContext.originalAttributes.patientName,
    sourceContext.patientId,
    sourceContext.issuerOfPatientId,
    sourceContext.originalAttributes.accessionNumber,
    studyDescVal,
    studyIdVal,
    refSlice0.referringPhysicianName,
    posRefVal,
    manufacturerVal,
    modelNameVal,
    deviceSerialVal,
    cleanSeriesDescription,
    cleanContentLabel,
    cleanContentDescription,
    cleanContentCreator,
    softwareVersions,
    ...normSegs.flatMap(s => [
      s.label,
      s.description,
      s.algorithmName,
      s.trackingId || '',
      s.category.codeMeaning,
      s.type.codeMeaning,
      s.anatomicRegion?.codeMeaning || '',
    ]),
  ];
  const needUtf8Charset = refSlice0.specificCharacterSet === 'ISO_IR 192' || textValues.some(v => v && hasNonAscii(v));

  const segmentSeqItems = normSegs.map(seg => [
    ...(seg.anatomicRegion ? [{ group: 0x0008, elem: 0x2218, vr: 'SQ', value: [encodeCodeSeqItem(seg.anatomicRegion)] }] : []),
    { group: 0x0062, elem: 0x0003, vr: 'SQ', value: [encodeCodeSeqItem(seg.category)] },
    { group: 0x0062, elem: 0x0004, vr: 'US', value: u16Bytes(seg.segmentNumber) },
    { group: 0x0062, elem: 0x0005, vr: 'LO', value: seg.label },
    ...(seg.description ? [{ group: 0x0062, elem: 0x0006, vr: 'ST', value: seg.description }] : []),
    { group: 0x0062, elem: 0x0008, vr: 'CS', value: seg.algorithmType },
    ...(seg.algorithmType !== 'MANUAL' ? [{ group: 0x0062, elem: 0x0009, vr: 'LO', value: seg.algorithmName }] : []),
    { group: 0x0062, elem: 0x000D, vr: 'US', value: u16ArrayBytes(seg.recommendedDisplayCIELabValue) },
    { group: 0x0062, elem: 0x000F, vr: 'SQ', value: [encodeCodeSeqItem(seg.type)] },
    ...(seg.trackingId ? [{ group: 0x0062, elem: 0x0020, vr: 'UT', value: seg.trackingId }] : []),
    ...(seg.trackingUid ? [{ group: 0x0062, elem: 0x0021, vr: 'UI', value: seg.trackingUid }] : []),
  ]);

  const referencedInstanceItems = [...referencedSourceMap.entries()].map(([sopUid, sopClass]) => [
    { group: 0x0008, elem: 0x1150, vr: 'UI', value: sopClass },
    { group: 0x0008, elem: 0x1155, vr: 'UI', value: sopUid },
  ]);

  const sharedFunctionalGroupItem = [
    {
      group: 0x0020,
      elem: 0x9116,
      vr: 'SQ',
      value: [[
        { group: 0x0020, elem: 0x0037, vr: 'DS', value: refSlice0.imageOrientationPatient.map(formatDs).join('\\') },
      ]],
    },
    {
      group: 0x0028,
      elem: 0x9110,
      vr: 'SQ',
      value: [[
        { group: 0x0018, elem: 0x0050, vr: 'DS', value: formatDs(refSlice0.sliceThickness ?? refSeries.sliceSpacing) },
        { group: 0x0018, elem: 0x0088, vr: 'DS', value: formatDs(refSlice0.spacingBetweenSlices ?? refSeries.sliceSpacing) },
        { group: 0x0028, elem: 0x0030, vr: 'DS', value: refSlice0.pixelSpacing.map(formatDs).join('\\') },
      ]],
    },
  ];

  const perFrameFunctionalGroupItems = frames.map(frame => [
    {
      group: 0x0008,
      elem: 0x9124,
      vr: 'SQ',
      value: [[
        {
          group: 0x0008,
          elem: 0x2112,
          vr: 'SQ',
          value: [[
            { group: 0x0008, elem: 0x1150, vr: 'UI', value: frame.sourceSopClassUid },
            { group: 0x0008, elem: 0x1155, vr: 'UI', value: frame.sourceSopInstanceUid },
            { group: 0x0028, elem: 0x135A, vr: 'CS', value: 'YES' },
            {
              group: 0x0040,
              elem: 0xA170,
              vr: 'SQ',
              value: [encodeCodeSeqItem({
                codeValue: '121322',
                codingSchemeDesignator: 'DCM',
                codeMeaning: 'Source image for image processing operation',
              })],
            },
          ]],
        },
        {
          group: 0x0008,
          elem: 0x9215,
          vr: 'SQ',
          value: [encodeCodeSeqItem({
            codeValue: '113076',
            codingSchemeDesignator: 'DCM',
            codeMeaning: 'Segmentation',
          })],
        },
      ]],
    },
    {
      group: 0x0020,
      elem: 0x9111,
      vr: 'SQ',
      value: [[
        { group: 0x0020, elem: 0x9056, vr: 'SH', value: '1' },
        { group: 0x0020, elem: 0x9057, vr: 'UL', value: u32Bytes(frame.inStackPositionNumber) },
        { group: 0x0020, elem: 0x9157, vr: 'UL', value: u32ArrayBytes([frame.segmentNumber, frame.inStackPositionNumber]) },
      ]],
    },
    {
      group: 0x0020,
      elem: 0x9113,
      vr: 'SQ',
      value: [[
        { group: 0x0020, elem: 0x0032, vr: 'DS', value: frame.imagePositionPatient.map(formatDs).join('\\') },
      ]],
    },
    {
      group: 0x0062,
      elem: 0x000A,
      vr: 'SQ',
      value: [[
        { group: 0x0062, elem: 0x000B, vr: 'US', value: u16Bytes(frame.segmentNumber) },
      ]],
    },
  ]);

  const metaElements = [
    { group: 0x0002, elem: 0x0001, vr: 'OB', value: new Uint8Array([0x00, 0x01]) },
    { group: 0x0002, elem: 0x0002, vr: 'UI', value: SOP_SEG_STORAGE },
    { group: 0x0002, elem: 0x0003, vr: 'UI', value: slotRec.sopInstanceUid },
    { group: 0x0002, elem: 0x0010, vr: 'UI', value: TS_EXPLICIT_VR_LE },
    { group: 0x0002, elem: 0x0012, vr: 'UI', value: IMPLEMENTATION_CLASS_UID },
    { group: 0x0002, elem: 0x0013, vr: 'SH', value: IMPLEMENTATION_VERSION_NAME },
  ];

  const datasetElements = [
    ...(needUtf8Charset ? [{ group: 0x0008, elem: 0x0005, vr: 'CS', value: 'ISO_IR 192' }] : []),
    { group: 0x0008, elem: 0x0008, vr: 'CS', value: 'DERIVED\\PRIMARY' },
    { group: 0x0008, elem: 0x0016, vr: 'UI', value: SOP_SEG_STORAGE },
    { group: 0x0008, elem: 0x0018, vr: 'UI', value: slotRec.sopInstanceUid },
    { group: 0x0008, elem: 0x0020, vr: 'DA', value: refSlice0.studyDate || '' },
    ...(effDate ? [{ group: 0x0008, elem: 0x0021, vr: 'DA', value: effDate }] : []),
    ...(effDate ? [{ group: 0x0008, elem: 0x0023, vr: 'DA', value: effDate }] : []),
    { group: 0x0008, elem: 0x0030, vr: 'TM', value: refSlice0.studyTime || '' },
    ...(effTime ? [{ group: 0x0008, elem: 0x0031, vr: 'TM', value: effTime }] : []),
    ...(effTime ? [{ group: 0x0008, elem: 0x0033, vr: 'TM', value: effTime }] : []),
    { group: 0x0008, elem: 0x0050, vr: 'SH', value: sourceContext.originalAttributes.accessionNumber || '' },
    { group: 0x0008, elem: 0x0060, vr: 'CS', value: 'SEG' },
    { group: 0x0008, elem: 0x0070, vr: 'LO', value: manufacturerVal },
    { group: 0x0008, elem: 0x0090, vr: 'PN', value: refSlice0.referringPhysicianName || '' },
    ...(studyDescVal ? [{ group: 0x0008, elem: 0x1030, vr: 'LO', value: studyDescVal }] : []),
    { group: 0x0008, elem: 0x103E, vr: 'LO', value: cleanSeriesDescription },
    { group: 0x0008, elem: 0x1090, vr: 'LO', value: modelNameVal },
    {
      group: 0x0008,
      elem: 0x1115,
      vr: 'SQ',
      value: [[
        { group: 0x0008, elem: 0x114A, vr: 'SQ', value: referencedInstanceItems },
        { group: 0x0020, elem: 0x000E, vr: 'UI', value: refSeries.seriesInstanceUid },
      ]],
    },
    { group: 0x0010, elem: 0x0010, vr: 'PN', value: sourceContext.originalAttributes.patientName || '' },
    { group: 0x0010, elem: 0x0020, vr: 'LO', value: sourceContext.patientId || '' },
    ...(sourceContext.issuerOfPatientId ? [{ group: 0x0010, elem: 0x0021, vr: 'LO', value: sourceContext.issuerOfPatientId }] : []),
    { group: 0x0010, elem: 0x0030, vr: 'DA', value: sourceContext.originalAttributes.patientBirthDate || '' },
    { group: 0x0010, elem: 0x0040, vr: 'CS', value: sourceContext.originalAttributes.patientSex || '' },
    { group: 0x0018, elem: 0x1000, vr: 'LO', value: deviceSerialVal },
    { group: 0x0018, elem: 0x1020, vr: 'LO', value: softwareVersions },
    { group: 0x0020, elem: 0x000D, vr: 'UI', value: sourceContext.studyInstanceUid },
    { group: 0x0020, elem: 0x000E, vr: 'UI', value: reservation.seriesInstanceUid },
    { group: 0x0020, elem: 0x0010, vr: 'SH', value: studyIdVal },
    { group: 0x0020, elem: 0x0011, vr: 'IS', value: String(seriesNumber) },
    { group: 0x0020, elem: 0x0013, vr: 'IS', value: '1' },
    { group: 0x0020, elem: 0x0052, vr: 'UI', value: refSlice0.frameOfReferenceUid },
    { group: 0x0020, elem: 0x1040, vr: 'LO', value: posRefVal },
    {
      group: 0x0020,
      elem: 0x9221,
      vr: 'SQ',
      value: [[
        { group: 0x0020, elem: 0x9164, vr: 'UI', value: dimensionOrgUid },
      ]],
    },
    {
      group: 0x0020,
      elem: 0x9222,
      vr: 'SQ',
      value: [
        [
          { group: 0x0020, elem: 0x9164, vr: 'UI', value: dimensionOrgUid },
          { group: 0x0020, elem: 0x9165, vr: 'AT', value: atBytes(0x0062, 0x000B) },
          { group: 0x0020, elem: 0x9167, vr: 'AT', value: atBytes(0x0062, 0x000A) },
        ],
        [
          { group: 0x0020, elem: 0x9164, vr: 'UI', value: dimensionOrgUid },
          { group: 0x0020, elem: 0x9165, vr: 'AT', value: atBytes(0x0020, 0x9057) },
          { group: 0x0020, elem: 0x9167, vr: 'AT', value: atBytes(0x0020, 0x9111) },
        ],
      ],
    },
    { group: 0x0028, elem: 0x0002, vr: 'US', value: u16Bytes(1) },
    { group: 0x0028, elem: 0x0004, vr: 'CS', value: 'MONOCHROME2' },
    { group: 0x0028, elem: 0x0008, vr: 'IS', value: String(frames.length) },
    { group: 0x0028, elem: 0x0010, vr: 'US', value: u16Bytes(refSlice0.rows) },
    { group: 0x0028, elem: 0x0011, vr: 'US', value: u16Bytes(refSlice0.columns) },
    { group: 0x0028, elem: 0x0100, vr: 'US', value: u16Bytes(1) },
    { group: 0x0028, elem: 0x0101, vr: 'US', value: u16Bytes(1) },
    { group: 0x0028, elem: 0x0102, vr: 'US', value: u16Bytes(0) },
    { group: 0x0028, elem: 0x0103, vr: 'US', value: u16Bytes(0) },
    { group: 0x0028, elem: 0x2110, vr: 'CS', value: '00' },
    { group: 0x0062, elem: 0x0001, vr: 'CS', value: 'BINARY' },
    { group: 0x0062, elem: 0x0002, vr: 'SQ', value: segmentSeqItems },
    { group: 0x0070, elem: 0x0080, vr: 'CS', value: cleanContentLabel },
    { group: 0x0070, elem: 0x0081, vr: 'LO', value: cleanContentDescription },
    { group: 0x0070, elem: 0x0084, vr: 'PN', value: cleanContentCreator },
    { group: 0x5200, elem: 0x9229, vr: 'SQ', value: [sharedFunctionalGroupItem] },
    { group: 0x5200, elem: 0x9230, vr: 'SQ', value: perFrameFunctionalGroupItems },
    { group: 0x7FE0, elem: 0x0010, vr: 'OB', value: packedPixels },
  ];

  const bytes = encodeDicomPart10({ metaElements, datasetElements });

  // Mandatory trusted-app bit-exact & metadata round-trip check before upload!
  const check = verifySerializedSeg({
    bytes,
    expectedFrames: frames,
    expectedSegments: normSegs,
    expectedMeta: {
      seriesInstanceUid: reservation.seriesInstanceUid,
      sopInstanceUid: slotRec.sopInstanceUid,
      studyInstanceUid: sourceContext.studyInstanceUid,
      patientId: sourceContext.patientId,
      issuerOfPatientId: sourceContext.issuerOfPatientId,
      originalAttributes: sourceContext.originalAttributes,
      frameOfReferenceUid: refSlice0.frameOfReferenceUid,
      rows: refSlice0.rows,
      columns: refSlice0.columns,
      pixelSpacing: refSlice0.pixelSpacing,
      sliceThickness: refSlice0.sliceThickness ?? refSeries.sliceSpacing,
      imageOrientationPatient: refSlice0.imageOrientationPatient,
      contentDate: effDate,
      contentTime: effTime,
      dimensionOrgUid,
    },
    geometryToleranceMm: Math.min(1e-3, geometryToleranceMm),
    orientationTolerance,
  });

  const sha256 = await sha256Hex(bytes);
  const voxVolMm3 = voxelVolumeMm3(aff16);
  const segmentSummaries = normSegs.map(seg => {
    const voxelCount = segmentVoxelCounts.get(seg.segmentNumber) || 0;
    const volumeMm3 = voxelCount * voxVolMm3;
    return {
      segmentNumber: seg.segmentNumber,
      label: seg.label,
      voxelCount,
      volumeMm3,
      volumeCm3: volumeMm3 / 1000,
    };
  });

  return {
    seriesInstanceUid: reservation.seriesInstanceUid,
    sopInstanceUid: slotRec.sopInstanceUid,
    sopClassUid: SOP_SEG_STORAGE,
    seriesDescription: cleanSeriesDescription,
    frameCount: frames.length,
    totalForegroundVoxels: check.totalForegroundVoxels,
    segments: segmentSummaries,
    voxelVolumeMm3: voxVolMm3,
    slots: [{
      slot: 0,
      sopInstanceUid: slotRec.sopInstanceUid,
      bytes,
      sha256,
      sourceImageSopUids: [...referencedSourceMap.keys()],
    }],
  };
}

/**
 * Independently verify a DICOM SEG instance read back from a PACS archive
 * against the original mask volume, geometry, segment codes, and source refs.
 */
export function verifyReadBackSeg({
  retrievedBytes,
  expectedData,
  dims,
  affine,
  sourceContext,
  spatialReferenceRole,
  segments = [DEFAULT_BRAIN_SEGMENT],
  expectedSeriesUid = null,
  expectedSopUid = null,
  omitEmptyFrames = true,
  geometryToleranceMm = DEFAULT_GEOMETRY_TOLERANCE_MM,
  orientationTolerance = DEFAULT_ORIENTATION_TOLERANCE,
}) {
  const raw = toUint8Array(retrievedBytes);
  const aff16 = normalizeAffine16(affine);
  const mapped = mapVolumeToSourcePlanes({
    dims,
    affine: aff16,
    sourceContext,
    spatialReferenceRole,
    geometryToleranceMm: Math.max(0.05, geometryToleranceMm),
    orientationTolerance,
  });
  const refSeries = sourceContext.roles[spatialReferenceRole];
  const refSlice0 = refSeries.slices[0];
  const normSegs = normalizeSegments(segments);
  const singleBinary = normSegs.length === 1 && normSegs[0].labelValue === 1 && !normSegs[0].matchPredicate;
  if (singleBinary) normSegs[0]._binarySingle = true;

  const expectedFrames = [];
  const activePlaneIndices = new Set();
  for (const seg of normSegs) {
    for (let k = 0; k < mapped.planes.length; k += 1) {
      const plane = mapped.planes[k];
      const src = plane.sourceSlice;
      const values = extractMappedPlane(expectedData, mapped.dims, plane);
      const bits = new Uint8Array(values.length);
      let nonZero = 0;
      for (let p = 0; p < values.length; p += 1) {
        if (matchesSegment(values[p], seg)) {
          bits[p] = 1;
          nonZero += 1;
        }
      }
      if (omitEmptyFrames && nonZero === 0) continue;
      activePlaneIndices.add(k);
      expectedFrames.push({
        segmentNumber: seg.segmentNumber,
        sourcePlaneIndex: k,
        inStackPositionNumber: 0,
        imagePositionPatient: [...src.imagePositionPatient],
        sourceSopInstanceUid: src.sopInstanceUid,
        bits,
      });
    }
  }
  const sortedActivePlanes = [...activePlaneIndices].sort((a, b) => a - b);
  const planeRank = new Map(sortedActivePlanes.map((k, idx) => [k, idx + 1]));
  for (const frame of expectedFrames) {
    frame.inStackPositionNumber = planeRank.get(frame.sourcePlaneIndex);
  }

  const parsed = parseDicomInstance(raw);
  return verifySerializedSeg({
    bytes: raw,
    expectedFrames,
    expectedSegments: normSegs,
    expectedMeta: {
      seriesInstanceUid: expectedSeriesUid || parsed.seriesInstanceUid,
      sopInstanceUid: expectedSopUid || parsed.sopInstanceUid,
      studyInstanceUid: sourceContext.studyInstanceUid,
      patientId: sourceContext.patientId,
      issuerOfPatientId: sourceContext.issuerOfPatientId,
      originalAttributes: sourceContext.originalAttributes,
      frameOfReferenceUid: refSlice0.frameOfReferenceUid,
      rows: refSlice0.rows,
      columns: refSlice0.columns,
      pixelSpacing: refSlice0.pixelSpacing,
      sliceThickness: refSlice0.sliceThickness ?? refSeries.sliceSpacing,
      imageOrientationPatient: refSlice0.imageOrientationPatient,
    },
    geometryToleranceMm,
    orientationTolerance,
  });
}
