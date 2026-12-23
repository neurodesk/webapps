import { buildConceptLookup, tableAccessor } from './loader.js';
import {
  daysBetween,
  formatSuppressedPercent,
  isSuppressedCount,
  parseIsoDate,
  suppressSmallCell,
  toCsv,
} from './privacy.js';
import { GENDER_LABELS } from './schema.js';

const Z_95 = 1.959963984540054;

const DOMAIN_CONFIG = {
  drug_era: { table: 'drug_era', conceptCol: 'drug_concept_id', startCol: 'drug_era_start_date', sourceCol: null },
  drug_exposure: { table: 'drug_exposure', conceptCol: 'drug_concept_id', startCol: 'drug_exposure_start_date', sourceCol: 'drug_source_value' },
  condition_occurrence: { table: 'condition_occurrence', conceptCol: 'condition_concept_id', startCol: 'condition_start_date', sourceCol: 'condition_source_value' },
  procedure_occurrence: { table: 'procedure_occurrence', conceptCol: 'procedure_concept_id', startCol: 'procedure_date', sourceCol: 'procedure_source_value' },
  cohort: { table: 'cohort', conceptCol: 'cohort_definition_id', startCol: 'cohort_start_date', sourceCol: null },
};

const TEMPORAL_WINDOWS = [
  { id: 'long_prior', label: 'prior_365_31d', lo: -365, hi: -31 },
  { id: 'short_prior', label: 'prior_30_1d', lo: -30, hi: -1 },
  { id: 'index', label: 'day_0', lo: 0, hi: 0 },
  { id: 'short_post', label: 'post_1_30d', lo: 1, hi: 30 },
  { id: 'long_post', label: 'post_31_365d', lo: 31, hi: 365 },
];

function parseIdList(text) {
  if (Array.isArray(text)) return [...new Set(text.map(Number).filter(n => Number.isInteger(n) && n > 0))];
  if (!text) return [];
  return [...new Set(String(text).split(/[\s,;]+/).map(s => Number(s.trim())).filter(n => Number.isInteger(n) && n > 0))];
}

function expandValidIds(tables, seedIds, includeDescendants = true) {
  const out = new Set(seedIds);
  if (!includeDescendants || !seedIds.length) return out;
  const anc = tableAccessor(tables.concept_ancestor);
  if (!anc) return out;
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
  if (aIdx < 0 || dIdx < 0) return out;
  for (const r of anc.rows) {
    if (out.has(Number(r[aIdx]))) {
      const d = Number(r[dIdx]);
      if (Number.isFinite(d) && !invalidIds.has(d)) out.add(d);
    }
  }
  return out;
}

/**
 * Exact Byar (1979) / Breslow & Day (1987) Poisson 95% confidence interval per 1,000 person-years.
 */
export function byarPoissonRateCi(events, personYears) {
  if (!Number.isFinite(personYears) || personYears <= 0) {
    return { rate: 0, lower: 0, upper: 0 };
  }
  const o = Math.max(0, Number(events) || 0);
  const scale = 1000 / personYears;
  if (o === 0) {
    return { rate: 0, lower: 0, upper: Number((3.6888794541139363 * scale).toFixed(2)) };
  }
  const lowerCount = o * (1 - 1 / (9 * o) - Z_95 / (3 * Math.sqrt(o))) ** 3;
  const upperCount = (o + 1) * (1 - 1 / (9 * (o + 1)) + Z_95 / (3 * Math.sqrt(o + 1))) ** 3;
  return {
    rate: Number((o * scale).toFixed(2)),
    lower: Number((Math.max(0, lowerCount) * scale).toFixed(2)),
    upper: Number((upperCount * scale).toFixed(2)),
  };
}

function parseImportedNumber(raw) {
  if (raw === null || raw === undefined) return NaN;
  if (typeof raw === 'string' && raw.trim() === '') return NaN;
  const n = Number(raw);
  return Number.isFinite(n) ? n : NaN;
}

function formatImportedCount(raw, minCellCount) {
  if (!Number.isFinite(raw)) return '—';
  if (raw < 0) {
    const threshold = Math.max(Math.abs(raw), minCellCount);
    return `<${threshold}`;
  }
  return suppressSmallCell(raw, minCellCount);
}

function isImportedSuppressed(raw, minCellCount) {
  if (!Number.isFinite(raw)) return true;
  if (raw < 0) return true;
  return isSuppressedCount(raw, minCellCount);
}

function applyImportedComplementarySuppression(entries, parentIndices, childIndices, supSet, minCellCount, { peerIndices = [] } = {}) {
  const hasKnownTotal = parentIndices.length > 0 || peerIndices.length > 0;
  if (minCellCount <= 0 || !hasKnownTotal || childIndices.length === 0) return;
  const hidden = new Set(childIndices.filter(i => supSet.has(i)));
  if (hidden.size === 0) return;

  let knownPosSum = 0;
  let knownPosCount = 0;
  let unknownCount = 0;
  for (const i of hidden) {
    const c = entries[i].nCases;
    if (Number.isFinite(c) && c > 0) {
      knownPosSum += c;
      knownPosCount += 1;
    } else if (!Number.isFinite(c) || c < 0) {
      unknownCount += 1;
    }
  }
  const hiddenTotal = () => knownPosCount + unknownCount;
  const needsMore = () => (
    hiddenTotal() === 1
    || (unknownCount === 0 && knownPosCount > 0 && (knownPosSum < minCellCount + knownPosCount - 1 || isSuppressedCount(knownPosSum, minCellCount)))
    || (unknownCount > 0 && (hiddenTotal() < 2 || knownPosSum + unknownCount < minCellCount + hiddenTotal() - 1))
  );
  while (needsMore()) {
    let minVal = Infinity;
    let minIdx = -1;
    for (const i of childIndices) {
      if (hidden.has(i)) continue;
      const c = entries[i].nCases;
      if (Number.isFinite(c) && c > 0 && c < minVal) {
        minVal = c;
        minIdx = i;
      }
    }
    if (minIdx < 0) break;
    hidden.add(minIdx);
    supSet.add(minIdx);
    knownPosSum += minVal;
    knownPosCount += 1;
  }
  // If complementary slack across children is still insufficient (e.g., single child row or sum < k + hidden - 1),
  // suppress the additive parent total row(s) AND any peer margin rows that would otherwise expose that total.
  if (needsMore()) {
    for (const pIdx of parentIndices) supSet.add(pIdx);
    for (const peerIdx of peerIndices) supSet.add(peerIdx);
  }
}

function summarizeImportedDiagnostics(tables, minCellCount) {
  const irAcc = tableAccessor(tables.incidence_rate);
  const cntAcc = tableAccessor(tables.cohort_count);
  const ovlAcc = tableAccessor(tables.cohort_overlap);
  const rows = [];
  const headers = ['section', 'cohort_id', 'stratum', 'subjects_or_cases', 'person_years', 'rate_per_1000_py'];
  const cntPlotItems = [];
  const irPlotItems = [];
  const ovlPlotItems = [];

  if (cntAcc) {
    const cId = cntAcc.index('cohort_id');
    const cName = cntAcc.index('cohort_name');
    const cSub = cntAcc.index('cohort_subjects');
    const cEnt = cntAcc.index('cohort_entries');
    for (const r of cntAcc.rows) {
      const subs = cSub >= 0 ? parseImportedNumber(r[cSub]) : NaN;
      const ents = cEnt >= 0 ? parseImportedNumber(r[cEnt]) : subs;
      const cidVal = cId >= 0 ? (r[cId] ?? '—') : '—';
      const cnameVal = cName >= 0 && r[cName] ? String(r[cName]).trim() : '';
      rows.push([
        'cohort_count',
        cidVal,
        `Entries: ${formatImportedCount(ents, minCellCount)}`,
        formatImportedCount(subs, minCellCount),
        '—',
        '—',
      ]);
      if (!isImportedSuppressed(subs, minCellCount) && Number.isFinite(subs) && subs > 0) {
        cntPlotItems.push({ label: cnameVal || `Cohort ${cidVal}`, value: subs });
      }
    }
  }
  if (irAcc) {
    const cId = irAcc.index('cohort_id');
    const age = irAcc.index('age_group');
    const gen = irAcc.index('gender');
    const calYr = irAcc.index('calendar_year');
    const cases = irAcc.index('cohort_count');
    const py = irAcc.index('person_years');
    const ir = irAcc.index('incidence_rate');
    const distinctIrCohorts = new Set(irAcc.rows.map(r => (cId >= 0 ? String(r[cId] ?? '') : '')));
    const multiCohortIr = distinctIrCohorts.size > 1;

    const isAllValue = v => {
      const s = String(v ?? '').trim().toLowerCase();
      return s === '' || s === 'all' || s === 'all ages' || s === 'all sex' || s === 'all gender' || s === '—';
    };

    const parsedIr = irAcc.rows.map(r => {
      const nCases = cases >= 0 ? parseImportedNumber(r[cases]) : NaN;
      const nPy = py >= 0 ? parseImportedNumber(r[py]) : NaN;
      const nIr = ir >= 0 ? parseImportedNumber(r[ir]) : NaN;
      const cidVal = cId >= 0 ? (r[cId] ?? '—') : '—';
      const ageRaw = age >= 0 && r[age] !== null ? String(r[age]).trim() : '';
      const genRaw = gen >= 0 && r[gen] !== null ? String(r[gen]).trim() : '';
      const yrRaw = calYr >= 0 && r[calYr] !== null ? String(r[calYr]).trim() : '';
      const hasAge = !isAllValue(ageRaw);
      const hasGen = !isAllValue(genRaw);
      const hasYear = !isAllValue(yrRaw);
      const ageLabel = hasAge ? ageRaw : 'All ages';
      const genLabel = hasGen ? genRaw : 'All sex';
      const baseStratum = `${ageLabel} · ${genLabel}`;
      const stratum = hasYear ? `${baseStratum} (${yrRaw})` : baseStratum;
      return {
        r,
        nCases,
        nPy,
        nIr,
        cidVal,
        ageKey: hasAge ? ageRaw.toLowerCase() : '__all__',
        genKey: hasGen ? genRaw.toLowerCase() : '__all__',
        yrKey: hasYear ? yrRaw.toLowerCase() : '__all__',
        hasAge,
        hasGen,
        hasYear,
        stratum,
      };
    });

    const irSupSet = new Set();
    parsedIr.forEach((item, idx) => {
      if (isImportedSuppressed(item.nCases, minCellCount)) irSupSet.add(idx);
    });

    // Apply complementary suppression across ALL 7 non-empty additive margins of (age_group, gender, calendar_year):
    // 1-way (age, gen, yr), 2-way (age×gen, age×yr, gen×yr), and 3-way (age×gen×yr) whenever EITHER an explicit
    // parent total row exists OR a peer complete margin at the same fixed slice exposes the same grand total
    // (e.g. Age [40, 60] beside Gender [99, 1] without an explicit Overall row -> Gender 99 must be absorbed!).
    if (minCellCount > 0 && irSupSet.size > 0) {
      // Index child groups by their parent slice key `(cid, fixedAge, fixedGen, fixedYr)` across all 7 masks
      // so sibling margins sharing the same total (e.g. Age vs Gender at `(cid, __all__, __all__, __all__)`) protect each other.
      const sliceKeyFor = (it, splitAge, splitGen, splitYr) => (
        `${it.cidVal}\t${splitAge ? '__all__' : it.ageKey}\t${splitGen ? '__all__' : it.genKey}\t${splitYr ? '__all__' : it.yrKey}`
      );
      for (let pass = 0; pass < 4; pass += 1) {
        const before = irSupSet.size;
        // Collect all margin child sets keyed by the exact parent slice they sum to
        const byParentSlice = new Map();
        for (let mask = 1; mask <= 7; mask += 1) {
          const splitAge = (mask & 1) !== 0;
          const splitGen = (mask & 2) !== 0;
          const splitYr = (mask & 4) !== 0;
          parsedIr.forEach((it, idx) => {
            const isParent = (!splitAge || !it.hasAge) && (!splitGen || !it.hasGen) && (!splitYr || !it.hasYear);
            const isChild = (!splitAge || it.hasAge) && (!splitGen || it.hasGen) && (!splitYr || it.hasYear);
            if (!isParent && !isChild) return;
            const sKey = sliceKeyFor(it, splitAge, splitGen, splitYr);
            let slice = byParentSlice.get(sKey);
            if (!slice) {
              slice = { parents: new Set(), masks: new Map() };
              byParentSlice.set(sKey, slice);
            }
            if (isParent) {
              slice.parents.add(idx);
            } else {
              if (!slice.masks.has(mask)) slice.masks.set(mask, []);
              slice.masks.get(mask).push(idx);
            }
          });
        }
        for (const slice of byParentSlice.values()) {
          const parentIndices = [...slice.parents];
          for (const [mask, childIndices] of slice.masks.entries()) {
            // Peer margins: any OTHER mask under the same parent slice whose children are ALL visible (so summing them reveals the total!)
            const peerIndices = [];
            for (const [otherMask, otherChildren] of slice.masks.entries()) {
              if (otherMask === mask || otherChildren.length === 0) continue;
              const allVisible = otherChildren.every(i => !irSupSet.has(i) && Number.isFinite(parsedIr[i].nCases));
              if (allVisible) peerIndices.push(...otherChildren);
            }
            applyImportedComplementarySuppression(parsedIr, parentIndices, childIndices, irSupSet, minCellCount, { peerIndices });
          }
        }
        if (irSupSet.size === before) break;
      }
    }

    parsedIr.forEach((it, idx) => {
      const missingCount = !Number.isFinite(it.nCases);
      const compSup = irSupSet.has(idx);
      const rateSuppressed = missingCount || compSup;
      const countCell = missingCount
        ? '—'
        : (compSup ? '[suppressed]' : formatImportedCount(it.nCases, minCellCount));
      rows.push([
        'incidence_rate',
        it.cidVal,
        it.stratum,
        countCell,
        rateSuppressed ? '—' : (Number.isFinite(it.nPy) ? it.nPy.toFixed(1) : '—'),
        rateSuppressed ? '—' : (Number.isFinite(it.nIr) ? it.r[ir] : '—'),
      ]);
      if (!rateSuppressed && Number.isFinite(it.nIr) && it.nIr > 0) {
        irPlotItems.push({ label: multiCohortIr ? `C${it.cidVal}: ${it.stratum}` : it.stratum, value: it.nIr, hasYear: it.hasYear });
      }
    });
  }
  if (ovlAcc) {
    const tId = ovlAcc.index('target_cohort_id');
    const cId = ovlAcc.index('comparator_cohort_id');
    const both = ovlAcc.index('either_subjects');
    const same = ovlAcc.index('both_subjects');
    for (const r of ovlAcc.rows) {
      const b = same >= 0 ? parseImportedNumber(r[same]) : NaN;
      const e = both >= 0 ? parseImportedNumber(r[both]) : NaN;
      const pctSuppressed = isImportedSuppressed(b, minCellCount) || isImportedSuppressed(e, minCellCount);
      const pairLabel = `${tId >= 0 ? r[tId] : '?'} vs ${cId >= 0 ? r[cId] : '?'}`;
      rows.push([
        'cohort_overlap',
        pairLabel,
        `Either: ${formatImportedCount(e, minCellCount)}`,
        formatImportedCount(b, minCellCount),
        '—',
        !pctSuppressed && e > 0 ? formatSuppressedPercent(b, e, minCellCount, 1) : '—',
      ]);
      if (!pctSuppressed && Number.isFinite(b) && b > 0) {
        ovlPlotItems.push({ label: pairLabel, value: b });
      }
    }
  }

  let plot = null;
  if (irPlotItems.length > 0) {
    const overallIrItems = irPlotItems.filter(it => !it.hasYear);
    const chosenIr = overallIrItems.length > 0 ? overallIrItems : irPlotItems;
    plot = {
      kind: 'hbar',
      title: 'Imported incidence rate per 1,000 person-years (top strata)',
      xLabel: 'Incidence rate / 1,000 PY',
      items: chosenIr
        .sort((a, b) => b.value - a.value)
        .slice(0, 12)
        .map(({ label, value }) => ({ label, value })),
    };
  } else if (cntPlotItems.length > 0) {
    plot = {
      kind: 'hbar',
      title: 'Imported cohort subject counts',
      xLabel: 'Subjects',
      items: cntPlotItems.sort((a, b) => b.value - a.value).slice(0, 12),
    };
  } else if (ovlPlotItems.length > 0) {
    plot = {
      kind: 'hbar',
      title: 'Imported cohort overlap subjects',
      xLabel: 'Overlapping subjects',
      items: ovlPlotItems.sort((a, b) => b.value - a.value).slice(0, 12),
    };
  }

  return {
    headers,
    rows: rows.slice(0, 500),
    count: rows.length,
    csv: toCsv(headers, rows, { spreadsheetSafe: true }),
    transferCsv: toCsv(headers, rows, { spreadsheetSafe: false }),
    tableLabel: 'Imported CohortDiagnostics summary',
    stats: {
      'Mode': 'Imported CohortDiagnostics',
      'Rows': rows.length,
      'Count Rows': cntAcc ? cntAcc.rows.length : 0,
      'Incidence Rows': irAcc ? irAcc.rows.length : 0,
      'Overlap Rows': ovlAcc ? ovlAcc.rows.length : 0,
    },
    details: { mode: 'imported-cohort-diagnostics', minCellCount },
    plot,
    note: `Summarized ${rows.length} rows from imported OHDSI CohortDiagnostics CSV tables.`,
  };
}

function ageBand(age) {
  if (!Number.isFinite(age)) return 'Unknown';
  if (age < 30) return '<30';
  if (age < 50) return '30–49';
  if (age < 65) return '50–64';
  if (age < 80) return '65–79';
  return '80+';
}

/**
 * Cohort Diagnostics: runs OHDSI CohortDiagnostics-style evaluation on local OMOP cohorts
 * (index event breakdown, 5-window temporal characterization, cohort overlap, and age/sex-stratified
 * incidence rates with Byar Poisson 95% CIs) or imports precomputed CohortDiagnostics CSV bundles.
 */
export function runCohortDiagnostics(bundle, params = {}) {
  const { tables } = bundle;
  const minCellCount = Math.max(0, Number(params.minCellCount ?? 0));

  if (!tables.person && (tables.incidence_rate || tables.cohort_count || tables.cohort_overlap)) {
    return summarizeImportedDiagnostics(tables, minCellCount);
  }
  if (!tables.person) {
    throw new Error('Load either an OMOP CDM dataset (with person.csv) or OHDSI CohortDiagnostics CSV tables.');
  }

  const cohortDomain = String(params.cohortDomain ?? 'drug_era');
  const domainCfg = DOMAIN_CONFIG[cohortDomain];
  if (!domainCfg) throw new Error(`Unsupported cohort domain: ${cohortDomain}`);
  const entryTable = tableAccessor(tables[domainCfg.table]);
  if (!entryTable) throw new Error(`Table ${domainCfg.table} is not present in the loaded dataset.`);

  const includeDescendants = params.includeDescendants !== false;
  const targetSeeds = parseIdList(params.targetConceptIds);
  const compSeeds = parseIdList(params.comparatorConceptIds);
  if (!targetSeeds.length) throw new Error('Specify at least one target concept_id (or cohort_definition_id).');

  const isCohortMode = cohortDomain === 'cohort';
  const targetSet = isCohortMode ? new Set(targetSeeds) : expandValidIds(tables, targetSeeds, includeDescendants);
  const compSet = isCohortMode ? new Set(compSeeds) : expandValidIds(tables, compSeeds, includeDescendants);
  const concepts = buildConceptLookup(tables);

  const personTable = tableAccessor(tables.person);
  const demo = new Map();
  const pIdIdx = personTable.index('person_id');
  const gIdx = personTable.index('gender_concept_id');
  const yIdx = personTable.index('year_of_birth');
  for (const r of personTable.rows) {
    if (r[pIdIdx] === null) continue;
    demo.set(String(r[pIdIdx]), {
      sex: GENDER_LABELS[Number(r[gIdx] ?? 0)] ?? 'Unknown',
      yob: yIdx >= 0 && r[yIdx] !== null ? Number(r[yIdx]) : null,
    });
  }

  // Build observation period lookup & death lookup for exact person-years at risk
  const obsByPerson = new Map();
  const obsTable = tableAccessor(tables.observation_period);
  if (obsTable) {
    const opP = obsTable.index('person_id');
    const opS = obsTable.index('observation_period_start_date');
    const opE = obsTable.index('observation_period_end_date');
    for (const r of obsTable.rows) {
      const pid = r[opP];
      const s = parseIsoDate(r[opS]);
      const e = parseIsoDate(r[opE]);
      if (pid === null || s === null || e === null || e < s) continue;
      let list = obsByPerson.get(String(pid));
      if (!list) {
        list = [];
        obsByPerson.set(String(pid), list);
      }
      list.push([s, e]);
    }
    for (const list of obsByPerson.values()) {
      list.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    }
  }

  const deathByPerson = new Map();
  const deathTable = tableAccessor(tables.death);
  if (deathTable) {
    const dp = deathTable.index('person_id');
    const dd = deathTable.index('death_date');
    for (const r of deathTable.rows) {
      if (r[dp] === null) continue;
      const ms = parseIsoDate(r[dd]);
      if (ms !== null) deathByPerson.set(String(r[dp]), ms);
    }
  }

  // Earliest entry per person for target & comparator, plus index event concept breakdown
  const pidCol = entryTable.index(isCohortMode ? 'subject_id' : 'person_id');
  const cidCol = entryTable.index(domainCfg.conceptCol);
  const startCol = entryTable.index(domainCfg.startCol);
  const srcCol = domainCfg.sourceCol ? entryTable.index(domainCfg.sourceCol) : -1;

  const targetFirst = new Map();
  const compFirst = new Map();
  const indexConceptCounts = new Map();

  for (const r of entryTable.rows) {
    if (r[pidCol] === null) continue;
    const pid = String(r[pidCol]);
    const cid = Number(r[cidCol]);
    const ms = parseIsoDate(r[startCol]);
    if (!Number.isFinite(cid) || ms === null) continue;
    const srcVal = srcCol >= 0 && r[srcCol] !== null ? String(r[srcCol]) : '';

    if (targetSet.has(cid)) {
      const prev = targetFirst.get(pid);
      if (!prev || ms < prev.ms) targetFirst.set(pid, { ms, cid, srcVal });
    }
    if (compSet.has(cid)) {
      const prev = compFirst.get(pid);
      if (!prev || ms < prev.ms) compFirst.set(pid, { ms, cid, srcVal });
    }
  }

  if (!targetFirst.size) {
    throw new Error('No subjects matched the target cohort criteria.');
  }

  for (const { cid } of targetFirst.values()) {
    indexConceptCounts.set(cid, (indexConceptCounts.get(cid) ?? 0) + 1);
  }

  // 1) Cohort overlap (Target vs Comparator)
  let targetOnly = 0;
  let compOnly = 0;
  let bothCount = 0;
  let targetFirstCount = 0;
  let compFirstCount = 0;
  let sameDayCount = 0;
  for (const [pid, t] of targetFirst.entries()) {
    const c = compFirst.get(pid);
    if (!c) {
      targetOnly += 1;
    } else {
      bothCount += 1;
      if (t.ms < c.ms) targetFirstCount += 1;
      else if (c.ms < t.ms) compFirstCount += 1;
      else sameDayCount += 1;
    }
  }
  for (const pid of compFirst.keys()) {
    if (!targetFirst.has(pid)) compOnly += 1;
  }
  const unionN = targetOnly + compOnly + bothCount;
  const jaccard = unionN > 0 ? Number((bothCount / unionN).toFixed(3)) : 0;

  // Complementary suppression for overlap breakdown so published targetN / comparatorN cannot reconstruct hidden cells
  const overlapPrimarySup = compSeeds.length > 0 && minCellCount > 0 && (
    isSuppressedCount(bothCount, minCellCount)
    || isSuppressedCount(targetOnly, minCellCount)
    || isSuppressedCount(compOnly, minCellCount)
  );
  const orderTriple = [targetFirstCount, compFirstCount, sameDayCount];
  const orderSupFlags = orderTriple.map(v => isSuppressedCount(v, minCellCount));
  const orderSupCount = orderSupFlags.filter(Boolean).length;
  const orderHideAll = overlapPrimarySup || orderSupCount > 0;
  const overlapDisplay = {
    targetOnly: overlapPrimarySup ? '[suppressed]' : suppressSmallCell(targetOnly, minCellCount),
    comparatorOnly: overlapPrimarySup ? '[suppressed]' : suppressSmallCell(compOnly, minCellCount),
    both: overlapPrimarySup ? '[suppressed]' : suppressSmallCell(bothCount, minCellCount),
    targetFirst: orderHideAll ? '[suppressed]' : suppressSmallCell(targetFirstCount, minCellCount),
    comparatorFirst: orderHideAll ? '[suppressed]' : suppressSmallCell(compFirstCount, minCellCount),
    sameDay: orderHideAll ? '[suppressed]' : suppressSmallCell(sameDayCount, minCellCount),
    jaccard: overlapPrimarySup || isSuppressedCount(bothCount, minCellCount) ? '—' : jaccard,
  };

  // 2) Stratified incident rates for target cohort across observed, post-washout person-time at risk.
  // Prevalent subjects (first target event before observation start + washout) are excluded from time-at-risk,
  // events outside observation or after death are never counted as incident cases, and each person's
  // time-at-risk is split across calendar years so aging during follow-up never creates age-migration bias.
  const washoutDays = Math.max(0, Number(params.washoutDays ?? 0));
  const washoutMs = washoutDays * 86_400_000;
  let prevalentExcluded = 0;
  const strata = new Map();
  const ensureStratum = key => {
    let s = strata.get(key);
    if (!s) {
      s = { key, personsSet: new Set(), cases: 0, personDays: 0 };
      strata.set(key, s);
    }
    return s;
  };

  for (const [pid, d] of demo.entries()) {
    const spans = obsByPerson.get(pid);
    if (!spans || !spans.length) continue;
    const tEv = targetFirst.get(pid);
    const deathMs = deathByPerson.get(pid) ?? null;

    // Exclude prevalent cases occurring prior to first eligible risk start
    if (tEv && tEv.ms < spans[0][0] + washoutMs) {
      prevalentExcluded += 1;
      continue;
    }

    for (const [lo, hi] of spans) {
      const tarStart = lo + washoutMs;
      if (tarStart > hi) continue;
      if (deathMs !== null && deathMs < tarStart) break;
      if (tEv && tEv.ms < tarStart) break;
      let end = hi;
      if (deathMs !== null && deathMs < end) end = deathMs;
      let isIncidentInSpan = false;
      if (tEv && tEv.ms >= tarStart && tEv.ms <= end) {
        end = tEv.ms;
        isIncidentInSpan = true;
      }
      if (end >= tarStart) {
        const yStart = new Date(tarStart).getUTCFullYear();
        const yEnd = new Date(end).getUTCFullYear();
        for (let yr = yStart; yr <= yEnd; yr += 1) {
          const yrLo = Math.max(tarStart, Date.UTC(yr, 0, 1));
          const yrHi = Math.min(end, Date.UTC(yr, 11, 31));
          if (yrHi < yrLo) continue;
          const daysInYear = Math.max(1, (daysBetween(yrLo, yrHi) ?? 0) + 1);
          const age = d.yob !== null ? yr - d.yob : NaN;
          const band = ageBand(age);
          const key = `${band} · ${d.sex}`;
          const s = ensureStratum(key);
          s.personsSet.add(pid);
          s.personDays += daysInYear;
          if (isIncidentInSpan && tEv.ms >= yrLo && tEv.ms <= yrHi) {
            s.cases += 1;
          }
        }
      }
      if (isIncidentInSpan || (deathMs !== null && deathMs <= hi)) break;
    }
  }

  const sortedStrata = [...strata.values()]
    .map(s => ({
      key: s.key,
      personsAtRisk: s.personsSet.size,
      cases: s.cases,
      personDays: s.personDays,
    }))
    .sort((a, b) => a.key.localeCompare(b.key));

  // Primary + secondary complementary suppression across incidence strata so overall totals/CIs never leak a hidden stratum
  const suppressedStrataIdx = new Set();
  if (minCellCount > 0) {
    sortedStrata.forEach((s, idx) => {
      if (isSuppressedCount(s.cases, minCellCount) || isSuppressedCount(s.personsAtRisk, minCellCount)) {
        suppressedStrataIdx.add(idx);
      }
    });
    if (suppressedStrataIdx.size === 1) {
      let bestIdx = -1;
      let bestCases = Infinity;
      sortedStrata.forEach((s, idx) => {
        if (!suppressedStrataIdx.has(idx) && s.cases > 0 && s.cases < bestCases) {
          bestCases = s.cases;
          bestIdx = idx;
        }
      });
      if (bestIdx < 0) {
        let bestRisk = Infinity;
        sortedStrata.forEach((s, idx) => {
          if (!suppressedStrataIdx.has(idx) && s.personsAtRisk > 0 && s.personsAtRisk < bestRisk) {
            bestRisk = s.personsAtRisk;
            bestIdx = idx;
          }
        });
      }
      if (bestIdx >= 0) suppressedStrataIdx.add(bestIdx);
    }
  }

  let totalCases = 0;
  let totalPy = 0;
  const irRows = [];
  sortedStrata.forEach((s, idx) => {
    const py = s.personDays / 365.25;
    totalCases += s.cases;
    totalPy += py;
    const ci = byarPoissonRateCi(s.cases, py);
    const sup = suppressedStrataIdx.has(idx);
    irRows.push([
      s.key,
      sup ? '[suppressed]' : String(s.personsAtRisk),
      sup ? '[suppressed]' : String(s.cases),
      sup ? '—' : Number(py.toFixed(1)),
      sup ? '—' : ci.rate,
      sup ? '—' : `${ci.lower}–${ci.upper}`,
    ]);
  });
  const overallCi = byarPoissonRateCi(totalCases, totalPy);
  // Hide overall IR/Byar CI whenever totalCases is small OR any stratum is suppressed
  // (prevents inverting lower/rate ratio to recover totalCases and back-calculate suppressed strata)
  const overallSup = isSuppressedCount(totalCases, minCellCount) || suppressedStrataIdx.size > 0;

  // 3) 5-window temporal characterization of top conditions in the target cohort
  const condTable = tableAccessor(tables.condition_occurrence);
  const conceptWinCounts = new Map();
  if (condTable) {
    const cp = condTable.index('person_id');
    const cc = condTable.index('condition_concept_id');
    const cs = condTable.index('condition_start_date');
    for (const r of condTable.rows) {
      if (r[cp] === null) continue;
      const pid = String(r[cp]);
      const tEv = targetFirst.get(pid);
      if (!tEv) continue;
      const cid = Number(r[cc]);
      const ms = parseIsoDate(r[cs]);
      if (!Number.isFinite(cid) || cid === 0 || ms === null) continue;
      const delta = daysBetween(tEv.ms, ms);
      const win = TEMPORAL_WINDOWS.find(w => delta >= w.lo && delta <= w.hi);
      if (!win) continue;
      let byWin = conceptWinCounts.get(cid);
      if (!byWin) {
        byWin = Object.fromEntries(TEMPORAL_WINDOWS.map(w => [w.id, new Set()]));
        conceptWinCounts.set(cid, byWin);
      }
      byWin[win.id].add(pid);
    }
  }

  const temporalHeaders = [
    'concept_id',
    'concept_name',
    'domain',
    ...TEMPORAL_WINDOWS.map(w => w.label),
    'total_target_persons',
  ];
  const temporalScored = [...conceptWinCounts.entries()].map(([cid, byWin]) => {
    const anyPersons = new Set();
    for (const set of Object.values(byWin)) {
      for (const pid of set) anyPersons.add(pid);
    }
    return {
      cid,
      name: concepts.get(String(cid))?.concept_name ?? `Concept ${cid}`,
      byWin,
      total: anyPersons.size,
    };
  }).sort((a, b) => b.total - a.total);

  const targetN = targetFirst.size;
  const temporalRows = temporalScored.slice(0, 100).map(item => [
    item.cid,
    item.name,
    'Condition',
    ...TEMPORAL_WINDOWS.map(w => {
      const cnt = item.byWin[w.id].size;
      if (cnt === 0) return '0%';
      return formatSuppressedPercent(cnt, targetN, minCellCount, 1);
    }),
    suppressSmallCell(item.total, minCellCount),
  ]);

  // Index breakdown rows (fallback when no condition_occurrence rows exist)
  const indexRows = [...indexConceptCounts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 15)
    .map(([cid, cnt]) => [
      cid,
      concepts.get(String(cid))?.concept_name ?? `Concept ${cid}`,
      suppressSmallCell(cnt, minCellCount),
      formatSuppressedPercent(cnt, targetN, minCellCount, 1),
    ]);

  // Summary detail table: stratified incidence + overlap
  const detailHeaders = ['Stratum (Age · Sex)', 'At Risk', 'Target Events', 'Person-Years', 'IR / 1,000 PY', '95% Byar CI'];
  const chartItems = sortedStrata
    .filter((s, idx) => !suppressedStrataIdx.has(idx) && s.personDays > 0)
    .map(s => ({ label: s.key, value: byarPoissonRateCi(s.cases, s.personDays / 365.25).rate }))
    .sort((a, b) => b.value - a.value)
    .slice(0, 12);

  const mainHeaders = temporalRows.length ? temporalHeaders : ['index_concept_id', 'concept_name', 'subjects', 'share_pct'];
  const mainRows = temporalRows.length ? temporalRows : indexRows;

  return {
    headers: mainHeaders,
    rows: mainRows.slice(0, 500),
    count: mainRows.length,
    csv: toCsv(mainHeaders, mainRows, { spreadsheetSafe: true }),
    transferCsv: toCsv(mainHeaders, mainRows, { spreadsheetSafe: false }),
    incidenceCsv: toCsv(detailHeaders, irRows, { spreadsheetSafe: true }),
    stats: {
      'Target Subjects': suppressSmallCell(targetN, minCellCount),
      'Comparator Subjects': compSeeds.length ? suppressSmallCell(compFirst.size, minCellCount) : '—',
      'Cohort Overlap': compSeeds.length
        ? `${overlapDisplay.both} (Jaccard ${overlapDisplay.jaccard})`
        : '—',
      'Overall IR / 1,000 PY': overallSup ? '—' : `${overallCi.rate} (${overallCi.lower}–${overallCi.upper})`,
      'Index Concepts': indexConceptCounts.size,
      'Temporal Features': temporalScored.length,
    },
    details: {
      mode: 'local-cohort-diagnostics',
      targetN: suppressSmallCell(targetN, minCellCount),
      comparatorN: compSeeds.length ? suppressSmallCell(compFirst.size, minCellCount) : '0',
      prevalentExcluded: suppressSmallCell(prevalentExcluded, minCellCount),
      washoutDays,
      overlap: overlapDisplay,
      overallIncidence: overallSup ? null : overallCi,
      minCellCount,
      table: irRows.length
        ? { headers: detailHeaders, rows: irRows, count: irRows.length }
        : null,
    },
    plot: chartItems.length
      ? {
          kind: 'hbar',
          title: 'Target incidence rate per 1,000 person-years by age & sex',
          xLabel: 'Incidence rate / 1,000 PY',
          items: chartItems,
        }
      : null,
    note: `Diagnosed ${suppressSmallCell(targetN, minCellCount)} target subjects${compSeeds.length ? ` vs ${suppressSmallCell(compFirst.size, minCellCount)} comparator subjects (${overlapDisplay.both} overlapping)` : ''} across 5 temporal windows and incident-only age/sex-stratified rates (Byar 95% CIs; ${suppressSmallCell(prevalentExcluded, minCellCount)} prevalent excluded).`,
  };
}
