import { buildConceptLookup, tableAccessor } from './loader.js';
import {
  formatIsoDate,
  isSuppressedCount,
  parseIsoDate,
  suppressSmallCell,
  toCsv,
} from './privacy.js';

const DAY_MS = 86_400_000;

function toDayNum(utcMs) {
  return Math.floor(utcMs / DAY_MS);
}

function fromDayNum(dayNum) {
  return formatIsoDate(dayNum * DAY_MS);
}

/**
 * Exact union length of inclusive integer day intervals `[startDay, endDay]`.
 */
export function unionCoveredDays(intervals) {
  if (!intervals.length) return 0;
  const sorted = [...intervals].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  let total = 0;
  let [curS, curE] = sorted[0];
  for (let i = 1; i < sorted.length; i += 1) {
    const [s, e] = sorted[i];
    if (s <= curE + 1) {
      if (e > curE) curE = e;
    } else {
      total += curE - curS + 1;
      curS = s;
      curE = e;
    }
  }
  total += curE - curS + 1;
  return total;
}

function getConceptAncestorStatus(tables) {
  const ancestor = tableAccessor(tables?.concept_ancestor);
  if (!ancestor) return { usable: false, reason: 'missing' };
  if (!ancestor.rows.length) return { usable: false, reason: 'empty' };
  if (ancestor.index('ancestor_concept_id') < 0 || ancestor.index('descendant_concept_id') < 0) {
    return { usable: false, reason: 'missing_columns' };
  }
  return { usable: true, reason: null };
}

function formatMissingConceptAncestorWarning(status, detail) {
  if (!status || status.usable) return null;
  if (status.reason === 'empty') {
    return `Warning: concept_ancestor table is empty; ${detail}.`;
  }
  if (status.reason === 'missing_columns') {
    return `Warning: concept_ancestor table is missing ancestor_concept_id or descendant_concept_id columns; ${detail}.`;
  }
  return `Warning: concept_ancestor table is missing; ${detail}.`;
}

export function collectActiveDrugIngredientIds(concept) {
  const ingredientIds = new Set();
  if (!concept || !concept.rows.length) return ingredientIds;
  const idIdx = concept.index('concept_id');
  const clsIdx = concept.index('concept_class_id');
  if (idIdx < 0 || clsIdx < 0) return ingredientIds;
  const domIdx = concept.index('domain_id');
  const stdIdx = concept.index('standard_concept');
  const invIdx = concept.index('invalid_reason');

  const candidates = [];
  for (const r of concept.rows) {
    const cid = Number(r[idIdx]);
    if (!Number.isFinite(cid) || cid <= 0) continue;
    const cls = String(r[clsIdx] ?? '').trim().toLowerCase();
    const inv = invIdx >= 0 ? String(r[invIdx] ?? '').trim() : '';
    if (cls !== 'ingredient' || inv) continue;
    const dom = domIdx >= 0 ? String(r[domIdx] ?? '').trim().toLowerCase() : '';
    const std = stdIdx >= 0 ? String(r[stdIdx] ?? '').trim().toUpperCase() : '';
    if (dom && dom !== 'drug') continue;
    if (std && std !== 'S') continue;
    candidates.push({ cid, dom, std });
  }
  if (!candidates.length) return ingredientIds;

  const hasDrugDomain = candidates.some(c => c.dom === 'drug');
  const drugCandidates = hasDrugDomain ? candidates.filter(c => c.dom === 'drug') : candidates;
  const hasStandard = drugCandidates.some(c => c.std === 'S');
  const finalCandidates = hasStandard ? drugCandidates.filter(c => c.std === 'S') : drugCandidates;
  for (const c of finalCandidates) ingredientIds.add(c.cid);
  return ingredientIds;
}

function buildIngredientMap(tables) {
  const concept = tableAccessor(tables.concept);
  const ancestor = tableAccessor(tables.concept_ancestor);
  const ingredientIds = collectActiveDrugIngredientIds(concept);

  // Map each drug descendant to ALL distinct standard Ingredient ancestors (matching OHDSI drug_era SQL,
  // which emits one era per active ingredient for combination drugs without filtering by separation depth).
  const descendantToIngredients = new Map();
  if (ancestor && ingredientIds.size) {
    const aIdx = ancestor.index('ancestor_concept_id');
    const dIdx = ancestor.index('descendant_concept_id');
    if (aIdx >= 0 && dIdx >= 0) {
      for (const r of ancestor.rows) {
        const anc = Number(r[aIdx]);
        if (!ingredientIds.has(anc)) continue;
        const desc = Number(r[dIdx]);
        if (!Number.isFinite(desc)) continue;
        let set = descendantToIngredients.get(desc);
        if (!set) {
          set = new Set();
          descendantToIngredients.set(desc, set);
        }
        set.add(anc);
      }
    }
  }

  const rollup = new Map();
  for (const [desc, set] of descendantToIngredients.entries()) {
    rollup.set(desc, [...set].sort((a, b) => a - b));
  }
  return { ingredientIds, rollup };
}

/**
 * OHDSI-standard Drug Era & Condition Era builder with ingredient rollup, configurable persistence
 * gap window, optional stockpiling, and exact union-based PDC & MPR adherence metrics.
 */
export function buildOmopEras(bundle, params = {}) {
  const { tables } = bundle;
  const eraType = String(params.eraType ?? 'drug_era');
  const persistenceDays = Math.max(0, Number(params.persistenceDays ?? 30));
  const rollupToIngredient = params.rollupToIngredient !== false;
  const stockpile = Boolean(params.stockpile);
  const maxStockpileDays = Math.max(0, Number(params.maxStockpileDays ?? 90));
  const conceptFilter = new Set(
    String(params.conceptIds ?? '')
      .split(/[\s,;]+/)
      .map(s => Number(s.trim()))
      .filter(n => Number.isInteger(n) && n > 0),
  );
  const minCellCount = Math.max(0, Number(params.minCellCount ?? 0));
  const concepts = buildConceptLookup(tables);

  const isDrug = eraType === 'drug_era';
  const sourceTableName = isDrug ? 'drug_exposure' : 'condition_occurrence';
  const acc = tableAccessor(tables[sourceTableName]);
  if (!acc || !acc.rows.length) {
    throw new Error(`OMOP ${sourceTableName} table is required to build ${eraType}.`);
  }

  const pIdx = acc.index('person_id');
  const cIdx = acc.index(isDrug ? 'drug_concept_id' : 'condition_concept_id');
  const sIdx = acc.index(isDrug ? 'drug_exposure_start_date' : 'condition_start_date');
  const eIdx = acc.index(isDrug ? 'drug_exposure_end_date' : 'condition_end_date');
  const dsIdx = isDrug ? acc.index('days_supply') : -1;

  const conceptAncestorStatus = isDrug && rollupToIngredient
    ? getConceptAncestorStatus(tables)
    : { usable: true, reason: null };
  const conceptAncestorWarning = isDrug && rollupToIngredient
    ? formatMissingConceptAncestorWarning(
      conceptAncestorStatus,
      'drug exposures could not be rolled up to RxNorm ingredients and eras were built at the raw drug_concept_id level',
    )
    : null;

  const { ingredientIds, rollup } = isDrug && rollupToIngredient
    ? buildIngredientMap(tables)
    : { ingredientIds: new Set(), rollup: new Map() };
  const enforceIngredientOnly = isDrug && rollupToIngredient && ingredientIds.size > 0 && rollup.size > 0;

  // Group exposures by (person_id, target_concept_id)
  const groups = new Map();
  let inputEvents = 0;
  let rolledUpEvents = 0;
  let skippedNonIngredient = 0;
  let nullConditionEndImputed = 0;

  for (const r of acc.rows) {
    if (r[pIdx] === null) continue;
    const pid = String(r[pIdx]);
    const cid = Number(r[cIdx]);
    const startMs = parseIsoDate(r[sIdx]);
    if (!Number.isFinite(cid) || cid === 0 || startMs === null) continue;
    const startDay = toDayNum(startMs);
    let endMs = eIdx >= 0 ? parseIsoDate(r[eIdx]) : null;
    if (endMs === null && dsIdx >= 0 && r[dsIdx] !== null) {
      const ds = Number(r[dsIdx]);
      if (Number.isFinite(ds) && ds > 0) {
        endMs = startMs + (Math.round(ds) - 1) * DAY_MS;
      }
    }
    // OHDSI condition_era SQL sets null condition_end_date to condition_start_date + 1 day
    const endDay = endMs !== null
      ? Math.max(startDay, toDayNum(endMs))
      : (isDrug ? startDay : startDay + 1);

    let targets;
    if (isDrug && rollupToIngredient && rollup.has(cid)) {
      targets = rollup.get(cid);
    } else if (enforceIngredientOnly) {
      if (ingredientIds.has(cid)) {
        targets = [cid];
      } else {
        if (!conceptFilter.size || conceptFilter.has(cid)) skippedNonIngredient += 1;
        continue;
      }
    } else {
      targets = [cid];
    }

    let matchedAny = false;
    for (const targetCid of targets) {
      if (conceptFilter.size && !conceptFilter.has(targetCid) && !conceptFilter.has(cid)) continue;
      matchedAny = true;
      const key = `${pid}\t${targetCid}`;
      let list = groups.get(key);
      if (!list) {
        list = [];
        groups.set(key, list);
      }
      list.push([startDay, endDay]);
    }
    if (matchedAny) {
      inputEvents += 1;
      if (!isDrug && endMs === null) nullConditionEndImputed += 1;
      if (isDrug && rollupToIngredient && rollup.has(cid)) rolledUpEvents += 1;
    }
  }

  if (!groups.size) {
    if (enforceIngredientOnly && conceptFilter.size && skippedNonIngredient > 0) {
      throw new Error('Matching drug_exposure records have no standard RxNorm Ingredient ancestor; uncheck "Roll up drugs to Ingredient" to build eras at the raw concept level.');
    }
    throw new Error(`No qualifying ${sourceTableName} records matched the selected filter.`);
  }

  const eras = [];
  const adherenceByConcept = new Map();
  let eraId = 1;
  const eraDurations = [];

  for (const [key, rawIntervals] of groups.entries()) {
    const [pid, cidStr] = key.split('\t');
    const cid = Number(cidStr);
    rawIntervals.sort((a, b) => a[0] - b[0] || a[1] - b[1]);

    // Optional stockpiling: push overlapping start dates forward (capped at maxStockpileDays)
    const intervals = [];
    for (const [s0, e0] of rawIntervals) {
      const dur = Math.max(1, e0 - s0 + 1);
      if (stockpile && intervals.length) {
        const prevEnd = intervals[intervals.length - 1][1];
        if (s0 <= prevEnd) {
          const shift = Math.min(maxStockpileDays, prevEnd - s0 + 1);
          intervals.push([s0 + shift, s0 + shift + dur - 1]);
          continue;
        }
      }
      intervals.push([s0, e0]);
    }

    // OHDSI era persistence collapse
    let [curS, curE] = intervals[0];
    let expCount = 1;
    let gapDays = 0;

    const emitEra = () => {
      const durationDays = Math.max(1, curE - curS + 1);
      eraDurations.push(durationDays);
      eras.push({
        eraId,
        pid,
        cid,
        startDate: fromDayNum(curS),
        endDate: fromDayNum(curE),
        expCount,
        gapDays,
        durationDays,
      });
      eraId += 1;
    };

    for (let i = 1; i < intervals.length; i += 1) {
      const [s, e] = intervals[i];
      // Standard OHDSI drug_era / condition_era SQL merges when next_start <= prev_end + persistence_window
      // (so an exact 30-day uncovered gap splits under a 30-day persistence window).
      if (s - curE <= persistenceDays) {
        const uncoveredGap = s - curE - 1;
        if (uncoveredGap > 0) gapDays += uncoveredGap;
        if (e > curE) curE = e;
        expCount += 1;
      } else {
        emitEra();
        curS = s;
        curE = e;
        expCount = 1;
        gapDays = 0;
      }
    }
    emitEra();

    // Per-person PDC & MPR over [firstStart, lastEnd]
    const firstStart = intervals[0][0];
    const lastEnd = Math.max(...intervals.map(iv => iv[1]));
    const spanDays = Math.max(1, lastEnd - firstStart + 1);
    const totalSupply = intervals.reduce((sum, [s, e]) => sum + Math.max(1, e - s + 1), 0);
    const coveredDays = unionCoveredDays(intervals);
    const mpr = Math.min(1, totalSupply / spanDays);
    const pdc = Math.min(1, coveredDays / spanDays);

    let agg = adherenceByConcept.get(cid);
    if (!agg) {
      agg = { cid, persons: 0, eras: 0, sumMpr: 0, sumPdc: 0, sumDuration: 0, pdc80: 0 };
      adherenceByConcept.set(cid, agg);
    }
    agg.persons += 1;
    agg.sumMpr += mpr;
    agg.sumPdc += pdc;
    if (pdc >= 0.8) agg.pdc80 += 1;
  }

  for (const er of eras) {
    const agg = adherenceByConcept.get(er.cid);
    if (agg) {
      agg.eras += 1;
      agg.sumDuration += er.durationDays;
    }
  }

  eras.sort((a, b) => String(a.pid).localeCompare(String(b.pid)) || a.startDate.localeCompare(b.startDate) || a.cid - b.cid);
  eras.forEach((er, idx) => { er.eraId = idx + 1; });

  const headers = isDrug
    ? ['drug_era_id', 'person_id', 'drug_concept_id', 'drug_era_start_date', 'drug_era_end_date', 'drug_exposure_count', 'gap_days']
    : ['condition_era_id', 'person_id', 'condition_concept_id', 'condition_era_start_date', 'condition_era_end_date', 'condition_occurrence_count'];

  const rows = eras.map(er => (
    isDrug
      ? [er.eraId, er.pid, er.cid, er.startDate, er.endDate, er.expCount, er.gapDays]
      : [er.eraId, er.pid, er.cid, er.startDate, er.endDate, er.expCount]
  ));

  const adherenceHeaders = isDrug
    ? ['concept_id', 'ingredient_or_concept', 'persons', 'eras', 'mean_era_days', 'mean_pdc', 'mean_mpr', 'pdc_ge_80_pct']
    : ['concept_id', 'condition_concept', 'persons', 'eras', 'mean_era_days'];

  const topAdherence = [...adherenceByConcept.values()].sort((a, b) => b.persons - a.persons);
  const adherenceRows = topAdherence.slice(0, 50).map(a => {
    const sup = isSuppressedCount(a.persons, minCellCount);
    const name = concepts.get(String(a.cid))?.concept_name ?? `Concept ${a.cid}`;
    const meanDur = sup ? '—' : Number((a.sumDuration / Math.max(1, a.eras)).toFixed(1));
    if (!isDrug) {
      return [a.cid, name, suppressSmallCell(a.persons, minCellCount), suppressSmallCell(a.eras, minCellCount), meanDur];
    }
    const pdc80Sup = sup || isSuppressedCount(a.pdc80, minCellCount) || isSuppressedCount(a.persons - a.pdc80, minCellCount);
    return [
      a.cid,
      name,
      suppressSmallCell(a.persons, minCellCount),
      suppressSmallCell(a.eras, minCellCount),
      meanDur,
      sup ? '—' : Number((a.sumPdc / a.persons).toFixed(3)),
      sup ? '—' : Number((a.sumMpr / a.persons).toFixed(3)),
      pdc80Sup ? '—' : `${((a.pdc80 / a.persons) * 100).toFixed(1)}%`,
    ];
  });

  const sortedDur = [...eraDurations].sort((a, b) => a - b);
  const medianDur = sortedDur.length
    ? (sortedDur.length % 2 === 1 ? sortedDur[Math.floor(sortedDur.length / 2)] : Math.round((sortedDur[sortedDur.length / 2 - 1] + sortedDur[sortedDur.length / 2]) / 2))
    : 0;
  const uniquePersons = new Set(eras.map(e => e.pid)).size;
  const totalSup = isSuppressedCount(uniquePersons, minCellCount);

  const chartItems = topAdherence
    .filter(a => !isSuppressedCount(a.persons, minCellCount))
    .slice(0, 12)
    .map(a => ({
      label: concepts.get(String(a.cid))?.concept_name ?? `Concept ${a.cid}`,
      value: a.persons,
    }));

  return {
    headers,
    rows: rows.slice(0, 500),
    count: rows.length,
    csv: toCsv(headers, rows, { spreadsheetSafe: true }),
    transferCsv: toCsv(headers, rows, { spreadsheetSafe: false }),
    adherenceCsv: toCsv(adherenceHeaders, adherenceRows, { spreadsheetSafe: true }),
    stats: {
      'Era Table': eraType,
      'Input Exposures': suppressSmallCell(inputEvents, minCellCount),
      'Built Eras': suppressSmallCell(eras.length, minCellCount),
      'Unique Persons': suppressSmallCell(uniquePersons, minCellCount),
      'Median Era Duration': totalSup ? '—' : `${medianDur} d`,
      ...(isDrug ? { 'Rolled to Ingredient': suppressSmallCell(rolledUpEvents, minCellCount) } : {}),
      ...(conceptAncestorWarning ? { Warning: conceptAncestorWarning } : {}),
    },
    details: {
      eraType,
      persistenceDays,
      stockpile,
      rollupToIngredient: isDrug ? rollupToIngredient : false,
      eraCount: suppressSmallCell(eras.length, minCellCount),
      uniquePersons: suppressSmallCell(uniquePersons, minCellCount),
      medianDurationDays: totalSup ? '—' : medianDur,
      skippedNonIngredient: suppressSmallCell(skippedNonIngredient, minCellCount),
      minCellCount,
      warnings: conceptAncestorWarning ? [conceptAncestorWarning] : [],
      table: adherenceRows.length
        ? { headers: adherenceHeaders, rows: adherenceRows, count: adherenceRows.length }
        : null,
    },
    warnings: conceptAncestorWarning ? [conceptAncestorWarning] : [],
    plot: chartItems.length
      ? {
          kind: 'hbar',
          title: `Top ${isDrug ? 'drug ingredients' : 'conditions'} by persons with eras`,
          xLabel: 'Unique persons',
          items: chartItems,
        }
      : null,
    note: `${conceptAncestorWarning ? `${conceptAncestorWarning} ` : ''}Built ${suppressSmallCell(eras.length, minCellCount)} ${eraType} rows from ${suppressSmallCell(inputEvents, minCellCount)} qualifying exposures across ${suppressSmallCell(uniquePersons, minCellCount)} persons using a ${persistenceDays}-day persistence window${isDrug && stockpile ? ` with stockpiling (cap ${maxStockpileDays}d)` : ''}${skippedNonIngredient > 0 ? ` (${suppressSmallCell(skippedNonIngredient, minCellCount)} non-ingredient exposures omitted per OHDSI drug_era SQL)` : ''}${!isDrug && nullConditionEndImputed > 0 ? ` (${suppressSmallCell(nullConditionEndImputed, minCellCount)} record(s) without an end date defaulted to start + 1 day per OHDSI condition_era SQL)` : ''}. Download the OMOP ${eraType} CSV or adherence summary CSV.`,
  };
}
