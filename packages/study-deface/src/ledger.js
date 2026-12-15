import { isPhysicsValue, isSequenceToken } from './metadata.js';
import { gunzipSync } from 'fflate';
import { parseNiftiHeader } from '@neurodesk/webapp-components/file-io/nifti';
import { DICOM_TAGS, normalizeDicomDate } from './dicom-tags.js';
import { TECHNICAL_FIELDS } from './scrub.js';
import { normalizeDob } from './mapping.js';
import { REPORT_TSV_HEADER, isClosedReportValue, isReportKey, reportTableCells } from './report-schema.js';

export class ResidualIdentifierError extends Error {
  constructor() {
    super('A residual identifier blocked export.');
    this.name = 'ResidualIdentifierError';
  }
}

const freeTextKeys = new Set(['StudyDescription', 'SeriesDescription', 'ProtocolName', 'ImageComments',
  'StudyComments', 'PerformedProcedureStepDescription']);
const dateKeys = new Set(['StudyDate', 'SeriesDate', 'AcquisitionDate']);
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
// Built on first use: scrub.js imports this module too.
function isSidecarKey(key) {
  sidecarKeys ??= new Set([...Object.keys(TECHNICAL_FIELDS), ...[...DICOM_TAGS.values()].map(spec => spec.keyword),
    'AcquisitionDateTime']);
  return sidecarKeys.has(key);
}
const fold = value => String(value).normalize('NFC').toLowerCase();
const escape = value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Never put matched strings, input paths or vendor-supplied field names in findings.
export function createLedger(seeds = [], { allowPatientIdAsCode = false } = {}) {
  const records = new Map();
  const phones = new Map();
  function insert(key, raw) {
    const value = fold(raw).trim();
    if (!value || key === 'StudyID' || (key === 'PatientID' && allowPatientIdAsCode === true)
        || ['PatientSex', 'PatientAge', 'PatientWeight', 'PatientSize'].includes(key)) return;
    if (['SeriesDescription', 'ProtocolName'].includes(key) && value.split(/\s+/).every(isSequenceToken)) return;
    if (/telephone|phone/i.test(key) && /^\d+$/.test(value)) {
      phones.set(value, new RegExp(`(?<![0-9])${[...value].join('[ ()-]*')}(?![0-9])`, 'g'));
    }
    if (!records.has(value)) records.set(value, new Set());
    records.get(value).add(key);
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
    if (/^(?:PatientName|OtherPatientNames|PatientBirthName|PatientMotherBirthName|source_name|name)$|physician|operator/i.test(key)) {
      const tokens = String(value).split(/[\s^,=\\]+/).filter(Boolean);
      for (const token of tokens) if (token.length >= 3) insert(key, token);
      insert(key, tokens.join(' '));
      insert(key, tokens.join(''));
    }
    if (/birthdate|dob/i.test(key)) {
      for (const variant of normalizeDob(value).displayVariants) insert(key, variant);
    }
    if (dateKeys.has(key) || key === 'ContentDate') {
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

  function matches(text, allowedDate = null, ignoredKeys = null) {
    const normalized = fold(text);
    const hits = [];
    for (const [value, keys] of records) {
      const phone = phones.get(value);
      if (phone) {
        phone.lastIndex = 0;
        if (!phone.test(normalized)) continue;
      } else if (!normalized.includes(value)) continue;
      if (ignoredKeys && [...keys].every(key => ignoredKeys.has(key))) continue;
      // ContentDate often repeats an approved date. It never authorizes
      // a field on its own, and a coincident birth date must still block it.
      if (value === allowedDate && [...keys].every(key => dateKeys.has(key) || key === 'ContentDate')
          && [...keys].some(key => dateKeys.has(key))) continue;
      if (!phone && /^\d+$/.test(value)) {
        if (!new RegExp(`(?<![0-9])${value}(?![0-9])`).test(normalized)) continue;
      } else if (!phone && value.length < 4 && normalized !== value
          && !new RegExp(`(?<![\\p{L}\\p{N}])${escape(value)}(?![\\p{L}\\p{N}])`, 'u').test(normalized)) continue;
      hits.push(value);
    }
    return hits;
  }

  return {
    add,
    get size() { return records.size; },
    withoutPatientId() {
      const copy = createLedger([], { allowPatientIdAsCode: true });
      for (const [value, keys] of records) {
        for (const key of keys) copy.add(key, value);
      }
      return copy;
    },
    contains: (text, allowedDate, ignoredKeys) => matches(text, allowedDate, ignoredKeys).length > 0,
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
          const pattern = /^\d+$/.test(hit)
            ? `(?<![0-9])${hit}(?![0-9])`
            : hit.length < 6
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
  function check(value, location, allowedDate) {
    if (ledger.contains(value, allowedDate)) findings.push({ location });
  }
  check(path, 'path');
  let data = input;
  if (input?.path && (input.bytes !== undefined || input.text !== undefined)) data = input.bytes ?? input.text;
  else if (input?.sidecar && input.keptDates) data = input.sidecar;
  if (data instanceof ArrayBuffer) data = new Uint8Array(data);
  if (data instanceof Uint8Array) {
    if (/\.nii(\.gz)?$/i.test(path)) {
      const bytes = options.uncompressed ?? (/\.gz$/i.test(path) ? gunzipSync(data) : data);
      for (const text of headerText(bytes)) check(text, 'header');
      return findings;
    }
    data = new TextDecoder('utf-8', { fatal: true }).decode(data);
  }
  if (typeof data === 'string' && path === 'deidentification_report.tsv' && data.startsWith(REPORT_TSV_HEADER + '\n')) {
    // The header, the status and the defaced flag are this package's words; every other cell is scanned.
    for (const line of data.slice(REPORT_TSV_HEADER.length + 1).split('\n')) {
      for (const cell of reportTableCells(line)) check(cell, 'content');
    }
    return findings;
  }
  if (typeof data === 'string' && /\.json$/i.test(path)) data = JSON.parse(data);
  const keptDates = options.keptDates ?? input?.keptDates ?? {};
  const actions = options.policy?.actions ?? {};
  const mode = actions.dates;
  const report = path === 'deidentification_report.json';
  function visit(value, depth = 0) {
    if (!value || typeof value !== 'object') {
      check(value, 'content');
      return;
    }
    for (const [key, child] of Object.entries(value)) {
      // A series row sits two levels down, in the `series` array; policy actions one level down.
      const reportKey = report && !Array.isArray(value) && isReportKey(key, depth);
      // Vendor private headers spell out field names such as EchoTime; a key this
      // package writes itself is vocabulary, so only its value is scanned.
      const ownKey = !report && depth === 0 && isSidecarKey(key);
      if (!Array.isArray(value) && !reportKey && !ownKey) check(key, 'key');
      if (reportKey && isClosedReportValue(key, child, depth)) continue;
      if (!report && depth === 0) {
        if (isPhysicsValue(key, child)) continue;
        if (actions.uids === 'replace_consistent' && typeof child === 'string'
            && ((key.endsWith('UID') && /^2\.25\.\d{1,39}$/.test(child))
              || (key === 'StudyID' && /^STUDY-[a-f\d]{8}$/i.test(child)))) continue;
        if (actions.accession === 'replace_consistent' && key === 'AccessionNumber'
            && typeof child === 'string' && /^ACC-[a-f\d]{12}$/i.test(child)) continue;
        // Custom can keep institution fields. Every other source value still blocks them.
        if (actions.institution === false && institutionKeys().has(key) && typeof child === 'string') {
          if (ledger.contains(child, null, keptInstitutionSources())) findings.push({ location: 'content' });
          continue;
        }
      }
      const permitted = depth === 0 && dateKeys.has(key) && keptDates[key] === child
        && ((mode === 'keep' && child === normalizeDicomDate(child)) || (mode === 'year_only' && /^\d{4}$/.test(child)));
      if (permitted) check(child, 'content', child);
      else visit(child, depth + 1);
    }
  }
  visit(data);
  return findings;
}
