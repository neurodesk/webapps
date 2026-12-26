import { gzip } from 'fflate';
import { parseNiftiHeader, clearNiftiText } from '@neurodesk/webapp-components/file-io/nifti';
import { parseBval } from '@neurodesk/webapp-components/file-io/gradients';
import { createSha256 } from '@neurodesk/webapp-components/file-io/hash';
import { DICOM_TAGS, decodeDicomText, normalizeDicomDate, resolveDicomTag } from './dicom-tags.js';
import { TECHNICAL_FIELDS, finite, isPhysicsValue, isSequenceToken, token } from './metadata.js';
import { createLedger, matchesPaddedId, ResidualIdentifierError, scanResidual } from './ledger.js';

export { TECHNICAL_FIELDS };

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
const dangerousCanonical = /mrn|empi|mpi|urn|uhid|phn|nhs|ssn|medrec|medicare|medicaid|healthcard|nationalid|patient|person|subject|participant|member|donor|birth|dob|yob|age|sex|gender|ethnic|race|address|street|city|postal|zip|phone|tel|fax|mobile|email|physician|doctor|clinician|surgeon|radiologist|technologist|nurse|staff|operator|referrer|referring|performing|attending|ward|clinic|hospital|facility|institution|station|serial|medical|record|chart|account|social|insurance|license|passport|tax|citizen|driver|student|employee|contact|guardian|family|mother|father|spouse|employer|history|diagnosis|indication|note|memo|comment|description|narrative|private|file|path|folder|dir|name|initial|alias|pseudo|identifier|accession|uid|uuid|guid|date|time|stamp|001000[0-9a-f]{2}|(?:vendor|client|local|external|internal|alt|other|site|study|case|visit|exam|order|lab|hosp)id$|^(?:ur|pid|hin|sin|nin|phi|pii|id)(?:$|num|number|no|code|val|value|str|string|tag|key)|(?:ur|pid|hin|sin|nin|phi|pii|id)(?:num|number|no|code|val|value|str|string|tag|key)$|^constructor$|^prototype$/i;
const dangerousRaw = /(?:^|_)(?:id|pid|ur|hin|sin|nin|phi|pii)(?:$|_|num|number|no|code|val|value|str|string|tag|key)|(?:^|_)i_d(?:$|_)/i;
const dangerousCamel = /(?<=[a-z])(?:ID|Id|UR|Ur|PID|Pid|HIN|Hin|SIN|Sin|NIN|Nin|PHI|Phi|PII|Pii)(?:$|_|[A-Z0-9]|num|number|no|code|val|value|str|string|tag|key)/;
export const isDangerousKey = key => dangerousCanonical.test(canonical(key)) || dangerousRaw.test(key) || dangerousCamel.test(key);

// Closed vocabulary of non-identifying MRI/BIDS technical fields permitted in selective keepExtra.
export const ALLOWED_EXTRA_FIELDS = Object.freeze(new Set([
  'CoilString', 'CoilCombinationMethod', 'ReceiveCoilActiveElements', 'MatrixCoilMode',
  'PulseSequenceType', 'TxRefAmp', 'PercentSampling', 'PhaseEncodingSteps', 'PhaseEncodingLines',
  'PhaseEncodingAxis', 'RefLinesPE', 'ParallelAcquisitionTechnique',
  'AcquisitionNumber', 'ConsistencyInfo', 'SpoilingState', 'SpoilingRFPhaseIncrement',
  'SpoilingGradientMoment', 'SpoilingGradientDuration', 'MTState', 'MTOffsetFrequency',
  'MTPulseBandwidth', 'PhaseOversampling', 'SliceOversampling',
  'PixelRepresentation', 'HighBit', 'NumberOfPhaseEncodingSteps', 'EchoNumbers',
  'InversionRecovery', 'Interpolation2D', 'GridSpacing',
]));
// Technical hardware/DICOM fields produced by dcm2niix that are dropped in output and do not hold identifiers.
export const NON_IDENTIFIER_TECHNICAL_FIELDS = Object.freeze(new Set([
  ...ALLOWED_EXTRA_FIELDS, 'ShimSetting', 'TablePosition', 'PartialFourierDirection',
  'ImageOrientationText', 'PercentPhaseFieldOfView', 'PhotometricInterpretation',
  'BitsAllocated', 'BitsStored', 'RawImage',
  'ConvolutionKernel', 'FilterType', 'RotationDirection', 'ExposureModulationType',
  'RescaleType', 'Units', 'DecayCorrection', 'WindowCenter', 'WindowWidth', 'BodyPartExamined',
  'RadionuclideTotalDose', 'RadionuclideHalfLife', 'RadionuclidePositronFraction',
  'InjectedRadioactivity', 'InjectedRadioactivityUnits', 'FrameDuration', 'FrameTimesStart',
  'ImageDecayCorrected', 'ImageDecayCorrectionTime', 'TracerName', 'TracerRadionuclide',
  'SpecificRadioactivity', 'ModeOfAdministration', 'ReconFilterType', 'ReconFilterSize',
  'ReconMethodName', 'ReconMethodParameterLabels', 'ReconMethodParameterUnits',
  'ReconMethodParameterValues', 'ReconMethodImplementationVersion',
]));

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
    if (!safeKey.test(key) || protectedKeys.has(canonical(key)) || isDangerousKey(key)) {
      throw new Error('Cannot keep a protected field or raw identifier.');
    }
    if (!ALLOWED_EXTRA_FIELDS.has(key)) {
      throw new Error('Cannot keep an unapproved field in Always keep.');
    }
  }
  return { preset, actions, scrubExtra, keepExtra };
}

export function createUidMapper(salt = globalThis.crypto.getRandomValues(new Uint8Array(32))) {
  const encoder = new TextEncoder();
  const secret = typeof salt === 'string' ? encoder.encode(salt) : new Uint8Array(salt);
  if (!secret.length) throw new Error('Empty UID salt.');
  function digest(domain, value) {
    if (typeof value !== 'string' && typeof value !== 'number') {
      throw new Error('Unsupported structured identifier value.');
    }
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

const DEMOGRAPHIC_FIELDS = Object.freeze({
  PatientSex: value => typeof value === 'string' && /^(?:M|F|O)$/i.test(value.trim()),
  PatientAge: value => typeof value === 'string' && /^\d{3}[DWMY]$/i.test(value.trim()),
  PatientWeight: value => finite(value) && value > 0 && value <= 500,
  PatientSize: value => finite(value) && value > 0 && value <= 3,
  PatientPosition: value => typeof value === 'string' && /^(?:HFS|HFP|HFDR|HFDL|FFS|FFP|FFDR|FFDL|AFDR|AFDL|PFDR|PFDL)$/i.test(value.trim()),
  PatientSexNeutered: value => typeof value === 'string' && /^(?:ALTERED|UNALTERED)$/i.test(value.trim()),
});

const dates = ['StudyDate', 'SeriesDate', 'AcquisitionDate'];
const uidFields = {
  StudyInstanceUID: 'studyUid', SeriesInstanceUID: 'seriesUid', FrameOfReferenceUID: 'frameOfReferenceUid',
  SOPInstanceUID: 'sopUid', StudyID: 'studyId',
};

const isValidBidsGuess = value => Array.isArray(value) && value.length <= 8
  && value.every(entry => typeof entry === 'string' && /^[_A-Za-z0-9-]{1,64}$/.test(entry));

const INSTITUTION_MANUFACTURER_KEYS = new Set([
  'InstitutionName', 'InstitutionAddress', 'StationName', 'InstitutionalDepartmentName',
]);

export function harvestSidecar(json = {}, ledger, { allowPatientIdAsCode = false, identifiers = null, manufacturer = '' } = {}) {
  const validatedManufacturer = manufacturer || (
    json && typeof json === 'object' && !Array.isArray(json)
      && typeof json.Manufacturer === 'string' && TECHNICAL_FIELDS.Manufacturer(json.Manufacturer)
      ? json.Manufacturer.trim().toLowerCase()
      : ''
  );
  function collect(object, nested = false, parentKey = null) {
    if (!object || typeof object !== 'object') return;
    const entries = Array.isArray(object)
      ? object.map(value => [parentKey ?? 'Identifier', value])
      : Object.entries(object);
    for (const [key, value] of entries) {
      if (!nested && key === 'BidsGuess' && isValidBidsGuess(value)) continue;
      if (!nested && Object.hasOwn(TECHNICAL_FIELDS, key) && TECHNICAL_FIELDS[key](value)) continue;
      if (!nested && key === 'ImageType' && Array.isArray(value)) {
        for (const entry of value) {
          if (entry && typeof entry === 'object') collect(entry, true, null);
          else if (!TECHNICAL_FIELDS.ImageType([entry])) ledger?.add('ImageType', entry);
        }
        continue;
      }
      if (!nested && Object.hasOwn(TECHNICAL_FIELDS, key)) {
        if (Array.isArray(value)) {
          for (const entry of value) {
            if (entry && typeof entry === 'object') collect(entry, true, null);
          }
        } else if (value && typeof value === 'object') {
          collect(value, true, null);
        }
        continue;
      }
      const spec = resolveDicomTag(key);
      const resolvedKey = spec?.keyword ?? key;
      if (value && typeof value === 'object') {
        const nextParent = spec && spec.category !== 'technical' ? resolvedKey
          : isDangerousKey(resolvedKey) ? resolvedKey
            : parentKey;
        collect(value, true, nextParent);
      } else if (value != null) {
        if (parentKey && key === 'vr' && typeof value === 'string' && /^[A-Z]{2}$/.test(value)) continue;
        const text = String(value).trim();
        if (!text) continue;
        const baseKey = spec ? resolvedKey : (parentKey ?? resolvedKey);
        if (baseKey === 'StudyID' && /^\d{1,3}$/.test(text)) continue;
        const effectiveKey = nested && baseKey === 'PatientID' ? 'OtherPatientIDs' : baseKey;
        const lowerText = text.toLowerCase();
        if (INSTITUTION_MANUFACTURER_KEYS.has(effectiveKey)
            && (lowerText === 'none' || (validatedManufacturer && lowerText === validatedManufacturer))) continue;
        const category = categoryOf.get(effectiveKey);
        const finiteNum = typeof value === 'number' && Number.isFinite(value);
        const fourDigitNum = finiteNum && String(Math.trunc(Math.abs(value))).length >= 4;
        const addDecodedIso2022 = target => {
          if (typeof value !== 'string' || !value.includes('\u001b')) return;
          const bytes = Uint8Array.from(value, c => c.charCodeAt(0));
          for (const charset of ['\\ISO 2022 IR 87', '\\ISO 2022 IR 149', '\\ISO 2022 IR 58']) {
            const { text: decoded, unsupportedCharset } = decodeDicomText({ bytes }, charset);
            if (!unsupportedCharset && decoded && decoded !== value) target?.add(effectiveKey, decoded);
          }
        };
        if (DIRECT_IDENTIFIERS.has(effectiveKey) || ['patientId', 'accession', 'uids'].includes(category)
            || (!category && isDangerousKey(effectiveKey) && (typeof value === 'string' || finiteNum))
            || (!category && !NON_IDENTIFIER_TECHNICAL_FIELDS.has(effectiveKey) && fourDigitNum)) {
          identifiers?.add(effectiveKey, value);
          ledger?.add(effectiveKey, value);
          addDecodedIso2022(identifiers);
          addDecodedIso2022(ledger);
        } else if (['dates', 'times', 'institution', 'freeText'].includes(category)) {
          ledger?.add(effectiveKey, value);
          addDecodedIso2022(ledger);
        } else if (!category && !NON_IDENTIFIER_TECHNICAL_FIELDS.has(effectiveKey)
            && typeof value === 'string' && text.length >= 4 && !isSequenceToken(text)) {
          ledger?.add(effectiveKey, value);
          addDecodedIso2022(ledger);
        }
      }
    }
  }
  collect(json, false, null);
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
  const approvedPrimary = allowPatientIdAsCode && item.patientId ? [item.patientId] : null;
  const identifiers = createLedger([], approvedPrimary ? { allowedPatientCodes: approvedPrimary } : {});
  const ledger = context.ledger ?? createLedger([], approvedPrimary ? { allowedPatientCodes: approvedPrimary } : {});
  harvestSidecar(json, ledger, { allowPatientIdAsCode, identifiers });
  if (item.patientId) identifiers.add('PatientID', item.patientId);
  if (item.patientName) identifiers.add('PatientName', item.patientName);
  if (item.patientBirthDate) identifiers.add('PatientBirthDate', item.patientBirthDate);
  const exempt = (key, value) => {
    sidecar[key] = value;
    keptExemptFields.push(key);
  };
  for (const [key, value] of Object.entries(json)) {
    if (Object.hasOwn(TECHNICAL_FIELDS, key)) {
      if (TECHNICAL_FIELDS[key](value)) {
        if (isPhysicsValue(key, value)) {
          const nums = Array.isArray(value) ? value : [value];
          for (const num of nums) {
            const isSmallFraction = typeof num === 'number' && !Number.isInteger(num) && Math.abs(num) < 10;
            if (identifiers.contains(num, { physicsValue: true, isSmallFraction, denyCodeWaiver: true })) {
              throw new ResidualIdentifierError([key]);
            }
          }
        } else {
          const allowOpts = key === 'ConversionSoftwareVersion'
            ? { technicalVersion: true, denyCodeWaiver: true }
            : { denyCodeWaiver: true };
          if (identifiers.contains(value, allowOpts)) throw new ResidualIdentifierError([key]);
        }
        if (key === 'ImageType' && value.some(v => ledger.contains(v, { denyCodeWaiver: true }))) continue;
        sidecar[key] = Array.isArray(value) ? [...value] : value;
      } else if (!isPhysicsValue(key, value) && typeof value === 'string'
          && (identifiers.contains(value, { denyCodeWaiver: true }) || ledger.contains(value, { denyCodeWaiver: true }))) {
        throw new ResidualIdentifierError([key]);
      }
    } else if (keepExtra.includes(key)
      && !identifiers.contains(value, { denyCodeWaiver: true })
      && !ledger.contains(value, { keepExtraKey: key, denyCodeWaiver: true })
      && (finite(value) || typeof value === 'boolean' || (typeof value === 'string' && /^[A-Za-z0-9._-]{1,40}$/.test(value)))) {
      exempt(key, value);
    } else if (!actions.institution && categories.institution.includes(key) && token(value)
      && !identifiers.contains(value, { denyCodeWaiver: true })) {
      exempt(key, value);
    } else if (!actions.demographics && Object.hasOwn(DEMOGRAPHIC_FIELDS, key) && DEMOGRAPHIC_FIELDS[key](value)
      && !identifiers.contains(value, { denyCodeWaiver: true })) {
      exempt(key, value);
    }
  }
  if (actions.patientId === 'replace_research_id') {
    const id = context.researchId;
    const approvedId = allowPatientIdAsCode && item.patientId ? String(item.patientId).trim() : null;
    if (typeof id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(id)
        || identifiers.contains(id) || [json.PatientID, item.patientId].some(raw => {
          if (raw == null || raw === '') return false;
          const text = String(raw).trim();
          if (!text || (approvedId && text === approvedId && id === approvedId)) return false;
          if (matchesPaddedId(id, text)) return true;
          return text.length >= 4
            ? id.toLowerCase().includes(text.toLowerCase())
            : id.toLowerCase() === text.toLowerCase();
        })) {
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
