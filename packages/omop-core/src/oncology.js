import { strToU8, zipSync } from 'fflate';
import { buildConceptLookup, tableAccessor } from './loader.js';
import {
  formatSuppressedPercent,
  isSuppressedCount,
  normalizeId,
  parseIsoDate,
  suppressSmallCell,
  toCsv,
} from './privacy.js';

const DAY_MS = 86_400_000;

// Standard OHDSI OMOP CDM v5.4 Oncology Extension concept_ids
const EPISODE_CONCEPT_REGIMEN = 32531; // Treatment Regimen
const EPISODE_TYPE_EHR_DERIVED = 32545; // Episode derived from EHR
const FIELD_CONCEPT_DRUG_EXPOSURE_ID = 1147094; // drug_exposure.drug_exposure_id
const FIELD_CONCEPT_DRUG_ERA_ID = 1147070;      // drug_era.drug_era_id
const SAME_CYCLE_MULTI_DAY_WINDOW = 5;          // Days within a single multi-day infusion cycle (e.g. D1-D3 EP/FOLFOX)

function quantile(sorted, p) {
  if (!sorted.length) return NaN;
  const idx = p * (sorted.length - 1);
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  if (lo === hi) return sorted[lo];
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (idx - lo);
}

function dayToIso(dayNum) {
  return new Date(dayNum * DAY_MS).toISOString().slice(0, 10);
}

function parseConceptSet(raw) {
  return new Set(
    String(raw ?? '')
      .split(/[\s,;]+/)
      .map(s => Number(s.trim()))
      .filter(n => Number.isFinite(n) && n > 0),
  );
}

function suppressPartition(counts, minCellCount, forcedSupIdx = null) {
  const supIdx = new Set();
  if (minCellCount <= 0) return { supIdx, suppressTotal: false };
  if (forcedSupIdx) {
    for (const i of forcedSupIdx) if (i >= 0 && i < counts.length) supIdx.add(i);
  }
  counts.forEach((v, idx) => {
    if (isSuppressedCount(v, minCellCount)) supIdx.add(idx);
  });
  let supSum = 0;
  let posCount = 0;
  for (const idx of supIdx) {
    supSum += counts[idx];
    if (counts[idx] > 0) posCount += 1;
  }
  const needsMore = () => {
    if (supIdx.size === 0) return false;
    if (supIdx.size === 1) return true;
    if (posCount > 0 && supSum < minCellCount + posCount - 1) return true;
    return isSuppressedCount(supSum, minCellCount);
  };
  while (needsMore()) {
    let minVal = Infinity;
    let minIdx = -1;
    counts.forEach((v, idx) => {
      if (!supIdx.has(idx) && v > 0 && v < minVal) {
        minVal = v;
        minIdx = idx;
      }
    });
    if (minIdx < 0) break;
    supIdx.add(minIdx);
    supSum += counts[minIdx];
    posCount += 1;
  }
  const total = counts.reduce((a, b) => a + b, 0);
  return { supIdx, suppressTotal: isSuppressedCount(total, minCellCount) || needsMore() };
}

/**
 * Group a single drug's sorted administration days into distinct administration clusters
 * (collapsing multi-day infusions within 5 days, e.g. D1-D3 cisplatin/etoposide, into one dose day).
 */
function clusterDrugDays(sortedDays, multiDayWindow) {
  const clusters = [];
  for (const d of sortedDays) {
    if (!clusters.length || d - clusters[clusters.length - 1] > multiDayWindow) {
      clusters.push(d);
    }
  }
  return clusters;
}

/**
 * Detect periodic intra-cycle split-dose schedules (e.g. D1/D8 q21d or D1/D8/D15 q28d where
 * every drug shares the same repeating short-gap / rest-gap pattern). Returns the cycle count
 * and cycle length when a periodic split-dose pattern is confirmed, or null otherwise.
 */
function detectSplitDoseCycles(backbone) {
  if (backbone.length < 4) return null;
  const gaps = [];
  for (let i = 1; i < backbone.length; i += 1) gaps.push(backbone[i] - backbone[i - 1]);
  const minGap = Math.min(...gaps);
  const maxGap = Math.max(...gaps);
  if (minGap > 10 || maxGap < Math.max(minGap + 4, Math.round(minGap * 1.6))) return null;

  const restThreshold = Math.max(minGap + 4, Math.round(minGap * 1.6));
  const splitIdx = [];
  for (let i = 0; i < gaps.length; i += 1) {
    if (gaps[i] >= restThreshold) splitIdx.push(i + 1);
  }
  if (!splitIdx.length) return null;

  const starts = [0, ...splitIdx];
  const countsPerCycle = [];
  for (let i = 0; i < starts.length; i += 1) {
    const end = i + 1 < starts.length ? starts[i + 1] : backbone.length;
    countsPerCycle.push(end - starts[i]);
  }
  // Every cycle must have 2-3 intra-cycle doses (e.g. D1/D8 or D1/D8/D15); allows +10d delay tolerance
  if (countsPerCycle.some(c => c < 2 || c > 3)) return null;
  const cycleLengths = [];
  for (let i = 1; i < starts.length; i += 1) {
    cycleLengths.push(backbone[starts[i]] - backbone[starts[i - 1]]);
  }
  const medLen = quantile([...cycleLengths].sort((a, b) => a - b), 0.5);
  if (medLen < 14 || medLen > 45) return null;
  if (cycleLengths.some(len => len < medLen - 5 || len > medLen + 10)) return null;

  return { cycles: starts.length, cycleLength: medLen };
}

/**
 * Count discrete chemotherapy/therapy cycles inside a single regimen line:
 * - Multi-day administrations within 5 days (e.g. D1-D3 EP/FOLFOX) collapse into one cluster.
 * - Ignores single-administration (one-off) drugs when selecting the cycle-backbone agent if
 *   any repeating drug exists, preventing a Day-0 premed/one-off drug from undercounting cycles.
 * - Detects periodic split-dose schedules (e.g. Gemcitabine + nab-Paclitaxel D1/D8/D15 q28d)
 *   via recurring rest gaps while preserving maintenance cycles after a backbone agent ends.
 */
function countLineCycles(lineExposures, regimenWindowDays) {
  if (!lineExposures.length) return 0;
  const multiDayWindow = Math.min(SAME_CYCLE_MULTI_DAY_WINDOW, regimenWindowDays);

  const daysByDrug = new Map();
  for (const ex of lineExposures) {
    let list = daysByDrug.get(ex.conceptId);
    if (!list) {
      list = [];
      daysByDrug.set(ex.conceptId, list);
    }
    list.push(ex.startDay);
  }

  const drugClusters = [];
  for (const [cid, days] of daysByDrug.entries()) {
    days.sort((a, b) => a - b);
    drugClusters.push({ cid, clusters: clusterDrugDays(days, multiDayWindow) });
  }

  // Prefer repeating drugs (>=2 clusters) over one-off Day-0 drugs when picking the cycle backbone
  const repeating = drugClusters.filter(d => d.clusters.length >= 2);
  const pool = repeating.length ? repeating : drugClusters;
  pool.sort((a, b) => a.clusters.length - b.clusters.length || a.clusters[0] - b.clusters[0]);
  const backbone = pool[0].clusters;

  const splitDose = detectSplitDoseCycles(backbone);
  let cycles = splitDose ? splitDose.cycles : backbone.length;

  // Count any additional maintenance cycles occurring after the backbone drug finishes
  if (drugClusters.length > 1 && backbone.length > 0) {
    const lastBackboneDay = backbone[backbone.length - 1];
    let medCycleLen = splitDose?.cycleLength ?? null;
    if (medCycleLen === null && backbone.length >= 2) {
      const gaps = [];
      for (let i = 1; i < backbone.length; i += 1) gaps.push(backbone[i] - backbone[i - 1]);
      medCycleLen = quantile([...gaps].sort((a, b) => a - b), 0.5);
    }
    const tailBuffer = medCycleLen !== null
      ? Math.min(Math.floor(medCycleLen * 0.75), regimenWindowDays)
      : regimenWindowDays;
    const cutoff = lastBackboneDay + Math.max(multiDayWindow, tailBuffer);
    const tailDays = lineExposures
      .filter(ex => ex.startDay > cutoff)
      .map(ex => ex.startDay)
      .sort((a, b) => a - b);
    if (tailDays.length) {
      const tailClusters = clusterDrugDays(tailDays, multiDayWindow);
      const tailSplit = detectSplitDoseCycles(tailClusters);
      cycles += tailSplit ? tailSplit.cycles : tailClusters.length;
    }
  }

  return cycles;
}

/**
 * Derive OHDSI Oncology Extension treatment regimen episodes (1L, 2L, 3L+) per patient from
 * sorted drug exposures/eras:
 * 1. Distinct agents initiated within `regimenWindowDays` of line start define the regimen drug set.
 * 2. Subsequent administrations belonging to that regimen within `gapWindowDays` of the prior
 *    administration end extend the active line of therapy; switching/adding a new drug after the
 *    initiation window or exceeding `gapWindowDays` initiates the next line (`episode_number` + 1).
 * 3. Cycles within each line are counted accurately across weekly (q7d), biweekly (q14d),
 *    triweekly (q21d), monthly (q28d), and multi-day infusion schedules.
 */
export function deriveRegimenEpisodes(exposuresByPerson, { regimenWindowDays = 28, gapWindowDays = 90 } = {}) {
  const episodes = [];
  const episodeEvents = [];
  let nextEpisodeId = 1;

  for (const [pid, rawList] of exposuresByPerson.entries()) {
    const sorted = [...rawList].sort((a, b) => a.startDay - b.startDay || a.conceptId - b.conceptId);
    const patientEpisodes = [];

    for (let i = 0; i < sorted.length;) {
      const lineAnchorDay = sorted[i].startDay;
      const regimenDrugs = new Map();
      let j = i;
      // Phase 1: identify the combination regimen drug set within the co-initiation window
      while (j < sorted.length && sorted[j].startDay - lineAnchorDay <= regimenWindowDays) {
        regimenDrugs.set(sorted[j].conceptId, sorted[j].label);
        j += 1;
      }

      const lineExposures = sorted.slice(i, j);
      let lineEndDay = lineExposures.reduce((m, ex) => Math.max(m, ex.endDay), lineAnchorDay);

      // Phase 2: extend active line while subsequent exposures belong to the same regimen within gapWindowDays
      while (j < sorted.length) {
        const ex = sorted[j];
        if (!regimenDrugs.has(ex.conceptId)) break;
        if (ex.startDay - lineEndDay > gapWindowDays) break;
        lineExposures.push(ex);
        if (ex.endDay > lineEndDay) lineEndDay = ex.endDay;
        j += 1;
      }

      const drugIds = [...regimenDrugs.keys()].sort((a, b) => a - b);
      const regimenKey = drugIds.join('+');
      const regimenLabel = drugIds.map(id => regimenDrugs.get(id)).join(' + ');
      const cycles = countLineCycles(lineExposures, regimenWindowDays);

      patientEpisodes.push({
        episodeId: nextEpisodeId++,
        personId: pid,
        episodeNumber: patientEpisodes.length + 1,
        startDay: lineAnchorDay,
        endDay: lineEndDay,
        drugIds,
        regimenKey,
        regimenLabel,
        cycles,
        eventIds: lineExposures.map(ex => ({ eventId: ex.eventId, fieldConceptId: ex.fieldConceptId })),
      });
      i = j;
    }

    for (let k = 0; k < patientEpisodes.length; k += 1) {
      const ep = patientEpisodes[k];
      const nextEp = patientEpisodes[k + 1];
      ep.ttntDays = nextEp ? Math.max(0, nextEp.startDay - ep.startDay) : null;
      ep.durationDays = Math.max(1, ep.endDay - ep.startDay + 1);
      episodes.push(ep);
      for (const ev of ep.eventIds) {
        episodeEvents.push({
          episodeId: ep.episodeId,
          eventId: ev.eventId,
          fieldConceptId: ev.fieldConceptId,
        });
      }
    }
  }

  return { episodes, episodeEvents };
}

/**
 * Build a child -> RxNorm Ingredient ancestor lookup from `concept_ancestor` + `concept`
 * so `drug_exposure` clinical drug concepts (e.g. "paclitaxel 100 MG Injection") roll up
 * cleanly to their active RxNorm ingredients (e.g. "paclitaxel") while preserving exact
 * per-infusion administration dates for cycle counting.
 */
function buildIngredientRollupMap(tables) {
  const rollup = new Map();
  const anc = tableAccessor(tables.concept_ancestor);
  if (!anc || !anc.rows.length) return { rollup, warning: null };
  const aCol = anc.index('ancestor_concept_id');
  const dCol = anc.index('descendant_concept_id');
  if (aCol < 0 || dCol < 0) return { rollup, warning: null };

  const concept = tableAccessor(tables.concept);
  if (!concept || !concept.rows.length) {
    return {
      rollup,
      warning: 'Warning: concept table is missing; drug exposures could not be rolled up to RxNorm ingredients and regimens were built at the raw drug_concept_id level.',
    };
  }
  const idIdx = concept.index('concept_id');
  const clsIdx = concept.index('concept_class_id');
  const domIdx = concept.index('domain_id');
  const stdIdx = concept.index('standard_concept');
  const invIdx = concept.index('invalid_reason');
  if (idIdx < 0 || clsIdx < 0) {
    return {
      rollup,
      warning: 'Warning: concept table is missing concept_id or concept_class_id columns; drug exposures could not be rolled up to RxNorm ingredients and regimens were built at the raw drug_concept_id level.',
    };
  }

  const ingredientIds = new Set();
  for (const r of concept.rows) {
    const cid = Number(r[idIdx]);
    if (!Number.isFinite(cid) || cid <= 0) continue;
    const cls = String(r[clsIdx] ?? '').trim().toLowerCase();
    const dom = domIdx >= 0 ? String(r[domIdx] ?? '').trim().toLowerCase() : 'drug';
    const std = stdIdx >= 0 ? String(r[stdIdx] ?? '').trim().toUpperCase() : 'S';
    const inv = invIdx >= 0 ? String(r[invIdx] ?? '').trim() : '';
    if (cls === 'ingredient' && (!dom || dom === 'drug') && (!std || std === 'S') && !inv) {
      ingredientIds.add(cid);
    }
  }
  if (!ingredientIds.size) return { rollup, warning: null };

  const descendantToIngredients = new Map();
  for (const r of anc.rows) {
    const a = Number(r[aCol]);
    const d = Number(r[dCol]);
    if (!Number.isFinite(a) || !Number.isFinite(d) || a <= 0 || d <= 0) continue;
    if (!ingredientIds.has(a)) continue;
    let set = descendantToIngredients.get(d);
    if (!set) {
      set = new Set();
      descendantToIngredients.set(d, set);
    }
    set.add(a);
  }
  for (const [d, set] of descendantToIngredients.entries()) {
    rollup.set(d, [...set].sort((a, b) => a - b));
  }
  return { rollup, warning: null };
}

/**
 * OMOP Oncology Extension Episode & Regimen Builder (Belenkaya et al. 2021, JCO CCI).
 * Audits existing OMOP CDM v5.4 `episode` / `episode_event` tables when present (filtering
 * strictly to Treatment Regimen `episode_concept_id = 32531` and counting disease episodes
 * separately without overwriting source tables), or derives systemic therapy regimens
 * (1L, 2L, 3L+) from `drug_exposure` / `drug_era` (optionally scoped to an index cancer
 * diagnosis and antineoplastic ingredient list), computing duration, cycles, TTNT, and
 * exporting OMOP CDM v5.4 `episode.csv` & `episode_event.csv`.
 */
export function runOncologyEpisodes(bundle, params = {}) {
  const { tables } = bundle;
  const indexConditionIds = parseConceptSet(params.indexConditionIds);
  const regimenDrugIds = parseConceptSet(params.regimenDrugIds);
  const regimenWindowDays = Math.max(1, Math.min(90, Number(params.regimenWindowDays ?? 28)));
  const gapWindowDays = Math.max(7, Math.min(365, Number(params.gapWindowDays ?? 90)));
  const minCellCount = Math.max(0, Number(params.minCellCount ?? 5));

  const concepts = buildConceptLookup(tables);
  const existingEpisodeAcc = tableAccessor(tables.episode);
  const useExistingEpisodes = Boolean(
    existingEpisodeAcc
    && existingEpisodeAcc.rows.length > 0
    && !indexConditionIds.size
    && !regimenDrugIds.size
    && params.forceDerive !== true,
  );

  let episodes = [];
  let episodeEvents = [];
  let sourceMode = 'derived';
  let nonRegimenEpisodes = 0;
  let usedUnfilteredDrugs = false;
  let rollupWarning = null;

  if (useExistingEpisodes) {
    sourceMode = 'existing_episode_table';
    const eidCol = existingEpisodeAcc.index('episode_id');
    const pidCol = existingEpisodeAcc.index('person_id');
    const numCol = existingEpisodeAcc.index('episode_number');
    const objCol = existingEpisodeAcc.index('episode_object_concept_id');
    const cidCol = existingEpisodeAcc.index('episode_concept_id');
    const srcCol = existingEpisodeAcc.index('episode_source_value');
    const sCol = existingEpisodeAcc.index('episode_start_date');
    const eCol = existingEpisodeAcc.index('episode_end_date');

    const regimenEpisodeIds = new Set();
    const byPerson = new Map();
    for (let i = 0; i < existingEpisodeAcc.rows.length; i += 1) {
      const r = existingEpisodeAcc.rows[i];
      if (r[pidCol] === null) continue;
      const epCid = cidCol >= 0 ? Number(r[cidCol]) || 0 : EPISODE_CONCEPT_REGIMEN;
      // Filter strictly to Treatment Regimen (32531); count Disease Episodes (32528/32529/32530/etc.) separately
      if (cidCol >= 0 && epCid !== EPISODE_CONCEPT_REGIMEN) {
        nonRegimenEpisodes += 1;
        continue;
      }
      const pid = String(r[pidCol]);
      const sMs = parseIsoDate(r[sCol]);
      if (sMs === null) continue;
      const eMs = parseIsoDate(r[eCol]) ?? sMs;
      const startDay = Math.floor(sMs / DAY_MS);
      const endDay = Math.max(startDay, Math.floor(eMs / DAY_MS));
      const eid = eidCol >= 0 ? (normalizeId(r[eidCol]) ?? String(i + 1)) : String(i + 1);
      const objCid = objCol >= 0 ? Number(r[objCol]) || 0 : 0;
      const srcVal = srcCol >= 0 && r[srcCol] ? String(r[srcCol]).trim() : '';
      const label = (objCid > 0 ? concepts.get(String(objCid))?.concept_name : null)
        ?? (srcVal || concepts.get(String(epCid))?.concept_name || `Regimen Concept ${objCid || epCid}`);
      const ep = {
        episodeId: eid,
        personId: pid,
        episodeNumber: numCol >= 0 && Number(r[numCol]) > 0 ? Number(r[numCol]) : 1,
        startDay,
        endDay,
        drugIds: srcVal.includes('+') ? srcVal.split('+').map((_, idx) => idx + 1) : [objCid || epCid],
        regimenKey: String(objCid || srcVal || epCid),
        regimenLabel: label,
        cycles: 1,
        durationDays: Math.max(1, endDay - startDay + 1),
        ttntDays: null,
      };
      regimenEpisodeIds.add(eid);
      let list = byPerson.get(pid);
      if (!list) {
        list = [];
        byPerson.set(pid, list);
      }
      list.push(ep);
    }

    // Read existing episode_event table when loaded to count linked events faithfully
    const existingEvAcc = tableAccessor(tables.episode_event);
    if (existingEvAcc && existingEvAcc.rows.length) {
      const eeIdCol = existingEvAcc.index('episode_id');
      const evIdCol = existingEvAcc.index('event_id');
      const fldCol = existingEvAcc.index('episode_event_field_concept_id');
      for (const r of existingEvAcc.rows) {
        const eid = eeIdCol >= 0 ? normalizeId(r[eeIdCol]) : null;
        if (!eid || !regimenEpisodeIds.has(eid)) continue;
        episodeEvents.push({
          episodeId: eid,
          eventId: evIdCol >= 0 ? (normalizeId(r[evIdCol]) ?? '0') : '0',
          fieldConceptId: fldCol >= 0 ? Number(r[fldCol]) : 0,
        });
      }
    }

    for (const list of byPerson.values()) {
      list.sort((a, b) => a.startDay - b.startDay || a.episodeNumber - b.episodeNumber);
      for (let k = 0; k < list.length; k += 1) {
        if (k + 1 < list.length) list[k].ttntDays = Math.max(0, list[k + 1].startDay - list[k].startDay);
        episodes.push(list[k]);
      }
    }
  } else {
    usedUnfilteredDrugs = !regimenDrugIds.size;

    // Optional index cancer diagnosis cohort date filter (also expands via concept_ancestor when present)
    const indexDateByPerson = new Map();
    if (indexConditionIds.size) {
      const condAcc = tableAccessor(tables.condition_occurrence);
      if (!condAcc || !condAcc.rows.length) {
        throw new Error('condition_occurrence table is required when indexConditionIds are specified.');
      }
      const pCol = condAcc.index('person_id');
      const cCol = condAcc.index('condition_concept_id');
      const dCol = condAcc.index('condition_start_date');
      for (const r of condAcc.rows) {
        if (r[pCol] === null) continue;
        if (!indexConditionIds.has(Number(r[cCol]))) continue;
        const ms = parseIsoDate(r[dCol]);
        if (ms === null) continue;
        const day = Math.floor(ms / DAY_MS);
        const pid = String(r[pCol]);
        const prev = indexDateByPerson.get(pid);
        if (prev === undefined || day < prev) indexDateByPerson.set(pid, day);
      }
    }

    // Prefer drug_exposure (preserves exact infusion cycle dates) over drug_era when available
    const drugAcc = tableAccessor(tables.drug_exposure)?.rows.length
      ? { acc: tableAccessor(tables.drug_exposure), isEra: false }
      : tableAccessor(tables.drug_era)?.rows.length
        ? { acc: tableAccessor(tables.drug_era), isEra: true }
        : null;
    if (!drugAcc) {
      throw new Error('Load an OMOP dataset with populated episode, drug_exposure, or drug_era tables.');
    }

    const { acc, isEra } = drugAcc;
    const idCol = acc.index(isEra ? 'drug_era_id' : 'drug_exposure_id');
    const pCol = acc.index('person_id');
    const cCol = acc.index('drug_concept_id');
    const sCol = acc.index(isEra ? 'drug_era_start_date' : 'drug_exposure_start_date');
    const eCol = acc.index(isEra ? 'drug_era_end_date' : 'drug_exposure_end_date');
    const fieldCid = isEra ? FIELD_CONCEPT_DRUG_ERA_ID : FIELD_CONCEPT_DRUG_EXPOSURE_ID;

    const rollupResult = isEra ? { rollup: new Map(), warning: null } : buildIngredientRollupMap(tables);
    const ingredientRollup = rollupResult.rollup;
    rollupWarning = rollupResult.warning;

    const exposuresByPerson = new Map();
    for (let i = 0; i < acc.rows.length; i += 1) {
      const r = acc.rows[i];
      if (r[pCol] === null) continue;
      const pid = String(r[pCol]);
      const rawCid = Number(r[cCol]) || 0;
      if (rawCid <= 0) continue;

      // Roll clinical drug concepts up to RxNorm ingredient(s) via concept_ancestor when available
      const mappedIngredients = ingredientRollup.get(rawCid);
      const candidateIds = mappedIngredients?.length ? mappedIngredients : [rawCid];
      const matchedIds = regimenDrugIds.size
        ? candidateIds.filter(id => regimenDrugIds.has(id) || regimenDrugIds.has(rawCid))
        : candidateIds;
      if (!matchedIds.length) continue;

      const sMs = parseIsoDate(r[sCol]);
      if (sMs === null) continue;
      const startDay = Math.floor(sMs / DAY_MS);
      if (indexConditionIds.size) {
        const idxDay = indexDateByPerson.get(pid);
        if (idxDay === undefined || startDay < idxDay) continue;
      }
      const eMs = parseIsoDate(r[eCol]) ?? sMs;
      const endDay = Math.max(startDay, Math.floor(eMs / DAY_MS));
      const eventId = idCol >= 0 ? (normalizeId(r[idCol]) ?? String(i + 1)) : String(i + 1);

      let list = exposuresByPerson.get(pid);
      if (!list) {
        list = [];
        exposuresByPerson.set(pid, list);
      }
      for (const cid of matchedIds) {
        const label = concepts.get(String(cid))?.concept_name ?? `Drug ${cid}`;
        list.push({
          eventId,
          conceptId: cid,
          label,
          startDay,
          endDay,
          fieldConceptId: fieldCid,
        });
      }
    }

    const derived = deriveRegimenEpisodes(exposuresByPerson, { regimenWindowDays, gapWindowDays });
    episodes = derived.episodes;
    episodeEvents = derived.episodeEvents;
  }

  if (!episodes.length) {
    throw new Error('No treatment regimen episodes (concept_id 32531) were found or derived for the selected cohort and regimen parameters.');
  }

  // Group by (line bucket: 1L, 2L, 3L+) × regimen for summary table with coupled complementary suppression
  const groupMap = new Map();
  const uniquePersons = new Set();
  const lineCounts = new Map();
  let comboEpisodes = 0;
  for (const ep of episodes) {
    uniquePersons.add(ep.personId);
    const lineLabel = ep.episodeNumber >= 3 ? '3L+' : `${ep.episodeNumber}L`;
    lineCounts.set(lineLabel, (lineCounts.get(lineLabel) ?? 0) + 1);
    if (ep.drugIds.length >= 2) comboEpisodes += 1;
    const key = `${lineLabel}\t${ep.regimenLabel}`;
    let g = groupMap.get(key);
    if (!g) {
      g = { lineLabel, regimenLabel: ep.regimenLabel, episodes: 0, persons: new Set(), durations: [], cycles: [], ttnts: [] };
      groupMap.set(key, g);
    }
    g.episodes += 1;
    g.persons.add(ep.personId);
    g.durations.push(ep.durationDays);
    g.cycles.push(ep.cycles);
    if (ep.ttntDays !== null) g.ttnts.push(ep.ttntDays);
  }

  const allGroups = [...groupMap.values()].sort((a, b) => a.lineLabel.localeCompare(b.lineLabel) || b.episodes - a.episodes);
  const topGroups = allGroups.slice(0, 30);
  const tailEpisodes = allGroups.slice(30).reduce((s, g) => s + g.episodes, 0);
  const partCounts = topGroups.map(g => g.episodes);
  if (tailEpisodes > 0) partCounts.push(tailEpisodes);
  const personCounts = topGroups.map(g => g.persons.size);
  if (tailEpisodes > 0) personCounts.push(0);

  let epPart = suppressPartition(partCounts, minCellCount);
  let personPart = suppressPartition(personCounts, minCellCount, epPart.supIdx);
  if (personPart.supIdx.size > epPart.supIdx.size) {
    epPart = suppressPartition(partCounts, minCellCount, personPart.supIdx);
    personPart = suppressPartition(personCounts, minCellCount, epPart.supIdx);
  }
  // Enforce per-line complementary protection so an algorithm-aware attacker combining
  // suppressPartition selection order with cross-line inequalities (2L <= 1L) cannot pin
  // a lone suppressed row or insufficient slack inside any line bucket.
  const lineForced = new Set(epPart.supIdx);
  const lineNeedsSuppression = new Set();
  if (minCellCount > 0 && lineForced.size > 0) {
    const byLine = new Map();
    topGroups.forEach((g, idx) => {
      if (!byLine.has(g.lineLabel)) byLine.set(g.lineLabel, []);
      byLine.get(g.lineLabel).push(idx);
    });
    for (const [line, idxs] of byLine.entries()) {
      const hiddenInLine = idxs.filter(idx => lineForced.has(idx));
      if (hiddenInLine.length === 0) continue;
      let hiddenSum = hiddenInLine.reduce((s, idx) => s + partCounts[idx], 0);
      const lineUnsafe = () => (
        hiddenInLine.length < 2
        || hiddenSum < minCellCount + hiddenInLine.length - 1
        || isSuppressedCount(hiddenSum, minCellCount)
      );
      while (lineUnsafe()) {
        const companion = idxs
          .filter(idx => !lineForced.has(idx) && partCounts[idx] > 0)
          .sort((a, b) => partCounts[a] - partCounts[b] || a - b)[0];
        if (companion === undefined) break;
        lineForced.add(companion);
        hiddenInLine.push(companion);
        hiddenSum += partCounts[companion];
      }
      if (lineUnsafe() || hiddenInLine.length === idxs.length) {
        lineNeedsSuppression.add(line);
      }
    }
    if (lineForced.size > epPart.supIdx.size) {
      epPart = suppressPartition(partCounts, minCellCount, lineForced);
      personPart = suppressPartition(personCounts, minCellCount, epPart.supIdx);
    }
  }
  const supIdx = epPart.supIdx;
  const allRowsSuppressed = supIdx.size > 0 && supIdx.size === partCounts.length;

  // Complementary suppression across per-line TTNT progression counts (ttnts.length):
  // prevents e.g. 1L regimens [10, 10] with [5, 1] progressing to 2L (6 total) from publishing a
  // visible median TTNT (>=5) beside [suppressed] (>=1), which would pin 5 and 1 exactly!
  // Include tail regimens (Other regimens, whose TTNT column is always hidden as '—') in the line's
  // hidden pool so top-30 truncation doesn't falsely flag safe multi-regimen transitions to 2L/3L+.
  const ttntSupIdx = new Set(supIdx);
  if (minCellCount > 0) {
    const byLineAll = new Map();
    topGroups.forEach((g, idx) => {
      if (!byLineAll.has(g.lineLabel)) byLineAll.set(g.lineLabel, []);
      byLineAll.get(g.lineLabel).push(idx);
    });
    const tailTtntByLine = new Map();
    for (const g of allGroups.slice(30)) {
      if (g.ttnts.length > 0) {
        tailTtntByLine.set(g.lineLabel, (tailTtntByLine.get(g.lineLabel) ?? 0) + g.ttnts.length);
      }
    }
    for (const [line, idxs] of byLineAll.entries()) {
      const forcedInLine = new Set();
      const ttntCounts = idxs.map((idx, localIdx) => {
        if (supIdx.has(idx)) forcedInLine.add(localIdx);
        return topGroups[idx].ttnts.length;
      });
      const tailTtnt = tailTtntByLine.get(line) ?? 0;
      if (tailTtnt > 0) {
        // Tail TTNT is always withheld in the table ('—'), so when another regimen in this line is
        // hidden it already participates in the hidden complementary pool.
        const anySmallVisible = ttntCounts.some((c, i) => !forcedInLine.has(i) && isSuppressedCount(c, minCellCount));
        if (anySmallVisible || forcedInLine.size > 0) forcedInLine.add(ttntCounts.length);
        ttntCounts.push(tailTtnt);
      }
      const ttntPart = suppressPartition(ttntCounts, minCellCount, forcedInLine);
      for (const localIdx of ttntPart.supIdx) {
        if (localIdx < idxs.length) ttntSupIdx.add(idxs[localIdx]);
      }
      // Only 1L -> 2L and 2L -> 3L+ have a published next-line count in Line Distribution; 3L+ has no 4L total.
      if (ttntPart.suppressTotal && (line === '1L' || line === '2L')) {
        lineNeedsSuppression.add(line === '1L' ? '2L' : '3L+');
      }
    }
    // Also guard small non-progressor complements between consecutive lines: e.g. 1L: 10 and 2L: 9
    // exposes `10 - 9 = 1` patient who did not advance to 2L! Propagate suppression into both
    // `lineNeedsSuppression` AND the regimen rows/chart (`epPart.supIdx`) so neither the aggregate
    // table nor the bar chart can publish both line counts.
    const count1L = lineCounts.get('1L') ?? 0;
    const count2L = lineCounts.get('2L') ?? 0;
    const count3L = lineCounts.get('3L+') ?? 0;
    const tailLines = new Set(allGroups.slice(30).map(g => g.lineLabel));
    const complementForcedRows = new Set();
    if (count1L > 0 && count2L > 0 && count1L > count2L && isSuppressedCount(count1L - count2L, minCellCount)) {
      lineNeedsSuppression.add('2L');
      topGroups.forEach((g, idx) => {
        if (g.lineLabel === '2L') complementForcedRows.add(idx);
      });
      if (tailEpisodes > 0 && tailLines.has('2L')) complementForcedRows.add(topGroups.length);
    }
    if (count2L > 0 && count3L > 0 && count2L > count3L && isSuppressedCount(count2L - count3L, minCellCount)) {
      lineNeedsSuppression.add('3L+');
      topGroups.forEach((g, idx) => {
        if (g.lineLabel === '3L+') complementForcedRows.add(idx);
      });
      if (tailEpisodes > 0 && tailLines.has('3L+')) complementForcedRows.add(topGroups.length);
    }
    if (complementForcedRows.size > 0) {
      const mergedForced = new Set([...supIdx, ...complementForcedRows]);
      epPart = suppressPartition(partCounts, minCellCount, mergedForced);
      personPart = suppressPartition(personCounts, minCellCount, epPart.supIdx);
      for (const idx of epPart.supIdx) {
        supIdx.add(idx);
        ttntSupIdx.add(idx);
      }
    }
  }
  const firstLineUnsafe = lineNeedsSuppression.has('1L');

  // Protect per-line partition (masking lines whose regimens were fully hidden or lacked complementary slack)
  const lineLabels = ['1L', '2L', '3L+'].filter(l => (lineCounts.get(l) ?? 0) > 0);
  const forcedLineIdx = new Set();
  lineLabels.forEach((l, idx) => {
    if (lineNeedsSuppression.has(l)) forcedLineIdx.add(idx);
  });
  const linePart = suppressPartition(lineLabels.map(l => lineCounts.get(l) ?? 0), minCellCount, forcedLineIdx);
  const anyLineHidden = linePart.supIdx.size > 0 || linePart.suppressTotal;

  // Mask grand totals when the total is small, every table row was suppressed, complementary suppression failed,
  // or ANY line bucket is hidden (because visible 1L counts + TTNT progression lower bounds + total episodes
  // would otherwise allow pinning suppressed later-line counts such as 1L=[30,20,10], 2L=[5], 3L+=[1]).
  const hideEpisodeTotals = epPart.suppressTotal || allRowsSuppressed || anyLineHidden || isSuppressedCount(episodes.length, minCellCount);
  const laterLineResidualSmall = isSuppressedCount(Math.max(0, episodes.length - uniquePersons.size), minCellCount);
  const hidePersonsTotal = hideEpisodeTotals || firstLineUnsafe || personPart.suppressTotal || laterLineResidualSmall;

  const headers = ['line', 'regimen', 'episodes', 'unique_patients', 'share_pct', 'median_duration_days', 'median_cycles', 'median_ttnt_days'];
  const rows = topGroups.map((g, idx) => {
    const sup = supIdx.has(idx);
    const durSorted = [...g.durations].sort((a, b) => a - b);
    const cycSorted = [...g.cycles].sort((a, b) => a - b);
    const ttntSorted = [...g.ttnts].sort((a, b) => a - b);
    const ttntSup = sup || anyLineHidden || ttntSupIdx.has(idx) || isSuppressedCount(g.ttnts.length, minCellCount);
    return [
      g.lineLabel,
      sup ? '[suppressed regimen]' : g.regimenLabel,
      sup ? '[suppressed]' : String(g.episodes),
      sup ? '[suppressed]' : String(g.persons.size),
      sup || hideEpisodeTotals ? '—' : formatSuppressedPercent(g.episodes, episodes.length, minCellCount, 1),
      sup ? '[suppressed]' : `${quantile(durSorted, 0.5).toFixed(0)} (${quantile(durSorted, 0.25).toFixed(0)}–${quantile(durSorted, 0.75).toFixed(0)})`,
      sup ? '[suppressed]' : quantile(cycSorted, 0.5).toFixed(1),
      g.ttnts.length === 0 ? '—' : ttntSup ? '[suppressed]' : quantile(ttntSorted, 0.5).toFixed(0),
    ];
  });
  if (tailEpisodes > 0) {
    const tIdx = topGroups.length;
    const sup = supIdx.has(tIdx);
    rows.push([
      'All',
      'Other regimens',
      sup ? '[suppressed]' : String(tailEpisodes),
      '—',
      sup || hideEpisodeTotals ? '—' : formatSuppressedPercent(tailEpisodes, episodes.length, minCellCount, 1),
      '—', '—', '—',
    ]);
  }

  // Export OMOP CDM v5.4 episode.csv and episode_event.csv ONLY in derivation mode (never overwrite
  // or corrupt existing audited v5.4 episode tables!). For multi-drug combinations where no HemOnc
  // regimen concept is loaded, set episode_object_concept_id = 0 and list components in episode_source_value.
  let episodeCsv = null;
  let episodeEventCsv = null;
  let episodeZipBytes = null;
  if (sourceMode === 'derived') {
    const episodeHeaders = [
      'episode_id', 'person_id', 'episode_concept_id', 'episode_start_date', 'episode_start_datetime',
      'episode_end_date', 'episode_end_datetime', 'episode_parent_id', 'episode_number',
      'episode_object_concept_id', 'episode_type_concept_id', 'episode_source_value', 'episode_source_concept_id',
    ];
    const episodeCsvRows = episodes.map(ep => [
      ep.episodeId,
      ep.personId,
      EPISODE_CONCEPT_REGIMEN,
      dayToIso(ep.startDay),
      `${dayToIso(ep.startDay)}T00:00:00`,
      dayToIso(ep.endDay),
      `${dayToIso(ep.endDay)}T00:00:00`,
      '',
      ep.episodeNumber,
      ep.drugIds.length === 1 ? ep.drugIds[0] : 0,
      EPISODE_TYPE_EHR_DERIVED,
      ep.regimenLabel.slice(0, 50),
      0,
    ]);
    const episodeEventHeaders = ['episode_id', 'event_id', 'episode_event_field_concept_id'];
    const episodeEventCsvRows = episodeEvents.map(ev => [ev.episodeId, ev.eventId, ev.fieldConceptId]);

    episodeCsv = toCsv(episodeHeaders, episodeCsvRows, { spreadsheetSafe: false });
    episodeEventCsv = toCsv(episodeEventHeaders, episodeEventCsvRows, { spreadsheetSafe: false });
    episodeZipBytes = zipSync({
      'omop_oncology_v5.4/episode.csv': strToU8(episodeCsv),
      'omop_oncology_v5.4/episode_event.csv': strToU8(episodeEventCsv),
    }, { level: 6 });
  }

  let supComboCount = 0;
  let supComboSum = 0;
  let supMonoCount = 0;
  let supMonoSum = 0;
  for (const idx of supIdx) {
    const g = topGroups[idx];
    if (!g) continue;
    if (g.regimenLabel.includes(' + ')) {
      supComboCount += 1;
      supComboSum += g.episodes;
    } else {
      supMonoCount += 1;
      supMonoSum += g.episodes;
    }
  }
  const comboResidualLeak = tailEpisodes === 0 && minCellCount > 0 && (
    supComboCount === 1
    || isSuppressedCount(supComboSum, minCellCount)
    || supMonoCount === 1
    || isSuppressedCount(supMonoSum, minCellCount)
  );
  const comboSup = hideEpisodeTotals
    || comboResidualLeak
    || isSuppressedCount(comboEpisodes, minCellCount)
    || isSuppressedCount(episodes.length - comboEpisodes, minCellCount);
  const displayTotalEpisodes = hideEpisodeTotals ? '[suppressed]' : suppressSmallCell(episodes.length, minCellCount);
  const displayPersons = hidePersonsTotal
    ? '[suppressed]'
    : suppressSmallCell(uniquePersons.size, minCellCount);
  const lineSummary = anyLineHidden || hideEpisodeTotals
    ? '[suppressed]'
    : lineLabels.map(l => `${l}: ${lineCounts.get(l)}`).join(' · ');
  const displayNonRegimen = nonRegimenEpisodes > 0 ? suppressSmallCell(nonRegimenEpisodes, minCellCount) : '0';
  const displayEpisodeEvents = hideEpisodeTotals ? '[suppressed]' : suppressSmallCell(episodeEvents.length, minCellCount);

  const chartItems = topGroups
    .map((g, idx) => ({ g, idx }))
    .filter(({ idx }) => !supIdx.has(idx))
    .slice(0, 12)
    .map(({ g }) => ({ label: `${g.lineLabel} · ${g.regimenLabel}`, value: g.episodes }));

  const stats = {
    'Patients with Regimens': displayPersons,
    'Regimen Episodes (32531)': displayTotalEpisodes,
    'Line Distribution': lineSummary,
    'Combination Regimens': comboSup ? '[suppressed]' : `${comboEpisodes} (${formatSuppressedPercent(comboEpisodes, episodes.length, minCellCount, 1)})`,
    'Distinct Regimens': allGroups.length,
    'Episode Events Linked': displayEpisodeEvents,
  };
  if (sourceMode === 'existing_episode_table' && nonRegimenEpisodes > 0) {
    stats['Disease / Other Episodes'] = displayNonRegimen;
  }
  if (rollupWarning) {
    stats.Warning = rollupWarning;
  }

  const auditNote = sourceMode === 'existing_episode_table'
    ? `Audited existing OMOP CDM v5.4 episode table in place (filtered to Treatment Regimen 32531; ${displayNonRegimen} non-regimen disease/cycle episode(s) counted separately; original tables not overwritten)`
    : `Derived OMOP CDM v5.4 treatment regimen episodes (co-initiation window ${regimenWindowDays}d, discontinuation gap ${gapWindowDays}d)${usedUnfilteredDrugs ? ' across all drugs (specify antineoplastic RxNorm concept IDs to filter)' : ''}`;

  return {
    headers,
    rows,
    count: rows.length,
    csv: toCsv(headers, rows, { spreadsheetSafe: true }),
    transferCsv: toCsv(headers, rows, { spreadsheetSafe: false }),
    episodeCsv,
    episodeEventCsv,
    episodeZipBytes,
    stats,
    details: {
      sourceMode,
      uniquePersons: displayPersons,
      totalEpisodes: displayTotalEpisodes,
      nonRegimenEpisodes: displayNonRegimen,
      distinctRegimens: allGroups.length,
      comboEpisodes: comboSup ? '[suppressed]' : String(comboEpisodes),
      episodeEventCount: displayEpisodeEvents,
      regimenWindowDays,
      gapWindowDays,
      minCellCount,
      warnings: rollupWarning ? [rollupWarning] : [],
    },
    warnings: rollupWarning ? [rollupWarning] : [],
    plot: chartItems.length
      ? {
          kind: 'hbar',
          title: 'OMOP Oncology regimen episodes by line of therapy',
          xLabel: 'Episodes',
          items: chartItems,
        }
      : null,
    note: `${rollupWarning ? `${rollupWarning} ` : ''}${auditNote}: ${displayTotalEpisodes} regimen episode(s) across ${displayPersons} patient(s).${minCellCount > 0 ? ` Complementary small-cell suppression (<${minCellCount}) applies to the aggregate regimen report` : ' Aggregate regimen report is unsuppressed'}${sourceMode === 'derived' ? '; exported OMOP v5.4 episode.csv / episode_event.csv tables are row-level (episode_object_concept_id = 0 for multi-drug combos without HemOnc concepts) and can be handed off locally.' : '.'}`,
  };
}
