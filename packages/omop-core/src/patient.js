import { GENDER_LABELS } from './schema.js';
import { buildConceptLookup, tableAccessor } from './loader.js';
import { daysBetween, formatIsoDate, normalizeId, parseIsoDate, toCsv } from './privacy.js';

const TIMELINE_SOURCES = [
  { table: 'visit_occurrence', domain: 'Visit', conceptCol: 'visit_concept_id', startCol: 'visit_start_date', endCol: 'visit_end_date' },
  { table: 'condition_occurrence', domain: 'Condition', conceptCol: 'condition_concept_id', startCol: 'condition_start_date', endCol: 'condition_end_date' },
  { table: 'drug_era', domain: 'Drug Era', conceptCol: 'drug_concept_id', startCol: 'drug_era_start_date', endCol: 'drug_era_end_date' },
  { table: 'drug_exposure', domain: 'Drug', conceptCol: 'drug_concept_id', startCol: 'drug_exposure_start_date', endCol: 'drug_exposure_end_date', detailCols: ['days_supply', 'quantity'] },
  { table: 'procedure_occurrence', domain: 'Procedure', conceptCol: 'procedure_concept_id', startCol: 'procedure_date', endCol: 'procedure_end_date' },
  { table: 'measurement', domain: 'Measurement', conceptCol: 'measurement_concept_id', startCol: 'measurement_date', endCol: null, detailCols: ['value_as_number', 'unit_source_value'] },
  { table: 'observation', domain: 'Observation', conceptCol: 'observation_concept_id', startCol: 'observation_date', endCol: null, detailCols: ['value_as_number', 'value_as_string'] },
  { table: 'death', domain: 'Death', conceptCol: 'cause_concept_id', startCol: 'death_date', endCol: null },
];

export function listPersonIds(tables, limit = 500) {
  const person = tableAccessor(tables.person);
  if (!person) return [];
  const pIdx = person.index('person_id');
  if (pIdx < 0) return [];
  const ids = [];
  for (const r of person.rows) {
    if (r[pIdx] !== null) ids.push(String(r[pIdx]));
  }
  ids.sort((a, b) => {
    const na = Number(a);
    const nb = Number(b);
    return Number.isFinite(na) && Number.isFinite(nb) ? na - nb : a.localeCompare(b);
  });
  return ids.slice(0, limit);
}

/**
 * Construct a unified longitudinal clinical timeline for one OMOP person_id.
 * Day 0 is computed from ALL unfiltered events before applying any domain filter so
 * switching domains never shifts Day 0. When truncating to maxEvents for the plot,
 * events closest to Day 0 are prioritized.
 */
export function buildPatientTimeline(bundle, {
  personId = '',
  indexConceptId = '',
  cohortDefinitionId = '',
  domains = 'all',
  maxEvents = 1000,
} = {}) {
  const { tables } = bundle;
  const person = tableAccessor(tables.person);
  if (!person || !person.rows.length) {
    throw new Error('OMOP person table is required to inspect patient timelines.');
  }
  const concepts = buildConceptLookup(tables);
  const pIdx = person.index('person_id');
  const gIdx = person.index('gender_concept_id');
  const yIdx = person.index('year_of_birth');

  const requestedId = normalizeId(personId) ?? '';
  let personRow = null;
  if (requestedId) {
    personRow = person.rows.find(r => r[pIdx] !== null && String(r[pIdx]) === requestedId) ?? null;
    if (!personRow) throw new Error('Requested person_id was not found in the person table.');
  } else {
    personRow = person.rows.find(r => r[pIdx] !== null) ?? person.rows[0];
  }
  const pid = String(personRow[pIdx]);
  const genderCode = gIdx >= 0 ? Number(personRow[gIdx] ?? 0) : 0;
  const genderLabel = GENDER_LABELS[genderCode] ?? `Concept ${genderCode}`;
  const birthYear = yIdx >= 0 && personRow[yIdx] !== null ? Number(personRow[yIdx]) : null;

  const obsPeriods = [];
  const obsTable = tableAccessor(tables.observation_period);
  if (obsTable) {
    const opP = obsTable.index('person_id');
    const opS = obsTable.index('observation_period_start_date');
    const opE = obsTable.index('observation_period_end_date');
    for (const r of obsTable.rows) {
      if (r[opP] === null || String(r[opP]) !== pid) continue;
      const s = parseIsoDate(r[opS]);
      const e = parseIsoDate(r[opE]);
      if (s !== null) obsPeriods.push([s, e ?? s]);
    }
    obsPeriods.sort((a, b) => a[0] - b[0]);
  }

  let cohortIndexMs = null;
  const warnings = [];
  const cohortTable = tableAccessor(tables.cohort);
  if (cohortTable && cohortTable.rows.length) {
    const sIdx = cohortTable.index('subject_id');
    const dIdx = cohortTable.index('cohort_start_date');
    const defIdx = cohortTable.index('cohort_definition_id');
    const requestedCohortId = normalizeId(cohortDefinitionId);
    if (sIdx >= 0 && dIdx >= 0) {
      const seenDefs = new Set();
      for (const r of cohortTable.rows) {
        if (r[sIdx] === null || String(r[sIdx]) !== pid) continue;
        const defId = defIdx >= 0 ? normalizeId(r[defIdx]) : null;
        if (defId) seenDefs.add(defId);
        if (requestedCohortId && defId !== requestedCohortId) continue;
        const ms = parseIsoDate(r[dIdx]);
        if (ms !== null && (cohortIndexMs === null || ms < cohortIndexMs)) cohortIndexMs = ms;
      }
      if (!requestedCohortId && seenDefs.size > 1) {
        warnings.push(`Cohort table has multiple cohort_definition_id entries (${[...seenDefs].join(', ')}); using earliest cohort_start_date.`);
      }
    }
  }

  // Collect ALL unfiltered clinical events first so Day 0 stays invariant under domain filtering.
  const allEvents = [];
  for (const src of TIMELINE_SOURCES) {
    const acc = tableAccessor(tables[src.table]);
    if (!acc) continue;
    const idCol = acc.index('person_id');
    const cCol = acc.index(src.conceptCol);
    const sCol = acc.index(src.startCol);
    const eCol = src.endCol ? acc.index(src.endCol) : -1;
    if (idCol < 0 || sCol < 0) continue;

    for (const r of acc.rows) {
      if (r[idCol] === null || String(r[idCol]) !== pid) continue;
      const startMs = parseIsoDate(r[sCol]);
      if (startMs === null) continue;
      const endMs = eCol >= 0 ? (parseIsoDate(r[eCol]) ?? startMs) : startMs;
      const cid = cCol >= 0 && r[cCol] !== null ? String(r[cCol]) : '0';
      const conceptName = concepts.get(cid)?.concept_name ?? (cid === '0' ? 'Unmapped (0)' : `Concept ${cid}`);
      const detailParts = [];
      for (const dc of src.detailCols ?? []) {
        const di = acc.index(dc);
        if (di >= 0 && r[di] !== null) detailParts.push(`${dc}=${r[di]}`);
      }
      allEvents.push({
        startMs,
        endMs,
        domain: src.domain,
        table: src.table,
        conceptId: cid,
        conceptName,
        detail: detailParts.join('; '),
      });
    }
  }
  allEvents.sort((a, b) => a.startMs - b.startMs || a.domain.localeCompare(b.domain));

  let indexMs = null;
  let indexSource = 'first_event';
  let indexSourceLabel = 'first event';
  const indexCid = normalizeId(indexConceptId) ?? '';
  if (indexCid) {
    const match = allEvents.find(ev => ev.conceptId === indexCid);
    if (match) {
      indexMs = match.startMs;
      indexSource = `concept_${indexCid}`;
      const resolvedName = concepts.get(indexCid)?.concept_name;
      indexSourceLabel = resolvedName ? `${resolvedName} (${indexCid})` : `concept ${indexCid}`;
    } else {
      warnings.push(`Index concept_id ${indexCid} was not observed for this patient; falling back to default Day 0.`);
    }
  }
  if (indexMs === null && cohortIndexMs !== null) {
    indexMs = cohortIndexMs;
    indexSource = 'cohort_start_date';
    indexSourceLabel = 'cohort start date';
  }
  if (indexMs === null && allEvents.length) {
    indexMs = allEvents[0].startMs;
    indexSource = 'first_event';
    indexSourceLabel = 'first event';
  }

  const allowedDomain = String(domains ?? 'all').toLowerCase();
  const events = allowedDomain === 'all'
    ? allEvents
    : allEvents.filter(ev => ev.domain.toLowerCase() === allowedDomain);

  const domainCounts = new Map();
  for (const ev of events) {
    domainCounts.set(ev.domain, (domainCounts.get(ev.domain) ?? 0) + 1);
  }

  const maxCap = Math.max(1, Number(maxEvents) || 1000);
  // Prioritize events nearest Day 0 when truncating the visual timeline so index-adjacent history is preserved.
  const plottedEvents = events.length <= maxCap
    ? events
    : [...events]
        .sort((a, b) => {
          const da = indexMs !== null ? Math.abs(daysBetween(indexMs, a.startMs)) : 0;
          const db = indexMs !== null ? Math.abs(daysBetween(indexMs, b.startMs)) : 0;
          return da - db || a.startMs - b.startMs;
        })
        .slice(0, maxCap)
        .sort((a, b) => a.startMs - b.startMs);

  const headers = ['day_from_index', 'event_date', 'end_date', 'domain', 'concept_id', 'concept_name', 'detail'];
  const allRows = events.map(ev => [
    indexMs !== null ? daysBetween(indexMs, ev.startMs) : '',
    formatIsoDate(ev.startMs),
    formatIsoDate(ev.endMs),
    ev.domain,
    ev.conceptId,
    ev.conceptName,
    ev.detail,
  ]);

  const tracks = ['Visit', 'Condition', 'Drug Era', 'Drug', 'Procedure', 'Measurement', 'Observation', 'Death']
    .filter(track => domainCounts.has(track));

  const timelinePoints = plottedEvents.map(ev => {
    const day = indexMs !== null ? daysBetween(indexMs, ev.startMs) : 0;
    const endDay = indexMs !== null ? daysBetween(indexMs, ev.endMs) : 0;
    return {
      track: ev.domain,
      day,
      endDay,
      date: formatIsoDate(ev.startMs),
      label: `${ev.domain}: ${ev.conceptName} (${formatIsoDate(ev.startMs)}, Day ${day})`,
    };
  });

  const ageAtIndex = (birthYear !== null && indexMs !== null)
    ? new Date(indexMs).getUTCFullYear() - birthYear
    : null;

  return {
    headers,
    rows: allRows.slice(0, 500),
    count: events.length,
    csv: toCsv(headers, allRows, { spreadsheetSafe: true }),
    transferCsv: toCsv(headers, allRows, { spreadsheetSafe: false }),
    stats: {
      'Gender': genderLabel,
      'Birth Year': birthYear !== null ? String(birthYear) : '—',
      'Age at Index': ageAtIndex !== null ? `${ageAtIndex} y` : '—',
      'Index Date': indexMs !== null ? formatIsoDate(indexMs) : '—',
      'Clinical Events': events.length,
      'Domains': tracks.length,
    },
    details: {
      selectedRowIndex: person.rows.indexOf(personRow),
      gender: genderLabel,
      birthYear,
      ageAtIndex,
      indexDate: indexMs !== null ? formatIsoDate(indexMs) : null,
      indexSource,
      indexSourceLabel,
      observationPeriods: obsPeriods.map(([s, e]) => `${formatIsoDate(s)} to ${formatIsoDate(e)}`),
      domainCounts: Object.fromEntries(domainCounts),
      truncatedTo: plottedEvents.length,
      warnings,
    },
    plot: timelinePoints.length
      ? {
          kind: 'timeline',
          title: 'Chronological clinical timeline (days from index)',
          tracks,
          points: timelinePoints,
        }
      : null,
    note: events.length
      ? `Showing ${plottedEvents.length} of ${events.length} chronological events across ${tracks.length} domain(s) (Day 0 = ${indexSourceLabel}).${warnings.length ? ` ${warnings.join(' ')}` : ''}`
      : 'No clinical events recorded for this person under the selected domain filter.',
  };
}
