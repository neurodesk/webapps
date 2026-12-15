import { METHODS } from '@neurodesk/deface';
import { parseDelimited, toCsv } from './csv.js';
import { normalizeDicomDate } from './dicom-tags.js';

export const CLINICAL_TEMPLATE_COLUMNS = ['patient name', 'DOB', 'UR number', 'research ID'];
export const CANONICAL_COLUMNS = [
  'source_id', 'source_name', 'source_dob', 'source_folder', 'source_path', 'study_uid', 'study_date',
  'series_uid', 'series_number', 'series_description', 'participant', 'session', 'suffix',
  'acq', 'run', 'include', 'deface', 'filename',
];

function key(name) {
  return name.toLowerCase().replace(/[\s_-]/g, '');
}

export const COLUMN_ALIASES = Object.fromEntries(CANONICAL_COLUMNS.map(name => [key(name), name]));
for (const [column, aliases] of Object.entries({
  source_name: 'patientname originalname fullname',
  source_dob: 'dob dateofbirth birthdate patientbirthdate',
  source_id: 'urnumber ur urn mrn patientid originalid hospitalid',
  source_folder: 'folder directory',
  participant: 'researchid subject sub participantid newsubjectid newid anonid codedid pseudonym subjectid',
  study_uid: 'studyinstanceuid',
  series_uid: 'seriesinstanceuid',
  series_description: 'description',
  session: 'ses sessionid',
  acq: 'acquisition',
  filename: 'outputfilename basename',
})) {
  for (const alias of aliases.split(' ')) COLUMN_ALIASES[alias] = column;
}

export function normalizeDob(value) {
  const input = String(value ?? '').trim();
  const parts = /^(\d{1,2})([/-])(\d{1,2})\2(\d{4})$/.exec(input);
  const possibilities = [normalizeDicomDate(input)];
  if (parts) {
    const a = parts[1].padStart(2, '0');
    const b = parts[3].padStart(2, '0');
    possibilities.push(normalizeDicomDate(parts[4] + b + a), normalizeDicomDate(parts[4] + a + b));
  }
  const candidates = [...new Set(possibilities.filter(Boolean))];
  const variants = new Set(input ? [input] : []);
  for (const iso of candidates) {
    const [year, month, day] = iso.split('-');
    variants.add(iso);
    variants.add(year + month + day);
    variants.add([year, month, day].join('.'));
    for (const separator of ['/', '-']) {
      variants.add([day, month, year].join(separator));
      variants.add([month, day, year].join(separator));
    }
  }
  return { iso: candidates[0] ?? null, candidates, displayVariants: [...variants] };
}

const slashDate = /^(\d{1,2})([/-])(\d{1,2})\2(\d{4})$/;

// 01/02/1970 is two dates. A row whose day is above 12 settles the order for the
// whole column; without one, both readings would let a wrong birth date pass.
function resolveDobOrder(rows, warnings) {
  const dated = rows.map(row => ({ row, parts: slashDate.exec(row.source_dob ?? '') })).filter(entry => entry.parts);
  const dayFirst = dated.some(({ parts }) => Number(parts[1]) > 12);
  const monthFirst = dated.some(({ parts }) => Number(parts[3]) > 12);
  if (dayFirst && monthFirst) throw new Error('DOB column mixes day/month and month/day dates. Use YYYY-MM-DD.');
  let ambiguous = false;
  for (const { row, parts } of dated) {
    const [first, second] = [parts[1].padStart(2, '0'), parts[3].padStart(2, '0')];
    if (first === second) continue;
    if (dayFirst) row.source_dob = `${parts[4]}-${second}-${first}`;
    else if (monthFirst) row.source_dob = `${parts[4]}-${first}-${second}`;
    else ambiguous = true;
  }
  if (ambiguous) warnings.push('DOB day and month order is ambiguous, so both are accepted. Use YYYY-MM-DD to check birth dates strictly.');
}

export function readMapping(table) {
  if (!table?.header) table = parseDelimited(table);
  const warnings = [...(table.warnings ?? [])];
  const columns = table.header.map(name => {
    const alias = key(name);
    if (alias === 'id' || alias === 'name') {
      throw new Error('Ambiguous id or name column. Specify source_id, source_name or research ID.');
    }
    return Object.hasOwn(COLUMN_ALIASES, alias) ? COLUMN_ALIASES[alias] : null;
  });
  const recognized = columns.filter(Boolean);
  if (!recognized.length) throw new Error('Mapping requires a recognized header.');
  if (new Set(recognized).size !== recognized.length) throw new Error('Duplicate mapping column or alias.');
  if (recognized.length !== columns.length) warnings.push('Unrecognized columns were ignored.');
  const format = columns.length === 4 && CLINICAL_TEMPLATE_COLUMNS.every(c => columns.includes(COLUMN_ALIASES[key(c)]))
    ? 'clinical' : 'canonical';
  const rows = table.rows.map((cells, i) => {
    const row = { rowNumber: i + 2 };
    const fail = message => { throw new Error(`Row ${row.rowNumber}: ${message}`); };
    if (cells.length !== columns.length) fail('Column count differs from the header.');
    columns.forEach((column, index) => {
      if (column) row[column] = cells[index].trim();
    });
    if (!CANONICAL_COLUMNS.slice(0, 10).some(c => row[c])) fail('An empty selector cannot match a source.');
    if (row.source_dob && !normalizeDob(row.source_dob).iso) fail('Invalid DOB.');
    if (row.study_date) {
      row.study_date = normalizeDicomDate(row.study_date);
      if (!row.study_date) fail('Invalid study date.');
    }
    if (row.deface && !['default', 'none', ...Object.keys(METHODS)].includes(row.deface)) fail('Unknown deface method.');
    if (row.include) {
      if (!/^(yes|no|true|false|1|0)$/i.test(row.include)) fail('Invalid include value.');
      row.include = /^(yes|true|1)$/i.test(row.include);
    }
    return row;
  });
  resolveDobOrder(rows, warnings);
  return { rows, rules: rows, columns, format, warnings };
}

export function templateCsv() {
  return toCsv(CLINICAL_TEMPLATE_COLUMNS, [
    ['Example^Alice', '1980-06-05', 'UR0001', 'R001'],
    ['Sample^Bob', '1977-12-21', 'UR0002', 'R002'],
  ]);
}

const fold = value => String(value ?? '').normalize('NFC').toLowerCase();
const nameKey = value => fold(value).split(/[\s^,]+/).filter(Boolean).sort().join(' ');
const hasValue = value => value !== undefined && value !== null && value !== '';

export function matchesGlob(pattern, value) {
  // Match literal fragments in order. Avoid backtracking on untrusted CSV patterns.
  const chunks = fold(pattern).split('*');
  let rest = fold(value);
  if (chunks.length === 1) return chunks[0] === rest;
  const first = chunks.shift();
  const last = chunks.pop();
  if (!rest.startsWith(first) || !rest.endsWith(last) || rest.length < first.length + last.length) return false;
  rest = rest.slice(first.length, rest.length - last.length);
  for (const chunk of chunks) {
    const pos = rest.indexOf(chunk);
    if (pos < 0) return false;
    rest = rest.slice(pos + chunk.length);
  }
  return true;
}

export function seriesMatches(row, s) {
  const sourcePath = s.sourcePath ?? s.files?.[0]?.path ?? '';
  return (!row.source_path || row.source_path === sourcePath)
    && (!row.study_uid || row.study_uid === s.studyUid)
    && (!row.study_date || row.study_date === s.studyDate)
    && (!row.series_uid || row.series_uid === s.seriesUid)
    && (!hasValue(row.series_number) || String(row.series_number) === String(s.seriesNumber))
    && (!row.series_description || matchesGlob(row.series_description, s.description));
}

export function identityMatch(row, s) {
  if (row.source_folder && row.source_folder !== s.sourceFolder) return null;
  let normalized = false;
  let paddedId = false;
  const pid = s.patientId == null ? '' : String(s.patientId);
  if (row.source_id && row.source_id !== pid) {
    const id = row.source_id.replace(/^0+/, '');
    if (!id || id !== pid.replace(/^0+/, '')) return null;
    normalized = true;
    paddedId = true;
  }
  if (row.source_name && (s.patientName || !row.source_id) && row.source_name !== s.patientName) {
    if (!s.patientName || nameKey(row.source_name) !== nameKey(s.patientName)) return row.source_id ? 'mismatch' : null;
    normalized = true;
  }
  if (row.source_dob && (s.patientBirthDate || !row.source_id)
      && !normalizeDob(row.source_dob).candidates.includes(s.patientBirthDate)) {
    return row.source_id ? 'mismatch' : null;
  }
  // 123 and 0123 can be two patients: the name or the birth date has to agree as well.
  if (paddedId && !(row.source_name && s.patientName) && !(row.source_dob && s.patientBirthDate)) return 'unconfirmed';
  return normalized ? 'normalized' : 'exact';
}

export function studyCsv(study, plan) {
  const rawRows = study.series.map((s, index) => {
    const item = plan?.items?.find(x => x.series === s || (s.id && x.seriesId === s.id)) ?? plan?.items?.[index] ?? {};
    const sourcePath = s.sourcePath ?? s.files?.[0]?.path ?? '';
    const selectorRow = {
      source_id: s.patientId == null ? '' : String(s.patientId),
      source_name: s.patientName ?? '',
      source_dob: s.patientBirthDate ?? '',
      source_folder: s.sourceFolder ?? '',
      source_path: '',
      study_uid: s.studyUid ?? '',
      study_date: s.studyDate ?? '',
      series_uid: s.seriesUid ?? '',
      series_number: s.seriesNumber ?? '',
      series_description: s.description ?? '',
    };
    return {
      selectorRow,
      sourcePath,
      selectorKey: JSON.stringify(Object.values(selectorRow)),
      row: [
        s.patientId, s.patientName, s.patientBirthDate, s.sourceFolder, '', s.studyUid, s.studyDate,
        s.seriesUid, s.seriesNumber, s.description, item.participant, item.session, item.suffix ?? s.suffix,
        item.acq, item.run, item.include ?? s.defaultInclude, item.deface ?? s.defaultDeface, item.filename,
      ],
    };
  });
  const seen = new Set();
  const rows = [];
  for (const [index, { selectorRow, sourcePath, selectorKey, row }] of rawRows.entries()) {
    // Use the importer's exact matching rules (including glob wildcards and identity mismatches)
    // so reimporting an unchanged exported CSV never conflicts or raises false mismatches.
    const overlapsOther = study.series.some((other, otherIndex) =>
      otherIndex !== index && seriesMatches(selectorRow, other) && identityMatch(selectorRow, other) !== null);
    if (overlapsOther) {
      if (sourcePath) {
        const specific = [...row];
        specific[4] = sourcePath;
        rows.push(specific);
      } else {
        const collapsed = [...row];
        collapsed[14] = '';
        const dedupKey = selectorKey + '\0' + JSON.stringify(collapsed.slice(10));
        if (seen.has(dedupKey)) continue;
        seen.add(dedupKey);
        rows.push(collapsed);
      }
    } else {
      rows.push(row);
    }
  }
  return toCsv(CANONICAL_COLUMNS, rows);
}
