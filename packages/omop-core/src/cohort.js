import { buildConceptLookup, tableAccessor } from './loader.js';
import {
  daysBetween,
  formatIsoDate,
  formatSuppressedPercent,
  isSuppressedCount,
  parseIsoDate,
  suppressSmallCell,
  toCsv,
} from './privacy.js';

const DOMAIN_CONFIG = {
  drug_era: { table: 'drug_era', conceptCol: 'drug_concept_id', startCol: 'drug_era_start_date', endCol: 'drug_era_end_date', circeKey: 'DrugEra' },
  drug_exposure: { table: 'drug_exposure', conceptCol: 'drug_concept_id', startCol: 'drug_exposure_start_date', endCol: 'drug_exposure_end_date', circeKey: 'DrugExposure' },
  condition_occurrence: { table: 'condition_occurrence', conceptCol: 'condition_concept_id', startCol: 'condition_start_date', endCol: 'condition_end_date', circeKey: 'ConditionOccurrence' },
  condition_era: { table: 'condition_era', conceptCol: 'condition_concept_id', startCol: 'condition_era_start_date', endCol: 'condition_era_end_date', circeKey: 'ConditionEra' },
  procedure_occurrence: { table: 'procedure_occurrence', conceptCol: 'procedure_concept_id', startCol: 'procedure_date', endCol: 'procedure_end_date', circeKey: 'ProcedureOccurrence' },
  measurement: { table: 'measurement', conceptCol: 'measurement_concept_id', startCol: 'measurement_date', endCol: null, circeKey: 'Measurement' },
  visit_occurrence: { table: 'visit_occurrence', conceptCol: 'visit_concept_id', startCol: 'visit_start_date', endCol: 'visit_end_date', circeKey: 'VisitOccurrence' },
};

const CIRCE_KEY_TO_DOMAIN = Object.fromEntries(
  Object.entries(DOMAIN_CONFIG).map(([domain, cfg]) => [cfg.circeKey, domain]),
);

const SUPPORTED_CRITERION_KEYS = new Set(['CodesetId', 'First']);
const DAY_MS = 86_400_000;

export function parseIdList(text) {
  if (Array.isArray(text)) return [...new Set(text.map(Number).filter(n => Number.isInteger(n) && n > 0))];
  if (!text) return [];
  return [...new Set(
    String(text)
      .split(/[\s,;]+/)
      .map(s => Number(s.trim()))
      .filter(n => Number.isInteger(n) && n > 0),
  )];
}

export function expandValidIds(tables, seedIds, includeDescendants = true, warnings = null) {
  const exp = expandConceptSetWithStatus(tables, seedIds, { includeDescendants, includeMapped: false });
  if (exp.warning && warnings && !warnings.includes(exp.warning)) {
    warnings.push(exp.warning);
  }
  return exp.ids;
}

export function getConceptAncestorStatus(tables) {
  const anc = tableAccessor(tables?.concept_ancestor);
  if (!anc) return { available: false, reason: 'missing' };
  if (!anc.rows.length) return { available: false, reason: 'empty' };
  if (anc.index('ancestor_concept_id') < 0 || anc.index('descendant_concept_id') < 0) {
    return { available: false, reason: 'missing_columns' };
  }
  return { available: true, reason: null };
}

export function formatMissingConceptAncestorWarning(
  status,
  context = 'descendant concepts could not be expanded (exact seed concept_ids only)',
) {
  if (!status || status.available) return null;
  const detail = status.reason === 'empty'
    ? 'concept_ancestor table is empty'
    : (status.reason === 'missing_columns'
        ? 'concept_ancestor table is missing ancestor_concept_id or descendant_concept_id columns'
        : 'concept_ancestor table is missing');
  return `Warning: ${detail}; ${context}.`;
}

export function expandConceptSetWithStatus(tables, seedIds, { includeDescendants = true, includeMapped = false } = {}) {
  const seeds = [...(seedIds ?? [])].map(Number).filter(n => Number.isFinite(n) && n >= 0);
  const result = new Set(seeds);
  const ancStatus = getConceptAncestorStatus(tables);
  let warning = null;
  if (!seeds.length) return { ids: result, warning, ancestorAvailable: ancStatus.available };
  const positiveSeeds = seeds.filter(n => n > 0);
  if (includeDescendants && positiveSeeds.length) {
    if (!ancStatus.available) {
      warning = formatMissingConceptAncestorWarning(ancStatus);
    } else {
      const anc = tableAccessor(tables.concept_ancestor);
      const concept = tableAccessor(tables.concept);
      const invalidIds = new Set();
      if (concept) {
        const idIdx = concept.index('concept_id');
        const invIdx = concept.index('invalid_reason');
        if (idIdx >= 0 && invIdx >= 0) {
          for (const r of concept.rows) {
            if (r[invIdx]) invalidIds.add(Number(r[idIdx]));
          }
        }
      }
      const aIdx = anc.index('ancestor_concept_id');
      const dIdx = anc.index('descendant_concept_id');
      for (const r of anc.rows) {
        const ancId = Number(r[aIdx]);
        if (ancId > 0 && result.has(ancId)) {
          const d = Number(r[dIdx]);
          if (Number.isFinite(d) && !invalidIds.has(d)) result.add(d);
        }
      }
    }
  }
  if (includeMapped && positiveSeeds.length) {
    const rel = tableAccessor(tables.concept_relationship);
    if (rel) {
      const c1 = rel.index('concept_id_1');
      const c2 = rel.index('concept_id_2');
      const rIdx = rel.index('relationship_id');
      const invIdx = rel.index('invalid_reason');
      if (c1 >= 0 && c2 >= 0 && rIdx >= 0) {
        const snapshot = new Set([...result].filter(n => n > 0));
        for (const r of rel.rows) {
          if (r[rIdx] !== 'Maps to') continue;
          if (invIdx >= 0 && r[invIdx]) continue;
          if (snapshot.has(Number(r[c2]))) {
            const src = Number(r[c1]);
            if (Number.isFinite(src)) result.add(src);
          }
        }
      }
    }
  }
  return { ids: result, warning, ancestorAvailable: ancStatus.available };
}

function unwrapCirceDefinition(data) {
  if (!data || typeof data !== 'object') return null;
  if (data.PrimaryCriteria && Array.isArray(data.PrimaryCriteria.CriteriaList)) {
    return data;
  }
  let expr = data.expression;
  if (typeof expr === 'string') {
    try {
      expr = JSON.parse(expr);
    } catch {
      return null;
    }
  }
  if (expr && typeof expr === 'object' && expr.PrimaryCriteria && Array.isArray(expr.PrimaryCriteria.CriteriaList)) {
    return expr;
  }
  return null;
}

function extractCirceArtifact(jsonArtifacts) {
  for (const artifact of jsonArtifacts ?? []) {
    const definition = unwrapCirceDefinition(artifact.data);
    if (definition) {
      return { name: artifact.name, definition };
    }
  }
  return null;
}

function resolveCirceConceptSet(tables, conceptSets, codesetId, warnings = null) {
  const cs = (conceptSets ?? []).find(item => item.id === codesetId);
  if (!cs?.expression?.items) return new Set();
  const includedEntries = [];
  const included = new Set();
  const excludedBase = new Set();
  const excludedMapped = new Set();
  const pushWarning = msg => {
    if (msg && warnings && !warnings.includes(msg)) warnings.push(msg);
  };
  for (const item of cs.expression.items) {
    const id = Number(item.concept?.CONCEPT_ID ?? item.concept?.concept_id);
    if (!Number.isInteger(id) || id < 0) continue;
    const baseExp = expandConceptSetWithStatus(tables, [id], {
      includeDescendants: Boolean(item.includeDescendants),
      includeMapped: false,
    });
    pushWarning(baseExp.warning);
    const base = baseExp.ids;
    if (item.isExcluded) {
      for (const cid of base) excludedBase.add(cid);
      if (item.includeMapped) {
        for (const cid of expandConceptSetWithStatus(tables, [...base], { includeDescendants: false, includeMapped: true }).ids) {
          if (!base.has(cid)) excludedMapped.add(cid);
        }
      }
    } else {
      includedEntries.push({ item, base });
      for (const cid of base) included.add(cid);
    }
  }
  for (const cid of excludedBase) included.delete(cid);
  for (const { item, base } of includedEntries) {
    if (!item.includeMapped) continue;
    const surviving = [...base].filter(cid => included.has(cid));
    if (!surviving.length) continue;
    for (const cid of expandConceptSetWithStatus(tables, surviving, { includeDescendants: false, includeMapped: true }).ids) {
      if (!excludedBase.has(cid) && !excludedMapped.has(cid)) included.add(cid);
    }
  }
  for (const cid of excludedMapped) included.delete(cid);
  return included;
}

function isActiveFieldValue(val) {
  if (val === undefined || val === null || val === false) return false;
  if (Array.isArray(val) && val.length === 0) return false;
  return true;
}

function warnUnsupportedCriterionKeys(body, contextLabel, warnings) {
  for (const key of Object.keys(body ?? {})) {
    if (!SUPPORTED_CRITERION_KEYS.has(key) && isActiveFieldValue(body[key])) {
      warnings.push(`Circe ${contextLabel}.${key} is not evaluated in browser mode.`);
    }
  }
}

function normalizeLimitType(raw, fallback = 'First') {
  const val = String(raw ?? fallback).trim().toLowerCase();
  if (val === 'all') return 'All';
  if (val === 'last') return 'Last';
  return 'First';
}

function applyPersonLimit(events, limitType) {
  if (limitType === 'All' || !events.length) return events;
  if (limitType === 'First') {
    const seen = new Set();
    const out = [];
    for (const ev of events) {
      if (seen.has(ev.pid)) continue;
      seen.add(ev.pid);
      out.push(ev);
    }
    return out;
  }
  // 'Last': keep the latest qualifying event per person
  const lastByPerson = new Map();
  for (const ev of events) {
    lastByPerson.set(ev.pid, ev);
  }
  return [...lastByPerson.values()];
}

function parseCirceDefinition(tables, circe) {
  const warnings = [];
  const primary = circe.PrimaryCriteria;
  const criterion = primary.CriteriaList?.[0];
  if (!criterion) throw new Error('Circe JSON PrimaryCriteria.CriteriaList is empty.');
  if (primary.CriteriaList.length > 1) {
    warnings.push(`Circe PrimaryCriteria has ${primary.CriteriaList.length} entries; evaluating only entry 1.`);
  }
  const circeKey = Object.keys(criterion)[0];
  const entryDomain = CIRCE_KEY_TO_DOMAIN[circeKey];
  if (!entryDomain) {
    throw new Error(`Unsupported Circe primary domain: ${circeKey}.`);
  }
  const entryBody = criterion[circeKey] ?? {};
  warnUnsupportedCriterionKeys(entryBody, `PrimaryCriteria.${circeKey}`, warnings);

  const entryHasCodeset = entryBody.CodesetId !== undefined && entryBody.CodesetId !== null;
  const entryAnyConcept = !entryHasCodeset;
  const entryCodesetId = entryHasCodeset ? entryBody.CodesetId : null;
  const entryConceptSet = entryHasCodeset
    ? resolveCirceConceptSet(tables, circe.ConceptSets, entryBody.CodesetId, warnings)
    : new Set();
  const priorObsDays = Math.max(0, Number(primary.ObservationWindow?.PriorDays ?? 0));
  const postObsDays = Math.max(0, Number(primary.ObservationWindow?.PostDays ?? 0));
  const entryFirstInHistory = Boolean(entryBody.First);
  const addCrit = circe.AdditionalCriteria;
  const hasAdditionalCriteria = addCrit !== null && addCrit !== undefined;
  const primaryLimitType = normalizeLimitType(primary.PrimaryCriteriaLimit?.Type, 'First');
  // In OHDSI Circe (CohortExpressionQueryBuilder.java), QualifiedLimit applies whenever AdditionalCriteria is non-null, even if its lists are empty.
  const qualifiedLimitType = hasAdditionalCriteria
    ? normalizeLimitType(circe.QualifiedLimit?.Type, 'First')
    : 'All';
  const expressionLimitType = normalizeLimitType(circe.ExpressionLimit?.Type, 'All');
  const eraPadDays = Math.max(0, Number(circe.CollapseSettings?.EraPad ?? 0));

  let censorWindowStartMs = null;
  let censorWindowEndMs = null;
  const cw = circe.CensorWindow;
  if (cw && typeof cw === 'object') {
    if (cw.StartDate !== undefined && cw.StartDate !== null && String(cw.StartDate).trim() !== '') {
      const parsedStart = parseIsoDate(cw.StartDate);
      if (parsedStart !== null) censorWindowStartMs = parsedStart;
      else warnings.push(`Circe CensorWindow.StartDate ("${cw.StartDate}") could not be parsed as an ISO date.`);
    }
    if (cw.EndDate !== undefined && cw.EndDate !== null && String(cw.EndDate).trim() !== '') {
      const parsedEnd = parseIsoDate(cw.EndDate);
      if (parsedEnd !== null) censorWindowEndMs = parsedEnd;
      else warnings.push(`Circe CensorWindow.EndDate ("${cw.EndDate}") could not be parsed as an ISO date.`);
    }
  }

  let circeMinAge = null;
  let circeMaxAge = null;
  const circeExcludedAgeRanges = [];
  const parseCirceNum = raw => {
    if (typeof raw === 'number') return Number.isFinite(raw) ? raw : null;
    if (typeof raw === 'string') {
      const trimmed = raw.trim();
      if (!trimmed) return null;
      const n = Number(trimmed);
      return Number.isFinite(n) ? n : null;
    }
    return null;
  };
  let hasUnsupportedAdditional = false;
  if (addCrit) {
    if (addCrit.CriteriaList?.length || addCrit.Groups?.length) hasUnsupportedAdditional = true;
    const demoList = addCrit.DemographicCriteriaList ?? [];
    const addType = String(addCrit.Type ?? 'ALL').trim().toUpperCase();
    if (demoList.length && addType !== 'ALL') {
      hasUnsupportedAdditional = true;
    } else {
      for (const demo of demoList) {
        const keys = Object.keys(demo ?? {}).filter(k => isActiveFieldValue(demo[k]));
        if (keys.some(k => k !== 'Age')) hasUnsupportedAdditional = true;
        if (demo?.Age) {
          const op = String(demo.Age.Op ?? '').trim().toLowerCase();
          const val = parseCirceNum(demo.Age.Value);
          const ext = parseCirceNum(demo.Age.Extent);
          if (op === 'bt' && val !== null && ext !== null) {
            const lo = Math.min(val, ext);
            const hi = Math.max(val, ext);
            circeMinAge = circeMinAge === null ? lo : Math.max(circeMinAge, lo);
            circeMaxAge = circeMaxAge === null ? hi : Math.min(circeMaxAge, hi);
          } else if (op === '!bt' && val !== null && ext !== null) {
            circeExcludedAgeRanges.push({ lo: Math.min(val, ext), hi: Math.max(val, ext) });
          } else if (op === 'gte' && val !== null) {
            circeMinAge = circeMinAge === null ? val : Math.max(circeMinAge, val);
          } else if (op === 'gt' && val !== null) {
            circeMinAge = circeMinAge === null ? val + 1 : Math.max(circeMinAge, val + 1);
          } else if (op === 'lte' && val !== null) {
            circeMaxAge = circeMaxAge === null ? val : Math.min(circeMaxAge, val);
          } else if (op === 'lt' && val !== null) {
            circeMaxAge = circeMaxAge === null ? val - 1 : Math.min(circeMaxAge, val - 1);
          } else if (op === 'eq' && val !== null) {
            circeMinAge = circeMinAge === null ? val : Math.max(circeMinAge, val);
            circeMaxAge = circeMaxAge === null ? val : Math.min(circeMaxAge, val);
          } else {
            hasUnsupportedAdditional = true;
          }
        }
      }
    }
  }
  if (hasUnsupportedAdditional) {
    warnings.push('Circe AdditionalCriteria is not evaluated in browser mode.');
  }
  if (circe.CensoringCriteria?.length) {
    warnings.push('Circe CensoringCriteria is not evaluated in browser mode.');
  }

  let inclusionDomain = null;
  let inclusionConceptSet = new Set();
  let inclusionAnyConcept = false;
  let inclusionWindowStart = -Infinity;
  let inclusionWindowEnd = Infinity;
  let inclusionOccurrenceType = 2; // 0 = exact, 1 = at most, 2 = at least
  let inclusionOccurrenceCount = 1;
  let inclusionGroupType = 'ALL'; // ALL | ANY | AT_LEAST | AT_MOST
  let inclusionGroupCount = 0;
  let inclusionIgnoreObsPeriod = false;
  let inclusionActive = false;

  const firstRule = circe.InclusionRules?.[0];
  if (firstRule?.expression) {
    const expr = firstRule.expression;
    inclusionGroupType = String(expr.Type ?? 'ALL').trim().toUpperCase();
    inclusionGroupCount = Number(expr.Count ?? 0);
    if ((expr.CriteriaList?.length ?? 0) > 1) {
      warnings.push(`Circe InclusionRule 1 has ${expr.CriteriaList.length} criteria; evaluating only criterion 1.`);
    }
    if (expr.DemographicCriteriaList?.length) {
      warnings.push('Circe InclusionRule DemographicCriteriaList is not evaluated in browser mode.');
    }
    if (expr.Groups?.length) {
      warnings.push('Circe InclusionRule nested Groups are not evaluated in browser mode.');
    }
    const corr = expr.CriteriaList?.[0];
    if (corr?.Criteria) {
      const k = Object.keys(corr.Criteria)[0];
      const dom = CIRCE_KEY_TO_DOMAIN[k];
      if (dom) {
        inclusionActive = true;
        inclusionDomain = dom;
        const body = corr.Criteria[k] ?? {};
        warnUnsupportedCriterionKeys(body, `InclusionRule.${k}`, warnings);
        if (body.First) {
          warnings.push(`Circe InclusionRule.${k}.First is not evaluated in browser mode.`);
        }
        if (corr.RestrictVisit) {
          warnings.push('Circe InclusionRule.RestrictVisit is not evaluated in browser mode.');
        }
        if (corr.EndWindow && (corr.EndWindow.Start || corr.EndWindow.End)) {
          warnings.push('Circe InclusionRule.EndWindow is not evaluated in browser mode.');
        }
        if (corr.StartWindow?.UseEventEnd) {
          warnings.push('Circe InclusionRule.StartWindow.UseEventEnd is not evaluated in browser mode.');
        }
        if (corr.StartWindow?.UseIndexEnd) {
          warnings.push('Circe InclusionRule.StartWindow.UseIndexEnd is not evaluated in browser mode.');
        }
        if (corr.Occurrence?.IsDistinct) {
          warnings.push('Circe InclusionRule.Occurrence.IsDistinct is not evaluated in browser mode.');
        }
        inclusionIgnoreObsPeriod = Boolean(corr.IgnoreObservationPeriod);
        const inclusionHasCodeset = body.CodesetId !== undefined && body.CodesetId !== null;
        inclusionAnyConcept = !inclusionHasCodeset;
        inclusionConceptSet = inclusionHasCodeset
          ? resolveCirceConceptSet(tables, circe.ConceptSets, body.CodesetId, warnings)
          : new Set();
        const sw = corr.StartWindow;
        inclusionWindowStart = (sw?.Start?.Days !== undefined && sw?.Start?.Days !== null)
          ? (sw.Start.Coeff ?? -1) * Number(sw.Start.Days)
          : -Infinity;
        inclusionWindowEnd = (sw?.End?.Days !== undefined && sw?.End?.Days !== null)
          ? (sw.End.Coeff ?? 1) * Number(sw.End.Days)
          : Infinity;
        inclusionOccurrenceType = Number(corr.Occurrence?.Type ?? 2);
        inclusionOccurrenceCount = Number(corr.Occurrence?.Count ?? 1);
      } else {
        warnings.push(`Unsupported Circe inclusion domain: ${k}.`);
      }
    }
  }
  if ((circe.InclusionRules?.length ?? 0) > 1) {
    warnings.push(`Circe JSON defines ${circe.InclusionRules.length} inclusion rules; evaluating only rule 1.`);
  }

  let exitStrategy = 'observation_period';
  let fixedExitDays = 365;
  if (circe.EndStrategy?.DateOffset) {
    const df = circe.EndStrategy.DateOffset.DateField ?? 'StartDate';
    const offset = Number(circe.EndStrategy.DateOffset.Offset ?? 0);
    if (df === 'EndDate' && offset === 0) {
      exitStrategy = 'event_end';
    } else if (df === 'StartDate') {
      exitStrategy = 'fixed_days';
      fixedExitDays = Math.max(0, offset);
    } else {
      exitStrategy = 'event_end';
      warnings.push(`Circe EndStrategy.DateOffset (${df} + ${offset}d) approximated as event_end.`);
    }
  } else if (circe.EndStrategy?.CustomEra) {
    exitStrategy = 'event_end';
    warnings.push('Circe EndStrategy.CustomEra approximated as event_end (gap days/era collapse not applied).');
  }

  return {
    source: 'circe',
    entryDomain,
    entryConcepts: [...entryConceptSet],
    entryConceptSet,
    entryAnyConcept,
    entryCodesetId,
    circePreResolved: true,
    entryFirstInHistory,
    minAge: circeMinAge,
    maxAge: circeMaxAge,
    excludedAgeRanges: circeExcludedAgeRanges,
    priorObsDays,
    postObsDays,
    primaryLimitType,
    qualifiedLimitType,
    expressionLimitType,
    eraPadDays,
    censorWindowStartMs,
    censorWindowEndMs,
    inclusionActive,
    inclusionDomain,
    inclusionConcepts: [...inclusionConceptSet],
    inclusionConceptSet,
    inclusionAnyConcept,
    inclusionWindowStart,
    inclusionWindowEnd,
    inclusionOccurrenceType,
    inclusionOccurrenceCount,
    inclusionGroupType,
    inclusionGroupCount,
    inclusionIgnoreObsPeriod,
    exitStrategy,
    fixedExitDays,
    warnings,
  };
}

function matchesOccurrence(count, type, target) {
  if (type === 0) return count === target;
  if (type === 1) return count <= target;
  return count >= target;
}

/**
 * Evaluate a Circe CriteriaGroup wrapper (ALL / ANY / AT_LEAST / AT_MOST) over a single criterion result.
 * Notably, ATLAS encodes exclusion rules as `{ Type: 'AT_MOST', Count: 0 }` wrapping a positive criterion.
 */
function matchesGroup(criterionPassed, groupType, groupCount) {
  const matchedCriteriaCount = criterionPassed ? 1 : 0;
  if (groupType === 'AT_MOST') return matchedCriteriaCount <= groupCount;
  if (groupType === 'AT_LEAST') return matchedCriteriaCount >= groupCount;
  return matchedCriteriaCount >= 1;
}

function isGroupNegated(groupType, groupCount) {
  return groupType === 'AT_MOST' && groupCount === 0;
}

function isGroupTautology(groupType, groupCount) {
  return (groupType === 'AT_MOST' && groupCount >= 1) || (groupType === 'AT_LEAST' && groupCount <= 0);
}

function isGroupImpossible(groupType, groupCount) {
  return (groupType === 'AT_MOST' && groupCount < 0) || (groupType === 'AT_LEAST' && groupCount > 1);
}

function formatOccurrenceLabel(type, count, tableName, loDay, hiDay, groupType = 'ALL', groupCount = 0) {
  const op = type === 0 ? `Exactly ${count}` : (type === 1 ? `At most ${count}` : `At least ${count}`);
  const lo = Number.isFinite(loDay) ? `${loDay}d` : '-∞';
  const hi = Number.isFinite(hiDay) ? `${hiDay}d` : '+∞';
  const prefix = isGroupNegated(groupType, groupCount) ? 'Exclude: ' : '';
  return `${prefix}${op} ${tableName} in [${lo}..${hi}]`;
}

function collapseCohortPeriods(periods, eraPadDays = 0) {
  if (periods.length <= 1) return periods;
  const sorted = [...periods].sort((a, b) => String(a.pid).localeCompare(String(b.pid)) || a.startMs - b.startMs || a.endMs - b.endMs);
  const padMs = Math.max(0, eraPadDays) * DAY_MS;
  const merged = [];
  for (const p of sorted) {
    const prev = merged[merged.length - 1];
    if (prev && prev.pid === p.pid && p.startMs <= prev.endMs + padMs) {
      if (p.endMs > prev.endMs) prev.endMs = p.endMs;
    } else {
      merged.push({ ...p });
    }
  }
  return merged;
}

function buildReproducibleSql({
  cohortDefinitionId,
  entryDomain,
  entryConceptSet,
  entryAnyConcept = false,
  entryFirstInHistory,
  hasEntryEndCol = true,
  hasDaysSupplyCol = false,
  priorObsDays,
  postObsDays,
  primaryLimitType,
  qualifiedLimitType,
  expressionLimitType,
  inclusionActive,
  skippedInclusionDomain = null,
  inclusionDomain,
  inclusionConceptSet,
  inclusionAnyConcept = false,
  inclusionWindowStart,
  inclusionWindowEnd,
  inclusionOccurrenceType,
  inclusionOccurrenceCount,
  inclusionGroupType,
  inclusionGroupCount,
  inclusionIgnoreObsPeriod,
  minAge,
  maxAge,
  excludedAgeRanges = [],
  exitStrategy,
  fixedExitDays,
  hasObsPeriod,
  eraPadDays,
  censorWindowStart = null,
  censorWindowEnd = null,
}) {
  const eCfg = DOMAIN_CONFIG[entryDomain];
  const entryIds = [...entryConceptSet].sort((a, b) => a - b).join(', ');
  const endExpr = exitStrategy === 'fixed_days'
    ? `CAST(LEAST(f.observation_period_end_date, CAST(f.index_date + INTERVAL '${fixedExitDays} days' AS DATE)) AS DATE)`
    : (exitStrategy === 'event_end'
        ? `CAST(LEAST(f.observation_period_end_date, GREATEST(f.index_date, COALESCE(f.event_end_date, CAST(f.index_date + INTERVAL '1 day' AS DATE)))) AS DATE)`
        : 'CAST(f.observation_period_end_date AS DATE)');

  const obsJoin = hasObsPeriod
    ? [
        '  JOIN observation_period op ON op.person_id = e.subject_id',
        `   AND e.index_date >= CAST(op.observation_period_start_date AS DATE) + INTERVAL '${priorObsDays} days'`,
        `   AND e.index_date + INTERVAL '${postObsDays} days' <= CAST(op.observation_period_end_date AS DATE)`,
      ]
    : ['  -- Note: observation_period table absent; using event_end_date as fallback bound'];

  const fallbackEndExpr = eCfg.table === 'drug_exposure' && hasDaysSupplyCol
    ? `CASE WHEN t.days_supply > 0 THEN CAST(t.${eCfg.startCol} AS DATE) + CAST(t.days_supply AS INTEGER) * INTERVAL '1 day' ELSE CAST(t.${eCfg.startCol} AS DATE) + INTERVAL '1 day' END`
    : `CAST(t.${eCfg.startCol} AS DATE) + INTERVAL '1 day'`;
  const entryEndExpr = hasEntryEndCol && eCfg.endCol
    ? `CAST(COALESCE(CAST(t.${eCfg.endCol} AS DATE), CAST(${fallbackEndExpr} AS DATE)) AS DATE)`
    : `CAST(${fallbackEndExpr} AS DATE)`;

  const primOrder = primaryLimitType === 'Last' ? 'DESC' : 'ASC';
  const qualOrder = qualifiedLimitType === 'Last' ? 'DESC' : 'ASC';
  const entryWhereLines = entryAnyConcept ? [] : [`  WHERE t.${eCfg.conceptCol} IN (${entryIds || '0'})`];

  const lines = [
    '-- Generated by OMOP Cohort Builder (DuckDB / PostgreSQL compatible)',
  ];
  if (entryFirstInHistory) {
    lines.push(
      'WITH raw_entry AS (',
      '  SELECT',
      '    t.person_id AS subject_id,',
      `    CAST(t.${eCfg.startCol} AS DATE) AS index_date,`,
      `    ${entryEndExpr} AS event_end_date,`,
      `    ROW_NUMBER() OVER (PARTITION BY t.person_id ORDER BY CAST(t.${eCfg.startCol} AS DATE) ASC) AS hist_rn`,
      `  FROM ${eCfg.table} t`,
      ...entryWhereLines,
      '),',
      'entry_events AS (',
      '  SELECT subject_id, index_date, event_end_date FROM raw_entry WHERE hist_rn = 1',
      '),',
    );
  } else {
    lines.push(
      'WITH entry_events AS (',
      '  SELECT',
      '    t.person_id AS subject_id,',
      `    CAST(t.${eCfg.startCol} AS DATE) AS index_date,`,
      `    ${entryEndExpr} AS event_end_date`,
      `  FROM ${eCfg.table} t`,
      ...entryWhereLines,
      '),',
    );
  }

  lines.push(
    'primary_events AS (',
    '  SELECT e.subject_id, e.index_date, e.event_end_date,',
    `         ${hasObsPeriod ? 'CAST(op.observation_period_start_date AS DATE)' : 'e.index_date'} AS observation_period_start_date,`,
    `         ${hasObsPeriod ? 'CAST(op.observation_period_end_date AS DATE)' : 'e.event_end_date'} AS observation_period_end_date,`,
    `         ROW_NUMBER() OVER (PARTITION BY e.subject_id ORDER BY e.index_date ${primOrder}) AS prim_rn`,
    '  FROM entry_events e',
    ...obsJoin,
    '),',
  );

  const qualPredicates = [];
  if (primaryLimitType !== 'All') {
    qualPredicates.push('e.prim_rn = 1');
  }
  if (minAge !== null && maxAge !== null) {
    qualPredicates.push(`(EXTRACT(YEAR FROM e.index_date) - p.year_of_birth) BETWEEN ${minAge} AND ${maxAge}`);
  } else if (minAge !== null) {
    qualPredicates.push(`(EXTRACT(YEAR FROM e.index_date) - p.year_of_birth) >= ${minAge}`);
  } else if (maxAge !== null) {
    qualPredicates.push(`(EXTRACT(YEAR FROM e.index_date) - p.year_of_birth) <= ${maxAge}`);
  }
  for (const { lo, hi } of excludedAgeRanges ?? []) {
    qualPredicates.push(`NOT ((EXTRACT(YEAR FROM e.index_date) - p.year_of_birth) BETWEEN ${lo} AND ${hi})`);
  }
  const qualWhereLines = qualPredicates.length
    ? [`  WHERE ${qualPredicates.join('\n    AND ')}`]
    : [];

  lines.push(
    'qualified_events AS (',
    '  SELECT e.subject_id, e.index_date, e.event_end_date,',
    '         e.observation_period_start_date, e.observation_period_end_date,',
    `         ROW_NUMBER() OVER (PARTITION BY e.subject_id ORDER BY e.index_date ${qualOrder}) AS qual_rn`,
    '  FROM primary_events e',
    '  JOIN person p ON p.person_id = e.subject_id',
    ...qualWhereLines,
    '),',
    'included_events AS (',
    '  SELECT q.*,',
    `         ROW_NUMBER() OVER (PARTITION BY q.subject_id ORDER BY q.index_date ${expressionLimitType === 'Last' ? 'DESC' : 'ASC'}) AS expr_rn`,
    '  FROM qualified_events q',
    qualifiedLimitType === 'All' ? '  WHERE 1 = 1' : '  WHERE q.qual_rn = 1',
  );

  if (skippedInclusionDomain) {
    lines.push(`    -- Note: inclusion rule on ${skippedInclusionDomain} was skipped because the table was not loaded; add it before running on the full database.`);
  } else if (inclusionActive && inclusionDomain && (inclusionAnyConcept || inclusionConceptSet.size)) {
    if (isGroupImpossible(inclusionGroupType, inclusionGroupCount)) {
      lines.push('    AND 1 = 0');
    } else if (!isGroupTautology(inclusionGroupType, inclusionGroupCount)) {
      const iCfg = DOMAIN_CONFIG[inclusionDomain];
      const incIds = [...inclusionConceptSet].sort((a, b) => a - b).join(', ');
      const loDay = Math.min(inclusionWindowStart, inclusionWindowEnd);
      const hiDay = Math.max(inclusionWindowStart, inclusionWindowEnd);
      const cmp = inclusionOccurrenceType === 0 ? '=' : (inclusionOccurrenceType === 1 ? '<=' : '>=');
      const dateConds = [];
      if (hasObsPeriod && !inclusionIgnoreObsPeriod) {
        dateConds.push(`CAST(inc.${iCfg.startCol} AS DATE) BETWEEN q.observation_period_start_date AND q.observation_period_end_date`);
      }
      if (Number.isFinite(loDay)) dateConds.push(`CAST(inc.${iCfg.startCol} AS DATE) >= CAST(q.index_date + INTERVAL '${loDay} days' AS DATE)`);
      if (Number.isFinite(hiDay)) dateConds.push(`CAST(inc.${iCfg.startCol} AS DATE) <= CAST(q.index_date + INTERVAL '${hiDay} days' AS DATE)`);
      const neg = isGroupNegated(inclusionGroupType, inclusionGroupCount);
      lines.push(
        neg ? '    AND NOT ((' : '    AND (',
        `      SELECT COUNT(*) FROM ${iCfg.table} inc`,
        '      WHERE inc.person_id = q.subject_id',
        ...(inclusionAnyConcept ? [] : [`        AND inc.${iCfg.conceptCol} IN (${incIds})`]),
        ...dateConds.map(c => `        AND ${c}`),
        neg ? `    ) ${cmp} ${inclusionOccurrenceCount})` : `    ) ${cmp} ${inclusionOccurrenceCount}`,
      );
    }
  }
  const needsEraCollapse = primaryLimitType === 'All' && qualifiedLimitType === 'All' && expressionLimitType === 'All';
  const hasCensorWindow = Boolean(censorWindowStart || censorWindowEnd);
  const padDays = Math.max(0, Number(eraPadDays ?? 0));
  lines.push(needsEraCollapse || hasCensorWindow ? '),' : ')');

  if (needsEraCollapse || hasCensorWindow) {
    lines.push(
      'raw_cohort AS (',
      '  SELECT',
      '    f.subject_id,',
      '    f.index_date AS cohort_start_date,',
      `    ${endExpr} AS cohort_end_date${needsEraCollapse ? ',' : ''}`,
      ...(needsEraCollapse
        ? [`    ROW_NUMBER() OVER (PARTITION BY f.subject_id ORDER BY f.index_date, ${endExpr}) AS row_ord`]
        : []),
      '  FROM included_events f',
      ...(expressionLimitType === 'All' ? [] : ['  WHERE f.expr_rn = 1']),
      '),',
    );
  }

  let periodSource = 'raw_cohort';
  if (needsEraCollapse) {
    lines.push(
      'era_bounds AS (',
      '  SELECT',
      '    subject_id,',
      '    cohort_start_date,',
      '    cohort_end_date,',
      '    row_ord,',
      '    MAX(cohort_end_date) OVER (',
      '      PARTITION BY subject_id',
      '      ORDER BY row_ord',
      '      ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING',
      '    ) AS prev_max_end',
      '  FROM raw_cohort',
      '),',
      'era_groups AS (',
      '  SELECT',
      '    subject_id,',
      '    cohort_start_date,',
      '    cohort_end_date,',
      '    SUM(',
      '      CASE',
      '        WHEN prev_max_end IS NULL',
      `          OR cohort_start_date > CAST(prev_max_end + INTERVAL '${padDays} days' AS DATE)`,
      '        THEN 1',
      '        ELSE 0',
      '      END',
      '    ) OVER (',
      '      PARTITION BY subject_id',
      '      ORDER BY row_ord',
      '      ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW',
      '    ) AS era_id',
      '  FROM era_bounds',
      '),',
      'collapsed_cohort AS (',
      '  SELECT',
      '    subject_id,',
      '    MIN(cohort_start_date) AS cohort_start_date,',
      '    MAX(cohort_end_date) AS cohort_end_date',
      '  FROM era_groups',
      '  GROUP BY subject_id, era_id',
      hasCensorWindow ? '),' : ')',
    );
    periodSource = 'collapsed_cohort';
  }

  if (hasCensorWindow) {
    const startClip = censorWindowStart
      ? `GREATEST(cohort_start_date, DATE '${censorWindowStart}')`
      : 'cohort_start_date';
    const endClip = censorWindowEnd
      ? `LEAST(cohort_end_date, DATE '${censorWindowEnd}')`
      : 'cohort_end_date';
    lines.push(
      'censored_cohort AS (',
      '  SELECT',
      '    subject_id,',
      `    ${startClip} AS cohort_start_date,`,
      `    ${endClip} AS cohort_end_date`,
      `  FROM ${periodSource}`,
      ')',
      'SELECT',
      `  ${cohortDefinitionId} AS cohort_definition_id,`,
      '  subject_id,',
      '  cohort_start_date,',
      '  cohort_end_date',
      'FROM censored_cohort',
      'WHERE cohort_start_date <= cohort_end_date',
      'ORDER BY subject_id, cohort_start_date;',
    );
  } else if (needsEraCollapse) {
    lines.push(
      'SELECT',
      `  ${cohortDefinitionId} AS cohort_definition_id,`,
      '  subject_id,',
      '  cohort_start_date,',
      '  cohort_end_date',
      `FROM ${periodSource}`,
      'ORDER BY subject_id, cohort_start_date;',
    );
  } else {
    lines.push(
      'SELECT',
      `  ${cohortDefinitionId} AS cohort_definition_id,`,
      '  f.subject_id,',
      '  f.index_date AS cohort_start_date,',
      `  ${endExpr} AS cohort_end_date`,
      'FROM included_events f',
      expressionLimitType === 'All' ? 'ORDER BY f.subject_id, cohort_start_date;' : 'WHERE f.expr_rn = 1\nORDER BY f.subject_id, cohort_start_date;',
    );
  }
  return `${lines.join('\n')}\n`;
}

function buildCirceJson({
  entryDomain,
  entryConceptIds,
  includeDescendants,
  priorObsDays,
  postObsDays,
  primaryLimitType,
  minAge,
  maxAge,
  inclusionActive,
  inclusionDomain,
  inclusionConceptIds,
  inclusionWindowStart,
  inclusionWindowEnd,
  inclusionOccurrenceType,
  inclusionOccurrenceCount,
  exitStrategy,
  fixedExitDays,
  concepts,
}) {
  const conceptSets = [{
    id: 0,
    name: 'Entry concept set',
    expression: {
      items: entryConceptIds.map(id => ({
        concept: { CONCEPT_ID: id, CONCEPT_NAME: concepts.get(String(id))?.concept_name ?? `Concept ${id}` },
        isExcluded: false,
        includeDescendants: Boolean(includeDescendants),
        includeMapped: false,
      })),
    },
  }];
  const inclusionRules = [];
  if (inclusionActive && inclusionDomain && inclusionConceptIds.length) {
    conceptSets.push({
      id: 1,
      name: 'Inclusion concept set',
      expression: {
        items: inclusionConceptIds.map(id => ({
          concept: { CONCEPT_ID: id, CONCEPT_NAME: concepts.get(String(id))?.concept_name ?? `Concept ${id}` },
          isExcluded: false,
          includeDescendants: Boolean(includeDescendants),
          includeMapped: false,
        })),
      },
    });
    const lo = Math.min(inclusionWindowStart, inclusionWindowEnd);
    const hi = Math.max(inclusionWindowStart, inclusionWindowEnd);
    inclusionRules.push({
      name: formatOccurrenceLabel(inclusionOccurrenceType, inclusionOccurrenceCount, inclusionDomain, lo, hi),
      expression: {
        Type: 'ALL',
        CriteriaList: [{
          Criteria: { [DOMAIN_CONFIG[inclusionDomain].circeKey]: { CodesetId: 1 } },
          StartWindow: {
            Start: Number.isFinite(lo) ? { Days: Math.abs(lo), Coeff: lo < 0 ? -1 : 1 } : { Coeff: -1 },
            End: Number.isFinite(hi) ? { Days: Math.abs(hi), Coeff: hi < 0 ? -1 : 1 } : { Coeff: 1 },
          },
          Occurrence: { Type: inclusionOccurrenceType, Count: inclusionOccurrenceCount },
        }],
      },
    });
  }
  const hasAgeBounds = minAge > 0 || maxAge < 120;
  const additionalCriteria = hasAgeBounds
    ? {
        Type: 'ALL',
        CriteriaList: [],
        DemographicCriteriaList: [{ Age: { Value: minAge, Extent: maxAge, Op: 'bt' } }],
        Groups: [],
      }
    : undefined;

  let endStrategy = {};
  if (exitStrategy === 'fixed_days') {
    endStrategy = { DateOffset: { DateField: 'StartDate', Offset: fixedExitDays } };
  } else if (exitStrategy === 'event_end') {
    endStrategy = { DateOffset: { DateField: 'EndDate', Offset: 0 } };
  }
  return {
    ConceptSets: conceptSets,
    PrimaryCriteria: {
      CriteriaList: [{ [DOMAIN_CONFIG[entryDomain].circeKey]: { CodesetId: 0 } }],
      ObservationWindow: { PriorDays: priorObsDays, PostDays: postObsDays },
      // Keep PrimaryCriteriaLimit='All' when age bounds live in AdditionalCriteria so Circe applies age before selecting the first event.
      PrimaryCriteriaLimit: { Type: hasAgeBounds ? 'All' : primaryLimitType },
    },
    ...(additionalCriteria ? { AdditionalCriteria: additionalCriteria } : {}),
    QualifiedLimit: { Type: primaryLimitType },
    ExpressionLimit: { Type: 'All' },
    InclusionRules: inclusionRules,
    EndStrategy: endStrategy,
    CollapseSettings: { CollapseType: 'ERA', EraPad: 0 },
  };
}

/**
 * Evaluate an OMOP Cohort Definition against local OMOP CDM tables.
 * Produces the standard OMOP `cohort` table, step-by-step attrition, SQL, and Circe JSON.
 */
export function buildOmopCohort(bundle, params = {}) {
  const { tables, jsonArtifacts } = bundle;
  if (!tables.person) throw new Error('OMOP person table is required to build a cohort.');
  const concepts = buildConceptLookup(tables);
  const warnings = [];
  const importedCirce = extractCirceArtifact(jsonArtifacts);
  const manualEntryIds = parseIdList(params.entryConceptIds);

  let cfg;
  if (importedCirce && !manualEntryIds.length) {
    cfg = parseCirceDefinition(tables, importedCirce.definition);
    warnings.push(...cfg.warnings);
  } else {
    if (importedCirce && manualEntryIds.length) {
      warnings.push(`Loaded Circe file "${importedCirce.name}" was ignored because manual Entry concept IDs were provided. Clear Entry concept IDs to run the Circe JSON.`);
    }
    const inclusionMode = params.inclusionMode || 'none';
    const manualIncIds = parseIdList(params.inclusionConceptIds);
    const manualMinAge = Number(params.minAge ?? 0);
    const manualMaxAge = Number(params.maxAge ?? 120);
    const hasManualAge = manualMinAge > 0 || manualMaxAge < 120;
    const limit = params.firstEventOnly !== false ? 'First' : 'All';
    cfg = {
      source: 'manual',
      entryDomain: params.entryDomain || 'drug_era',
      entryConcepts: manualEntryIds,
      entryConceptSet: null,
      entryAnyConcept: false,
      entryCodesetId: null,
      circePreResolved: false,
      entryFirstInHistory: false,
      minAge: manualMinAge,
      maxAge: manualMaxAge,
      excludedAgeRanges: [],
      priorObsDays: Math.max(0, Number(params.priorObsDays ?? 0)),
      postObsDays: 0,
      primaryLimitType: hasManualAge ? 'All' : limit,
      qualifiedLimitType: limit,
      expressionLimitType: 'All',
      eraPadDays: 0,
      censorWindowStartMs: null,
      censorWindowEndMs: null,
      inclusionActive: inclusionMode !== 'none' && manualIncIds.length > 0,
      inclusionDomain: params.inclusionDomain || 'condition_occurrence',
      inclusionConcepts: manualIncIds,
      inclusionConceptSet: null,
      inclusionAnyConcept: false,
      inclusionWindowStart: Number(params.inclusionWindowStart ?? -365),
      inclusionWindowEnd: Number(params.inclusionWindowEnd ?? 0),
      inclusionOccurrenceType: inclusionMode === 'exclude' ? 0 : 2,
      inclusionOccurrenceCount: inclusionMode === 'exclude' ? 0 : 1,
      inclusionGroupType: 'ALL',
      inclusionGroupCount: 0,
      inclusionIgnoreObsPeriod: false,
      exitStrategy: params.exitStrategy || 'observation_period',
      fixedExitDays: Math.max(1, Number(params.fixedExitDays ?? 365)),
    };
  }

  const pushWarning = msg => {
    if (msg && !warnings.includes(msg)) warnings.push(msg);
  };

  const cohortDefinitionId = Math.max(1, Number(params.cohortDefinitionId ?? 1));
  const includeDescendants = params.includeDescendants !== false;
  const minAge = cfg.minAge;
  const maxAge = cfg.maxAge;
  const excludedAgeRanges = cfg.excludedAgeRanges ?? [];
  const hasAgeFilter = minAge !== null || maxAge !== null || excludedAgeRanges.length > 0;
  const minCellCount = Math.max(0, Number(params.minCellCount ?? 0));

  const entryCfg = DOMAIN_CONFIG[cfg.entryDomain];
  if (!entryCfg) throw new Error(`Unsupported entry domain: ${cfg.entryDomain}`);
  const entryTable = tableAccessor(tables[entryCfg.table]);
  if (!entryTable) throw new Error(`Table ${entryCfg.table} is not present in the loaded OMOP dataset.`);

  const entryAnyConcept = Boolean(cfg.entryAnyConcept);
  let entryConceptSet = new Set();
  if (!entryAnyConcept) {
    if (cfg.circePreResolved) {
      entryConceptSet = cfg.entryConceptSet;
    } else {
      const exp = expandConceptSetWithStatus(tables, cfg.entryConcepts, { includeDescendants });
      pushWarning(exp.warning);
      entryConceptSet = exp.ids;
    }
  }

  if (!entryAnyConcept && !entryConceptSet.size) {
    if (cfg.source === 'circe') {
      throw new Error(`Circe entry concept set (CodesetId ${cfg.entryCodesetId}) resolved to zero concepts.`);
    }
    throw new Error('Specify at least one entry concept_id (or load a Circe Cohort Definition JSON with empty Entry concept IDs).');
  }

  const person = tableAccessor(tables.person);
  const personYob = new Map();
  const pIdx = person.index('person_id');
  const yIdx = person.index('year_of_birth');
  for (const r of person.rows) {
    if (r[pIdx] !== null) personYob.set(r[pIdx], yIdx >= 0 && r[yIdx] !== null ? Number(r[yIdx]) : null);
  }

  const obsByPerson = new Map();
  const obsTable = tableAccessor(tables.observation_period);
  const hasObsPeriod = Boolean(obsTable && obsTable.rows.length);
  if (hasObsPeriod) {
    const opP = obsTable.index('person_id');
    const opS = obsTable.index('observation_period_start_date');
    const opE = obsTable.index('observation_period_end_date');
    for (const r of obsTable.rows) {
      const pid = r[opP];
      const s = parseIsoDate(r[opS]);
      const e = parseIsoDate(r[opE]);
      if (pid === null || s === null || e === null) continue;
      let list = obsByPerson.get(pid);
      if (!list) {
        list = [];
        obsByPerson.set(pid, list);
      }
      list.push([s, e]);
    }
  } else if (cfg.priorObsDays > 0 || cfg.postObsDays > 0) {
    throw new Error(`OMOP observation_period table is required when prior (${cfg.priorObsDays}d) or post (${cfg.postObsDays}d) observation days > 0.`);
  } else {
    warnings.push('observation_period table is absent; cohort exit falls back to event end date.');
  }

  const ePIdx = entryTable.index('person_id');
  const eCIdx = entryTable.index(entryCfg.conceptCol);
  const eSIdx = entryTable.index(entryCfg.startCol);
  const eEIdx = entryCfg.endCol ? entryTable.index(entryCfg.endCol) : -1;
  const eDsIdx = entryCfg.table === 'drug_exposure' ? entryTable.index('days_supply') : -1;

  let matchedEvents = [];
  const entryPersonSet = new Set();
  for (const r of entryTable.rows) {
    if (!entryAnyConcept) {
      const cid = Number(r[eCIdx]);
      if (!entryConceptSet.has(cid)) continue;
    }
    const pid = r[ePIdx];
    const startMs = parseIsoDate(r[eSIdx]);
    if (pid === null || startMs === null) continue;
    // Match Circe default: null/absent end date defaults to start + 1 day (or start + days_supply for drug_exposure).
    let defaultEndMs = startMs + DAY_MS;
    if (eDsIdx >= 0 && r[eDsIdx] !== null && r[eDsIdx] !== '') {
      const ds = Number(r[eDsIdx]);
      if (Number.isFinite(ds) && ds > 0) {
        defaultEndMs = startMs + Math.round(ds) * DAY_MS;
      }
    }
    const endMs = eEIdx >= 0 ? (parseIsoDate(r[eEIdx]) ?? defaultEndMs) : defaultEndMs;
    entryPersonSet.add(pid);
    matchedEvents.push({ pid, startMs, endMs });
  }
  matchedEvents.sort((a, b) => String(a.pid).localeCompare(String(b.pid)) || a.startMs - b.startMs);

  // Honor Circe `First: true` (earliest event in patient history prior to washout/age filtering)
  if (cfg.entryFirstInHistory) {
    matchedEvents = applyPersonLimit(matchedEvents, 'First');
  }

  const attrition = [
    { step: '1. Total persons in CDM', count: personYob.size },
    { step: `2. Entry events in ${entryCfg.table}`, count: entryPersonSet.size },
  ];

  const afterObs = [];
  const afterObsPersons = new Set();
  for (const ev of matchedEvents) {
    if (!hasObsPeriod) {
      afterObs.push({ ...ev, opStartMs: ev.startMs, opEndMs: ev.endMs });
      afterObsPersons.add(ev.pid);
      continue;
    }
    const spans = obsByPerson.get(ev.pid);
    if (!spans) continue;
    const matchingSpan = spans.find(([lo, hi]) => (
      ev.startMs >= lo
      && ev.startMs <= hi
      && daysBetween(lo, ev.startMs) >= cfg.priorObsDays
      && daysBetween(ev.startMs, hi) >= cfg.postObsDays
    ));
    if (matchingSpan) {
      afterObs.push({ ...ev, opStartMs: matchingSpan[0], opEndMs: matchingSpan[1] });
      afterObsPersons.add(ev.pid);
    }
  }
  attrition.push({
    step: hasObsPeriod
      ? `3. >= ${cfg.priorObsDays}d prior${cfg.postObsDays ? ` / >= ${cfg.postObsDays}d post` : ''} observation`
      : '3. Observation period check skipped (table absent)',
    count: afterObsPersons.size,
  });

  // Apply PrimaryCriteriaLimit AFTER ObservationWindow and BEFORE AdditionalCriteria (age/demographics).
  const afterPrimaryLimit = applyPersonLimit(afterObs, cfg.primaryLimitType);

  const afterAge = [];
  const afterAgePersons = new Set();
  for (const ev of afterPrimaryLimit) {
    // Always enforce person table membership (matching SQL JOIN person), even when Circe omits age rules.
    if (!personYob.has(ev.pid)) continue;
    if (hasAgeFilter) {
      const yob = personYob.get(ev.pid);
      if (yob === null || yob === undefined) continue;
      const age = new Date(ev.startMs).getUTCFullYear() - yob;
      if ((minAge !== null && age < minAge) || (maxAge !== null && age > maxAge)) continue;
      if (excludedAgeRanges.some(({ lo, hi }) => age >= lo && age <= hi)) continue;
    }
    afterAge.push(ev);
    afterAgePersons.add(ev.pid);
  }
  const excludedAgeDesc = excludedAgeRanges.map(({ lo, hi }) => `excl. ${lo}–${hi}`).join(', ');
  const ageStepLabel = hasAgeFilter
    ? `4. Age ${minAge !== null || maxAge !== null ? `${minAge ?? 0}–${maxAge ?? '∞'}` : 'any'}${excludedAgeDesc ? ` (${excludedAgeDesc})` : ''} at index`
    : '4. Age at index (unrestricted by Circe)';
  attrition.push({ step: ageStepLabel, count: afterAgePersons.size });

  // Apply QualifiedLimit AFTER AdditionalCriteria
  let candidates = applyPersonLimit(afterAge, cfg.qualifiedLimitType);

  let inclusionConceptSet = new Set();
  const inclusionAnyConcept = Boolean(cfg.inclusionAnyConcept);
  let inclusionEvaluated = false;
  let skippedInclusionDomain = null;
  if (cfg.inclusionActive) {
    const incCfg = DOMAIN_CONFIG[cfg.inclusionDomain];
    const incTable = incCfg ? tableAccessor(tables[incCfg.table]) : null;
    if (!incTable) {
      skippedInclusionDomain = incCfg ? incCfg.table : cfg.inclusionDomain;
      pushWarning(`Inclusion table ${skippedInclusionDomain} not found; inclusion rule skipped.`);
    } else {
      inclusionEvaluated = true;
      if (!inclusionAnyConcept) {
        if (cfg.circePreResolved) {
          inclusionConceptSet = cfg.inclusionConceptSet;
        } else {
          const incExp = expandConceptSetWithStatus(tables, cfg.inclusionConcepts, { includeDescendants });
          pushWarning(incExp.warning);
          inclusionConceptSet = incExp.ids;
        }
      }
      const incByPerson = new Map();
      const iPIdx = incTable.index('person_id');
      const iCIdx = incTable.index(incCfg.conceptCol);
      const iSIdx = incTable.index(incCfg.startCol);
      for (const r of incTable.rows) {
        if (!inclusionAnyConcept && !inclusionConceptSet.has(Number(r[iCIdx]))) continue;
        const pid = r[iPIdx];
        const ms = parseIsoDate(r[iSIdx]);
        if (pid === null || ms === null) continue;
        let list = incByPerson.get(pid);
        if (!list) {
          list = [];
          incByPerson.set(pid, list);
        }
        list.push(ms);
      }
      const loDay = Math.min(cfg.inclusionWindowStart, cfg.inclusionWindowEnd);
      const hiDay = Math.max(cfg.inclusionWindowStart, cfg.inclusionWindowEnd);
      candidates = candidates.filter(ev => {
        const dates = incByPerson.get(ev.pid) ?? [];
        let matches = 0;
        for (const ms of dates) {
          if (hasObsPeriod && !cfg.inclusionIgnoreObsPeriod && (ms < ev.opStartMs || ms > ev.opEndMs)) {
            continue;
          }
          const delta = daysBetween(ev.startMs, ms);
          if (delta >= loDay && delta <= hiDay) matches += 1;
        }
        const criterionPassed = matchesOccurrence(matches, cfg.inclusionOccurrenceType, cfg.inclusionOccurrenceCount);
        return matchesGroup(criterionPassed, cfg.inclusionGroupType, cfg.inclusionGroupCount);
      });
      const incPersons = new Set(candidates.map(c => c.pid));
      attrition.push({
        step: `5. ${formatOccurrenceLabel(cfg.inclusionOccurrenceType, cfg.inclusionOccurrenceCount, incCfg.table, loDay, hiDay, cfg.inclusionGroupType, cfg.inclusionGroupCount)}`,
        count: incPersons.size,
      });
    }
  }

  // Apply ExpressionLimit after InclusionRules
  candidates = applyPersonLimit(candidates, cfg.expressionLimitType);

  const rawPeriods = candidates.map(ev => {
    let endMs = ev.opEndMs;
    if (cfg.exitStrategy === 'fixed_days') {
      endMs = Math.min(ev.opEndMs, ev.startMs + cfg.fixedExitDays * DAY_MS);
    } else if (cfg.exitStrategy === 'event_end') {
      endMs = Math.min(ev.opEndMs, Math.max(ev.startMs, ev.endMs));
    }
    return { pid: ev.pid, startMs: ev.startMs, endMs };
  });

  // Circe always collapses overlapping cohort eras per subject (with EraPad days).
  let periods = collapseCohortPeriods(rawPeriods, cfg.eraPadDays);

  if (cfg.censorWindowStartMs !== null || cfg.censorWindowEndMs !== null) {
    periods = periods
      .map(p => ({
        pid: p.pid,
        startMs: cfg.censorWindowStartMs !== null ? Math.max(p.startMs, cfg.censorWindowStartMs) : p.startMs,
        endMs: cfg.censorWindowEndMs !== null ? Math.min(p.endMs, cfg.censorWindowEndMs) : p.endMs,
      }))
      .filter(p => p.startMs <= p.endMs);
    const cwStartLabel = cfg.censorWindowStartMs !== null ? formatIsoDate(cfg.censorWindowStartMs) : '-∞';
    const cwEndLabel = cfg.censorWindowEndMs !== null ? formatIsoDate(cfg.censorWindowEndMs) : '+∞';
    attrition.push({
      step: `${attrition.length + 1}. CensorWindow [${cwStartLabel}..${cwEndLabel}]`,
      count: new Set(periods.map(p => p.pid)).size,
    });
  }

  const cohortRows = periods.map(p => [
    cohortDefinitionId,
    p.pid,
    formatIsoDate(p.startMs),
    formatIsoDate(p.endMs),
  ]);

  const uniqueSubjects = new Set(periods.map(p => p.pid)).size;
  const medianFollowUpDays = (() => {
    if (!periods.length) return 0;
    const spans = periods.map(p => Math.max(0, daysBetween(p.startMs, p.endMs) ?? 0)).sort((a, b) => a - b);
    const mid = Math.floor(spans.length / 2);
    return spans.length % 2 === 1 ? spans[mid] : Math.round((spans[mid - 1] + spans[mid]) / 2);
  })();

  const sql = buildReproducibleSql({
    cohortDefinitionId,
    entryDomain: cfg.entryDomain,
    entryConceptSet,
    entryAnyConcept,
    entryFirstInHistory: cfg.entryFirstInHistory,
    hasEntryEndCol: eEIdx >= 0,
    hasDaysSupplyCol: eDsIdx >= 0,
    priorObsDays: cfg.priorObsDays,
    postObsDays: cfg.postObsDays,
    primaryLimitType: cfg.primaryLimitType,
    qualifiedLimitType: cfg.qualifiedLimitType,
    expressionLimitType: cfg.expressionLimitType,
    inclusionActive: inclusionEvaluated && (inclusionAnyConcept || inclusionConceptSet.size > 0),
    skippedInclusionDomain,
    inclusionDomain: cfg.inclusionDomain,
    inclusionConceptSet,
    inclusionAnyConcept,
    inclusionWindowStart: cfg.inclusionWindowStart,
    inclusionWindowEnd: cfg.inclusionWindowEnd,
    inclusionOccurrenceType: cfg.inclusionOccurrenceType,
    inclusionOccurrenceCount: cfg.inclusionOccurrenceCount,
    inclusionGroupType: cfg.inclusionGroupType,
    inclusionGroupCount: cfg.inclusionGroupCount,
    inclusionIgnoreObsPeriod: cfg.inclusionIgnoreObsPeriod,
    minAge,
    maxAge,
    excludedAgeRanges,
    exitStrategy: cfg.exitStrategy,
    fixedExitDays: cfg.fixedExitDays,
    hasObsPeriod,
    eraPadDays: cfg.eraPadDays,
    censorWindowStart: cfg.censorWindowStartMs !== null ? formatIsoDate(cfg.censorWindowStartMs) : null,
    censorWindowEnd: cfg.censorWindowEndMs !== null ? formatIsoDate(cfg.censorWindowEndMs) : null,
  });

  const circeJson = cfg.source === 'circe'
    ? importedCirce.definition
    : buildCirceJson({
        entryDomain: cfg.entryDomain,
        entryConceptIds: cfg.entryConcepts,
        includeDescendants,
        priorObsDays: cfg.priorObsDays,
        postObsDays: cfg.postObsDays,
        primaryLimitType: cfg.qualifiedLimitType,
        minAge,
        maxAge,
        inclusionActive: cfg.inclusionActive,
        inclusionDomain: cfg.inclusionDomain,
        inclusionConceptIds: cfg.inclusionConcepts,
        inclusionWindowStart: cfg.inclusionWindowStart,
        inclusionWindowEnd: cfg.inclusionWindowEnd,
        inclusionOccurrenceType: cfg.inclusionOccurrenceType,
        inclusionOccurrenceCount: cfg.inclusionOccurrenceCount,
        exitStrategy: cfg.exitStrategy,
        fixedExitDays: cfg.fixedExitDays,
        concepts,
      });

  const headers = ['cohort_definition_id', 'subject_id', 'cohort_start_date', 'cohort_end_date'];
  const attritionRows = attrition.map((a, idx) => [
    a.step,
    suppressSmallCell(a.count, minCellCount),
    idx === 0
      ? (isSuppressedCount(a.count, minCellCount) ? '—' : '100.0%')
      : formatSuppressedPercent(a.count, attrition[0].count, minCellCount),
  ]);

  const suppressedEntries = suppressSmallCell(cohortRows.length, minCellCount);
  const suppressedSubjects = suppressSmallCell(uniqueSubjects, minCellCount);
  const chartItems = attrition
    .filter(a => !isSuppressedCount(a.count, minCellCount))
    .map(a => ({ label: a.step, value: a.count }));

  return {
    headers,
    rows: cohortRows.slice(0, 500),
    count: cohortRows.length,
    provenanceOutputRows: suppressedEntries,
    csv: toCsv(headers, cohortRows, { spreadsheetSafe: true }),
    transferCsv: toCsv(headers, cohortRows, { spreadsheetSafe: false }),
    sql,
    circeJson,
    stats: {
      'Cohort Entries': suppressedEntries,
      'Unique Subjects': suppressedSubjects,
      'CDM Share': formatSuppressedPercent(uniqueSubjects, personYob.size, minCellCount),
      'Median Follow-up': isSuppressedCount(uniqueSubjects, minCellCount) ? '—' : `${medianFollowUpDays} d`,
      'Expanded Entry Concepts': entryAnyConcept ? 'Any' : entryConceptSet.size,
    },
    details: {
      source: cfg.source,
      cohortDefinitionId,
      entryDomain: cfg.entryDomain,
      entryConceptIds: cfg.entryConcepts,
      expandedEntryConceptCount: entryConceptSet.size,
      uniqueSubjects: suppressedSubjects,
      medianFollowUpDays: isSuppressedCount(uniqueSubjects, minCellCount) ? '—' : medianFollowUpDays,
      minCellCount,
      warnings,
      table: { headers: ['Attrition Step', 'Persons', 'Share of CDM'], rows: attritionRows, count: attritionRows.length },
    },
    plot: chartItems.length
      ? {
          kind: 'hbar',
          title: 'Cohort attrition (persons remaining at each step)',
          xLabel: 'Persons',
          items: chartItems,
        }
      : null,
    note: warnings.length
      ? `Built ${suppressedEntries} cohort rows (${suppressedSubjects} subjects). Note: ${warnings.join(' ')}`
      : `Built ${suppressedEntries} OMOP cohort rows (${suppressedSubjects} subjects). Download cohort CSV, DuckDB SQL or Circe JSON.`,
  };
}
