import { TECHNICAL_FIELDS, isPhysicsValue, isSequenceToken } from './metadata.js';
import { gunzipSync } from 'fflate';
import { parseNiftiHeader } from '@neurodesk/webapp-components/file-io/nifti';
import { DICOM_TAGS, normalizeDicomDate } from './dicom-tags.js';
import { normalizeDob } from './mapping.js';
import { REPORT_TSV_HEADER, isClosedReportValue, isReportKey, reportTableCells } from './report-schema.js';

export class ResidualIdentifierError extends Error {
  constructor(fields = []) {
    super('A residual identifier blocked export.');
    this.name = 'ResidualIdentifierError';
    this.fields = [...new Set(fields)].filter(Boolean);
  }
}

const freeTextKeys = new Set(['StudyDescription', 'SeriesDescription', 'ProtocolName', 'ImageComments',
  'StudyComments', 'PerformedProcedureStepDescription']);
const dateKeys = new Set(['StudyDate', 'SeriesDate', 'AcquisitionDate']);
const auxiliaryDateKeys = new Set([
  'ContentDate',
  'InstanceCreationDate',
  'OverlayDate',
  'CurveDate',
  'ScheduledProcedureStepStartDate',
  'ScheduledProcedureStepEndDate',
  'PerformedProcedureStepStartDate',
  'PerformedProcedureStepEndDate',
]);
const incidentalUidKeys = new Set([
  'StudyInstanceUID', 'SeriesInstanceUID', 'SOPInstanceUID', 'FrameOfReferenceUID',
  'MediaStorageSOPInstanceUID', 'ReferencedSOPInstanceUID',
]);
const incidentalDateKeys = new Set([
  ...dateKeys, ...auxiliaryDateKeys, 'AcquisitionDateTime', 'Path', ...incidentalUidKeys,
]);
let institution;
function institutionKeys() {
  institution ??= new Set([...DICOM_TAGS.values()].filter(spec => spec.category === 'institution').map(spec => spec.keyword));
  return institution;
}
let institutionSources;
// A kept institution value may repeat its own field or a private copy of it, nothing else.
function keptInstitutionSources() {
  institutionSources ??= new Set([...institutionKeys(), 'Private']);
  return institutionSources;
}
let sidecarKeys;
function isSidecarKey(key) {
  sidecarKeys ??= new Set([...Object.keys(TECHNICAL_FIELDS), ...[...DICOM_TAGS.values()].map(spec => spec.keyword),
    'AcquisitionDateTime']);
  return sidecarKeys.has(key);
}
const nonIdVariantKeys = new Set([
  ...freeTextKeys, 'InstitutionName', 'StationName', 'InstitutionalDepartmentName',
  'Path', 'Private', 'data_type', 'db_name', 'descrip', 'aux_file', 'intent_name', 'extension',
]);
const softwareVersionPattern = /^v?\d+(?:\.\d+){1,3}(?:-(?:rc|alpha|beta|dev)\.?\d{1,4})?$/i;
const fold = value => String(value).normalize('NFC').toLowerCase();
const foldAscii = value => fold(value).normalize('NFD').replace(/[\u0300-\u036f]/g, '').normalize('NFC');
const escape = value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
function numericBoundaryPattern(value) {
  if (value.length >= 4) {
    const core = value.replace(/^0+/, '');
    return `(?<![0-9])0*${core.length >= 4 ? core : value}(?![0-9])`;
  }
  const core = value.replace(/^0+/, '') || '0';
  return `(?<![\\p{L}\\p{N}])0*${core}(?![\\p{L}\\p{N}])`;
}

function addNumericVariants(out, digits) {
  out.add(digits);
  if (!/^0+\d+$/.test(digits)) return;
  const noZeros = digits.replace(/^0+/, '') || '0';
  if (digits.length >= 4 && noZeros.length < 4) out.add(noZeros.padStart(4, '0'));
  if (noZeros.length >= 3) out.add(noZeros);
  else if (digits.length >= 3) out.add(noZeros.padStart(3, '0'));
}

export function normalizeNumericPadding(value) {
  return String(value ?? '').trim().replace(/\d+/g, d => d.replace(/^0+/, '') || '0');
}

function paddedAlnumPattern(value) {
  const tokens = value.match(/\p{L}+|\d+/gu) ?? [];
  if (!tokens.length) return escape(value);
  const body = tokens.map(t => (/^\d+$/.test(t) ? `0*${t.replace(/^0+/, '') || '0'}` : escape(t))).join('[-_.\\s/]*');
  const coreLen = tokens.map(t => (/^\d+$/.test(t) ? (t.replace(/^0+/, '') || '0') : t)).join('').length;
  if (coreLen < 4) return `(?<![\\p{L}\\p{N}])${body}(?![\\p{L}\\p{N}])`;
  const left = /^\d/.test(tokens[0]) ? '(?<![0-9])' : (tokens[0].length === 1 ? '(?<![\\p{L}\\p{N}])' : '');
  const right = /\d$/.test(tokens.at(-1)) ? '(?![0-9])' : '';
  return `${left}${body}${right}`;
}

export function matchesPaddedId(candidate, raw) {
  const a = fold(String(candidate ?? '')).trim();
  const b = fold(String(raw ?? '')).trim();
  if (!a || !b) return false;
  if (/^\d+$/.test(b) && /^\d+$/.test(a)) {
    return (a.replace(/^0+/, '') || '0') === (b.replace(/^0+/, '') || '0');
  }
  if (/\p{L}/u.test(b) && /\d/.test(b)) {
    return new RegExp(paddedAlnumPattern(b), 'u').test(a);
  }
  return false;
}

export function idVariants(raw) {
  const out = new Set();
  for (const part of String(raw ?? '').split('\\')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    out.add(trimmed);
    if (/^0+\d+$/.test(trimmed)) {
      addNumericVariants(out, trimmed);
    } else {
      const noZeros = trimmed.replace(/^0+/, '');
      if (noZeros && noZeros !== trimmed && noZeros.length >= 4) out.add(noZeros);
      const unpadded = normalizeNumericPadding(trimmed);
      if (unpadded !== trimmed && /\p{L}/u.test(unpadded) && unpadded.length >= 2) out.add(unpadded);
    }
    for (const digits of trimmed.matchAll(/\d{4,}/g)) {
      addNumericVariants(out, digits[0]);
    }
  }
  return [...out];
}

// Never put matched strings, input paths or vendor-supplied field names in findings.
export function createLedger(seeds = [], { allowPatientIdAsCode = false, allowedPatientCodes = null } = {}) {
  const records = new Map();
  const phones = new Map();
  const paddedIds = new Map();
  const approvedCodes = allowedPatientCodes
    ? [...new Set([...allowedPatientCodes].map(id => fold(id).trim()).filter(Boolean))].sort((a, b) => b.length - a.length)
    : [];
  const approvedCodeRegex = approvedCodes.length
    ? new RegExp(`(?<![\\p{L}\\p{N}])(?:${approvedCodes.map(escape).join('|')})(?![\\p{L}\\p{N}])`, 'gu')
    : null;
  let revision = 0;
  function insert(key, raw) {
    const value = fold(raw).trim();
    if (!value || (key === 'StudyID' && /^\d{1,3}$/.test(value))
        || (key === 'PatientID' && allowPatientIdAsCode === true && !approvedCodes.length)
        || ['PatientSex', 'PatientAge', 'PatientWeight', 'PatientSize'].includes(key)) return;
    if (['StudyDescription', 'SeriesDescription', 'ProtocolName'].includes(key)) {
      const tokens = value.split(/[^A-Za-z0-9.]+/).filter(Boolean);
      if (tokens.length && tokens.every(isSequenceToken)) return;
    }
    if (/telephone|phone/i.test(key) && /^\d+$/.test(value)) {
      phones.set(value, new RegExp(`(?<![0-9])${[...value].join('[ ()-]*')}(?![0-9])`, 'g'));
    }
    if (!records.has(value)) records.set(value, new Set());
    const set = records.get(value);
    if (!set.has(key)) {
      set.add(key);
      revision++;
    }
  }

  function add(key, value) {
    if (Array.isArray(key)) return add(...key);
    if (typeof key === 'object' && key) return add(key.key ?? key.keyword ?? key.category ?? 'Identifier', key.value);
    if (value === undefined) {
      value = key;
      key = 'Identifier';
    }
    if (value === null || value === '') return;
    insert(key, value);
    const keyStr = String(key);
    if (keyStr === 'Path') {
      // Extract 5+ digit numeric cores embedded in folder or file names (e.g. MRN123456_T1w -> 123456).
      for (const digits of String(value).matchAll(/\d{5,}/g)) {
        insert('Path', digits[0]);
        const core = digits[0].replace(/^0+/, '');
        if (core.length >= 5) insert('Path', core);
      }
    } else if (!nonIdVariantKeys.has(keyStr) && !/Time$|Date$|Name$|Physician|Operator|BirthDate|DOB/i.test(keyStr)
        && !(keyStr === 'StudyID' && /^\d{1,3}$/.test(String(value).trim()))) {
      for (const variant of idVariants(value)) insert(key, variant);
      for (const part of String(value).split('\\')) {
        const folded = fold(part).trim();
        if (folded && records.has(folded) && /\p{L}/u.test(folded) && /\d/.test(folded)) {
          paddedIds.set(folded, new RegExp(paddedAlnumPattern(folded), 'u'));
        }
      }
    }
    if (/^(?:PatientName|OtherPatientNames|PatientBirthName|PatientMotherBirthName|source_name|name)$|physician|operator/i.test(key)) {
      const tokens = String(value).split(/[\s^,=\\]+/).filter(Boolean);
      const addToken = token => {
        if (token.length < 3) return;
        insert(key, token);
        const ascii = foldAscii(token);
        if (ascii !== fold(token)) insert(key, ascii);
      };
      for (const token of tokens) {
        addToken(token);
        if (!/\d/.test(token)) {
          const stripped = token.replace(/['\u2019\u2018`]/g, '');
          if (stripped !== token) addToken(stripped);
          for (const part of token.split(/[-'\u2019\u2018`]+/)) {
            if (part !== token) addToken(part);
          }
        }
      }
      for (const joined of [tokens.join(' '), tokens.join('')]) {
        insert(key, joined);
        const ascii = foldAscii(joined);
        if (ascii !== fold(joined)) insert(key, ascii);
      }
    }
    if (/birthdate|dob/i.test(key)) {
      for (const variant of normalizeDob(value).displayVariants) insert(key, variant);
    }
    if (dateKeys.has(key) || auxiliaryDateKeys.has(key)) {
      const date = normalizeDicomDate(value);
      if (date) {
        insert(key, date);
        insert(key, date.replaceAll('-', ''));
      }
    }
    if (/telephone|phone/i.test(key)) insert(key, String(value).replace(/\D/g, ''));
    if (/Time$/.test(key)) {
      const time = /(\d{2}):?(\d{2}):?(\d{2})(?:\.\d+)?$/.exec(value);
      if (time) {
        insert(key, time.slice(1).join(''));
        insert(key, time.slice(1).join(':'));
      }
    }
  }

  for (const seed of seeds.ledgerSeeds ?? seeds) add(seed);

  function matches(text, allowed = null, ignoredKeys = null) {
    const normalized = fold(text);
    const allowedDate = typeof allowed === 'string' ? fold(allowed) : allowed?.date ? fold(allowed.date) : null;
    const allowedInstitution = allowed?.institution ? fold(allowed.institution) : null;
    const allowedKeepExtra = allowed?.keepExtraKey ?? null;
    const strippedApproved = approvedCodeRegex && !allowed?.denyCodeWaiver
      ? normalized.replace(approvedCodeRegex, '\u0000')
      : null;
    const hits = [];
    // When an approved ISO date (YYYY-MM-DD) is scanned, also reject if its compact YYYYMMDD
    // form was recorded under an independent non-date identifier key (e.g. PatientID, AccessionNumber, DOB),
    // while allowing approved dates and incidental date fragments (ContentDate, AcquisitionDateTime, UIDs, Path).
    if (allowedDate && /^\d{4}-\d{2}-\d{2}$/.test(allowedDate) && normalized === allowedDate) {
      const compactDate = allowedDate.replaceAll('-', '');
      const compactKeys = records.get(compactDate);
      if (compactKeys && [...compactKeys].some(key => !incidentalDateKeys.has(key))) {
        hits.push(compactDate);
      }
    }
    for (const [value, keys] of records) {
      const codeExempt = strippedApproved !== null
        && keys.has('PatientID')
        && [...keys].every(k => k === 'PatientID' || k === 'Path');
      const haystack = codeExempt ? strippedApproved : normalized;
      const phone = phones.get(value);
      const padded = !phone ? paddedIds.get(value) : null;
      const isPureDigits = !phone && /^\d+$/.test(value);
      if (allowed?.multiTokenOnly && isPureDigits) continue;
      const digitCore = isPureDigits ? (value.replace(/^0+/, '') || '0') : '';
      if (phone) {
        phone.lastIndex = 0;
        if (!phone.test(haystack)) continue;
      } else if (padded) {
        if (!padded.test(haystack) && (value.length < 4 || !haystack.includes(value))) continue;
      } else if (isPureDigits) {
        if (!haystack.includes(value.length >= 4 && digitCore.length < 4 ? value : digitCore)) continue;
      } else if (!haystack.includes(value)) continue;
      if (ignoredKeys && [...keys].every(key => ignoredKeys.has(key))) continue;
      // Auxiliary DICOM scan/procedure dates (e.g. ContentDate, InstanceCreationDate,
      // PerformedProcedureStepStartDate) often repeat an approved date. They never
      // authorize a field on their own, and a coincident birth date or ID still blocks it.
      if (allowedDate && value === allowedDate
          && [...keys].every(key => dateKeys.has(key) || auxiliaryDateKeys.has(key) || key === 'AcquisitionDateTime')
          && [...keys].some(key => dateKeys.has(key) || key === 'AcquisitionDateTime')) continue;
      // A short numeric ID whose normalized core is 1-2 digits (e.g. "1", "01", or "001" from "P0001")
      // coincides with day/month components inside an explicitly kept ISO StudyDate/SeriesDate/AcquisitionDate.
      if (allowedDate && isPureDigits && digitCore.length <= 2 && value.length <= 3
          && /^\d{4}-\d{2}-\d{2}$/.test(allowedDate) && normalized === allowedDate) continue;
      // An approved date's 4-digit year may appear as an incidental numeric component inside a source UID
      // (e.g. 1.2.840.2024.6.1.2.1). Exempt only UID-derived year components, never PatientID/Accession/DOB.
      if (allowedDate && isPureDigits && digitCore === allowedDate.slice(0, 4)
          && /^(?:\d{4}-\d{2}-\d{2}|\d{4})$/.test(allowedDate) && normalized === allowedDate
          && [...keys].every(key => incidentalUidKeys.has(key))) continue;
      // Keeping institution fields never waives a coincident patient, staff or address identifier.
      if (allowedInstitution && [...keys].every(key => institutionKeys().has(key))) continue;
      // An explicitly approved keepExtra key is exempted only when no other key recorded the value.
      if (allowedKeepExtra && [...keys].every(key => key === allowedKeepExtra)) continue;
      if (isPureDigits) {
        const target = allowed?.isPath && value.length < 4
          ? haystack.replace(/_(?:run|echo)-0*[1-9]\d?(?=[_./]|$)/g, '')
          : haystack;
        const found = [...target.matchAll(new RegExp(numericBoundaryPattern(value), 'gu'))];
        if (!found.length) continue;
        const maxLen = Math.max(...found.map(m => m[0].length));
        if ((allowed?.technicalVersion || allowed?.physicsValue) && maxLen < 4) continue;
        if (allowed?.physicsValue && allowed.isSmallFraction && maxLen <= 4 && value.length <= 4
            && !/^0/.test(value) && !found.some(m => /^0/.test(m[0]))) continue;
      } else if (!phone && !padded && value.length < 4 && haystack !== value
          && !new RegExp(`(?<![\\p{L}\\p{N}])${escape(value)}(?![\\p{L}\\p{N}])`, 'u').test(haystack)) continue;
      hits.push(value);
    }
    return hits;
  }

  return {
    add,
    get size() { return records.size; },
    get revision() { return revision; },
    withoutPatientId(allowedCodes = null) {
      const copy = allowedCodes
        ? createLedger([], { allowedPatientCodes: allowedCodes })
        : createLedger([], { allowPatientIdAsCode: true });
      for (const [value, keys] of records) {
        for (const key of keys) {
          if (!allowedCodes && key === 'PatientID') continue;
          copy.add(key, value);
        }
      }
      return copy;
    },
    contains: (text, allowed, ignoredKeys) => matches(text, allowed, ignoredKeys).length > 0,
    redactor() {
      return text => {
        let result = String(text).normalize('NFC');
        const hits = matches(result).sort((a, b) => b.length - a.length);
        // Scrub names and IDs inside a known comment before checking whether the
        // complete original comment still remains. Never relax the final scan.
        if (hits.length > 1 && hits[0] === fold(result) && [...records.get(hits[0])].every(key => freeTextKeys.has(key))) {
          hits.push(hits.shift());
        }
        for (const hit of hits) {
          const keys = records.get(hit);
          const onlyPath = keys && [...keys].every(key => key === 'Path');
          const pattern = /^\d+$/.test(hit)
            ? numericBoundaryPattern(hit)
            : paddedIds.has(hit)
              ? (hit.length >= 4 ? `${paddedAlnumPattern(hit)}|${escape(hit)}` : paddedAlnumPattern(hit))
              : (hit.length < 4 || (onlyPath && hit.length < 6))
                ? `(?<![\\p{L}\\p{N}])${escape(hit)}(?![\\p{L}\\p{N}])`
                : escape(hit);
          result = result.replace(phones.get(hit) ?? new RegExp(pattern, 'giu'), '[REDACTED]');
        }
        return result;
      };
    },
  };
}

function headerText(bytes) {
  const { voxOffset } = parseNiftiHeader(new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength));
  if (voxOffset < 352 || !Number.isInteger(voxOffset) || voxOffset > bytes.length) throw new Error('Invalid NIfTI offset.');
  const ranges = [[4, 39], [148, 252], [328, 344], [348, voxOffset]];
  return ranges.flatMap(([start, end]) => {
    const region = bytes.subarray(start, end);
    return ['utf-8', 'windows-1252'].map(enc => new TextDecoder(enc).decode(region));
  });
}

export function scanResidual(input, ledger, options = {}) {
  if (typeof input?.contains === 'function') return scanResidual(ledger, input, options);
  if (!ledger?.contains) throw new Error('A residual identifier ledger is required.');
  const path = options.path ?? input?.path ?? '';
  const findings = [];
  function check(value, location, allowedDate, field = null) {
    if (ledger.contains(value, allowedDate)) findings.push(field ? { location, field } : { location });
  }
  check(path, 'path', { isPath: true }, 'output path');
  let data = input;
  if (input?.path && (input.bytes !== undefined || input.text !== undefined)) data = input.bytes ?? input.text;
  else if (input?.sidecar && input.keptDates) data = input.sidecar;
  if (data instanceof ArrayBuffer) data = new Uint8Array(data);
  if (data instanceof Uint8Array) {
    if (/\.nii(\.gz)?$/i.test(path)) {
      const bytes = options.uncompressed ?? (/\.gz$/i.test(path) ? gunzipSync(data) : data);
      for (const text of headerText(bytes)) check(text, 'header', { denyCodeWaiver: true }, 'NIfTI header');
      return findings;
    }
    data = new TextDecoder('utf-8', { fatal: true }).decode(data);
  }
  if (typeof data === 'string' && path === 'deidentification_report.tsv' && data.startsWith(REPORT_TSV_HEADER + '\n')) {
    // The header, the status and the defaced flag are this package's words; every other cell is scanned.
    for (const line of data.slice(REPORT_TSV_HEADER.length + 1).split('\n')) {
      const cells = reportTableCells(line);
      cells.forEach((cell, idx) => check(cell, 'content', idx === cells.length - 1 ? { isPath: true } : null));
    }
    return findings;
  }
  if (typeof data === 'string' && /\.(?:bval|bvec)$/i.test(path)) {
    const tokens = data.trim() ? data.trim().split(/\s+/) : [];
    const numeric = tokens.length > 0 && tokens.every(tok => /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(tok) && Number.isFinite(Number(tok)));
    if (numeric) {
      check(data, 'content', { physicsValue: true, multiTokenOnly: true, denyCodeWaiver: true }, 'gradients');
      for (const tok of tokens) {
        const num = Number(tok);
        const isSmallFraction = tok.includes('.') && Math.abs(num) < 10;
        check(tok, 'content', { physicsValue: true, isSmallFraction, denyCodeWaiver: true }, 'gradients');
      }
      return findings;
    }
  }
  if (typeof data === 'string' && /\.json$/i.test(path)) data = JSON.parse(data);
  const keptDates = options.keptDates ?? input?.keptDates ?? {};
  const actions = options.policy?.actions ?? {};
  const mode = actions.dates;
  const report = path === 'deidentification_report.json';
  const datasetDesc = path === 'dataset_description.json';
  function visit(value, depth = 0, ctx = null, field = null) {
    if (!value || typeof value !== 'object') {
      check(value, 'content', ctx, field);
      return;
    }
    for (const [key, child] of Object.entries(value)) {
      // A series row sits two levels down, in the `series` array; policy actions one level down.
      const reportKey = report && !Array.isArray(value) && isReportKey(key, depth);
      const datasetKey = datasetDesc && depth === 0 && !Array.isArray(value)
        && ((key === 'BIDSVersion' && child === '1.10.0') || (key === 'DatasetType' && child === 'raw') || key === 'Name');
      // Vendor private headers spell out field names such as EchoTime; a key this
      // package writes itself is vocabulary, so only its value is scanned.
      const ownKey = !report && !datasetDesc && depth === 0 && !Array.isArray(value) && isSidecarKey(key);
      const safeField = ownKey || reportKey || datasetKey ? key : field;
      if (!Array.isArray(value) && !reportKey && !datasetKey && !ownKey) check(key, 'key', { denyCodeWaiver: true });
      if (reportKey && isClosedReportValue(key, child, depth)) continue;
      if (report && depth === 2 && key === 'outputs' && Array.isArray(child)) {
        for (const outPath of child) check(outPath, 'content', { isPath: true }, 'output path');
        continue;
      }
      if (datasetDesc && depth === 0) {
        if ((key === 'BIDSVersion' && child === '1.10.0') || (key === 'DatasetType' && child === 'raw')) continue;
        check(child, 'content', { denyCodeWaiver: true }, key);
        continue;
      }
      if (!report && depth === 0) {
        if (isPhysicsValue(key, child)) {
          const nums = Array.isArray(child) ? child : [child];
          for (const num of nums) {
            const isSmallFraction = typeof num === 'number' && !Number.isInteger(num) && Math.abs(num) < 10;
            check(num, 'content', { physicsValue: true, isSmallFraction, denyCodeWaiver: true }, safeField);
          }
          continue;
        }
        if (key === 'ConversionSoftwareVersion' && typeof child === 'string' && softwareVersionPattern.test(child.trim())) {
          check(child, 'content', { technicalVersion: true, denyCodeWaiver: true }, safeField);
          continue;
        }
        if (actions.uids === 'replace_consistent' && typeof child === 'string'
            && ((key.endsWith('UID') && /^2\.25\.\d{1,39}$/.test(child))
              || (key === 'StudyID' && /^STUDY-[a-f\d]{8}$/i.test(child)))) continue;
        if (actions.accession === 'replace_consistent' && key === 'AccessionNumber'
            && typeof child === 'string' && /^ACC-[a-f\d]{12}$/i.test(child)) continue;
        // Custom can keep institution fields. Every other source value still blocks them.
        if (actions.institution === false && institutionKeys().has(key) && typeof child === 'string') {
          if (ledger.contains(child, { denyCodeWaiver: true }, keptInstitutionSources())) findings.push({ location: 'content', field: key });
          continue;
        }
      }
      if (!report && depth === 0 && options.policy?.keepExtra?.includes(key)) {
        check(child, 'content', { keepExtraKey: key, denyCodeWaiver: true }, key);
        continue;
      }
      const dateField = dateKeys.has(key) || (key === 'AcquisitionDateTime' && actions.times === 'date_only');
      const permitted = !report && depth === 0 && dateField && keptDates[key] === child
        && ((mode === 'keep' && child === normalizeDicomDate(child)) || (mode === 'year_only' && /^\d{4}$/.test(child)));
      if (permitted) check(child, 'content', { date: child, denyCodeWaiver: true }, safeField);
      else {
        const allowCode = (report && depth === 2 && key === 'participant')
          || (!report && depth === 0 && key === 'PatientID' && actions.patientId === 'replace_research_id');
        visit(child, depth + 1, allowCode ? null : { denyCodeWaiver: true }, safeField);
      }
    }
  }
  visit(data, 0, path === 'participants.tsv' ? null : { denyCodeWaiver: true });
  return findings;
}
