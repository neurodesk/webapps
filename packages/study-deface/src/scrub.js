import { gzip } from 'fflate';
import { parseNiftiHeader, clearNiftiText } from '@neurodesk/webapp-components/file-io/nifti';
import { parseBval } from '@neurodesk/webapp-components/file-io/gradients';
import { createSha256 } from '@neurodesk/webapp-components/file-io/hash';
import { DICOM_TAGS, normalizeDicomDate, resolveDicomTag } from './dicom-tags.js';
import { isPhysicsValue, isSequenceToken, isValidOrientation, isValidPixelSpacing, isValidSliceTiming, isValidVolumeTiming } from './metadata.js';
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

const finite = value => typeof value === 'number' && Number.isFinite(value);
const token = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9 ._+()/:-]{0,63}$/.test(value);
const manufacturer = value => typeof value === 'string' && /^(?:Siemens(?:\s+Healthineers)?|GE\s+(?:MEDICAL\s+SYSTEMS|Healthcare)|Philips(?:\s+(?:Medical\s+Systems|Healthcare))?|Toshiba(?:\s+MEC)?|Canon(?:\s+Medical\s+Systems)?|Bruker(?:\s+BioSpin)?|Hitachi(?:\s+Medical\s+Corporation)?|Fujifilm(?:\s+Healthcare)?|United\s+Imaging(?:\s+Healthcare)?|Esaote|Varian|Agilent|Neusoft|Aspect(?:\s+Imaging)?|Hyperfine|FONAR|Time\s+Medical|Neurodesk)$/i.test(value.trim());
const KNOWN_MODELS = new Set([
  'PRISMA', 'PRISMA_FIT', 'PRISMA FIT', 'MAGNETOM PRISMA', 'MAGNETOM PRISMA_FIT', 'MAGNETOM PRISMA FIT',
  'SKYRA', 'SKYRA_FIT', 'MAGNETOM SKYRA', 'TRIO', 'TRIOTIM', 'MAGNETOM TRIO', 'MAGNETOM TRIOTIM',
  'AVANTO', 'AVANTO_FIT', 'MAGNETOM AVANTO', 'MAGNETOM AVANTO_FIT', 'AERA', 'MAGNETOM AERA',
  'VIDA', 'VIDA_FIT', 'MAGNETOM VIDA', 'SOLA', 'SOLA_FIT', 'MAGNETOM SOLA',
  'VERIO', 'MAGNETOM VERIO', 'ESPREE', 'MAGNETOM ESPREE', 'SYMPHONY', 'MAGNETOM SYMPHONY',
  'SONATA', 'MAGNETOM SONATA', 'ALLEGRA', 'MAGNETOM ALLEGRA', 'TERRA', 'TERRA.X', 'MAGNETOM TERRA', 'MAGNETOM TERRA.X',
  'CIMA.X', 'MAGNETOM CIMA.X', 'ALTEA', 'MAGNETOM ALTEA', 'LUMINA', 'MAGNETOM LUMINA',
  'FREE.MAX', 'MAGNETOM FREE.MAX', 'FREE.STAR', 'MAGNETOM FREE.STAR', 'AMIRA', 'MAGNETOM AMIRA',
  'SEMPRA', 'MAGNETOM SEMPRA', 'SPECTRA', 'MAGNETOM SPECTRA', 'BIOGRAPH MMR', 'BIOGRAPH_MMR',
  'SIGNA', 'SIGNA PREMIER', 'SIGNA ARCHITECT', 'SIGNA ARTIST', 'SIGNA EXPLORER', 'SIGNA HDXT', 'SIGNA EXCITE',
  'SIGNA HERO', 'SIGNA VOYAGER', 'SIGNA PIONEER', 'SIGNA CREATOR', 'SIGNA PET/MR', 'SIGNA 7.0T',
  'DISCOVERY MR750', 'DISCOVERY MR750W', 'DISCOVERY MR450', 'OPTIMA MR450W', 'OPTIMA MR360', 'BRIVO MR355',
  'GENESIS_SIGNA', 'GENESIS SIGNA',
  'INGENIA', 'INGENIA ELITION', 'INGENIA ELITION X', 'INGENIA AMBITION', 'INGENIA AMBITION X', 'INGENIA OMEGA',
  'INGENIA CX', 'ACHIEVA', 'ACHIEVA DSTREAM', 'INTERA', 'INTERA ACHIEVA', 'PANORAMA HFO', 'PRODIVA 1.5T',
  'MR 5300', 'MR 7700', 'GYROSCAN INTERA', 'GYROSCAN NT',
  'VANTAGE GALAN 3T', 'VANTAGE ORIAN', 'VANTAGE TITAN', 'VANTAGE ELAN', 'VANTAGE FORTIAN', 'VANTAGE', 'EXCELART VANTAGE',
  'UMR 790', 'UMR 890', 'UMR 880', 'UMR 780', 'UMR 680', 'UMR 580', 'UMR 570', 'UMR OMEGA',
  'BIOSPEC', 'PHARMASCAN', 'CLINSCAN', 'SWOOP', 'ECHELON', 'OASIS', 'APERTO', 'AIRIS', 'G-SCAN', 'O-SCAN',
]);
const modelName = value => typeof value === 'string' && KNOWN_MODELS.has(value.trim().replace(/\s+/g, ' ').toUpperCase());
const conversionSoftware = value => typeof value === 'string' && /^(?:dcm2niix|dcm2nii|dicm2nii|mrconvert|mri_convert|heudiconv|dcmstack|nibabel|SimpleITK|ITK|SPM|FSL|AFNI|FreeSurfer|niimath|StudyDeface)$/i.test(value.trim());
const softwareVersion = value => typeof value === 'string' && /^v?\d+(?:\.\d+){1,3}(?:-(?:rc|alpha|beta|dev)\.?\d{1,4})?$/i.test(value.trim());
const csEnumList = allowed => value => {
  if (typeof value !== 'string' || !value || value.length > 64) return false;
  const parts = value.split('\\');
  return parts.length <= 8 && parts.every(part => allowed.has(part.toUpperCase()));
};
const SCANNING_SEQUENCES = new Set(['SE', 'IR', 'GR', 'EP', 'RM', 'NONE']);
const SEQUENCE_VARIANTS = new Set(['SK', 'MTC', 'SS', 'TRSS', 'SP', 'MP', 'OSP', 'NONE']);
const SCAN_OPTIONS = new Set([
  'PER', 'RG', 'CG', 'PPG', 'FC', 'PFF', 'PFP', 'SP', 'FS', 'IR', 'CT', 'SFS', 'SAT1', 'SAT2', 'SAT3',
  'NPW', 'VB', 'EDR', 'ZIP', 'ZIP2', 'ZIP4', 'ZIP512', 'ACC', 'ASSET', 'ARC', 'SENSE', 'GRAPPA', 'CS',
  'CAIPIRINHA', 'SMS', 'MB', 'EPI', 'FAST', 'GEMS', 'FILTERED', 'SEQ', 'TRF', 'MP', 'NONE',
]);
const IMAGE_TYPE_TERMS = new Set([
  'ORIGINAL', 'DERIVED', 'PRIMARY', 'SECONDARY', 'M', 'P', 'R', 'I', 'MAGNITUDE', 'PHASE', 'REAL', 'IMAGINARY',
  'ND', 'NORM', 'DIS2D', 'DIS3D', 'FM', 'MFSPLIT', 'MOSAIC', 'RETRO', 'PROSPECTIVE', 'DIFFUSION', 'TRACEW',
  'ADC', 'FA', 'TENSOR', 'B0', 'NONE', 'MIXED', 'OTHER', 'SINGLE', 'MULTI', 'AXIAL', 'LOCALIZER', 'REFORMATTED',
  'MPR', 'PROJECTION', 'CSA', 'SH', 'S', 'C', 'T1', 'T2', 'FLAIR', 'MPRAGE', 'REST', 'BOLD', 'ASL', 'PERFUSION',
  'ANGIO', 'TOF', 'MIP', 'SWI', 'QSM', 'GRE', 'SE', 'FSE', 'TSE', 'EPI', 'IR', 'FL2D', 'FL3D', 'NON_PARALLEL',
  'PARALLEL', 'ADD', 'SUB', 'MEAN', 'STD', 'T1_MAP', 'T2_MAP', 'B1', 'FIELD_MAP', 'UNIFIED', 'WATER', 'FAT',
  'IN_PHASE', 'OUT_PHASE', 'OPPOSED', 'COMP', 'GADO', 'STILL', 'DYNAMIC', 'CARDIAC', 'CINE', 'TAGGING',
  'VELOCITY', 'FLOW', 'RESAMPLED', 'DUMMY', 'SPEC', 'MRS', 'FMRI', 'DTI', 'DWI', 'PWI', 'DCE', 'DSC', 'MRA',
  'MRV', 'MTC', 'CEST', '3D', '2D', 'FFE', 'TFE', 'BTFE', 'SSFP', 'SPGR', 'MP2RAGE', 'INV1', 'INV2', 'UNI',
  'DEN', 'HE', 'M_FFE', 'M_SE', 'M_IR', 'M_B1', 'P_FFE', 'P_SE', 'T2_STAR', 'B1_MAP',
]);
const enumOf = (...values) => value => values.includes(value);
const boundedPhysicsFields = [
  'MagneticFieldStrength', 'ImagingFrequency', 'EchoTime', 'EchoTime1', 'EchoTime2', 'EchoNumber',
  'RepetitionTime', 'InversionTime', 'FlipAngle', 'SliceThickness', 'SpacingBetweenSlices', 'SeriesNumber',
  'NumberOfAverages', 'MultibandAccelerationFactor', 'EffectiveEchoSpacing', 'TotalReadoutTime',
  'ParallelReductionFactorInPlane', 'PartialFourier', 'BandwidthPerPixelPhaseEncode', 'PixelBandwidth',
  'AcquisitionMatrixPE', 'ReconMatrixPE', 'BaseResolution', 'PercentPhaseFOV', 'PhaseResolution',
  'DwellTime', 'DelayTime', 'AcquisitionDuration', 'WaterFatShift', 'SAR', 'EchoTrainLength',
];
export const TECHNICAL_FIELDS = Object.freeze({
  ...Object.fromEntries(boundedPhysicsFields.map(key => [key, value => isPhysicsValue(key, value)])),
  Modality: enumOf('MR', 'CT', 'PT', 'NM'),
  MRAcquisitionType: enumOf('2D', '3D'),
  PhaseEncodingDirection: enumOf('i', 'i-', 'j', 'j-', 'k', 'k-'),
  SliceEncodingDirection: enumOf('i', 'i-', 'j', 'j-', 'k', 'k-'),
  InPlanePhaseEncodingDirectionDICOM: enumOf('ROW', 'COL'),
  Manufacturer: manufacturer, ManufacturersModelName: modelName, ManufacturerModelName: modelName,
  ScanningSequence: csEnumList(SCANNING_SEQUENCES), SequenceVariant: csEnumList(SEQUENCE_VARIANTS), ScanOptions: csEnumList(SCAN_OPTIONS),
  ConversionSoftware: conversionSoftware, ConversionSoftwareVersion: softwareVersion,
  ImageType: value => Array.isArray(value) && value.length <= 32 && value.every(v => typeof v === 'string' && IMAGE_TYPE_TERMS.has(v.toUpperCase())),
  ImageOrientationPatientDICOM: isValidOrientation, PixelSpacing: isValidPixelSpacing,
  SliceTiming: isValidSliceTiming, VolumeTiming: isValidVolumeTiming,
  NonlinearGradientCorrection: value => typeof value === 'boolean',
});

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

export function harvestSidecar(json = {}, ledger, { allowPatientIdAsCode = false, identifiers = null } = {}) {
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
        const category = categoryOf.get(effectiveKey);
        const finiteNum = typeof value === 'number' && Number.isFinite(value);
        const fourDigitNum = finiteNum && String(Math.trunc(Math.abs(value))).length >= 4;
        if (DIRECT_IDENTIFIERS.has(effectiveKey) || ['patientId', 'accession', 'uids'].includes(category)
            || (!category && isDangerousKey(effectiveKey) && (typeof value === 'string' || finiteNum))
            || (!category && !NON_IDENTIFIER_TECHNICAL_FIELDS.has(effectiveKey) && fourDigitNum)) {
          identifiers?.add(effectiveKey, value);
          ledger?.add(effectiveKey, value);
        } else if (['dates', 'times', 'institution', 'freeText'].includes(category)) {
          ledger?.add(effectiveKey, value);
        } else if (!category && !NON_IDENTIFIER_TECHNICAL_FIELDS.has(effectiveKey)
            && typeof value === 'string' && text.length >= 4 && !isSequenceToken(text)) {
          ledger?.add(effectiveKey, value);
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
              throw new ResidualIdentifierError();
            }
          }
        } else {
          const allowOpts = key === 'ConversionSoftwareVersion'
            ? { technicalVersion: true, denyCodeWaiver: true }
            : { denyCodeWaiver: true };
          if (identifiers.contains(value, allowOpts)) throw new ResidualIdentifierError();
        }
        if (key === 'ImageType' && value.some(v => ledger.contains(v, { denyCodeWaiver: true }))) continue;
        sidecar[key] = Array.isArray(value) ? [...value] : value;
      } else if (!isPhysicsValue(key, value) && typeof value === 'string'
          && (identifiers.contains(value, { denyCodeWaiver: true }) || ledger.contains(value, { denyCodeWaiver: true }))) {
        throw new ResidualIdentifierError();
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
          if (/^0+\d+$/.test(text) && /^\d+$/.test(id)
              && (id.replace(/^0+/, '') || '0') === (text.replace(/^0+/, '') || '0')) return true;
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
