import { METHODS } from '@neurodesk/deface';
import { parseDelimited, toCsv } from './csv.js';
import { normalizeDicomDate } from './dicom-tags.js';

export const CLINICAL_TEMPLATE_COLUMNS = ['patient name', 'DOB', 'UR number', 'research ID'];
export const CANONICAL_COLUMNS = [
  'source_id', 'source_name', 'source_dob', 'source_folder', 'study_uid', 'study_date',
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
    if (!CANONICAL_COLUMNS.slice(0, 9).some(c => row[c])) fail('An empty selector cannot match a source.');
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

export function studyCsv(study, plan) {
  return toCsv(CANONICAL_COLUMNS, study.series.map((s, index) => {
    const item = plan?.items?.find(x => x.series === s || (s.id && x.seriesId === s.id)) ?? plan?.items?.[index] ?? {};
    return [
      s.patientId, s.patientName, s.patientBirthDate, s.sourceFolder, s.studyUid, s.studyDate,
      s.seriesUid, s.seriesNumber, s.description, item.participant, item.session, item.suffix ?? s.suffix,
      item.acq, item.run, item.include ?? s.defaultInclude, item.deface ?? s.defaultDeface, item.filename,
    ];
  }));
}
