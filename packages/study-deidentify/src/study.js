import { isDangerousKey, NON_IDENTIFIER_TECHNICAL_FIELDS, TECHNICAL_FIELDS } from './scrub.js';
import { isSequenceToken } from './metadata.js';
import { classifySeries } from '@neurodesk/mri2vid/series.js';
import { parseDicomHeader as parseHeader } from '@neurodesk/mri2vid/readers/dicom.js';
import { isGzipped, readNiftiHeader } from '@neurodesk/webapp-components/file-io/nifti';
import { DICOM_TAGS, decodeDicomText, normalizeDicomDate, resolveDicomTag, vrOf } from './dicom-tags.js';
import { parseSidecarJson, wrapSidecarEntry } from './sidecar-json.js';

export function filesToEntries(files) {
  return Array.from(files, file => ({
    path: file.webkitRelativePath || file._webkitRelativePath || file.name,
    name: file.name,
    size: file.size,
    slice: (start, end) => file.slice(start, end),
    file: () => file,
  }));
}

// Volumetric MR, CT, PET and NM Image Storage SOP classes that convert cleanly to NIfTI.
// Permit DICOM UI trailing NUL/whitespace padding, while keeping leading/internal NULs and non-UID text invalid.
function normalizeSopUid(uid) {
  const s = String(uid ?? '');
  let start = 0;
  let end = s.length;
  while (start < end && (s[start] === ' ' || s[start] === '\t' || s[start] === '\r' || s[start] === '\n')) start++;
  while (end > start && (s[end - 1] === '\0' || s[end - 1] === ' ' || s[end - 1] === '\t' || s[end - 1] === '\r' || s[end - 1] === '\n')) end--;
  return s.slice(start, end);
}
const VOLUMETRIC_SOP_MODALITY = new Map([
  ['1.2.840.10008.5.1.4.1.1.4', 'MR'],     // MR Image Storage
  ['1.2.840.10008.5.1.4.1.1.4.1', 'MR'],   // Enhanced MR Image Storage
  ['1.2.840.10008.5.1.4.1.1.4.4', 'MR'],   // Legacy Converted Enhanced MR Image Storage
  ['1.2.840.10008.5.1.4.1.1.2', 'CT'],     // CT Image Storage
  ['1.2.840.10008.5.1.4.1.1.2.1', 'CT'],   // Enhanced CT Image Storage
  ['1.2.840.10008.5.1.4.1.1.2.2', 'CT'],   // Legacy Converted Enhanced CT Image Storage
  ['1.2.840.10008.5.1.4.1.1.128', 'PT'],   // Positron Emission Tomography Image Storage
  ['1.2.840.10008.5.1.4.1.1.128.1', 'PT'], // Enhanced PET Image Storage
  ['1.2.840.10008.5.1.4.1.1.130', 'PT'],   // Legacy Converted Enhanced PET Image Storage
  ['1.2.840.10008.5.1.4.1.1.20', 'NM'],    // Nuclear Medicine Image Storage
]);
export const SUPPORTED_MODALITIES = Object.freeze(new Set(['MR', 'CT', 'PT', 'NM']));
export function supportsDefacing(series) {
  return String(series?.modality ?? 'MR').trim().toUpperCase() === 'MR';
}
const KNOWN_UNSUPPORTED_MODALITIES = new Set([
  'XA', 'XRF', 'RF', 'CR', 'DX', 'US', 'MG', 'OT', 'SR', 'PR', 'KO', 'ECG',
  'RTSTRUCT', 'RTDOSE', 'RTPLAN', 'RTIMAGE', 'SEG', 'SC', 'DOC', 'IO', 'PX',
  'OP', 'OPT', 'SM', 'ES', 'XC', 'GM', 'VL', 'BMD', 'IVUS', 'OCT', 'REG',
]);
const sopModality = uid => VOLUMETRIC_SOP_MODALITY.get(normalizeSopUid(uid)) ?? null;
const isUnsupportedSop = uid => {
  const norm = normalizeSopUid(uid);
  return Boolean(norm) && !sopModality(norm);
};
const isSopClassKey = key => {
  const keyword = resolveDicomTag(key)?.keyword;
  return keyword === 'SOPClassUID' || keyword === 'MediaStorageSOPClassUID';
};
const isWrapperMetaKey = (key, value) => key === 'vr' && typeof value === 'string' && /^[A-Z]{2}$/.test(value);
function containsUnsupportedSop(node) {
  if (typeof node === 'string') return isUnsupportedSop(node) || (node.includes('\u0000') && !normalizeSopUid(node));
  if (typeof node === 'number' || typeof node === 'boolean') return true;
  if (!node || typeof node !== 'object') return false;
  if (Array.isArray(node)) return node.some(containsUnsupportedSop);
  return Object.entries(node).some(([k, v]) => !isWrapperMetaKey(k, v) && containsUnsupportedSop(v));
}
function collectSopUidValues(node, out) {
  if (typeof node === 'string') {
    out.add(normalizeSopUid(node) || '<invalid-sop-uid>');
    return;
  }
  if (typeof node === 'number' || typeof node === 'boolean') {
    out.add(String(node));
    return;
  }
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const item of node) collectSopUidValues(item, out);
    return;
  }
  for (const [k, val] of Object.entries(node)) {
    if (isWrapperMetaKey(k, val)) continue;
    collectSopUidValues(val, out);
  }
}
export function collectSopClasses(value, out = new Set()) {
  if (!value || typeof value !== 'object') return out;
  if (Array.isArray(value)) {
    for (const item of value) collectSopClasses(item, out);
    return out;
  }
  for (const [key, child] of Object.entries(value)) {
    if (isSopClassKey(key)) collectSopUidValues(child, out);
    if (child && typeof child === 'object') collectSopClasses(child, out);
  }
  return out;
}
export function hasSecondaryCaptureSop(value) {
  for (const uid of collectSopClasses(value)) {
    if (isUnsupportedSop(uid)) return true;
  }
  return false;
}

export function classifyStudySeries(series) {
  const description = [series.description ?? series.seriesDescription, series.protocolName, series.imageType]
    .join(' ').replace(/[_\\,./-]+/g, ' ');
  const physics = series.physics ?? series;
  const sliceCount = series.sliceCount ?? series.slices ?? series.files?.length ?? 0;
  const isBurnedIn = /^YES$/i.test(String(series.burnedInAnnotation ?? series.BurnedInAnnotation ?? '').trim()) || series.isBurnedIn === true;
  const modality = typeof series.modality === 'string' ? series.modality.trim().toUpperCase() : (series.modality == null ? 'MR' : '');
  const isUnsupportedModality = !SUPPORTED_MODALITIES.has(modality);
  const displayModality = SUPPORTED_MODALITIES.has(modality) || KNOWN_UNSUPPORTED_MODALITIES.has(modality) ? modality : '';
  const allSops = collectSopClasses(series.sidecar);
  for (const raw of [series.sopClassUid, series.SOPClassUID, series.MediaStorageSOPClassUID]) {
    if (raw !== undefined && raw !== null && raw !== '') collectSopUidValues(raw, allSops);
  }
  const sopModalityMismatch = !isUnsupportedModality && [...allSops].some(uid => {
    const expected = sopModality(uid);
    return expected && expected !== modality;
  });
  const isSecondaryCaptureOrInvalidSop = series.isSecondaryCapture === true
    || [...allSops].some(isUnsupportedSop)
    || containsUnsupportedSop(series.sopClassUid)
    || containsUnsupportedSop(series.SOPClassUID)
    || containsUnsupportedSop(series.MediaStorageSOPClassUID);
  const hasMetadataConflict = Boolean(
    sopModalityMismatch
    || series.conflictingSopClass === true
    || series.unsupportedClassification === true
    || allSops.size > 1,
  );
  const isDerivedDescription = /\b(derived|adc|trace\w*|fa|screen\s*(?:save|shot|cap(?:ture)?)|snapshot|secondary|scout|locali[sz]er|survey|topogram|surview|dose\s*(?:report|info|sheet)|patient\s*protocol)\b/i.test(description);
  if (isUnsupportedModality) {
    const holdReason = isBurnedIn
      ? 'Burned-in annotation'
      : displayModality
        ? `Unsupported modality (${displayModality}; NIfTI supports MR, CT, PET, NM)`
        : 'Unsupported modality (NIfTI supports MR, CT, PET, NM)';
    return {
      datatype: 'other',
      suffix: '',
      isAnatomical3D: false,
      isDerivedOrScout: true,
      isUnsupportedModality: true,
      displayModality,
      isBurnedIn,
      isNonMagnitude: false,
      holdReason,
      defaultInclude: false,
      defaultDeface: 'none',
    };
  }
  if (modality !== 'MR') {
    const isDerivedOrScout = isBurnedIn || isSecondaryCaptureOrInvalidSop || hasMetadataConflict
      || series.samplesPerPixel > 1 || isDerivedDescription || (sliceCount > 0 && sliceCount <= 3);
    const suffix = modality === 'CT' ? 'CT' : modality === 'PT' ? 'pet' : 'nm';
    const datatype = modality === 'CT' ? 'anat' : modality === 'PT' ? 'pet' : 'other';
    const isAnatomical3D = !isDerivedOrScout && sliceCount >= 10;
    const holdReason = isBurnedIn ? 'Burned-in annotation'
      : hasMetadataConflict ? 'Conflicting or invalid DICOM metadata'
      : isSecondaryCaptureOrInvalidSop ? 'Secondary capture or screenshot'
      : isDerivedOrScout ? 'Derived or scout'
      : series.incompleteHeader ? 'Incomplete header'
      : !isAnatomical3D ? 'Short stack' : '';
    return {
      datatype,
      suffix,
      isAnatomical3D,
      isDerivedOrScout,
      isUnsupportedModality: false,
      displayModality,
      isBurnedIn,
      isNonMagnitude: false,
      holdReason,
      defaultInclude: !holdReason,
      defaultDeface: 'none',
    };
  }
  const { label, confidence } = classifySeries({ ...series, sliceCount, physics, seriesDescription: description });
  const isDerivedOrScout = isBurnedIn || isSecondaryCaptureOrInvalidSop || hasMetadataConflict
    || ['localizer', 'color'].includes(label) || series.samplesPerPixel > 1 || isDerivedDescription;
  const phase = /\b(phase|p|real|imaginary|imag|r|i)\b/i.test([series.complexImageComponent, series.imageType].join(' '))
    || /\bphase\b/i.test(description);
  const dwi = label === 'dwi' || /\b(dwi|dti|diffusion|diff)\b/i.test(description);
  const epi = label === 'fmri' || /\b(bold|fmri|epi|ep2d)\b/i.test(description) || series.volumes > 1;
  const suffix = dwi ? 'dwi' : epi ? (series.volumes > 1 || /bold|fmri/i.test(description) ? 'bold' : 'epi')
    : ({ t1: 'T1w', t2: 'T2w', flair: 'FLAIR' })[label] ?? '';
  const datatype = dwi ? 'dwi' : suffix === 'bold' ? 'func' : suffix === 'epi' ? 'fmap' : 'anat';
  const isAnatomical3D = datatype === 'anat' && !!suffix && confidence >= 0.7 && sliceCount >= 32
    && !/2D/i.test(physics.mrAcquisitionType) && !isDerivedOrScout && !phase;
  const holdReason = isBurnedIn ? 'Burned-in annotation'
    : hasMetadataConflict ? 'Conflicting or invalid DICOM metadata'
    : isSecondaryCaptureOrInvalidSop ? 'Secondary capture or screenshot'
    : isDerivedOrScout ? 'Derived or scout'
    : series.incompleteHeader ? 'Incomplete header'
    : phase ? 'Non-magnitude image'
    : dwi || epi ? 'Diffusion or time series'
    : !suffix || confidence < 0.7 ? 'Unknown contrast'
    : !isAnatomical3D ? 'Short stack or 2D acquisition' : '';
  return {
    datatype,
    suffix,
    isAnatomical3D,
    isDerivedOrScout,
    isUnsupportedModality: false,
    displayModality,
    isBurnedIn,
    isNonMagnitude: phase,
    holdReason,
    defaultInclude: !holdReason,
    defaultDeface: isAnatomical3D ? 'default' : 'none',
  };
}

const dateFields = ['StudyDate', 'SeriesDate', 'AcquisitionDate'];

function extract(fields) {
  const dicomDates = {};
  for (const key of dateFields) {
    const date = normalizeDicomDate(fields[key]);
    if (date) dicomDates[key] = date;
  }
  const str = value => (value == null || typeof value === 'object' ? '' : String(value).trim());
  const comments = ['ImageComments', 'PatientComments', 'StudyComments', 'StudyDescription',
    'SeriesDescription', 'ProtocolName', 'PerformedProcedureStepDescription'].map(k => str(fields[k])).filter(Boolean);
  const sopClasses = collectSopClasses(fields);
  const isSecondaryCapture = Boolean(
    fields._isSecondaryCapture
    || [...sopClasses].some(isUnsupportedSop),
  );
  const sopClassUid = [...sopClasses].find(isUnsupportedSop) ?? [...sopClasses][0] ?? '';
  const conflictingSopClass = Boolean(fields._conflictingSopClass || sopClasses.size > 1);
  return {
    patientId: str(fields.PatientID),
    issuerOfPatientId: str(fields.IssuerOfPatientID),
    patientName: str(fields.PatientName),
    patientBirthDate: normalizeDicomDate(fields.PatientBirthDate) ?? '',
    patientSex: str(fields.PatientSex),
    studyUid: str(fields.StudyInstanceUID),
    seriesUid: str(fields.SeriesInstanceUID),
    sopUid: str(fields.SOPInstanceUID),
    sopClassUid,
    isSecondaryCapture,
    conflictingSopClass,
    frameOfReferenceUid: str(fields.FrameOfReferenceUID),
    studyId: str(fields.StudyID),
    accessionNumber: str(fields.AccessionNumber),
    studyDate: dicomDates.StudyDate ?? '',
    dicomDates,
    seriesNumber: fields.SeriesNumber ?? '',
    description: str(fields.SeriesDescription),
    protocolName: str(fields.ProtocolName),
    hasFreeTextComments: comments.length > 0,
    commentsPreview: comments.join(' · ').slice(0, 256),
    imageType: Array.isArray(fields.ImageType) ? fields.ImageType.join('\\') : str(fields.ImageType),
    modality: str(fields.Modality),
    burnedInAnnotation: fields.BurnedInAnnotation,
    complexImageComponent: fields.ComplexImageComponent,
    mrAcquisitionType: fields.MRAcquisitionType,
    samplesPerPixel: Number(fields.SamplesPerPixel) || 1,
    rows: Number(fields.Rows), cols: Number(fields.Columns),
    repetitionTime: Number(fields.RepetitionTime) || null,
    echoTime: Number(fields.EchoTime) || null,
    inversionTime: Number(fields.InversionTime) || null,
    flipAngle: Number(fields.FlipAngle) || null,
    volumes: Number(fields.NumberOfTemporalPositions) || 1,
    isMosaic: Number(fields.NumberOfImagesInMosaic) > 0 || /MOSAIC/i.test(fields.ImageType),
    sliceCount: Number(fields.NumberOfImagesInMosaic) || Number(fields.NumberOfFrames) || 1,
  };
}

const duplicateIdentityTags = new Set(['PatientID', 'PatientName', 'PatientBirthDate', 'PatientSex', 'IssuerOfPatientID']);
function normIdentityTag(keyword, value) {
  const trimmed = String(value ?? '').trim();
  if (!trimmed) return '';
  if (keyword === 'PatientName') return trimmed.replace(/\^+$/g, '').trim().toLowerCase();
  if (keyword === 'PatientSex') return trimmed.toUpperCase();
  if (keyword === 'PatientBirthDate') return normalizeDicomDate(trimmed) ?? trimmed;
  return trimmed;
}

const INSTITUTION_MANUFACTURER_KEYS = new Set([
  'InstitutionName', 'InstitutionAddress', 'StationName', 'InstitutionalDepartmentName',
]);
function isManufacturerInstitutionValue(keyword, value, manufacturer) {
  if (!INSTITUTION_MANUFACTURER_KEYS.has(keyword)) return false;
  const lowered = String(value ?? '').trim().toLowerCase();
  return lowered === 'none' || Boolean(manufacturer && lowered === manufacturer);
}

function harvest(map, seed, warnings, inherited = '', nested = false) {
  const fields = {};
  const charset = decodeDicomText(map.get(0x00080005)).text || inherited;
  const rawManufacturer = map.has(0x00080070) ? decodeDicomText(map.get(0x00080070), charset).text.trim() : '';
  const validatedManufacturer = rawManufacturer && TECHNICAL_FIELDS.Manufacturer(rawManufacturer)
    ? rawManufacturer.toLowerCase()
    : '';
  for (const [tag, rawElement] of map) {
    const occurrences = rawElement.duplicates ? [...rawElement.duplicates, rawElement] : [rawElement];
    const seenIdentity = !nested ? new Set() : null;
    const seenSopClass = !nested ? new Set() : null;
    for (const element of occurrences) {
      const spec = DICOM_TAGS.get(tag);
      if (element.items) {
        if (spec && (spec.keyword === 'SOPClassUID' || spec.keyword === 'MediaStorageSOPClassUID')) {
          if (seenSopClass) seenSopClass.add('<invalid-sop-uid>');
          fields._isSecondaryCapture = true;
        }
        for (const item of element.items) {
          const nestedFields = harvest(item, seed, warnings, charset, true);
          if (/^YES$/i.test(String(nestedFields.BurnedInAnnotation ?? '').trim())) fields.BurnedInAnnotation = 'YES';
          if (nestedFields._isSecondaryCapture) fields._isSecondaryCapture = true;
        }
        continue;
      }
      if (!spec && element.numbers) continue;
      const isBinary = !spec || /^(?:OB|OW|OF|OD|OL|OV|UN)$/i.test(spec?.vr || element.vr || '');
      const { text, rawLatin1, unsupportedCharset } = decodeDicomText(element, charset, { binary: isBinary });
      if (unsupportedCharset) warnings.add('Unsupported DICOM character set. Review identifiers manually.');
      if (spec && seenIdentity && duplicateIdentityTags.has(spec.keyword)) {
        const norm = normIdentityTag(spec.keyword, text);
        if (norm) seenIdentity.add(norm);
      }
      if (spec && (spec.keyword === 'SOPClassUID' || spec.keyword === 'MediaStorageSOPClassUID')) {
        const uid = normalizeSopUid(text);
        if (seenSopClass) seenSopClass.add(uid || '<invalid-sop-uid>');
        if (!uid || isUnsupportedSop(uid)) fields._isSecondaryCapture = true;
      }
      const keepExisting = spec && (
        (spec.keyword === 'BurnedInAnnotation' && /^YES$/i.test(fields.BurnedInAnnotation ?? ''))
        || ((spec.keyword === 'SOPClassUID' || spec.keyword === 'MediaStorageSOPClassUID')
          && Object.hasOwn(fields, spec.keyword) && (!normalizeSopUid(fields[spec.keyword]) || isUnsupportedSop(fields[spec.keyword])))
      );
      if (spec && !keepExisting) {
        fields[spec.keyword] = text.trim();
      }
      if (spec?.category === 'technical') continue;
      // Nested PatientID (e.g. inside OtherPatientIDsSequence) is an alternate ID, never the primary code.
      const seedKey = spec ? (nested && spec.keyword === 'PatientID' ? 'OtherPatientIDs' : spec.keyword) : 'Private';
      for (const value of new Set([text, rawLatin1])) {
        if (spec) {
          if (isManufacturerInstitutionValue(seedKey, value, validatedManufacturer)) continue;
          seed(seedKey, value);
        } else for (const run of value.matchAll(/[^\p{C}]{5,}/gu)) {
          if (run[0].trim().length >= 5) seed('Private', run[0]);
        }
      }
    }
    if (seenIdentity && seenIdentity.size > 1) fields._duplicateIdentityConflict = true;
    if (seenSopClass && seenSopClass.size > 1) fields._conflictingSopClass = true;
  }
  return fields;
}

async function readBytes(entry, start, end) {
  const slice = await entry.slice(start, end);
  if (ArrayBuffer.isView(slice)) return slice.buffer.slice(slice.byteOffset, slice.byteOffset + slice.byteLength);
  return slice instanceof ArrayBuffer ? slice : slice.arrayBuffer();
}

async function sameInstance(a, b, signal) {
  if (a.size !== b.size) return false;
  const step = 1024 * 1024;
  for (let i = 0; i < a.size; i += step) {
    signal?.throwIfAborted();
    const left = new Uint8Array(await readBytes(a, i, i + step));
    const right = new Uint8Array(await readBytes(b, i, i + step));
    if (left.length !== right.length || !left.every((byte, index) => byte === right[index])) return false;
  }
  return true;
}

async function readDicom(entry, parse, seed, warnings, signal) {
  const limit = 8 * 1024 * 1024;
  for (let size = 128 * 1024; ; size *= 2) {
    signal?.throwIfAborted();
    const buffer = await readBytes(entry, 0, Math.min(entry.size, size));
    signal?.throwIfAborted();
    const { map, complete, meta } = await parse(buffer, { vrOf, probeSequences: true });
    if (!complete && size < limit && size < entry.size) continue;
    const metaFields = meta ? harvest(meta, seed, warnings) : null;
    const fields = harvest(map, seed, warnings);
    if (metaFields?.MediaStorageSOPClassUID) {
      if (!fields.MediaStorageSOPClassUID || isUnsupportedSop(metaFields.MediaStorageSOPClassUID)) {
        fields.MediaStorageSOPClassUID = metaFields.MediaStorageSOPClassUID;
      }
    }
    if (metaFields?._isSecondaryCapture || containsUnsupportedSop(metaFields?.MediaStorageSOPClassUID)
        || containsUnsupportedSop(metaFields?.SOPClassUID)) {
      fields._isSecondaryCapture = true;
    }
    if (metaFields?._conflictingSopClass
        || (metaFields?.MediaStorageSOPClassUID && fields.SOPClassUID
          && metaFields.MediaStorageSOPClassUID !== fields.SOPClassUID)) {
      fields._conflictingSopClass = true;
    }
    if (!fields.SeriesInstanceUID && !fields.SOPInstanceUID && !fields.Modality) return null;
    const extracted = extract(fields);
    if (fields._duplicateIdentityConflict) {
      return {
        ...extracted,
        patientId: '', patientName: '', patientBirthDate: '', issuerOfPatientId: '',
        errors: ['Conflicting duplicate DICOM identity tag.'],
        kind: 'dicom', incompleteHeader: !complete,
      };
    }
    return { ...extracted, kind: 'dicom', incompleteHeader: !complete };
  }
}

const tagByName = new Map([...DICOM_TAGS.values()].map(spec => [spec.keyword, spec]));
const isValidBidsGuess = value => Array.isArray(value) && value.length <= 8
  && value.every(entry => typeof entry === 'string' && /^[_A-Za-z0-9-]{1,64}$/.test(entry));
function harvestJson(json, seed, nested = false, parentKey = null, validatedManufacturer = '') {
  if (!nested && !validatedManufacturer && json && typeof json === 'object' && !Array.isArray(json)
      && typeof json.Manufacturer === 'string' && TECHNICAL_FIELDS.Manufacturer(json.Manufacturer)) {
    validatedManufacturer = json.Manufacturer.trim().toLowerCase();
  }
  const entries = Array.isArray(json)
    ? json.map(value => [parentKey ?? 'Identifier', value])
    : Object.entries(json);
  for (const [key, value] of entries) {
    if (!nested && key === 'BidsGuess' && isValidBidsGuess(value)) continue;
    if (!nested && Object.hasOwn(TECHNICAL_FIELDS, key) && TECHNICAL_FIELDS[key](value)) continue;
    if (!nested && key === 'ImageType' && Array.isArray(value)) {
      for (const entry of value) {
        if (entry && typeof entry === 'object') harvestJson(entry, seed, true, 'ImageType', validatedManufacturer);
        else if (!TECHNICAL_FIELDS.ImageType([entry])) seed('ImageType', entry);
      }
      continue;
    }
    const spec = resolveDicomTag(key);
    const resolvedKey = spec?.keyword ?? key;
    if (value && typeof value === 'object') {
      const nextParent = spec && spec.category !== 'technical' ? resolvedKey
        : isDangerousKey(resolvedKey) ? resolvedKey
          : parentKey;
      harvestJson(value, seed, !Array.isArray(value) || nested, nextParent, validatedManufacturer);
    } else if (spec?.category !== 'technical') {
      if (parentKey && isWrapperMetaKey(key, value)) continue;
      const effectiveKey = spec ? resolvedKey : (parentKey ?? resolvedKey);
      const effectiveSpec = tagByName.get(effectiveKey);
      const finiteNum = typeof value === 'number' && Number.isFinite(value);
      const idNumeric = finiteNum && (isDangerousKey(effectiveKey)
        || (!NON_IDENTIFIER_TECHNICAL_FIELDS.has(effectiveKey) && String(Math.trunc(Math.abs(value))).length >= 4));
      if (effectiveSpec || typeof value === 'string' || idNumeric) {
        const seedKey = nested && effectiveKey === 'PatientID' ? 'OtherPatientIDs' : effectiveKey;
        if (isManufacturerInstitutionValue(seedKey, value, validatedManufacturer)) continue;
        seed(seedKey, value);
      }
    }
  }
}

async function seedNiftiText(file, voxOffset, seed) {
  // Bound header work even for a corrupt offset or a compressed extension bomb.
  if (!Number.isInteger(voxOffset) || voxOffset < 352 || voxOffset > 8 * 1024 * 1024) {
    throw new Error('Unsupported NIfTI header length.');
  }
  const bytes = new Uint8Array(voxOffset);
  if (isGzipped(await file.slice(0, 2).arrayBuffer())) {
    const reader = file.stream().pipeThrough(new DecompressionStream('gzip')).getReader();
    try {
      for (let offset = 0; offset < voxOffset;) {
        const { value, done } = await reader.read();
        if (done) throw new Error('Truncated NIfTI header.');
        bytes.set(value.subarray(0, voxOffset - offset), offset);
        offset += value.length;
      }
    } finally {
      await reader.cancel();
    }
  } else {
    if (file.size < voxOffset) throw new Error('Truncated NIfTI header.');
    bytes.set(new Uint8Array(await file.slice(0, voxOffset).arrayBuffer()));
  }
  const fields = [
    ['data_type', 4, 14], ['db_name', 14, 32], ['descrip', 148, 228],
    ['aux_file', 228, 252], ['intent_name', 328, 344], ['extension', 352, voxOffset],
  ];
  for (const encoding of ['utf-8', 'windows-1252']) {
    const decoder = new TextDecoder(encoding);
    for (const [key, start, end] of fields) {
      const text = decoder.decode(bytes.subarray(start, end));
      for (const run of text.matchAll(/[^\p{C}\uFFFD]+/gu)) {
        if (key !== 'extension' || run[0].trim().length >= 3) seed(key, run[0]);
      }
    }
  }
}

const isBurnedInValue = value => value === true || /^(?:YES|TRUE)$/i.test(String(value ?? '').trim());
const isBurnedInKey = key => resolveDicomTag(key)?.keyword === 'BurnedInAnnotation';
const structuredIdentityKeys = new Set([
  'PatientID', 'IssuerOfPatientID', 'PatientName', 'PatientBirthDate',
  'StudyInstanceUID', 'SeriesInstanceUID', 'SOPInstanceUID', 'FrameOfReferenceUID',
  'StudyID', 'AccessionNumber',
]);
const alternateIdContainerKeys = new Set(['OtherPatientIDsSequence', 'OtherPatientIDs']);
function hasUnsupportedIdentityField(node, nested = false, inAlternateSeq = false) {
  if (!node || typeof node !== 'object') return false;
  if (Array.isArray(node)) return node.some(item => hasUnsupportedIdentityField(item, true, inAlternateSeq));
  for (const [key, val] of Object.entries(node)) {
    const resolved = resolveDicomTag(key)?.keyword ?? key;
    const nextAlt = inAlternateSeq || alternateIdContainerKeys.has(resolved);
    if (!nextAlt && structuredIdentityKeys.has(resolved)) {
      if (nested || key !== resolved || (val !== null && typeof val === 'object')) return true;
    }
    if (val && typeof val === 'object' && hasUnsupportedIdentityField(val, true, nextAlt)) return true;
  }
  return false;
}
const classificationKeys = new Set([
  'Modality', 'SeriesDescription', 'ProtocolName', 'ImageType',
  'ComplexImageComponent', 'MRAcquisitionType', 'SamplesPerPixel',
  'NumberOfTemporalPositions', 'NumberOfImagesInMosaic', 'NumberOfFrames',
  'BurnedInAnnotation', 'SOPClassUID', 'MediaStorageSOPClassUID',
]);
function hasUnsupportedClassification(node, nested = false) {
  if (!node || typeof node !== 'object') return false;
  if (Array.isArray(node)) return node.some(item => hasUnsupportedClassification(item, true));
  for (const [key, val] of Object.entries(node)) {
    const resolved = resolveDicomTag(key)?.keyword ?? key;
    if (classificationKeys.has(resolved)) {
      if (nested || key !== resolved) return true;
      if (resolved === 'ImageType') {
        if (val != null && !(typeof val === 'string' || (Array.isArray(val) && val.every(v => typeof v === 'string')))) return true;
      } else if (val !== null && typeof val === 'object') {
        return true;
      }
    }
    if (val && typeof val === 'object' && hasUnsupportedClassification(val, true)) return true;
  }
  return false;
}

function containsBurnedInTruth(node) {
  if (isBurnedInValue(node)) return true;
  if (!node || typeof node !== 'object') return false;
  if (Array.isArray(node)) return node.some(containsBurnedInTruth);
  return Object.values(node).some(containsBurnedInTruth);
}

export function hasBurnedInAnnotation(value) {
  if (!value || typeof value !== 'object') return false;
  if (Array.isArray(value)) return value.some(hasBurnedInAnnotation);
  for (const [key, child] of Object.entries(value)) {
    if (isBurnedInKey(key) && containsBurnedInTruth(child)) return true;
    if (child && typeof child === 'object' && hasBurnedInAnnotation(child)) return true;
  }
  return false;
}

function harvestParsedSidecar(info, seed) {
  let burnedIn = false;
  let secondaryCapture = false;
  const sopClasses = new Set();
  const validatedManufacturer = info.value && typeof info.value === 'object' && !Array.isArray(info.value)
      && typeof info.value.Manufacturer === 'string' && TECHNICAL_FIELDS.Manufacturer(info.value.Manufacturer)
    ? info.value.Manufacturer.trim().toLowerCase()
    : '';
  for (const entry of info.entries) {
    const wrapped = wrapSidecarEntry(entry);
    harvestJson(wrapped, seed, false, null, validatedManufacturer);
    if (hasBurnedInAnnotation(wrapped)) burnedIn = true;
    collectSopClasses(wrapped, sopClasses);
  }
  if (info.value && typeof info.value === 'object' && !info.entries.length) {
    harvestJson(info.value, seed, false, null, validatedManufacturer);
    if (hasBurnedInAnnotation(info.value)) burnedIn = true;
    collectSopClasses(info.value, sopClasses);
  }
  if ([...sopClasses].some(isUnsupportedSop)) secondaryCapture = true;
  return { burnedIn, secondaryCapture, sopClasses };
}

async function readNifti(entry, lookup, seed) {
  const stem = entry.path.replace(/\.nii(?:\.gz)?$/i, '');
  const companions = {};
  const companionErrors = [];
  let ambiguousBurnedIn = false;
  let ambiguousSecondaryCapture = false;
  const seenSopClasses = new Set();
  for (const extension of ['json', 'bval', 'bvec']) {
    const companion = lookup.get(normalizedPath(stem + '.' + extension));
    if (!companion) continue;
    // Collision detection folds case and Unicode. Pair only exact source stems;
    // a case- or Unicode-mismatched companion is ambiguous and must hold the image.
    if (companion.path.replace(/\.(json|bval|bvec)$/i, '') === stem) {
      companions[extension] = companion;
    } else {
      companionErrors.push('Ambiguous companion file casing.');
      if (extension === 'json') {
        try {
          const ambiguousInfo = parseSidecarJson(await (await companion.file()).text());
          const flags = harvestParsedSidecar(ambiguousInfo, seed);
          if (flags.burnedIn) ambiguousBurnedIn = true;
          if (flags.secondaryCapture) ambiguousSecondaryCapture = true;
          for (const uid of flags.sopClasses) seenSopClasses.add(uid);
        } catch {
          // Hold even if the ambiguous sidecar cannot be parsed.
        }
      }
    }
  }
  const parsedInfo = companions.json
    ? parseSidecarJson(await (await companions.json.file()).text())
    : { value: {}, hasDuplicates: false, entries: [] };
  const parsedJson = parsedInfo.value;
  const parsedFlags = harvestParsedSidecar(parsedInfo, seed);
  if (parsedFlags.burnedIn) ambiguousBurnedIn = true;
  if (parsedFlags.secondaryCapture) ambiguousSecondaryCapture = true;
  for (const uid of parsedFlags.sopClasses) seenSopClasses.add(uid);
  if (parsedInfo.hasDuplicates) companionErrors.push('Duplicate sidecar JSON key.');
  if (!parsedJson || typeof parsedJson !== 'object' || Array.isArray(parsedJson)) {
    companionErrors.push('Invalid sidecar JSON.');
  }
  const json = parsedJson && typeof parsedJson === 'object' && !Array.isArray(parsedJson) ? parsedJson : {};
  if (hasUnsupportedIdentityField(json)) {
    companionErrors.push('Unsupported structured identity field in sidecar JSON.');
  }
  const unsupportedClassification = hasUnsupportedClassification(json);
  const file = await entry.file();
  const { dims, voxOffset } = await readNiftiHeader(file);
  await seedNiftiText(file, voxOffset, seed);
  const extracted = extract(json);
  if (extracted.sopClassUid) seenSopClasses.add(extracted.sopClassUid);
  return {
    ...extracted,
    sopClassUid: [...seenSopClasses].find(isUnsupportedSop) ?? [...seenSopClasses][0] ?? extracted.sopClassUid,
    burnedInAnnotation: ambiguousBurnedIn ? 'YES' : extracted.burnedInAnnotation,
    isSecondaryCapture: ambiguousSecondaryCapture || extracted.isSecondaryCapture,
    conflictingSopClass: seenSopClasses.size > 1 || extracted.conflictingSopClass,
    unsupportedClassification,
    errors: companionErrors,
    kind: 'nifti', companions, sidecar: json,
    modality: json.Modality === undefined ? 'MR' : extracted.modality,
    description: extracted.description || stem.split('/').at(-1),
    rows: dims[2], cols: dims[1], sliceCount: dims[3], volumes: dims[0] >= 4 ? dims[4] : 1,
    // Sidecar times are in seconds. classifySeries expects DICOM milliseconds.
    repetitionTime: json.RepetitionTime * 1000 || null,
    echoTime: json.EchoTime * 1000 || null,
    inversionTime: json.InversionTime * 1000 || null,
  };
}

function participantKey(record, groupBy, index) {
  const { patientId, issuerOfPatientId, patientName, sourceFolder } = record;
  const id = patientId && ['id', patientId, issuerOfPatientId];
  const name = patientName && ['name', patientName];
  const folder = sourceFolder && ['folder', sourceFolder];
  const choices = {
    auto: id || name || folder, patientId: id, patient_id: id, id,
    patientName: name, patient_name: name, name, folder,
  };
  if (!Object.hasOwn(choices, groupBy)) throw new Error('Unknown participant grouping.');
  return JSON.stringify(choices[groupBy] || ['anonymous', record.seriesUid || index]);
}

export const GENERIC_FOLDERS = new Set(`anat dwi func fmap other dicom dicoms dcm nifti nii mri mr ct pet nm t1 t1w t2 t2w flair bold epi
  raw rawdata sourcedata derivatives phenotype deidentified data study studies scan scans series image images export exports
  input inputs output outputs subject subjects participant participants session sessions patient patients deface study-deface study-deidentify
  dataset bids localizer scout mprage space sag cor tra ax axial coronal sagittal sub ses`.split(/\s+/));
const genericFolders = GENERIC_FOLDERS;

const normalizedPath = path => path.normalize('NFC').replaceAll('\\', '/')
  .split('/').filter(part => part && part !== '.').join('/').toLowerCase();

export async function indexStudy(entries, { parseDicomHeader = parseHeader, groupBy = 'auto', signal, onProgress } = {}) {
  signal?.throwIfAborted();
  entries = Array.from(entries);
  const roots = new Set(entries.filter(e => e.path.includes('/')).map(e => e.path.split('/')[0]));
  const lookup = new Map();
  const skipped = [];
  const fatalErrors = [];
  const errors = [];
  for (const entry of entries) {
    const key = normalizedPath(entry.path);
    if (lookup.has(key)) {
      if (!fatalErrors.length) {
        const message = 'Duplicate input path — preserve subfolder structure or rename colliding files.';
        fatalErrors.push(message);
        errors.push(message);
      }
      lookup.set(key, null);
    } else lookup.set(key, entry);
  }
  const warnings = new Set();
  const seeds = new Map();
  function seed(key, raw) {
    const value = String(raw ?? '').trim();
    if (tagByName.get(key)?.category === 'demographics' || (key === 'StudyID' && /^\d{1,3}$/.test(value))
        || (key === 'Path' && /^\d{1,4}$/.test(value))) return;
    if (value) seeds.set(key + '\0' + value, { key, value });
  }
  const genericFilenameToken = /^(?:im|img|image|slice|dcm|ima|mr|ct|pet|nm|scan|series|study|sub|ses|run|echo|acq|part|mag|phase|orig|raw|vol|file|data|brain|head|anat|dwi|func|fmap|localizer|scout|derived|i)\d*$/i;
  const participants = new Map();
  const series = new Map();
  const instances = new Map();

  async function inspect(entry) {
    const { path, name } = entry;
    if (!lookup.get(normalizedPath(path))) return { reason: 'duplicate-path' };
    const parts = path.split('/');
    if (parts.includes('__MACOSX') || name === '.DS_Store') return { reason: 'system-file' };
    if (/\.zip$/i.test(name)) return { reason: 'zip-archive' };
    if (/\.(json|bval|bvec)$/i.test(name)) return { companion: true };
    try {
      const record = /\.nii(\.gz)?$/i.test(name) ? await readNifti(entry, lookup, seed)
        : await readDicom(entry, parseDicomHeader, seed, warnings, signal);
      if (!record) return { reason: 'unsupported' };
      for (const folder of parts.slice(0, -1)) {
        // A BIDS folder carries its label; a short number is a counter, as in this package's own output.
        const label = /^(?:sub|ses)-(.+)$/i.exec(folder)?.[1] ?? folder;
        if (label !== folder && /^\d{1,4}$/.test(label)) continue;
        if (!genericFolders.has(label.toLowerCase())) seed('Path', label);
      }
      const fileStem = name.replace(/(?:\.nii(?:\.gz)?|\.(?:dcm|ima))$/i, '');
      for (const token of fileStem.split(/[^A-Za-z0-9]+/)) {
        if (token.length < 4 || /^\d{1,4}$/.test(token)) continue;
        if (genericFolders.has(token.toLowerCase()) || genericFilenameToken.test(token) || isSequenceToken(token)) continue;
        seed('Path', token);
      }
      const dirs = parts.slice(0, -1);
      const subIndex = dirs.findIndex(part => /^sub-[A-Za-z0-9]+$/i.test(part));
      const bidsSubject = subIndex >= 0
        ? dirs.slice(roots.size === 1 && subIndex > 0 ? 1 : 0, subIndex + 1).join('/')
        : null;
      const useSubFolder = roots.size === 1 && parts.length > 2
        && !genericFolders.has(parts[1].toLowerCase()) && !/^ses-[A-Za-z0-9]+$/i.test(parts[1]);
      record.sourceFolder = bidsSubject ?? (useSubFolder ? parts[1] : parts.length > 1 ? parts[0] : '');
      return record;
    } catch {
      signal?.throwIfAborted();
      return { reason: 'unreadable' };
    }
  }

  function sameIdentityValue(field, left, right) {
    if (field === 'patientName') {
      const norm = v => String(v).replace(/\^+$/g, '').trim().toLowerCase();
      return norm(left) === norm(right);
    }
    if (field === 'patientSex') return String(left).trim().toUpperCase() === String(right).trim().toUpperCase();
    return left === right;
  }

  async function add(record, entry, index) {
    if (record.companion) return;
    if (record.reason) {
      skipped.push({ path: entry.path, reason: record.reason });
      return;
    }
    const key = participantKey(record, groupBy, index);
    const seriesKey = record.kind === 'dicom' && record.seriesUid ? record.seriesUid : index;
    const existing = series.get(seriesKey);
    const participant = participants.get(key) ?? {
      id: 'p' + (participants.size + 1), series: [], errors: [],
      sourceFolder: record.sourceFolder, issuerOfPatientId: record.issuerOfPatientId,
    };
    participants.set(key, participant);
    for (const field of ['patientId', 'patientName', 'patientBirthDate', 'patientSex']) {
      if (record[field] && participant[field] && !sameIdentityValue(field, record[field], participant[field])) {
        const message = 'Contradictory participant identity: ' + field;
        if (!participant.errors.includes(message)) {
          participant.errors.push(message);
          errors.push(message);
        }
      }
      participant[field] ||= record[field];
    }
    if (!existing) {
      const s = { ...record, id: 's' + (series.size + 1), participantId: participant.id, files: [], errors: [...(record.errors ?? [])] };
      series.set(seriesKey, s);
      participant.series.push(s);
      instances.set(seriesKey, new Map());
    }
    const s = series.get(seriesKey);
    for (const message of record.errors ?? []) {
      if (!s.errors.includes(message)) s.errors.push(message);
    }
    function conflict(message) {
      if (!s.errors.includes(message)) {
        s.errors.push(message);
        errors.push(message);
      }
    }
    if (s.participantId !== participant.id || s.studyUid !== record.studyUid) conflict('Conflicting series identity.');
    const seen = instances.get(seriesKey);
    if (record.sopUid && seen.has(record.sopUid)) {
      if (!await sameInstance(seen.get(record.sopUid), entry, signal)) {
        s.conflictingDuplicate = true;
        conflict('Conflicting duplicate SOP instance.');
      } else skipped.push({ path: entry.path, reason: 'duplicate-sop' });
      return;
    }
    if (record.sopUid) seen.set(record.sopUid, entry);
    if (existing && !s.isMosaic) s.sliceCount += record.sliceCount;
    s.incompleteHeader ||= record.incompleteHeader;
    if (/^YES$/i.test(String(record.burnedInAnnotation ?? '').trim())) s.burnedInAnnotation = 'YES';
    if (record.isSecondaryCapture || isUnsupportedSop(record.sopClassUid)) {
      s.isSecondaryCapture = true;
    }
    if (record.conflictingSopClass) {
      s.conflictingSopClass = true;
    }
    if (record.sopClassUid) {
      if (!s.sopClassUid) s.sopClassUid = record.sopClassUid;
      else if (s.sopClassUid !== record.sopClassUid) s.conflictingSopClass = true;
      if (isUnsupportedSop(record.sopClassUid)) s.sopClassUid = record.sopClassUid;
    }
    if (record.modality) {
      if (!s.modality) s.modality = record.modality;
      else if (s.modality.trim().toUpperCase() !== record.modality.trim().toUpperCase()) s.conflictingSopClass = true;
    }
    for (const [k, v] of Object.entries(record.dicomDates ?? {})) s.dicomDates[k] ||= v;
    if (existing && classifyStudySeries({ ...record, sliceCount: Math.max(4, s.sliceCount) }).isDerivedOrScout) {
      s.imageType = 'DERIVED';
    }
    if (record.complexImageComponent && record.complexImageComponent !== 'MAGNITUDE') {
      s.complexImageComponent = record.complexImageComponent;
    }
    s.files.push(entry);
    if (s.isMosaic) s.volumes = s.files.length;
  }

  for (let start = 0; start < entries.length; start += 32) {
    const batch = entries.slice(start, start + 32);
    for (let offset = 0; offset < batch.length; offset += 4) {
      signal?.throwIfAborted();
      const group = batch.slice(offset, offset + 4);
      const results = await Promise.all(group.map(inspect));
      for (const [i, result] of results.entries()) {
        signal?.throwIfAborted();
        await add(result, group[i], start + offset + i);
      }
    }
    onProgress?.({ done: start + batch.length, total: entries.length });
    await new Promise(resolve => setTimeout(resolve, 0));
  }
  signal?.throwIfAborted();
  for (const participant of participants.values()) {
    for (const s of participant.series) {
      s.errors.push(...participant.errors);
      for (const field of ['patientId', 'patientName', 'patientBirthDate', 'patientSex']) s[field] ||= participant[field];
      Object.assign(s, classifyStudySeries(s));
      if (s.errors.length) s.defaultInclude = false;
    }
  }
  return {
    participants: [...participants.values()], series: [...series.values()], skipped,
    warnings: [...warnings], fatalErrors, errors, ledgerSeeds: [...seeds.values()], totalFiles: entries.length,
  };
}
