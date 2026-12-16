// Pure, zero-network derived MR DICOM serializer, trusted-app pixel verifier,
// and PACS read-back verifier.
// See docs/architecture/pacs-transfer-protocol.md and issue #988.

import {
  ALLOWED_DERIVED_MR_TAGS,
  ALLOWED_SOURCE_IMAGE_SEQ_TAGS,
  IMPLEMENTATION_CLASS_UID,
  IMPLEMENTATION_VERSION_NAME,
  SOP_MR_IMAGE_STORAGE,
  TS_EXPLICIT_VR_LE,
  encodeDicomPart10,
  isValidUid,
  parseDicomInstance,
  sha256Hex,
  sha256JsonHex,
  toUint8Array,
  u16Bytes,
} from './dicom-io.js';
import {
  DEFAULT_GEOMETRY_TOLERANCE_MM,
  DEFAULT_ORIENTATION_TOLERANCE,
  extractMappedPlane,
  mapVolumeToSourcePlanes,
} from './source-context.js';

export const DEFAULT_QUANTIZATION_TOLERANCE_MS = 0.5;

/** Format a finite floating-point number to a DICOM DS string (<= 16 bytes). */
export function formatDs(value) {
  if (!Number.isFinite(value)) throw new Error(`Non-finite DICOM DS value: ${value}`);
  if (Object.is(value, -0) || Math.abs(value) < 1e-12) return '0';
  let s = Number(value.toPrecision(10)).toString();
  if (s.length <= 16) return s;
  for (let prec = 9; prec >= 4; prec -= 1) {
    s = Number(value.toPrecision(prec)).toString();
    if (s.length <= 16) return s;
  }
  return value.toExponential(6).slice(0, 16);
}

function hasNonAscii(str) {
  for (let i = 0; i < str.length; i += 1) {
    if (str.charCodeAt(i) > 0x7F) return true;
  }
  return false;
}

function clampString(str, maxLen) {
  const s = String(str ?? '').trim();
  return s.length > maxLen ? s.slice(0, maxLen) : s;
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

/**
 * Compute a deterministic canonical SHA-256 digest of a scientific result volume,
 * binding dimensions, RAS affine, units, scaling, and pixel values.
 */
export async function computeResultDigest({
  data,
  dims,
  affine,
  unit = 'ms',
  rescaleSlope = 1,
  rescaleIntercept = 0,
}) {
  if (!data || !dims || !affine) throw new Error('computeResultDigest requires data, dims, and affine');
  const nx = Number(dims[0]);
  const ny = Number(dims[1]);
  const nz = Number(dims[2]);
  const expectedLen = nx * ny * nz;
  if (data.length !== expectedLen) {
    throw new Error(`Result data length (${data.length}) does not match dims [${nx}x${ny}x${nz}]`);
  }
  const f32 = new Float32Array(expectedLen);
  const view = new DataView(f32.buffer);
  for (let i = 0; i < expectedLen; i += 1) {
    const raw = Number(data[i]);
    const clean = Number.isFinite(raw) ? (Object.is(raw, -0) ? 0 : raw) : 0;
    view.setFloat32(i * 4, clean, true);
  }
  const pixelSha256 = await sha256Hex(new Uint8Array(f32.buffer));
  const roundedAffine = Array.from(affine, v => Math.round(Number(v) * 1e6) / 1e6);
  return sha256JsonHex({
    dims: [nx, ny, nz],
    affine: roundedAffine,
    unit: String(unit),
    rescaleSlope: Number(rescaleSlope),
    rescaleIntercept: Number(rescaleIntercept),
    pixelSha256,
  });
}

/**
 * Verify a single serialized derived MR DICOM slice by decoding it back and
 * comparing every pixel, header, UID, geometry, scaling, and allowlist rule
 * against the expected mapped plane. Rejects reversed pixels even when headers
 * are valid.
 */
export function verifySerializedSlice({
  bytes,
  expectedPlane,
  expectedMeta,
  quantizationTolerance = DEFAULT_QUANTIZATION_TOLERANCE_MS,
  geometryToleranceMm = 1e-3,
  orientationTolerance = DEFAULT_ORIENTATION_TOLERANCE,
}) {
  const decoded = parseDicomInstance(bytes);
  if (decoded.hasPrivateTags) {
    throw new Error('Serialized derived MR slice contains private DICOM tags');
  }
  for (const tag of decoded.topLevelTags) {
    if (!ALLOWED_DERIVED_MR_TAGS.has(tag)) {
      throw new Error(`Serialized derived MR slice contains disallowed DICOM tag (${tag})`);
    }
  }
  for (const nested of decoded.nestedTags) {
    const [parent, child] = nested.split('->');
    if (parent !== '0008,2112' || !ALLOWED_SOURCE_IMAGE_SEQ_TAGS.has(child)) {
      throw new Error(`Serialized derived MR slice contains disallowed nested tag (${nested})`);
    }
  }
  if (decoded.sopClassUid !== SOP_MR_IMAGE_STORAGE) {
    throw new Error(`Unexpected SOPClassUID '${decoded.sopClassUid}'`);
  }
  if (decoded.transferSyntaxUid !== TS_EXPLICIT_VR_LE) {
    throw new Error(`Unexpected TransferSyntaxUID '${decoded.transferSyntaxUid}'`);
  }
  if (decoded.seriesInstanceUid !== expectedMeta.seriesInstanceUid) {
    throw new Error('Decoded SeriesInstanceUID does not match reserved export UID');
  }
  if (decoded.sopInstanceUid !== expectedMeta.sopInstanceUid) {
    throw new Error('Decoded SOPInstanceUID does not match reserved slot UID');
  }
  if (
    decoded.studyInstanceUid !== expectedMeta.studyInstanceUid
    || decoded.patientId !== expectedMeta.patientId
    || decoded.issuerOfPatientId !== expectedMeta.issuerOfPatientId
    || !sameOriginalAttributes(decoded.originalAttributes, expectedMeta.originalAttributes)
  ) {
    throw new Error('Decoded patient/study identity does not match validated SourceContext');
  }
  if (decoded.frameOfReferenceUid !== expectedMeta.frameOfReferenceUid) {
    throw new Error('Decoded FrameOfReferenceUID does not match spatial reference series');
  }
  if (decoded.imageType[0] !== 'DERIVED') {
    throw new Error('Decoded ImageType does not start with DERIVED');
  }
  if (!decoded.derivationDescription) {
    throw new Error('Decoded DerivationDescription is empty');
  }
  if (decoded.rows !== expectedMeta.rows || decoded.columns !== expectedMeta.columns) {
    throw new Error(`Decoded dimensions ${decoded.columns}x${decoded.rows} do not match ${expectedMeta.columns}x${expectedMeta.rows}`);
  }
  if (!approxEqArray(decoded.pixelSpacing, expectedMeta.pixelSpacing, 1e-4)) {
    throw new Error('Decoded PixelSpacing does not match source frame');
  }
  if (!approxEqArray(decoded.imagePositionPatient, expectedMeta.imagePositionPatient, geometryToleranceMm)) {
    throw new Error('Decoded ImagePositionPatient does not match source frame');
  }
  if (!approxEqArray(decoded.imageOrientationPatient, expectedMeta.imageOrientationPatient, orientationTolerance)) {
    throw new Error('Decoded ImageOrientationPatient does not match source frame');
  }
  if (
    !approxEq(decoded.rescaleSlope, expectedMeta.rescaleSlope, 1e-9)
    || !approxEq(decoded.rescaleIntercept, expectedMeta.rescaleIntercept, 1e-9)
    || decoded.rescaleType !== expectedMeta.rescaleType
  ) {
    throw new Error('Decoded quantitative scaling (RescaleSlope/Intercept/Type) does not match specification');
  }
  const refSops = new Set(decoded.sourceImageReferences.map(r => r.sopInstanceUid));
  if (!refSops.has(expectedMeta.primarySourceSopUid)) {
    throw new Error('Decoded SourceImageSequence does not reference the mapped spatial-reference source slice');
  }

  // Pixel-level round-trip check across EVERY pixel in the plane.
  const slope = expectedMeta.rescaleSlope;
  const intercept = expectedMeta.rescaleIntercept;
  const minRepresentable = intercept;
  const maxRepresentable = intercept + 65535 * slope;
  let maxAbsError = 0;
  let worstIndex = -1;

  for (let i = 0; i < expectedPlane.length; i += 1) {
    const rawVal = expectedPlane[i];
    const cleanVal = Number.isFinite(rawVal) ? rawVal : 0;
    const clamped = Math.max(minRepresentable, Math.min(maxRepresentable, cleanVal));
    const err = Math.abs(decoded.pixels[i] - clamped);
    if (err > maxAbsError) {
      maxAbsError = err;
      worstIndex = i;
    }
    if (err > quantizationTolerance) {
      const row = Math.floor(i / decoded.columns);
      const col = i % decoded.columns;
      throw new Error(
        `Decoded pixel verification failed at slot ${expectedMeta.slot} (row=${row}, col=${col}): decoded=${decoded.pixels[i]} expected=${clamped} (|err|=${err.toFixed(4)} > tol=${quantizationTolerance})`,
      );
    }
  }

  return { decoded, maxAbsError, worstIndex };
}

/**
 * Pure, zero-network serializer for a derived MR image series (e.g. Easy-MP2RAGE T1 map in ms).
 *
 * 1. Validates the result volume against the validated SourceContext via affine plane mapping.
 * 2. Uses the gateway's pre-reserved SeriesInstanceUID and per-slot SOPInstanceUIDs.
 * 3. Emits strictly allowlisted, IOD-conformant Explicit VR LE Part 10 DICOM instances.
 * 4. Decodes EVERY serialized slice and verifies all pixels & metadata within tolerance.
 */
export async function serializeDerivedMrSeries({
  data,
  dims,
  affine,
  sourceContext,
  spatialReferenceRole,
  contributingRoles = [],
  reservation,
  method = { app: 'neurodesk', version: '1' },
  imageType = 'DERIVED\\SECONDARY\\T1 MAP',
  seriesDescription = 'T1 map (ms) - Easy-MP2RAGE',
  seriesNumber = 9001,
  rescaleSlope = 1,
  rescaleIntercept = 0,
  rescaleType = 'ms',
  windowCenter = 1500,
  windowWidth = 2500,
  quantizationTolerance = DEFAULT_QUANTIZATION_TOLERANCE_MS,
  geometryToleranceMm = 0.05,
  orientationTolerance = DEFAULT_ORIENTATION_TOLERANCE,
  contentDate = null,
  contentTime = null,
}) {
  if (!reservation || !isValidUid(reservation.seriesInstanceUid) || !Array.isArray(reservation.slots)) {
    throw new Error('A valid gateway export reservation with SeriesInstanceUID and slots is required');
  }
  if (!Number.isFinite(rescaleSlope) || rescaleSlope <= 0 || !Number.isFinite(rescaleIntercept)) {
    throw new Error('RescaleSlope (> 0) and RescaleIntercept must be finite');
  }
  if (!String(rescaleType || '').trim()) {
    throw new Error('RescaleType (units, e.g. "ms") is required');
  }

  const mapped = mapVolumeToSourcePlanes({
    dims,
    affine,
    sourceContext,
    spatialReferenceRole,
    geometryToleranceMm,
    orientationTolerance,
  });

  if (reservation.slots.length !== mapped.planes.length) {
    throw new Error(
      `Export reservation slot count (${reservation.slots.length}) does not match mapped slice count (${mapped.planes.length})`,
    );
  }

  // Ensure reserved UIDs never collide with any source UID.
  const forbiddenUids = new Set([sourceContext.studyInstanceUid]);
  for (const roleInfo of Object.values(sourceContext.roles)) {
    forbiddenUids.add(roleInfo.seriesInstanceUid);
    for (const u of roleInfo.allSopInstanceUids) forbiddenUids.add(u);
  }
  if (forbiddenUids.has(reservation.seriesInstanceUid)) {
    throw new Error('Export reservation reuses a source SeriesInstanceUID');
  }

  const refSeries = sourceContext.roles[spatialReferenceRole];
  const contribList = [...new Set(contributingRoles)].filter(r => r && r !== spatialReferenceRole && sourceContext.roles[r]);
  const appName = method?.app || 'neurodesk';
  const appVersion = method?.version || '1';
  const derivationDescription = clampString(
    method?.description || `${appName} ${appVersion} derived quantitative MR (${rescaleType})`,
    1024,
  );
  const softwareVersions = clampString(`${appName} ${appVersion}`, 64);
  const cleanSeriesDescription = clampString(seriesDescription, 64);
  const cleanImageType = String(imageType || 'DERIVED\\SECONDARY\\T1 MAP').trim();

  // Derive deterministic UTC date/time ONLY from explicit caller input or the reservation's
  // persisted timestamp; never invent a literal date or copy StudyDate as ContentDate.
  let effDate = contentDate || null;
  let effTime = contentTime || null;
  if ((!effDate || !effTime) && reservation.createdAt) {
    const parsedTs = new Date(reservation.createdAt);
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

  const sliceNormalOf = iop => {
    const r = [iop[0], iop[1], iop[2]];
    const c = [iop[3], iop[4], iop[5]];
    const n = [
      r[1] * c[2] - r[2] * c[1],
      r[2] * c[0] - r[0] * c[2],
      r[0] * c[1] - r[1] * c[0],
    ];
    const len = Math.hypot(n[0], n[1], n[2]) || 1;
    return [n[0] / len, n[1] / len, n[2] / len];
  };
  const dot3 = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

  const slotsOut = [];
  let worstPixelError = 0;

  for (let i = 0; i < mapped.planes.length; i += 1) {
    const plane = mapped.planes[i];
    const slotRec = reservation.slots.find(s => s.slot === i) || reservation.slots[i];
    if (!slotRec || !isValidUid(slotRec.sopInstanceUid)) {
      throw new Error(`Missing or invalid reserved SOPInstanceUID for slot ${i}`);
    }
    if (forbiddenUids.has(slotRec.sopInstanceUid)) {
      throw new Error(`Reserved slot ${i} SOPInstanceUID reuses a source UID`);
    }

    const src = plane.sourceSlice;
    const expectedPlane = extractMappedPlane(data, mapped.dims, plane);

    // Quantize mapped plane into little-endian uint16 pixel buffer.
    const pixelBytes = new Uint8Array(src.rows * src.columns * 2);
    const pxView = new DataView(pixelBytes.buffer);
    for (let p = 0; p < expectedPlane.length; p += 1) {
      const val = Number.isFinite(expectedPlane[p]) ? expectedPlane[p] : 0;
      const stored = Math.max(0, Math.min(65535, Math.round((val - rescaleIntercept) / rescaleSlope)));
      pxView.setUint16(p * 2, stored, true);
    }

    // Build SourceImageSequence: spatial-reference slice FIRST, then geometrically matched
    // frames (including all echoes) from every contributing role.
    const sourceSeqItems = [
      [
        { group: 0x0008, elem: 0x1150, vr: 'UI', value: src.sopClassUid || SOP_MR_IMAGE_STORAGE },
        { group: 0x0008, elem: 0x1155, vr: 'UI', value: src.sopInstanceUid },
      ],
    ];
    const addedRefSops = new Set([src.sopInstanceUid]);
    const pushRef = frameObj => {
      if (!frameObj?.sopInstanceUid || addedRefSops.has(frameObj.sopInstanceUid)) return;
      addedRefSops.add(frameObj.sopInstanceUid);
      sourceSeqItems.push([
        { group: 0x0008, elem: 0x1150, vr: 'UI', value: frameObj.sopClassUid || SOP_MR_IMAGE_STORAGE },
        { group: 0x0008, elem: 0x1155, vr: 'UI', value: frameObj.sopInstanceUid },
      ]);
    };

    const sliceCenterOf = s => {
      const iop = s.imageOrientationPatient;
      const halfCol = ((s.columns - 1) / 2) * s.pixelSpacing[1];
      const halfRow = ((s.rows - 1) / 2) * s.pixelSpacing[0];
      return [
        s.imagePositionPatient[0] + iop[0] * halfCol + iop[3] * halfRow,
        s.imagePositionPatient[1] + iop[1] * halfCol + iop[4] * halfRow,
        s.imagePositionPatient[2] + iop[2] * halfCol + iop[5] * halfRow,
      ];
    };
    const srcCenter = sliceCenterOf(src);
    const refSlabHalf = 0.5 * Math.max(refSeries.sliceSpacing || 0, src.sliceThickness || 0);

    for (const cRole of contribList) {
      const cSeries = sourceContext.roles[cRole];
      if (!cSeries?.slices?.length) continue;
      // Match along the contributing series' slice normal using slice centers (accurate for oblique planes)
      // and enforce a physical slab-overlap distance limit so out-of-slab slices are not falsely referenced.
      const cNorm = sliceNormalOf(cSeries.slices[0].imageOrientationPatient);
      const targetProj = dot3(srcCenter, cNorm);
      let bestSlice = cSeries.slices[0];
      let bestDist = Math.abs(dot3(sliceCenterOf(bestSlice), cNorm) - targetProj);
      for (let cs = 1; cs < cSeries.slices.length; cs += 1) {
        const cand = cSeries.slices[cs];
        const dist = Math.abs(dot3(sliceCenterOf(cand), cNorm) - targetProj);
        if (dist < bestDist) {
          bestDist = dist;
          bestSlice = cand;
        }
      }
      const cSlabHalf = 0.5 * Math.max(cSeries.sliceSpacing || 0, bestSlice.sliceThickness || 0);
      const maxOverlapDist = refSlabHalf + cSlabHalf + geometryToleranceMm;
      if (bestDist <= maxOverlapDist) {
        const framesAtSlice = Array.isArray(bestSlice.frames) && bestSlice.frames.length
          ? bestSlice.frames
          : [bestSlice];
        for (const frameObj of framesAtSlice) {
          pushRef(frameObj);
        }
      }
    }

    const manufacturerVal = clampString(src.manufacturer || 'Neurodesk', 64);
    const modelNameVal = src.manufacturerModelName ? clampString(src.manufacturerModelName, 64) : '';
    const studyDescVal = src.studyDescription ? clampString(src.studyDescription, 64) : '';
    const studyIdVal = src.studyId || '';
    const posRefVal = src.positionReferenceIndicator || '';
    const scanningSeqVal = src.scanningSequence || 'GR';
    const hasIr = scanningSeqVal.split('\\').map(s => s.trim().toUpperCase()).includes('IR');

    const textValues = [
      sourceContext.originalAttributes.patientName,
      sourceContext.patientId,
      sourceContext.issuerOfPatientId,
      sourceContext.originalAttributes.accessionNumber,
      manufacturerVal,
      modelNameVal,
      studyDescVal,
      studyIdVal,
      src.referringPhysicianName,
      posRefVal,
      cleanSeriesDescription,
      derivationDescription,
      softwareVersions,
      rescaleType,
    ];
    const needUtf8Charset = src.specificCharacterSet === 'ISO_IR 192' || textValues.some(v => v && hasNonAscii(v));

    const metaElements = [
      { group: 0x0002, elem: 0x0001, vr: 'OB', value: new Uint8Array([0x00, 0x01]) },
      { group: 0x0002, elem: 0x0002, vr: 'UI', value: SOP_MR_IMAGE_STORAGE },
      { group: 0x0002, elem: 0x0003, vr: 'UI', value: slotRec.sopInstanceUid },
      { group: 0x0002, elem: 0x0010, vr: 'UI', value: TS_EXPLICIT_VR_LE },
      { group: 0x0002, elem: 0x0012, vr: 'UI', value: IMPLEMENTATION_CLASS_UID },
      { group: 0x0002, elem: 0x0013, vr: 'SH', value: IMPLEMENTATION_VERSION_NAME },
    ];

    const datasetElements = [
      ...(needUtf8Charset ? [{ group: 0x0008, elem: 0x0005, vr: 'CS', value: 'ISO_IR 192' }] : []),
      { group: 0x0008, elem: 0x0008, vr: 'CS', value: cleanImageType },
      { group: 0x0008, elem: 0x0016, vr: 'UI', value: SOP_MR_IMAGE_STORAGE },
      { group: 0x0008, elem: 0x0018, vr: 'UI', value: slotRec.sopInstanceUid },
      { group: 0x0008, elem: 0x0020, vr: 'DA', value: src.studyDate || '' },
      ...(effDate ? [{ group: 0x0008, elem: 0x0021, vr: 'DA', value: effDate }] : []),
      ...(effDate ? [{ group: 0x0008, elem: 0x0023, vr: 'DA', value: effDate }] : []),
      { group: 0x0008, elem: 0x0030, vr: 'TM', value: src.studyTime || '' },
      ...(effTime ? [{ group: 0x0008, elem: 0x0031, vr: 'TM', value: effTime }] : []),
      ...(effTime ? [{ group: 0x0008, elem: 0x0033, vr: 'TM', value: effTime }] : []),
      { group: 0x0008, elem: 0x0050, vr: 'SH', value: sourceContext.originalAttributes.accessionNumber || '' },
      { group: 0x0008, elem: 0x0060, vr: 'CS', value: 'MR' },
      { group: 0x0008, elem: 0x0070, vr: 'LO', value: manufacturerVal },
      { group: 0x0008, elem: 0x0090, vr: 'PN', value: src.referringPhysicianName || '' },
      ...(studyDescVal ? [{ group: 0x0008, elem: 0x1030, vr: 'LO', value: studyDescVal }] : []),
      { group: 0x0008, elem: 0x103E, vr: 'LO', value: cleanSeriesDescription },
      ...(modelNameVal ? [{ group: 0x0008, elem: 0x1090, vr: 'LO', value: modelNameVal }] : []),
      { group: 0x0008, elem: 0x2111, vr: 'ST', value: derivationDescription },
      { group: 0x0008, elem: 0x2112, vr: 'SQ', value: sourceSeqItems },
      { group: 0x0010, elem: 0x0010, vr: 'PN', value: sourceContext.originalAttributes.patientName || '' },
      { group: 0x0010, elem: 0x0020, vr: 'LO', value: sourceContext.patientId || '' },
      ...(sourceContext.issuerOfPatientId ? [{ group: 0x0010, elem: 0x0021, vr: 'LO', value: sourceContext.issuerOfPatientId }] : []),
      { group: 0x0010, elem: 0x0030, vr: 'DA', value: sourceContext.originalAttributes.patientBirthDate || '' },
      { group: 0x0010, elem: 0x0040, vr: 'CS', value: sourceContext.originalAttributes.patientSex || '' },
      { group: 0x0018, elem: 0x0020, vr: 'CS', value: scanningSeqVal },
      { group: 0x0018, elem: 0x0021, vr: 'CS', value: src.sequenceVariant || 'NONE' },
      { group: 0x0018, elem: 0x0022, vr: 'CS', value: src.scanOptions || 'NONE' },
      { group: 0x0018, elem: 0x0023, vr: 'CS', value: src.mrAcquisitionType || '3D' },
      { group: 0x0018, elem: 0x0050, vr: 'DS', value: formatDs(src.sliceThickness ?? refSeries.sliceSpacing) },
      { group: 0x0018, elem: 0x0080, vr: 'DS', value: src.repetitionTime != null ? formatDs(src.repetitionTime) : '' },
      { group: 0x0018, elem: 0x0081, vr: 'DS', value: src.echoTime != null ? formatDs(src.echoTime) : '' },
      ...(hasIr || src.inversionTime != null
        ? [{ group: 0x0018, elem: 0x0082, vr: 'DS', value: src.inversionTime != null ? formatDs(src.inversionTime) : '' }]
        : []),
      { group: 0x0018, elem: 0x0088, vr: 'DS', value: formatDs(src.spacingBetweenSlices ?? refSeries.sliceSpacing) },
      { group: 0x0018, elem: 0x0091, vr: 'IS', value: src.echoTrainLength != null ? String(src.echoTrainLength) : '' },
      { group: 0x0018, elem: 0x1020, vr: 'LO', value: softwareVersions },
      ...(src.flipAngle != null ? [{ group: 0x0018, elem: 0x1314, vr: 'DS', value: formatDs(src.flipAngle) }] : []),
      { group: 0x0018, elem: 0x5100, vr: 'CS', value: src.patientPosition || '' },
      { group: 0x0020, elem: 0x000D, vr: 'UI', value: sourceContext.studyInstanceUid },
      { group: 0x0020, elem: 0x000E, vr: 'UI', value: reservation.seriesInstanceUid },
      { group: 0x0020, elem: 0x0010, vr: 'SH', value: studyIdVal },
      { group: 0x0020, elem: 0x0011, vr: 'IS', value: String(seriesNumber) },
      { group: 0x0020, elem: 0x0013, vr: 'IS', value: String(i + 1) },
      { group: 0x0020, elem: 0x0032, vr: 'DS', value: src.imagePositionPatient.map(formatDs).join('\\') },
      { group: 0x0020, elem: 0x0037, vr: 'DS', value: src.imageOrientationPatient.map(formatDs).join('\\') },
      { group: 0x0020, elem: 0x0052, vr: 'UI', value: src.frameOfReferenceUid },
      { group: 0x0020, elem: 0x1040, vr: 'LO', value: posRefVal },
      ...(src.sliceLocation != null ? [{ group: 0x0020, elem: 0x1041, vr: 'DS', value: formatDs(src.sliceLocation) }] : []),
      { group: 0x0028, elem: 0x0002, vr: 'US', value: u16Bytes(1) },
      { group: 0x0028, elem: 0x0004, vr: 'CS', value: 'MONOCHROME2' },
      { group: 0x0028, elem: 0x0010, vr: 'US', value: u16Bytes(src.rows) },
      { group: 0x0028, elem: 0x0011, vr: 'US', value: u16Bytes(src.columns) },
      { group: 0x0028, elem: 0x0030, vr: 'DS', value: src.pixelSpacing.map(formatDs).join('\\') },
      { group: 0x0028, elem: 0x0100, vr: 'US', value: u16Bytes(16) },
      { group: 0x0028, elem: 0x0101, vr: 'US', value: u16Bytes(16) },
      { group: 0x0028, elem: 0x0102, vr: 'US', value: u16Bytes(15) },
      { group: 0x0028, elem: 0x0103, vr: 'US', value: u16Bytes(0) },
      { group: 0x0028, elem: 0x1050, vr: 'DS', value: formatDs(windowCenter) },
      { group: 0x0028, elem: 0x1051, vr: 'DS', value: formatDs(windowWidth) },
      { group: 0x0028, elem: 0x1052, vr: 'DS', value: formatDs(rescaleIntercept) },
      { group: 0x0028, elem: 0x1053, vr: 'DS', value: formatDs(rescaleSlope) },
      { group: 0x0028, elem: 0x1054, vr: 'LO', value: rescaleType },
      { group: 0x7FE0, elem: 0x0010, vr: 'OW', value: pixelBytes },
    ];

    const bytes = encodeDicomPart10({ metaElements, datasetElements });

    // Mandatory trusted-app pixel & metadata round-trip check before upload!
    const check = verifySerializedSlice({
      bytes,
      expectedPlane,
      expectedMeta: {
        slot: i,
        seriesInstanceUid: reservation.seriesInstanceUid,
        sopInstanceUid: slotRec.sopInstanceUid,
        studyInstanceUid: sourceContext.studyInstanceUid,
        patientId: sourceContext.patientId,
        issuerOfPatientId: sourceContext.issuerOfPatientId,
        originalAttributes: sourceContext.originalAttributes,
        frameOfReferenceUid: src.frameOfReferenceUid,
        rows: src.rows,
        columns: src.columns,
        pixelSpacing: src.pixelSpacing,
        imagePositionPatient: src.imagePositionPatient,
        imageOrientationPatient: src.imageOrientationPatient,
        rescaleSlope,
        rescaleIntercept,
        rescaleType,
        primarySourceSopUid: src.sopInstanceUid,
      },
      quantizationTolerance,
      geometryToleranceMm: Math.min(1e-3, geometryToleranceMm),
      orientationTolerance,
    });
    if (check.maxAbsError > worstPixelError) worstPixelError = check.maxAbsError;

    const sha256 = await sha256Hex(bytes);
    slotsOut.push({
      slot: i,
      sopInstanceUid: slotRec.sopInstanceUid,
      bytes,
      sha256,
      sourceImageSopUids: [...addedRefSops],
      maxPixelError: check.maxAbsError,
    });
  }

  return {
    seriesInstanceUid: reservation.seriesInstanceUid,
    seriesDescription: cleanSeriesDescription,
    rescaleType,
    worstPixelError,
    slots: slotsOut,
  };
}

/**
 * Independently verify a derived MR series retrieved back from a PACS archive
 * against the original computed volume, physical landmarks, geometry, identity,
 * source references, and quantitative units.
 */
export function verifyReadBackSeries({
  retrievedInstancesBytes,
  expectedData,
  dims,
  affine,
  sourceContext,
  spatialReferenceRole,
  expectedSeriesUid = null,
  expectedSopUids = null,
  rescaleSlope = 1,
  rescaleIntercept = 0,
  rescaleType = 'ms',
  quantizationTolerance = DEFAULT_QUANTIZATION_TOLERANCE_MS,
  geometryToleranceMm = DEFAULT_GEOMETRY_TOLERANCE_MM,
  orientationTolerance = DEFAULT_ORIENTATION_TOLERANCE,
  landmarks = [],
}) {
  if (!Array.isArray(retrievedInstancesBytes) || !retrievedInstancesBytes.length) {
    throw new Error('Read-back verification requires retrieved DICOM instance bytes');
  }
  const mapped = mapVolumeToSourcePlanes({
    dims,
    affine,
    sourceContext,
    spatialReferenceRole,
    geometryToleranceMm: Math.max(0.05, geometryToleranceMm),
    orientationTolerance,
  });

  if (retrievedInstancesBytes.length !== mapped.planes.length) {
    throw new Error(
      `Read-back instance count (${retrievedInstancesBytes.length}) does not match expected slice count (${mapped.planes.length})`,
    );
  }

  const parsedBySop = new Map();
  const parsedList = retrievedInstancesBytes.map(raw => {
    const parsed = parseDicomInstance(toUint8Array(raw));
    if (parsedBySop.has(parsed.sopInstanceUid)) {
      throw new Error(`Duplicate SOPInstanceUID '${parsed.sopInstanceUid}' in read-back series`);
    }
    parsedBySop.set(parsed.sopInstanceUid, parsed);
    return parsed;
  });

  if (Array.isArray(expectedSopUids)) {
    const expSorted = [...expectedSopUids].sort();
    const gotSorted = [...parsedBySop.keys()].sort();
    if (expSorted.length !== gotSorted.length || expSorted.some((u, i) => u !== gotSorted[i])) {
      throw new Error('Read-back SOPInstanceUID inventory does not match exported reservation');
    }
  }

  // Match each read-back instance to its corresponding mapped plane by ImagePositionPatient.
  const matchedPlanes = new Map();
  let worstPixelError = 0;

  for (const plane of mapped.planes) {
    const src = plane.sourceSlice;
    const match = parsedList.find(p => (
      p.imagePositionPatient
      && approxEqArray(p.imagePositionPatient, src.imagePositionPatient, geometryToleranceMm)
    ));
    if (!match) {
      throw new Error(`Read-back series is missing slice at IPP [${src.imagePositionPatient.join(', ')}]`);
    }
    if (expectedSeriesUid && match.seriesInstanceUid !== expectedSeriesUid) {
      throw new Error(`Read-back SeriesInstanceUID '${match.seriesInstanceUid}' !== expected '${expectedSeriesUid}'`);
    }
    const expectedPlane = extractMappedPlane(expectedData, mapped.dims, plane);
    const check = verifySerializedSlice({
      bytes: retrievedInstancesBytes[parsedList.indexOf(match)],
      expectedPlane,
      expectedMeta: {
        slot: plane.slot,
        seriesInstanceUid: expectedSeriesUid || match.seriesInstanceUid,
        sopInstanceUid: match.sopInstanceUid,
        studyInstanceUid: sourceContext.studyInstanceUid,
        patientId: sourceContext.patientId,
        issuerOfPatientId: sourceContext.issuerOfPatientId,
        originalAttributes: sourceContext.originalAttributes,
        frameOfReferenceUid: src.frameOfReferenceUid,
        rows: src.rows,
        columns: src.columns,
        pixelSpacing: src.pixelSpacing,
        imagePositionPatient: src.imagePositionPatient,
        imageOrientationPatient: src.imageOrientationPatient,
        rescaleSlope,
        rescaleIntercept,
        rescaleType,
        primarySourceSopUid: src.sopInstanceUid,
      },
      quantizationTolerance,
      geometryToleranceMm,
      orientationTolerance,
    });
    if (check.maxAbsError > worstPixelError) worstPixelError = check.maxAbsError;
    matchedPlanes.set(plane.slot, { plane, parsed: match, expectedPlane });
  }

  // Optional landmark verification at specific (col, row, slot) or physical coordinates.
  const landmarkResults = [];
  for (const lm of landmarks) {
    const entry = matchedPlanes.get(lm.slot);
    if (!entry) throw new Error(`Landmark slot ${lm.slot} not found in read-back series`);
    const idx = lm.row * entry.parsed.columns + lm.col;
    const readBackValue = entry.parsed.pixels[idx];
    const expectedValue = entry.expectedPlane[idx];
    const error = Math.abs(readBackValue - expectedValue);
    if (error > quantizationTolerance) {
      throw new Error(
        `Landmark '${lm.name || `${lm.col},${lm.row},${lm.slot}`}' mismatch: readBack=${readBackValue} expected=${expectedValue}`,
      );
    }
    landmarkResults.push({
      name: lm.name || `(${lm.col},${lm.row},${lm.slot})`,
      expectedValue,
      readBackValue,
      error,
      unit: entry.parsed.rescaleType,
    });
  }

  return {
    verifiedCount: matchedPlanes.size,
    worstPixelError,
    unit: rescaleType,
    landmarks: landmarkResults,
  };
}
