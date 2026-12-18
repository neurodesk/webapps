import { METHODS } from '@neurodesk/deface';
import { createLedger, idVariants, matchesPaddedId } from './ledger.js';
import { identityMatch, normalizeDob, seriesMatches } from './mapping.js';
import { isSequenceToken } from './metadata.js';
import { GENERIC_FOLDERS, supportsDefacing } from './study.js';

const datatypes = { T1w: 'anat', T2w: 'anat', FLAIR: 'anat', CT: 'anat', dwi: 'dwi', bold: 'func', epi: 'fmap', pet: 'pet', nm: 'other' };
const reserved = ['dataset_description.json', 'participants.tsv', 'deidentification_report.json', 'deidentification_report.tsv'];
const windows = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;
const fold = value => String(value ?? '').normalize('NFC').toLowerCase();
const foldAscii = value => fold(value).normalize('NFD').replace(/[\u0300-\u036f]/g, '').normalize('NFC');
const compact = value => fold(value).replace(/[^\p{L}\p{N}]/gu, '');
const compactAscii = value => foldAscii(value).replace(/[^\p{L}\p{N}]/gu, '');
const has = value => value !== undefined && value !== null && value !== '';

export function sanitizeLabel(value) {
  const label = String(value ?? '').replace(/^(?:sub|ses)-/, '');
  if (!/^[A-Za-z0-9]+$/.test(label)) throw new Error('Invalid label. Use letters and digits only.');
  return label;
}

export function sanitizePath(path) {
  if (typeof path !== 'string' || path.length > 1024 || path.split('/').some(part =>
    !/^[A-Za-z0-9][A-Za-z0-9._-]{0,254}$/.test(part) || windows.test(part) || part.endsWith('.'))) {
    throw new Error('Unsafe output path.');
  }
  return path;
}

export function detectCollisions(items, { reservedPaths = reserved } = {}) {
  const seen = new Set(reservedPaths.map(fold));
  const collisions = [];
  for (const item of items) {
    if (item.include === false) continue;
    const paths = typeof item === 'string' ? [item] : item.paths ?? [item.path ?? item.outputPath];
    for (const path of paths) {
      const key = fold(path);
      if (seen.has(key)) collisions.push(path);
      seen.add(key);
    }
  }
  return collisions;
}

function specificity(row) {
  if (row.source_path || row.series_uid || has(row.series_number) || row.series_description) return 2;
  return row.study_uid || row.study_date ? 1 : 0;
}

function mappingError(rules, message) {
  const rows = [...new Set(rules.map(row => row.rowNumber).filter(Number.isInteger))];
  return rows.length ? rows.map(n => `CSV row ${n}`).join(', ') + ': ' + message : message;
}

function collectRules(rows, items, warnings) {
  const normalizedSources = new Set();
  const sourceNames = new Map();
  for (const row of rows) {
    const candidates = [];
    const exactId = row.source_id && items.some(({ series }) => series.patientId === row.source_id);
    for (const item of items) {
      if (exactId && item.series.patientId !== row.source_id) continue;
      if (!seriesMatches(row, item.series)) continue;
      const match = identityMatch(row, item.series);
      if (match === 'mismatch') item.errors.push(mappingError([row], 'Identity mismatch: UR number conflicts with patient name or DOB.'));
      else if (match === 'unconfirmed') item.errors.push(mappingError([row], 'UR number differs by leading zeros. Add the patient name or DOB, or write the UR number exactly.'));
      else if (match) candidates.push({ item, match });
    }
    const exact = candidates.filter(c => c.match === 'exact');
    const normalized = candidates.filter(c => c.match === 'normalized');
    const matches = exact.length ? exact : normalized.length ? normalized : candidates;
    const ambiguous = new Set(matches.map(c => c.item.source)).size > 1;
    for (const { item, match } of matches) {
      if (ambiguous) item.errors.push(mappingError([row], 'Ambiguous mapping matches multiple source participants.'));
      if (row.source_name) {
        const names = sourceNames.get(item.source) ?? new Set();
        names.add(row.source_name);
        sourceNames.set(item.source, names);
      }
      if (match === 'normalized' || match === 'fuzzy') {
        warnings.add('A patient name or UR number matched after normalization. Verify the mapping.');
        normalizedSources.add(item.source);
        item.normalizedMatch = true;
      }
      item.rules.push(row);
    }
  }
  for (const item of items) {
    if (normalizedSources.has(item.source) && sourceNames.get(item.source)?.size > 1) {
      item.errors.push(mappingError(item.rules, 'Ambiguous normalized name mapping.'));
    }
    const labels = item.rules.filter(row => row.participant).map(row => row.participant.replace(/^sub-/, ''));
    if (new Set(labels).size > 1) item.errors.push(mappingError(item.rules, 'One source maps to multiple participants.'));
    for (const level of [0, 1, 2]) {
      const rules = item.rules.filter(row => specificity(row) === level);
      for (const field of ['participant', 'session', 'suffix', 'acq', 'run', 'include', 'deface', 'filename']) {
        const values = new Set(rules.map(row => row[field]).filter(has));
        if (values.size > 1) item.errors.push(mappingError(rules.filter(row => has(row[field])), 'Conflicting mapping rules for ' + field + '.'));
        if (values.size) item[field] = [...values][0];
      }
    }
  }
}

const seriesOrder = value => (has(value) && Number.isFinite(Number(value)) ? Number(value) : Infinity);

function numberRuns(items, validate, autoRuns) {
  const groups = new Map();
  for (const item of items) {
    if (!item.include || !item.basePath || item.filename || item.run) continue;
    const key = fold(item.basePath);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(item);
  }
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    group.sort((a, b) => fold(a.series.studyDate).localeCompare(fold(b.series.studyDate))
      || seriesOrder(a.series.seriesNumber) - seriesOrder(b.series.seriesNumber)
      || fold(a.series.seriesUid).localeCompare(fold(b.series.seriesUid))
      || a.id.localeCompare(b.id));
    group.forEach((item, index) => {
      item.run = String(index + 1);
      autoRuns.add(item);
      validate(item);
    });
  }
}

function matchesForbidden(target, forbidden, { standardSuffix = false, exactAllowed = null } = {}) {
  if (exactAllowed?.has(fold(target).trim())) return false;
  const text = compact(target);
  return forbidden.some(token => (token.length < 4 || /^\d{1,3}$/.test(token)
    ? !standardSuffix && text === token
    : text.includes(token)));
}

function matchesZeroPaddedPid(code, rawPid, exactAllowed) {
  if (!rawPid || !code) return false;
  if (exactAllowed && fold(code) === fold(rawPid)) return false;
  return matchesPaddedId(code, rawPid);
}

function checkTargets(item, forbidden, layout, checkLedger, autoRuns, exactAllowed) {
  for (const [key, prefix] of [['participant', 'sub-'], ['session', 'ses-']]) {
    if (!item[key]) continue;
    if (item[key].includes('-') && !item[key].startsWith(prefix)) throw new Error('Invalid ' + key + ' prefix.');
    item[key] = sanitizeLabel(item[key]);
  }
  for (const field of ['suffix', 'acq', 'run']) {
    if (item[field] && !/^[A-Za-z0-9]+$/.test(item[field])) throw new Error('Invalid ' + field + ' label.');
  }
  if (item.run && !/^\d+$/.test(item.run)) throw new Error('Run must be numeric.');
  if (item.filename && (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(item.filename)
    || windows.test(item.filename) || /\.[a-z][a-z0-9]*$/i.test(item.filename)
    || item.filename.endsWith('.'))) throw new Error('Invalid filename. Use a safe stem without an extension.');
  if (!['none', 'default', ...Object.keys(METHODS)].includes(item.deface)) throw new Error('Unknown deface method.');
  if (!item.participant || !item.include) return;
  if (item.series?.isUnsupportedModality) return;
  if (!item.filename && !item.suffix) throw new Error('Select a suffix or filename.');
  const { participant, session, acq, run, suffix, filename } = item;
  const rawPid = item.series?.patientId == null ? '' : String(item.series.patientId).trim();
  if (matchesZeroPaddedPid(participant, rawPid, exactAllowed)) {
    throw new Error('Source identifier in output target.');
  }
  for (const target of [participant, session, acq, filename].filter(Boolean)) {
    if (matchesForbidden(target, forbidden, { exactAllowed }) || checkLedger?.contains(target)) throw new Error('Source identifier in output target.');
  }
  if (run && !autoRuns?.has(item) && run.length >= 4 && (matchesForbidden(run, forbidden) || checkLedger?.contains(run))) {
    throw new Error('Source identifier in output target.');
  }
  const standardSuffix = Object.hasOwn(datatypes, suffix);
  if (suffix && (matchesForbidden(suffix, forbidden, { standardSuffix }) || (!standardSuffix && checkLedger?.contains(suffix)))) {
    throw new Error('Source identifier in output target.');
  }
  const subject = 'sub-' + participant;
  const visit = session && 'ses-' + session;
  const stem = filename || [subject, visit, acq && 'acq-' + acq, run && 'run-' + run, suffix].filter(Boolean).join('_');
  const directory = layout === 'flat' ? [] : [subject, visit, item.datatype].filter(Boolean);
  const candidate = sanitizePath([...directory, stem].join('/'));
  if (checkLedger?.contains(candidate, { isPath: true })) throw new Error('Source identifier in output target.');
  item.basePath = candidate;
  item.paths = ['.nii.gz', '.json', '.bval', '.bvec'].map(ext => item.basePath + ext);
  item.path = item.outputPath = item.paths[0];
}

export function buildPlan(study, mappingResult, options = {}) {
  const { layout = 'bids', ledger, unmapped = options.unmatched ?? (mappingResult ? 'stop' : 'auto') } = options;
  const allowPatientIdAsCode = options.allowPatientIdAsCode === true;
  if (!['bids', 'flat'].includes(layout) || !['auto', 'skip', 'stop'].includes(unmapped)) throw new Error('Invalid plan options.');
  const warnings = new Set([...(study.warnings ?? []), ...(mappingResult?.warnings ?? [])]);
  const rows = mappingResult?.rows ?? mappingResult?.rules ?? [];
  const forbidden = new Set();
  const rawSeeds = [...(study.ledgerSeeds ?? [])];
  const extraSeeds = [];
  const primaryPatientIds = new Set(study.series.map(series => {
    const p = study.participants?.find(part => (part.id && part.id === series.participantId) || part.series?.includes(series));
    const pid = series.patientId ?? p?.patientId;
    return pid == null || pid === '' ? '' : String(pid).trim();
  }).filter(Boolean));
  // Only exact approved primary PatientIDs are waived by allowPatientIdAsCode, never derived fragments.
  const primaryFolded = new Set([...primaryPatientIds].map(id => fold(id).trim()).filter(Boolean));
  function identity(id, name, dob, extra = {}, { fromCsv = false } = {}) {
    if (id != null && id !== '') {
      const text = String(id).trim();
      const waived = allowPatientIdAsCode && primaryFolded.has(fold(text));
      const key = fromCsv && !waived ? 'source_id' : 'PatientID';
      rawSeeds.push({ key, value: text });
      extraSeeds.push({ key, value: text });
      if (!waived) {
        for (const variant of idVariants(text)) forbidden.add(compact(variant));
      } else {
        // Allow only the exact approved primary code; derived numeric fragments stay forbidden.
        for (const variant of idVariants(text)) {
          if (fold(variant) !== fold(text)) forbidden.add(compact(variant));
        }
      }
    }
    if (extra.sourceFolder && !/^\d{1,4}$/.test(String(extra.sourceFolder).trim())
        && !GENERIC_FOLDERS.has(String(extra.sourceFolder).trim().toLowerCase())) {
      const folderText = String(extra.sourceFolder).trim();
      const waived = allowPatientIdAsCode && primaryFolded.has(fold(folderText));
      rawSeeds.push({ key: 'Path', value: folderText });
      extraSeeds.push({ key: 'Path', value: folderText });
      if (!waived) {
        forbidden.add(compact(folderText));
        for (const digits of folderText.matchAll(/\d{5,}/g)) {
          forbidden.add(digits[0]);
          const core = digits[0].replace(/^0+/, '');
          if (core.length >= 5) forbidden.add(core);
        }
      }
    }
    if (name) {
      rawSeeds.push({ key: 'PatientName', value: name });
      extraSeeds.push({ key: 'PatientName', value: name });
      forbidden.add(compact(name));
      forbidden.add(compactAscii(name));
      for (const token of name.split(/[\s^,]+/)) {
        if (token.length >= 3) {
          forbidden.add(compact(token));
          forbidden.add(compactAscii(token));
        }
        if (!/\d/.test(token)) {
          for (const part of token.split(/['\u2019\u2018`-]+/)) {
            if (part.length >= 3) {
              forbidden.add(compact(part));
              forbidden.add(compactAscii(part));
            }
          }
        }
      }
    }
    for (const value of normalizeDob(dob).displayVariants) {
      rawSeeds.push({ key: 'PatientBirthDate', value });
      extraSeeds.push({ key: 'PatientBirthDate', value });
      forbidden.add(compact(value));
    }
    if (extra.accessionNumber) {
      rawSeeds.push({ key: 'AccessionNumber', value: extra.accessionNumber });
      extraSeeds.push({ key: 'AccessionNumber', value: extra.accessionNumber });
      for (const variant of idVariants(extra.accessionNumber)) forbidden.add(compact(variant));
    }
    if (extra.studyId && !/^\d{1,3}$/.test(String(extra.studyId).trim())) {
      rawSeeds.push({ key: 'StudyID', value: extra.studyId });
      extraSeeds.push({ key: 'StudyID', value: extra.studyId });
      for (const variant of idVariants(extra.studyId)) forbidden.add(compact(variant));
    }
  }
  for (const row of rows) {
    identity(row.source_id, row.source_name, row.source_dob, { sourceFolder: row.source_folder }, { fromCsv: true });
    if (row.source_path) {
      for (const seg of String(row.source_path).split('/').slice(0, -1)) {
        if (seg && !/^\d{1,4}$/.test(seg) && !GENERIC_FOLDERS.has(seg.toLowerCase())) {
          identity(null, null, null, { sourceFolder: seg }, { fromCsv: true });
        }
      }
    }
  }
  const items = study.series.map((series, index) => {
    const p = study.participants?.find(p => (p.id && p.id === series.participantId) || p.series?.includes(series));
    const s = { ...series };
    for (const key of ['patientId', 'patientName', 'patientBirthDate']) s[key] ||= p?.[key];
    identity(s.patientId, s.patientName, s.patientBirthDate, s);
    const id = series.id ?? 's' + (index + 1);
    const choice = options.overrides?.[id];
    return {
      series: s, seriesId: s.id, source: series.participantId ?? p?.id ?? (s.patientId || 'anonymous-' + index),
      id, rules: [], errors: [...(series.errors ?? [])],
      include: choice?.include ?? !!s.defaultInclude, deface: choice?.deface ?? s.defaultDeface ?? 'none',
      suffix: s.suffix ?? '',
      datatype: s.datatype ?? 'anat', participant: '', session: '', acq: '', run: '', filename: '', paths: [],
    };
  });
  const seeds = allowPatientIdAsCode
    ? [...(study.ledgerSeeds ?? []), ...extraSeeds].filter(seed => seed.key !== 'PatientID')
    : [...(study.ledgerSeeds ?? []), ...extraSeeds];
  for (const seed of seeds) ledger?.add(seed);
  const checkLedger = ledger
    ? (allowPatientIdAsCode ? ledger.withoutPatientId(primaryPatientIds) : ledger)
    : (allowPatientIdAsCode ? createLedger(rawSeeds, { allowedPatientCodes: primaryPatientIds }) : createLedger(rawSeeds));
  forbidden.delete('');
  const prohibited = [...forbidden];
  collectRules(rows, items, warnings);
  const autoRuns = new WeakSet();
  const exactAllowed = allowPatientIdAsCode ? primaryFolded : null;
  function validate(item) {
    try {
      checkTargets(item, prohibited, layout, checkLedger, autoRuns, exactAllowed);
    } catch (error) {
      item.errors.push(mappingError(item.rules, error.message));
    }
  }
  const assigned = new Map();
  const used = new Set(items.map(item => fold(item.participant).replace(/^sub-/, '')));
  const targets = new Map();
  let next = 1;
  for (const item of items) {
    if (!item.participant) {
      if (unmapped === 'skip') item.include = false;
      else if (unmapped === 'stop') {
        if (item.include) item.errors.push('Unmapped participant — map it in the CSV or change "Participants without a CSV row".');
      } else {
        if (!assigned.has(item.source)) {
          let chosen = null;
          if (!checkLedger.contains('sub-')) {
            const rawPid = item.series?.patientId == null ? '' : String(item.series.patientId).trim();
            for (let tries = 0; tries < 10000; tries++) {
              const code = String(next++).padStart(2, '0');
              if (!used.has(code) && !forbidden.has(code)
                  && !matchesZeroPaddedPid(code, rawPid, exactAllowed)
                  && ![...primaryPatientIds].some(pid => matchesZeroPaddedPid(code, pid, exactAllowed))
                  && !checkLedger.contains(code) && !checkLedger.contains('sub-' + code)) {
                chosen = code;
                break;
              }
            }
          }
          if (!chosen) {
            item.errors.push('Automatic participant numbering is blocked because a source identifier collides with the output prefix. Use a naming CSV or Flat names.');
          } else {
            assigned.set(item.source, chosen);
          }
        }
        if (assigned.has(item.source)) item.participant = assigned.get(item.source);
      }
    }
    if (mappingResult?.format === 'clinical' && /^[A-Za-z0-9]+(?:-[A-Za-z0-9]+)+$/.test(item.participant)) {
      item.participant = item.participant.replace(/^sub-/, '').replaceAll('-', '');
    }
    if (item.suffix && item.suffix !== item.series.suffix) {
      item.datatype = Object.hasOwn(datatypes, item.suffix) ? datatypes[item.suffix] : 'other';
    }
    if (options.descriptionNames && !item.acq && item.series.description) {
      const tokens = item.series.description.split(/[^A-Za-z0-9.]+/)
        .filter(isSequenceToken)
        .filter(token => !checkLedger.contains(token));
      const acq = tokens.join('').replace(/[^A-Za-z0-9]/g, '');
      if (acq && !matchesForbidden(acq, prohibited) && !checkLedger.contains(acq)) item.acq = acq;
    }
    validate(item);
    if (item.include && item.deface === 'none' && options.allowUndefaced !== true
        && (item.series.sliceCount >= 20 || item.series.isAnatomical3D)) {
      for (const row of item.rules.filter(rule => rule.deface === 'none')) {
        item.errors.push(`CSV row ${row.rowNumber} sets deface=none; allow undefaced export explicitly or choose a defacing method.`);
      }
    }
    if (item.include && item.series.isBurnedIn) item.errors.push('Burned-in annotation.');
    if (item.include && item.series.incompleteHeader) item.errors.push('Incomplete DICOM header.');
    if (item.include && item.series.isUnsupportedModality) {
      item.errors.push(mappingError(item.rules, item.series.holdReason || 'Unsupported modality.'));
    }
    if (item.include && item.deface !== 'none' && !item.series.isUnsupportedModality && !supportsDefacing(item.series)) {
      item.errors.push(mappingError(item.rules.filter(rule => has(rule.deface)), 'Defacing supports MRI only; set deface=none for CT, PET and NM series.'));
    }
    if (!item.participant) continue;
    const target = fold(item.participant);
    const others = targets.get(target) ?? [];
    for (const other of others) {
      if (other.source !== item.source && (!item.session || !other.session || fold(other.session) === fold(item.session))) {
        item.errors.push(mappingError([...other.rules, ...item.rules], 'Multiple sources map to one participant without distinct sessions.'));
        break;
      }
    }
    others.push(item);
    targets.set(target, others);
  }
  const bySource = new Map();
  for (const item of items) {
    if (!item.participant) continue;
    if (bySource.has(item.source) && bySource.get(item.source) !== item.participant) {
      item.errors.push(mappingError(item.rules, 'One source maps to multiple participants.'));
    }
    bySource.set(item.source, item.participant);
  }
  numberRuns(items, validate, autoRuns);
  const collisions = detectCollisions(items);
  const heldSeries = items.filter(item => !item.include && item.errors.length);
  if (heldSeries.length) {
    warnings.add(`${heldSeries.length} conflicting or unsafe series held and left out.`);
  }
  const activeErrors = items.flatMap(item =>
    item.include ? item.errors : item.errors.filter(error => error.startsWith('CSV row ') || error.startsWith('Unmapped participant')));
  const studyLevel = study.fatalErrors ?? (heldSeries.length && items.some(item => item.include) ? [] : study.errors ?? []);
  const errors = [...new Set([...studyLevel, ...activeErrors])];
  if (collisions.length) {
    const paths = new Set(collisions.map(fold));
    const rules = items.filter(item => item.paths.some(path => paths.has(fold(path)))).flatMap(item => item.rules);
    errors.push(mappingError(rules, 'Output path collision. Assign distinct sessions, runs or filenames.'));
  }
  const usedRules = new Set(items.flatMap(item => item.rules));
  const unusedRuleRows = rows.filter(row => !usedRules.has(row)).map(row => row.rowNumber);
  return {
    items, errors, blockingErrors: errors, warnings: [...warnings], collisions, unusedRuleRows,
    layout, allowPatientIdAsCode, datasetName: options.datasetName, ledgerSeeds: seeds, valid: !errors.length,
  };
}
