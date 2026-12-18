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

const MONTHS = Object.freeze({
  jan: '01', january: '01',
  feb: '02', february: '02',
  mar: '03', march: '03',
  apr: '04', april: '04',
  may: '05',
  jun: '06', june: '06',
  jul: '07', july: '07',
  aug: '08', august: '08',
  sep: '09', sept: '09', september: '09',
  oct: '10', october: '10',
  nov: '11', november: '11',
  dec: '12', december: '12',
});

function parseMonthNameDate(input) {
  let day, mon, year;
  let m = /^(\d{1,2})[\s-]+([A-Za-z]{3,9})[\s-]+(\d{4})$/.exec(input);
  if (m) [, day, mon, year] = m;
  else if ((m = /^([A-Za-z]{3,9})[\s-]+(\d{1,2})(?:,\s*|\s+|-)(\d{4})$/.exec(input))) [, mon, day, year] = m;
  else if ((m = /^(\d{4})[\s-]+([A-Za-z]{3,9})[\s-]+(\d{1,2})$/.exec(input))) [, year, mon, day] = m;
  else return null;
  const mm = MONTHS[mon.toLowerCase()];
  if (!mm) return null;
  return normalizeDicomDate(year + mm + day.padStart(2, '0'));
}

export function normalizeDob(value) {
  const input = String(value ?? '').trim();
  const parts = /^(\d{1,2})([/-])(\d{1,2})\2(\d{4})$/.exec(input);
  const possibilities = [normalizeDicomDate(input), parseMonthNameDate(input)];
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
const foldAscii = value => String(value ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').normalize('NFC').toLowerCase();
const NAME_AFFIXES = new Set(['mr', 'mrs', 'ms', 'miss', 'mx', 'dr', 'prof', 'rev', 'sir', 'jr', 'sr', 'ii', 'iii', 'iv']);
const hasValue = value => value !== undefined && value !== null && value !== '';

function tokenizeNameSegment(text) {
  return foldAscii(text)
    .replace(/['\u2019\u2018`]/g, '')
    .split(/[\s^,_./-]+/)
    .filter(Boolean);
}

function stripAffixes(tokens) {
  const kept = tokens.filter(token => !NAME_AFFIXES.has(token));
  return kept.length >= 2 ? kept : tokens;
}

function parseNameInfo(raw) {
  const groups = String(raw ?? '').split('=');
  const primary = groups[0].trim() || String(raw ?? '').trim();
  if (!primary) return { hasCarets: false, allTokens: [] };
  if (primary.includes('^')) {
    const [family = '', given = '', middle = ''] = primary.split('^');
    const familyTokens = stripAffixes(tokenizeNameSegment(family));
    const givenTokens = stripAffixes(tokenizeNameSegment(given));
    const middleTokens = tokenizeNameSegment(middle).filter(token => !NAME_AFFIXES.has(token));
    const combined = stripAffixes([...familyTokens, ...givenTokens, ...middleTokens]);
    return { hasCarets: true, allTokens: combined.length ? combined : tokenizeNameSegment(primary) };
  }
  return { hasCarets: false, allTokens: stripAffixes(tokenizeNameSegment(primary)) };
}

function collapseSinglePrefix(tokens, otherTokens) {
  const otherSet = new Set(otherTokens);
  const out = [];
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i].length === 1 && i + 1 < tokens.length && tokens[i + 1].length >= 2) {
      const merged = tokens[i] + tokens[i + 1];
      if (otherSet.has(merged)) {
        out.push(merged);
        i++;
        continue;
      }
    }
    out.push(tokens[i]);
  }
  return out.length >= 2 ? out : tokens;
}

function sameMultiset(a, b) {
  if (a.length !== b.length || !a.length) return false;
  const sa = [...a].sort();
  const sb = [...b].sort();
  return sa.every((token, i) => token === sb[i]);
}

function removeExactMatches(a, b, minLength = 1) {
  const pool = [...b];
  const restA = [];
  let exactCount = 0;
  for (const token of a) {
    if (token.length >= minLength) {
      const idx = pool.indexOf(token);
      if (idx >= 0) {
        pool.splice(idx, 1);
        exactCount++;
        continue;
      }
    }
    restA.push(token);
  }
  return { exactCount, restA, restB: pool };
}

function canPairInitials(restA, restB) {
  const [shorter, longer] = restA.length <= restB.length ? [restA, restB] : [restB, restA];
  const pool = [...longer];
  for (const tok of shorter) {
    const idx = pool.findIndex(other => (tok.length === 1 && other.length >= 2 && other.startsWith(tok))
      || (other.length === 1 && tok.length >= 2 && tok.startsWith(other)));
    if (idx < 0) return false;
    pool.splice(idx, 1);
  }
  return true;
}

function damerauLevenshtein(a, b) {
  const m = a.length;
  const n = b.length;
  const dp = Array.from({ length: m + 1 }, () => new Uint16Array(n + 1));
  for (let i = 0; i <= m; i++) dp[i][0] = i;
  for (let j = 0; j <= n; j++) dp[0][j] = j;
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let val = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        val = Math.min(val, dp[i - 2][j - 2] + 1);
      }
      dp[i][j] = val;
    }
  }
  return dp[m][n];
}

function diceBigram(a, b) {
  if (a.length < 2 || b.length < 2) return 0;
  const counts = new Map();
  for (let i = 0; i < a.length - 1; i++) {
    const bg = a.slice(i, i + 2);
    counts.set(bg, (counts.get(bg) ?? 0) + 1);
  }
  let overlap = 0;
  for (let i = 0; i < b.length - 1; i++) {
    const bg = b.slice(i, i + 2);
    const n = counts.get(bg) ?? 0;
    if (n > 0) {
      overlap++;
      counts.set(bg, n - 1);
    }
  }
  return (2 * overlap) / (a.length - 1 + (b.length - 1));
}

function tokenRelationScore(a, b) {
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  if (short.length === 1) {
    return long.length >= 2 && long.startsWith(short) ? 1 : 0;
  }
  if (short.length >= 3 && long.startsWith(short)) return 3;
  if (short.length >= 5) {
    const dist = damerauLevenshtein(a, b);
    if (dist <= 1) return 2;
    if (short.length >= 6 && dist <= 2 && diceBigram(a, b) >= 0.65) return 2;
  }
  return 0;
}

function matchFuzzyTokens(tokensA, tokensB) {
  if (tokensA.length < 2 || tokensB.length < 2) return false;
  const { exactCount, restA, restB } = removeExactMatches(tokensA, tokensB, 2);
  if (exactCount < 1) return false;
  if (exactCount >= 2) return true;
  const pairs = [];
  for (let i = 0; i < restA.length; i++) {
    for (let j = 0; j < restB.length; j++) {
      const score = tokenRelationScore(restA[i], restB[j]);
      if (score > 0) pairs.push({ i, j, score });
    }
  }
  pairs.sort((a, b) => b.score - a.score);
  const usedA = new Set();
  const usedB = new Set();
  for (const pair of pairs) {
    if (!usedA.has(pair.i) && !usedB.has(pair.j)) {
      return true;
    }
  }
  return false;
}

/**
 * Match a CSV patient name against a DICOM PatientName across normalization and
 * DOB-corroborated variation tiers. Returns `'exact' | 'normalized' | 'fuzzy' | null`.
 */
export function matchPatientName(csvName, dicomName, { dobMatched = false } = {}) {
  if (csvName === dicomName) return 'exact';
  const rawA = parseNameInfo(csvName).allTokens;
  const rawB = parseNameInfo(dicomName).allTokens;
  if (!rawA.length || !rawB.length) return null;
  const tokensA = collapseSinglePrefix(rawA, rawB);
  const tokensB = collapseSinglePrefix(rawB, rawA);
  if (sameMultiset(tokensA, tokensB)) return 'normalized';
  if (tokensA.length >= 2 && tokensB.length >= 2) {
    const { exactCount, restA, restB } = removeExactMatches(tokensA, tokensB);
    if (exactCount === tokensA.length || exactCount === tokensB.length) return 'normalized';
    if (exactCount >= 2 && canPairInitials(restA, restB)) return 'normalized';
    if (dobMatched && matchFuzzyTokens(tokensA, tokensB)) return 'fuzzy';
  }
  return null;
}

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
  let fuzzy = false;
  let paddedId = false;
  const pid = s.patientId == null ? '' : String(s.patientId);
  if (row.source_id && row.source_id !== pid) {
    const id = row.source_id.replace(/^0+/, '');
    if (!id || id !== pid.replace(/^0+/, '')) return null;
    normalized = true;
    paddedId = true;
  }
  const dobMatched = Boolean(row.source_dob && s.patientBirthDate
    && normalizeDob(row.source_dob).candidates.includes(s.patientBirthDate));
  if (row.source_dob && (s.patientBirthDate || !row.source_id) && !dobMatched) {
    return row.source_id ? 'mismatch' : null;
  }
  if (row.source_name && (s.patientName || !row.source_id) && row.source_name !== s.patientName) {
    if (!s.patientName) return row.source_id ? 'mismatch' : null;
    const nameMatch = matchPatientName(row.source_name, s.patientName, { dobMatched });
    if (!nameMatch) return row.source_id ? 'mismatch' : null;
    if (nameMatch === 'fuzzy') fuzzy = true;
    else if (nameMatch === 'normalized') normalized = true;
  }
  // 123 and 0123 can be two patients: the name or the birth date has to agree as well.
  if (paddedId && !(row.source_name && s.patientName) && !(row.source_dob && s.patientBirthDate)) return 'unconfirmed';
  return fuzzy ? 'fuzzy' : normalized ? 'normalized' : 'exact';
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
