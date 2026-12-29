import { buildConceptLookup, tableAccessor } from './loader.js';
import {
  daysBetween,
  formatSuppressedPercent,
  isSuppressedCount,
  parseIsoDate,
  suppressSmallCell,
  toCsv,
} from './privacy.js';

const DAY_MS = 86_400_000;

const TARGET_DOMAINS = {
  condition_occurrence: { table: 'condition_occurrence', conceptCol: 'condition_concept_id', startCol: 'condition_start_date', personCol: 'person_id' },
  drug_era: { table: 'drug_era', conceptCol: 'drug_concept_id', startCol: 'drug_era_start_date', personCol: 'person_id' },
  drug_exposure: { table: 'drug_exposure', conceptCol: 'drug_concept_id', startCol: 'drug_exposure_start_date', personCol: 'person_id' },
  cohort: { table: 'cohort', conceptCol: 'cohort_definition_id', startCol: 'cohort_start_date', personCol: 'subject_id' },
  all_persons: { table: 'person', conceptCol: null, startCol: null, personCol: 'person_id' },
};

const EVENT_DOMAINS = {
  drug_era: { table: 'drug_era', conceptCol: 'drug_concept_id', startCol: 'drug_era_start_date', endCol: 'drug_era_end_date' },
  drug_exposure: { table: 'drug_exposure', conceptCol: 'drug_concept_id', startCol: 'drug_exposure_start_date', endCol: 'drug_exposure_end_date', daysSupplyCol: 'days_supply' },
  procedure_occurrence: { table: 'procedure_occurrence', conceptCol: 'procedure_concept_id', startCol: 'procedure_date', endCol: null },
};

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
 * Build an individual person's ordered treatment pathway (OHDSI TreatmentPatterns / Hripcsak 2016):
 * 1) Filters event eras to >= minEraDuration and >= indexDay (unless allowBeforeIndex).
 * 2) Sorts chronologically and collapses simultaneous/overlapping treatments starting within
 *    `combinationWindow` days into a canonical sorted combination (`Drug A + Drug B`).
 * 3) Optionally collapses consecutive identical lines (`A -> A` becomes `A`) and caps at `maxPathLength`.
 */
export function buildPersonPathway(events, {
  indexDay = null,
  minEraDuration = 1,
  combinationWindow = 30,
  maxPathLength = 4,
  collapseRepeats = true,
  allowBeforeIndex = false,
} = {}) {
  const qualifying = [];
  for (const ev of events) {
    const dur = Math.max(1, ev.endDay - ev.startDay + 1);
    if (dur < minEraDuration) continue;
    if (!allowBeforeIndex && indexDay !== null && ev.startDay < indexDay) continue;
    qualifying.push({ ...ev });
  }
  if (!qualifying.length) return { steps: [], firstStartDay: null, secondStartDay: null };

  qualifying.sort((a, b) => a.startDay - b.startDay || a.endDay - b.endDay || a.label.localeCompare(b.label));

  // Merge simultaneous combination therapies starting within `combinationWindow` days while overlapping
  const merged = [];
  for (const ev of qualifying) {
    const prev = merged[merged.length - 1];
    if (
      prev
      && combinationWindow > 0
      && ev.startDay - prev.startDay <= combinationWindow
      && ev.startDay <= prev.endDay
    ) {
      prev.labels.add(ev.label);
      if (ev.endDay > prev.endDay) prev.endDay = ev.endDay;
    } else {
      merged.push({
        startDay: ev.startDay,
        endDay: ev.endDay,
        labels: new Set([ev.label]),
      });
    }
  }

  const lines = [];
  for (const item of merged) {
    const stepLabel = [...item.labels].sort((a, b) => a.localeCompare(b)).join(' + ');
    if (collapseRepeats && lines.length && lines[lines.length - 1].label === stepLabel) {
      lines[lines.length - 1].endDay = Math.max(lines[lines.length - 1].endDay, item.endDay);
      continue;
    }
    lines.push({ label: stepLabel, startDay: item.startDay, endDay: item.endDay });
    if (lines.length >= maxPathLength) break;
  }

  return {
    steps: lines.map(l => l.label),
    firstStartDay: lines[0]?.startDay ?? null,
    secondStartDay: lines[1]?.startDay ?? null,
  };
}

/**
 * Complementary suppression for a count partition summing to a known total:
 * rolls all primary small pathways (< minCellCount) into an anonymous "Other / suppressed pathways" bucket,
 * and if that rolled-up bucket is itself small (< minCellCount), absorbs the smallest visible pathway
 * so `total - sum(visible)` can never reveal a small pathway.
 */
function rollUpSmallPathways(entries, minCellCount) {
  if (minCellCount <= 0) return { visible: entries, absorbed: [], rolledUpCount: 0, absorbedPaths: 0 };
  const sorted = [...entries].sort((a, b) => b.count - a.count || a.pathway.localeCompare(b.pathway));
  const visible = [];
  const absorbed = [];
  let rolledUpCount = 0;
  for (const e of sorted) {
    if (isSuppressedCount(e.count, minCellCount)) {
      rolledUpCount += e.count;
      absorbed.push(e);
    } else {
      visible.push(e);
    }
  }
  while (isSuppressedCount(rolledUpCount, minCellCount) && visible.length > 0) {
    const smallest = visible.pop();
    rolledUpCount += smallest.count;
    absorbed.push(smallest);
  }
  return { visible, absorbed, rolledUpCount, absorbedPaths: absorbed.length };
}

/**
 * Per-layer complementary roll-up for step-to-step transitions derived from the
 * already-partitioned visible vs. absorbed pathways. Transitions from absorbed
 * pathways are aggregated anonymously per layer (`Line k: Other / suppressed ->
 * Line k+1: Other / suppressed`) and masked whenever publishing the layer bucket
 * would split the absorbed pathway total or reveal a single absorbed pathway.
 */
function buildProtectedLayerTransitions(visiblePathways, absorbedPathways, { minCellCount, rolledUpCount, absorbedMultiLineSum, protectLayer1Total }) {
  const layers = new Map();
  const ensureLayer = layer => {
    let bucket = layers.get(layer);
    if (!bucket) {
      bucket = { visible: new Map(), absorbedSum: 0, absorbedPaths: 0 };
      layers.set(layer, bucket);
    }
    return bucket;
  };

  for (const entry of visiblePathways) {
    for (let s = 0; s < entry.steps.length - 1; s += 1) {
      const layer = s + 1;
      const bucket = ensureLayer(layer);
      const tKey = `Line ${layer}: ${entry.steps[s]}\tLine ${layer + 1}: ${entry.steps[s + 1]}`;
      bucket.visible.set(tKey, (bucket.visible.get(tKey) ?? 0) + entry.count);
    }
  }
  for (const entry of absorbedPathways) {
    for (let s = 0; s < entry.steps.length - 1; s += 1) {
      const layer = s + 1;
      const bucket = ensureLayer(layer);
      bucket.absorbedSum += entry.count;
      bucket.absorbedPaths += 1;
    }
  }

  const out = [];
  let layer1Masked = false;
  for (const layer of [...layers.keys()].sort((a, b) => a - b)) {
    const bucket = layers.get(layer);
    const visList = [...bucket.visible.entries()]
      .map(([k, count]) => {
        const [from, to] = k.split('\t');
        return { from, to, count };
      })
      .sort((a, b) => b.count - a.count || a.from.localeCompare(b.from));

    if (minCellCount <= 0) {
      for (const tr of visList) out.push({ ...tr, suppressed: false });
      continue;
    }

    const kept = [];
    let rolledCount = bucket.absorbedSum;
    let rolledSources = bucket.absorbedPaths;
    for (const tr of visList) {
      if (isSuppressedCount(tr.count, minCellCount)) {
        rolledCount += tr.count;
        rolledSources += 1;
      } else {
        kept.push(tr);
      }
    }
    if (layer === 1 && rolledCount > 0) {
      while ((isSuppressedCount(rolledCount, minCellCount) || rolledSources < 2) && kept.length > 0) {
        const smallest = kept.pop();
        rolledCount += smallest.count;
        rolledSources += 1;
      }
    }

    for (const tr of kept) {
      out.push({ from: tr.from, to: tr.to, count: tr.count, suppressed: false });
    }
    if (rolledCount > 0) {
      // For layer >= 2, ANY anonymous absorbed-pathway bucket is always masked as [suppressed]
      // so differences between adjacent layers (Layer k Other - Layer k+1 Other) can never
      // recover the count of absorbed pathways terminating at exact depth k+1.
      const splitsAbsorbed = (layer >= 2 && bucket.absorbedSum > 0)
        || (layer === 1 && protectLayer1Total)
        || rolledSources < 2
        || isSuppressedCount(rolledCount, minCellCount)
        || (bucket.absorbedSum > 0 && rolledCount === bucket.absorbedSum && (
          isSuppressedCount(rolledUpCount - rolledCount, minCellCount)
          || isSuppressedCount(absorbedMultiLineSum - rolledCount, minCellCount)
        ));
      if (layer === 1 && splitsAbsorbed) layer1Masked = true;
      out.push({
        from: `Line ${layer}: Other / suppressed`,
        to: `Line ${layer + 1}: Other / suppressed`,
        count: rolledCount,
        suppressed: splitsAbsorbed,
      });
    }
  }
  return { transitions: out, layer1Masked };
}

/**
 * OHDSI TreatmentPatterns-style sequential treatment pathway analyzer.
 */
export function runTreatmentPathways(bundle, params = {}) {
  const { tables } = bundle;
  const targetDomain = String(params.targetDomain ?? 'condition_occurrence');
  const eventDomain = String(params.eventDomain ?? 'drug_era');
  const minEraDuration = Math.max(1, Number(params.minEraDuration ?? 1));
  const combinationWindow = Math.max(0, Number(params.combinationWindow ?? 30));
  const maxPathLength = Math.max(1, Math.min(8, Number(params.maxPathLength ?? 4)));
  const collapseRepeats = params.collapseRepeats !== false;
  const allowBeforeIndex = Boolean(params.allowBeforeIndex);
  const includeDescendants = params.includeDescendants !== false;
  const minCellCount = Math.max(0, Number(params.minCellCount ?? 5));

  const targetCfg = TARGET_DOMAINS[targetDomain];
  if (!targetCfg) throw new Error(`Unsupported target domain: ${targetDomain}`);
  const eventCfg = EVENT_DOMAINS[eventDomain];
  if (!eventCfg) throw new Error(`Unsupported treatment event domain: ${eventDomain}`);

  const targetAcc = tableAccessor(tables[targetCfg.table]);
  if (!targetAcc || !targetAcc.rows.length) {
    throw new Error(`Target table ${targetCfg.table} is required for treatment pathway analysis.`);
  }
  const eventAcc = tableAccessor(tables[eventCfg.table]);
  if (!eventAcc || !eventAcc.rows.length) {
    throw new Error(`Event table ${eventCfg.table} is required for treatment pathway analysis.`);
  }

  const concepts = buildConceptLookup(tables);

  // 1) Identify target cohort subjects and earliest index day
  const targetIndexByPerson = new Map();
  if (targetDomain === 'all_persons') {
    const pCol = targetAcc.index('person_id');
    for (const r of targetAcc.rows) {
      if (r[pCol] === null) continue;
      targetIndexByPerson.set(String(r[pCol]), null);
    }
  } else {
    const targetSeeds = parseIdList(params.targetConceptIds);
    if (!targetSeeds.length) throw new Error('Specify at least one target concept_id (or select All persons).');
    const targetSet = targetDomain === 'cohort'
      ? new Set(targetSeeds)
      : expandValidIds(tables, targetSeeds, includeDescendants);
    const pCol = targetAcc.index(targetCfg.personCol);
    const cCol = targetAcc.index(targetCfg.conceptCol);
    const sCol = targetAcc.index(targetCfg.startCol);
    for (const r of targetAcc.rows) {
      if (r[pCol] === null) continue;
      const cid = Number(r[cCol]);
      const ms = parseIsoDate(r[sCol]);
      if (!targetSet.has(cid) || ms === null) continue;
      const pid = String(r[pCol]);
      const day = Math.floor(ms / DAY_MS);
      const prev = targetIndexByPerson.get(pid);
      if (prev === undefined || day < prev) targetIndexByPerson.set(pid, day);
    }
  }

  if (!targetIndexByPerson.size) {
    throw new Error('No target cohort subjects matched the specified criteria.');
  }

  // 2) Map treatment concepts -> canonical label (seeded or top-8 auto-selected)
  let eventSeeds = parseIdList(params.eventConceptIds);
  const evPCol = eventAcc.index('person_id');
  const evCCol = eventAcc.index(eventCfg.conceptCol);
  const evSCol = eventAcc.index(eventCfg.startCol);
  const evECol = eventCfg.endCol ? eventAcc.index(eventCfg.endCol) : -1;
  const evDsCol = eventCfg.daysSupplyCol ? eventAcc.index(eventCfg.daysSupplyCol) : -1;

  if (!eventSeeds.length) {
    const freq = new Map();
    for (const r of eventAcc.rows) {
      if (r[evPCol] === null || !targetIndexByPerson.has(String(r[evPCol]))) continue;
      const cid = Number(r[evCCol]);
      if (!Number.isFinite(cid) || cid === 0) continue;
      freq.set(cid, (freq.get(cid) ?? 0) + 1);
    }
    eventSeeds = [...freq.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8).map(([cid]) => cid);
  }
  if (!eventSeeds.length) {
    throw new Error(`No qualifying treatment records found in ${eventCfg.table}.`);
  }

  // Map every descendant concept back to its most specific matching seed group labels
  // (order-independent: multi-ingredient combination products keep all distinct seed ingredients,
  // while nested class+member seeds drop any ancestor seed when a more specific descendant seed matches).
  const expandedBySeed = new Map();
  const labelBySeed = new Map();
  const conceptToMatchingSeeds = new Map();
  for (const seed of eventSeeds) {
    const label = concepts.get(String(seed))?.concept_name ?? `Concept ${seed}`;
    const expanded = expandValidIds(tables, [seed], includeDescendants);
    expandedBySeed.set(seed, expanded);
    labelBySeed.set(seed, label);
    for (const cid of expanded) {
      let seedList = conceptToMatchingSeeds.get(cid);
      if (!seedList) {
        seedList = [];
        conceptToMatchingSeeds.set(cid, seedList);
      }
      seedList.push(seed);
    }
  }
  const conceptToGroupLabels = new Map();
  for (const [cid, matchingSeeds] of conceptToMatchingSeeds.entries()) {
    const specificSeeds = matchingSeeds.length > 1
      ? matchingSeeds.filter(seed => !matchingSeeds.some(
        other => other !== seed
          && expandedBySeed.get(seed)?.has(other)
          && !expandedBySeed.get(other)?.has(seed),
      ))
      : matchingSeeds;
    const labels = [...new Set(specificSeeds.map(seed => labelBySeed.get(seed)))]
      .sort((a, b) => a.localeCompare(b));
    conceptToGroupLabels.set(cid, labels);
  }

  // Optional observation-period bounds
  const obsByPerson = new Map();
  const obsAcc = tableAccessor(tables.observation_period);
  if (obsAcc && obsAcc.rows.length) {
    const opP = obsAcc.index('person_id');
    const opS = obsAcc.index('observation_period_start_date');
    const opE = obsAcc.index('observation_period_end_date');
    for (const r of obsAcc.rows) {
      if (r[opP] === null) continue;
      const s = parseIsoDate(r[opS]);
      const e = parseIsoDate(r[opE]);
      if (s === null || e === null || e < s) continue;
      const pid = String(r[opP]);
      let list = obsByPerson.get(pid);
      if (!list) {
        list = [];
        obsByPerson.set(pid, list);
      }
      list.push([Math.floor(s / DAY_MS), Math.floor(e / DAY_MS)]);
    }
  }

  // 3) Collect qualifying treatment events per target subject
  const eventsByPerson = new Map();
  for (const r of eventAcc.rows) {
    if (r[evPCol] === null) continue;
    const pid = String(r[evPCol]);
    if (!targetIndexByPerson.has(pid)) continue;
    const cid = Number(r[evCCol]);
    const labels = conceptToGroupLabels.get(cid);
    if (!labels) continue;
    const startMs = parseIsoDate(r[evSCol]);
    if (startMs === null) continue;
    const startDay = Math.floor(startMs / DAY_MS);
    let endMs = evECol >= 0 ? parseIsoDate(r[evECol]) : null;
    if (endMs === null && evDsCol >= 0 && r[evDsCol] !== null) {
      const ds = Number(r[evDsCol]);
      if (Number.isFinite(ds) && ds > 0) endMs = startMs + (Math.round(ds) - 1) * DAY_MS;
    }
    const endDay = endMs !== null ? Math.max(startDay, Math.floor(endMs / DAY_MS)) : startDay;

    // Require event start inside an observation period when observation_period is available
    const spans = obsByPerson.get(pid);
    if (spans && spans.length && !spans.some(([lo, hi]) => startDay >= lo && startDay <= hi)) continue;

    let list = eventsByPerson.get(pid);
    if (!list) {
      list = [];
      eventsByPerson.set(pid, list);
    }
    for (const label of labels) {
      list.push({ startDay, endDay, label });
    }
  }

  // 4) Assemble pathways & transitions
  const pathwayAgg = new Map();
  let treatedCount = 0;
  let untreatedCount = 0;
  let comboPatients = 0;
  let switchPatients = 0;

  for (const [pid, indexDay] of targetIndexByPerson.entries()) {
    const evs = eventsByPerson.get(pid) ?? [];
    const pw = buildPersonPathway(evs, {
      indexDay,
      minEraDuration,
      combinationWindow,
      maxPathLength,
      collapseRepeats,
      allowBeforeIndex,
    });
    if (!pw.steps.length) {
      untreatedCount += 1;
      continue;
    }
    treatedCount += 1;
    if (pw.steps.some(s => s.includes(' + '))) comboPatients += 1;
    if (pw.steps.length >= 2) switchPatients += 1;

    const key = pw.steps.join(' → ');
    let entry = pathwayAgg.get(key);
    if (!entry) {
      entry = { pathway: key, steps: [...pw.steps], depth: pw.steps.length, count: 0, timeToFirstSum: 0, timeToFirstN: 0, timeToSwitchSum: 0, timeToSwitchN: 0 };
      pathwayAgg.set(key, entry);
    }
    entry.count += 1;
    if (indexDay !== null && pw.firstStartDay !== null) {
      entry.timeToFirstSum += pw.firstStartDay - indexDay;
      entry.timeToFirstN += 1;
    }
    if (pw.firstStartDay !== null && pw.secondStartDay !== null) {
      entry.timeToSwitchSum += pw.secondStartDay - pw.firstStartDay;
      entry.timeToSwitchN += 1;
    }
  }

  const targetN = targetIndexByPerson.size;
  const { visible, absorbed, rolledUpCount, absorbedPaths } = rollUpSmallPathways([...pathwayAgg.values()], minCellCount);

  // Protect Switched (>= 2 lines) and Combination Therapy summary stats against subtraction attacks:
  // check BOTH the absorbed subset (multi-line / combo) AND its complement inside `absorbed`
  // (single-line / non-combo) so `Other - (stat - visible)` can never recover a single small pathway!
  const absorbedMultiLine = absorbed.filter(e => e.depth >= 2);
  const absorbedMultiLineSum = absorbedMultiLine.reduce((s, e) => s + e.count, 0);
  const absorbedSingleLine = absorbed.filter(e => e.depth < 2);
  const absorbedSingleLineSum = rolledUpCount - absorbedMultiLineSum;
  const absorbedCombo = absorbed.filter(e => e.pathway.includes(' + '));
  const absorbedComboSum = absorbedCombo.reduce((s, e) => s + e.count, 0);
  const absorbedNonCombo = absorbed.filter(e => !e.pathway.includes(' + '));
  const absorbedNonComboSum = rolledUpCount - absorbedComboSum;

  const treatedSup = isSuppressedCount(treatedCount, minCellCount) || isSuppressedCount(untreatedCount, minCellCount);
  // Whenever treated/untreated is suppressed, Target Cohort MUST also be suppressed (and share_of_target_pct omitted)
  // so `Target N - sum(visible) - Other` can never recover a small untreated count!
  const targetSup = treatedSup || isSuppressedCount(targetN, minCellCount);

  const comboSplitUnsafe = minCellCount > 0 && absorbedCombo.length > 0 && (
    absorbedCombo.length < 2
    || isSuppressedCount(absorbedComboSum, minCellCount)
    || (absorbedNonCombo.length > 0 && (absorbedNonCombo.length < 2 || isSuppressedCount(absorbedNonComboSum, minCellCount)))
  );
  const switchSplitUnsafe = minCellCount > 0 && absorbedMultiLine.length > 0 && (
    absorbedMultiLine.length < 2
    || isSuppressedCount(absorbedMultiLineSum, minCellCount)
    || (absorbedSingleLine.length > 0 && (absorbedSingleLine.length < 2 || isSuppressedCount(absorbedSingleLineSum, minCellCount)))
  );
  let crossSplitUnsafe = false;
  if (minCellCount > 0 && absorbedCombo.length > 0 && absorbedMultiLine.length > 0 && !comboSplitUnsafe && !switchSplitUnsafe) {
    const cells = [
      absorbed.filter(e => e.depth < 2 && !e.pathway.includes(' + ')),
      absorbed.filter(e => e.depth < 2 && e.pathway.includes(' + ')),
      absorbed.filter(e => e.depth >= 2 && !e.pathway.includes(' + ')),
      absorbed.filter(e => e.depth >= 2 && e.pathway.includes(' + ')),
    ];
    crossSplitUnsafe = cells.some(c => {
      const sum = c.reduce((s, e) => s + e.count, 0);
      return c.length > 0 && (c.length < 2 || isSuppressedCount(sum, minCellCount));
    });
  }

  const comboSup = treatedSup
    || isSuppressedCount(comboPatients, minCellCount)
    || isSuppressedCount(treatedCount - comboPatients, minCellCount)
    || comboSplitUnsafe
    || crossSplitUnsafe;
  const baseSwitchSup = treatedSup
    || isSuppressedCount(switchPatients, minCellCount)
    || isSuppressedCount(treatedCount - switchPatients, minCellCount)
    || switchSplitUnsafe;

  // Per-layer rolled-up transition table derived from the visible vs absorbed partition so
  // transitions from absorbed pathways never leak counts across layers or split the Other bucket.
  const { transitions: rolledTrans, layer1Masked } = buildProtectedLayerTransitions(visible, absorbed, {
    minCellCount,
    rolledUpCount,
    absorbedMultiLineSum,
    protectLayer1Total: baseSwitchSup,
  });
  const switchSup = baseSwitchSup || layer1Masked;

  const headers = ['pathway', 'lines', 'persons', 'share_of_treated_pct', 'share_of_target_pct', 'mean_days_to_first', 'mean_days_to_switch'];
  const rows = visible.map(e => [
    e.pathway,
    e.depth,
    String(e.count),
    treatedSup ? '—' : formatSuppressedPercent(e.count, treatedCount, minCellCount, 1),
    targetSup ? '—' : formatSuppressedPercent(e.count, targetN, minCellCount, 1),
    e.timeToFirstN && !isSuppressedCount(e.timeToFirstN, minCellCount) ? Number((e.timeToFirstSum / e.timeToFirstN).toFixed(1)) : '—',
    e.timeToSwitchN && !isSuppressedCount(e.timeToSwitchN, minCellCount) ? Number((e.timeToSwitchSum / e.timeToSwitchN).toFixed(1)) : '—',
  ]);
  if (rolledUpCount > 0) {
    const rolledSup = isSuppressedCount(rolledUpCount, minCellCount);
    rows.push([
      'Other / suppressed pathways',
      '—',
      rolledSup ? '[suppressed]' : String(rolledUpCount),
      rolledSup || treatedSup ? '—' : formatSuppressedPercent(rolledUpCount, treatedCount, minCellCount, 1),
      rolledSup || targetSup ? '—' : formatSuppressedPercent(rolledUpCount, targetN, minCellCount, 1),
      '—',
      '—',
    ]);
  }

  const transHeaders = ['from_line', 'to_line', 'persons', 'share_of_treated_pct'];
  const transRows = rolledTrans.slice(0, 100).map(tr => [
    tr.from,
    tr.to,
    tr.suppressed ? '[suppressed]' : String(tr.count),
    tr.suppressed || treatedSup ? '—' : formatSuppressedPercent(tr.count, treatedCount, minCellCount, 1),
  ]);

  const chartItems = visible.slice(0, 12).map(e => ({ label: e.pathway, value: e.count }));
  const visiblePathwaysLabel = minCellCount > 0 && absorbedPaths > 0
    ? `${visible.length} visible (+ suppressed)`
    : String(pathwayAgg.size);
  const displayTargetN = targetSup ? '[suppressed]' : suppressSmallCell(targetN, minCellCount);

  return {
    headers,
    rows: rows.slice(0, 500),
    count: rows.length,
    csv: toCsv(headers, rows, { spreadsheetSafe: true }),
    transferCsv: toCsv(headers, rows, { spreadsheetSafe: false }),
    transitionsCsv: toCsv(transHeaders, transRows, { spreadsheetSafe: true }),
    stats: {
      'Target Cohort': displayTargetN,
      'Treated Persons': treatedSup ? '[suppressed]' : `${treatedCount} (${formatSuppressedPercent(treatedCount, targetN, minCellCount, 1)})`,
      'Pathways Shown': visiblePathwaysLabel,
      'Switched (>= 2 lines)': switchSup ? '[suppressed]' : `${switchPatients} (${formatSuppressedPercent(switchPatients, treatedCount, minCellCount, 1)})`,
      'Combination Therapy': comboSup ? '[suppressed]' : `${comboPatients} (${formatSuppressedPercent(comboPatients, treatedCount, minCellCount, 1)})`,
      'Max Path Depth': maxPathLength,
    },
    details: {
      targetDomain,
      eventDomain,
      targetN: displayTargetN,
      treatedN: treatedSup ? '[suppressed]' : String(treatedCount),
      untreatedN: treatedSup ? '[suppressed]' : String(untreatedCount),
      visiblePathways: visible.length,
      uniquePathways: minCellCount > 0 && absorbedPaths > 0 ? null : pathwayAgg.size,
      combinationWindow,
      minEraDuration,
      minCellCount,
      table: transRows.length ? { headers: transHeaders, rows: transRows.slice(0, 25), count: transRows.length } : null,
    },
    plot: chartItems.length
      ? {
          kind: 'hbar',
          title: `Top treatment pathways (combination window ${combinationWindow}d)`,
          xLabel: 'Persons',
          items: chartItems,
        }
      : null,
    note: `Traced ${visiblePathwaysLabel} treatment pathways across ${treatedSup ? '[suppressed]' : treatedCount} treated persons (${displayTargetN} in target cohort) with ${combinationWindow}d overlapping-start combination merging and ${minEraDuration}d minimum era duration.${minCellCount > 0 ? ` Rare pathways and per-layer transitions <${minCellCount} rolled up with complementary protection.` : ''}`,
  };
}
