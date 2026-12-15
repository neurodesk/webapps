import { gzip } from 'fflate';
import { parseNiftiHeader, clearNiftiText } from '@neurodesk/webapp-components/file-io/nifti';
import { parseBval } from '@neurodesk/webapp-components/file-io/gradients';
import { createSha256 } from '@neurodesk/webapp-components/file-io/hash';
import { DICOM_TAGS, normalizeDicomDate } from './dicom-tags.js';
import { isPhysicsValue, isSequenceToken } from './metadata.js';
import { createLedger, ResidualIdentifierError, scanResidual } from './ledger.js';

const categories = {};
const categoryOf = new Map();
for (const { keyword, category } of DICOM_TAGS.values()) {
  (categories[category] ??= []).push(keyword);
  categoryOf.set(keyword, category);
}
export const SCRUB_CATEGORIES = Object.freeze(categories);
export const DIRECT_IDENTIFIERS = new Set([...categories.direct,
  'PatientNames', 'PatientTelephoneNumber', 'PatientDOB', 'BirthDate', 'DOB', 'OtherPatientID',
  'PatientBirthDateInAlternativeCalendar', 'PatientDeathDateInAlternativeCalendar', 'ReferringPhysician',
  'PerformingPhysician', 'OperatorName', 'PhysicianName', 'PatientInsurancePlanCodeSequence',
]);
export const DCM2NIIX_ANONYMIZE_DROPPED_FLOOR = new Set([
  ...DIRECT_IDENTIFIERS, ...categories.patientId, ...categories.dates, ...categories.times,
  ...categories.uids, ...categories.demographics, ...categories.accession, ...categories.institution,
  'StudyDateTime', 'SeriesDateTime', 'PatientPosition', 'PatientGender', 'PatientBirthDate',
  'StudyComments', 'ImageComments', 'ContentDateTime', 'PatientSexNeutered',
]);

const strict = Object.freeze({
  patientId: 'remove', accession: 'remove', dates: 'remove', times: 'remove', uids: 'remove',
  institution: true, demographics: true, freeText: 'remove', niftiHeader: true,
});
export const PRESETS = Object.freeze({
  strict,
  clinical_research: Object.freeze({
    ...strict, patientId: 'replace_research_id', dates: 'keep', times: 'date_only', uids: 'replace_consistent',
  }),
  selective: strict,
});

const choices = {
  patientId: ['remove', 'replace_research_id'],
  accession: ['remove', 'replace_consistent'],
  dates: ['remove', 'keep', 'year_only'],
  times: ['remove', 'date_only'],
  uids: ['remove', 'replace_consistent'],
  institution: [true, false],
  demographics: [true, false],
  freeText: ['remove', 'clean'],
  niftiHeader: [true, false],
};
const canonical = key => key.replace(/[^a-z0-9]/gi, '').toLowerCase();
const protectedKeys = new Set([...DCM2NIIX_ANONYMIZE_DROPPED_FLOOR, ...categoryOf.keys()].map(canonical));
const safeKey = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
const dangerous = /mrn|ur|medical|record|chart|account|social|insurance|license|passport|contact|guardian|family|employer|street|city|postal|zip_?code|subject|participant|person|radiologist|technologist|nurse|staff|private|file|path|folder|dir|referrer|referring|surgeon|clinician|doctor|ward|clinic|hospital|history|diagnosis|note|phone|tel|email|dob|ssn|medicare|patient|birth|physician|operator|address|telephone|name|identifier|accession|uid|date|time|comment|description|serial|station|institution|(?:^|_)id$|^constructor$|^prototype$/i;

export function defaultPolicy(input = 'strict') {
  const config = typeof input === 'string' ? { preset: input } : input;
  const preset = config.preset ?? 'strict';
  if (!Object.hasOwn(PRESETS, preset)) throw new Error('Unknown scrub preset.');
  const actions = { ...PRESETS[preset], ...config.actions };
  for (const [name, action] of Object.entries(actions)) {
    if (!Object.hasOwn(choices, name) || !choices[name].includes(action)) throw new Error('Invalid scrub action.');
  }
  const scrubExtra = [...(config.scrubExtra ?? [])];
  const keepExtra = [...(config.keepExtra ?? [])];
  for (const key of keepExtra) {
    if (!safeKey.test(key) || protectedKeys.has(canonical(key)) || dangerous.test(key)) {
      throw new Error('Cannot keep a protected field or raw identifier.');
    }
  }
  return { preset, actions, scrubExtra, keepExtra };
}

export function createUidMapper(salt = globalThis.crypto.getRandomValues(new Uint8Array(32))) {
  const encoder = new TextEncoder();
  const secret = typeof salt === 'string' ? encoder.encode(salt) : new Uint8Array(salt);
  if (!secret.length) throw new Error('Empty UID salt.');
  function digest(domain, value) {
    const hash = createSha256();
    hash.update(secret);
    hash.update(encoder.encode('\0' + domain + '\0' + value));
    return hash.hex();
  }
  return {
    mapUid: uid => '2.25.' + BigInt('0x' + digest('uid', uid).slice(0, 32)),
    mapStudyId: id => 'STUDY-' + digest('study', id).slice(0, 8),
    mapAccession: id => 'ACC-' + digest('accession', id).slice(0, 12),
  };
}

const finite = value => typeof value === 'number' && Number.isFinite(value);
const token = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9 ._+()/:-]{0,63}$/.test(value);
const csToken = value => typeof value === 'string' && /^[A-Za-z0-9_+-]{1,32}$/.test(value);
const csList = value => typeof value === 'string' && /^[A-Za-z0-9_+-]{1,16}(?:\\[A-Za-z0-9_+-]{1,16}){0,7}$/.test(value);
const enumOf = (...values) => value => values.includes(value);
const vector = size => value => Array.isArray(value) && (size ? value.length === size : value.length <= 65536)
  && value.length > 0 && value.every(finite);
const numericFields = [
  'MagneticFieldStrength', 'ImagingFrequency', 'EchoTime', 'EchoTime1', 'EchoTime2', 'EchoNumber',
  'RepetitionTime', 'InversionTime', 'FlipAngle', 'SliceThickness', 'SpacingBetweenSlices', 'SeriesNumber',
  'NumberOfAverages', 'MultibandAccelerationFactor', 'EffectiveEchoSpacing', 'TotalReadoutTime',
  'ParallelReductionFactorInPlane', 'PartialFourier', 'BandwidthPerPixelPhaseEncode', 'PixelBandwidth',
  'AcquisitionMatrixPE', 'ReconMatrixPE', 'BaseResolution', 'PercentPhaseFOV', 'PhaseResolution',
  'DwellTime', 'DelayTime', 'AcquisitionDuration', 'WaterFatShift', 'SAR', 'EchoTrainLength',
];
export const TECHNICAL_FIELDS = Object.freeze({
  ...Object.fromEntries(numericFields.map(key => [key, finite])),
  Modality: enumOf('MR', 'CT', 'PT', 'NM'),
  MRAcquisitionType: enumOf('2D', '3D'),
  PhaseEncodingDirection: enumOf('i', 'i-', 'j', 'j-', 'k', 'k-'),
  SliceEncodingDirection: enumOf('i', 'i-', 'j', 'j-', 'k', 'k-'),
  InPlanePhaseEncodingDirectionDICOM: enumOf('ROW', 'COL'),
  Manufacturer: token, ManufacturersModelName: token, ManufacturerModelName: token,
  ScanningSequence: csList, SequenceVariant: csList, ScanOptions: csList,
  ConversionSoftware: token, ConversionSoftwareVersion: token,
  ImageType: value => Array.isArray(value) && value.length <= 32 && value.every(csToken),
  ImageOrientationPatientDICOM: vector(6), PixelSpacing: vector(2), SliceTiming: vector(), VolumeTiming: vector(),
  NonlinearGradientCorrection: value => typeof value === 'boolean',
});

const dates = ['StudyDate', 'SeriesDate', 'AcquisitionDate'];
const uidFields = {
  StudyInstanceUID: 'studyUid', SeriesInstanceUID: 'seriesUid', FrameOfReferenceUID: 'frameOfReferenceUid',
  SOPInstanceUID: 'sopUid', StudyID: 'studyId',
};

export function harvestSidecar(json = {}, ledger, { allowPatientIdAsCode = false, identifiers = null } = {}) {
  function collect(object, nested = false) {
    if (!object || typeof object !== 'object') return;
    for (const [key, value] of Object.entries(object)) {
      if (!nested && key === 'BidsGuess') continue;
      if (!nested && Object.hasOwn(TECHNICAL_FIELDS, key) && TECHNICAL_FIELDS[key](value)) continue;
      if (!nested && key === 'ImageType' && Array.isArray(value)) {
        for (const entry of value) {
          if (!TECHNICAL_FIELDS.ImageType([entry])) ledger?.add('ImageType', entry);
        }
        continue;
      }
      if (value && typeof value === 'object') collect(value, true);
      else if (value != null) {
        const text = String(value).trim();
        if (!text) continue;
        if (key === 'StudyID' && /^\d{1,3}$/.test(text)) continue;
        if (!nested && key === 'PatientID' && allowPatientIdAsCode) continue;
        const effectiveKey = nested && key === 'PatientID' ? 'OtherPatientIDs' : key;
        const category = categoryOf.get(effectiveKey);
        const longNumeric = typeof value === 'number' && Number.isFinite(value) && String(Math.trunc(Math.abs(value))).length >= 5;
        if (DIRECT_IDENTIFIERS.has(effectiveKey) || ['patientId', 'accession', 'uids'].includes(category)
            || (!category && dangerous.test(effectiveKey) && (typeof value === 'string' || longNumeric))) {
          identifiers?.add(effectiveKey, value);
          ledger?.add(effectiveKey, value);
        } else if (['dates', 'times', 'institution', 'freeText'].includes(category)) {
          ledger?.add(effectiveKey, value);
        }
      }
    }
  }
  collect(json, false);
}

export function scrubSidecar(json = {}, policy = defaultPolicy(), context = {}) {
  const { actions, scrubExtra, keepExtra } = defaultPolicy(policy);
  const sidecar = {};
  const keptExemptFields = [];
  const keptDates = {};
  const categoryCounts = {};
  const item = context.item?.series ?? context.item ?? {};
  const mapper = context.uidMapper ?? createUidMapper();
  const allowPatientIdAsCode = context.allowPatientIdAsCode === true;
  const identifiers = createLedger([], { allowPatientIdAsCode });
  const ledger = context.ledger ?? createLedger([], { allowPatientIdAsCode });
  harvestSidecar(json, ledger, { allowPatientIdAsCode, identifiers });
  if (item.patientId) identifiers.add('PatientID', item.patientId);
  if (item.patientName) identifiers.add('PatientName', item.patientName);
  if (item.patientBirthDate) identifiers.add('PatientBirthDate', item.patientBirthDate);
  const exempt = (key, value) => {
    sidecar[key] = value;
    keptExemptFields.push(key);
  };
  for (const [key, value] of Object.entries(json)) {
    if (Object.hasOwn(TECHNICAL_FIELDS, key) && TECHNICAL_FIELDS[key](value)) {
      if (!isPhysicsValue(key, value) && identifiers.contains(value)) throw new ResidualIdentifierError();
      if (key === 'ImageType' && value.some(v => ledger.contains(v))) continue;
      sidecar[key] = Array.isArray(value) ? [...value] : value;
    } else if (keepExtra.includes(key) && !Object.hasOwn(TECHNICAL_FIELDS, key)
      && !identifiers.contains(value) && !ledger.contains(value, { keepExtraKey: key })
      && (finite(value) || typeof value === 'boolean' || (typeof value === 'string' && /^[A-Za-z0-9._-]{1,40}$/.test(value)))) {
      exempt(key, value);
    } else if (!actions.institution && categories.institution.includes(key) && token(value) && !identifiers.contains(value)) {
      exempt(key, value);
    } else if (!actions.demographics && categories.demographics.includes(key) && (finite(value) || token(value))) {
      exempt(key, value);
    }
  }
  if (actions.patientId === 'replace_research_id') {
    const id = context.researchId;
    if (typeof id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(id)
        || identifiers.contains(id) || [json.PatientID, item.patientId].some(raw =>
          raw && !(allowPatientIdAsCode && id === raw) && id.toLowerCase().includes(String(raw).toLowerCase()))) {
      throw new Error('Missing, unsafe or original research ID.');
    }
    sidecar.PatientID = id;
  }
  const accession = json.AccessionNumber || item.accessionNumber;
  if (actions.accession === 'replace_consistent' && accession) sidecar.AccessionNumber = mapper.mapAccession(accession);
  if (actions.dates !== 'remove') {
    for (const key of dates) {
      const iso = normalizeDicomDate(json[key]) ?? normalizeDicomDate(context.dicomDates?.[key] ?? item.dicomDates?.[key]);
      if (!iso) continue;
      const value = actions.dates === 'keep' ? iso : iso.slice(0, 4);
      sidecar[key] = value;
      keptDates[key] = value;
    }
    if (actions.times === 'date_only' && typeof json.AcquisitionDateTime === 'string') {
      const date = /^(\d{4}-\d{2}-\d{2}|\d{8})(?:T?\d{2}:?\d{2}:?\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?)?$/.exec(json.AcquisitionDateTime);
      const iso = normalizeDicomDate(date?.[1]);
      if (iso) sidecar.AcquisitionDateTime = actions.dates === 'keep' ? iso : iso.slice(0, 4);
    }
  }
  if (actions.uids === 'replace_consistent') {
    for (const [key, field] of Object.entries(uidFields)) {
      const raw = json[key] || item[field] || item[key];
      if (raw) sidecar[key] = key === 'StudyID' ? mapper.mapStudyId(raw) : mapper.mapUid(raw);
    }
  }
  const keptFreeTextTokens = [];
  if (actions.freeText === 'clean') {
    for (const key of ['SeriesDescription', 'ProtocolName']) {
      if (scrubExtra.includes(key) || typeof json[key] !== 'string') continue;
      const tokens = json[key].split(/[^A-Za-z0-9.]+/).filter(isSequenceToken)
        .filter(token => !scanResidual(token, ledger).length && !identifiers.contains(token)).slice(0, 32);
      if (!tokens.length || scanResidual(tokens.join(' '), ledger).length) continue;
      exempt(key, tokens.join(' '));
      keptFreeTextTokens.push(...tokens);
    }
  }
  for (const key of scrubExtra) {
    delete sidecar[key];
    delete keptDates[key];
  }
  const removedFields = Object.keys(json).filter(k => !Object.hasOwn(sidecar, k) || json[k] !== sidecar[k] && !Array.isArray(json[k]));
  for (const key of removedFields) {
    const category = categoryOf.get(key) ?? 'unknown';
    categoryCounts[category] = (categoryCounts[category] ?? 0) + 1;
  }
  return { sidecar, removedFields, keptFreeTextTokens: [...new Set(keptFreeTextTokens)], keptExemptFields: keptExemptFields.filter(k => Object.hasOwn(sidecar, k)), categoryCounts, keptDates };
}

export function scrubNifti(input, policy = defaultPolicy()) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  if (bytes.length < 352 || bytes[344] !== 110 || bytes[345] !== 43 || bytes[346] !== 49 || bytes[347] !== 0) {
    throw new Error('Expected a single-file NIfTI-1 image. NIfTI-2 and paired files are unsupported.');
  }
  const { dims, voxOffset, bitpix, datatype } = parseNiftiHeader(new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength));
  const bits = { 2: 8, 4: 16, 8: 32, 16: 32, 32: 64, 64: 64, 128: 24, 256: 8,
    512: 16, 768: 32, 1024: 64, 1280: 64, 1536: 128, 1792: 128, 2048: 256, 2304: 32 };
  const shape = dims.slice(1, dims[0] + 1);
  const end = voxOffset + shape.reduce((a, b) => a * b, 1) * bitpix / 8;
  if (dims[0] < 1 || dims[0] > 7 || shape.some(n => n <= 0) || bits[datatype] !== bitpix
      || !Number.isInteger(voxOffset) || voxOffset < 352 || !Number.isSafeInteger(end) || end > bytes.length) {
    throw new Error('Invalid NIfTI dimensions, offset or truncated voxel data.');
  }
  const truncated = bytes.subarray(0, end);
  if (defaultPolicy(policy).actions.niftiHeader) return clearNiftiText(truncated);
  // Never preserve binary extensions or unmarked padding, even when text is retained.
  return Uint8Array.from(truncated).fill(0, 348, voxOffset);
}

export function sanitizeGradients(bvalText, bvecText, expectedVolumes) {
  const bvals = parseBval(bvalText, expectedVolumes);
  const rows = bvecText.trim().split(/\r?\n/).map(row => row.trim() ? row.trim().split(/\s+/).map(Number) : []);
  if (rows.length !== 3 || rows.some(row => row.length !== bvals.length || !row.every(finite))) {
    throw new Error('Expected a finite 3 by volume-count bvec table.');
  }
  return { bval: bvals.join(' ') + '\n', bvec: rows.map(row => row.join(' ')).join('\n') + '\n' };
}

export async function compressNiftiGzip(bytes) {
  const result = await new Promise((resolve, reject) => {
    gzip(bytes, { level: 6, mtime: 0 }, (error, data) => error ? reject(error) : resolve(data));
  });
  if (result[3] || result.subarray(4, 8).some(Boolean)) throw new Error('Unexpected gzip flags or timestamp.');
  return result;
}
