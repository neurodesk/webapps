/**
 * OMOP Dose & Exposure Intensity Profiler
 *
 * Profiles drug dosing regimens, daily/ordered dose distributions, constant-dose
 * eras (`dose_era`), and exposure duration from:
 *   1. Official OHDSI `drug_exposure` + `drug_strength` tables (exact daily & cumulative dose).
 *   2. Real clinical EHR `prescriptions` tables (`dose_val_rx`, `dose_unit_rx`, `doses_per_24_hrs`).
 *   3. Single-ingredient RxNorm Clinical Drug strength parsing from `concept.concept_name`
 *      when `drug_strength` is absent (labeled transparently as `rxnorm_unit_strength`
 *      whenever `quantity` is missing/zero so daily quantity is never fabricated).
 *   4. Exposure-duration intensity fallback (`duration_only`) when no strength is available.
 *
 * Enforces coupled complementary small-cell suppression across drugs, dose tiers,
 * quantiles, and headline totals.
 */

import { tableAccessor } from './loader.js';
import {
  daysBetween,
  isSuppressedCount,
  normalizeId,
  parseIsoDate,
  toCsv,
} from './privacy.js';

const UNIT_CONCEPT_MAP = {
  '8576': 'mg',
  '8504': 'g',
  '9655': 'mcg',
  '8587': 'mL',
  '8510': 'unit',
  '8718': 'IU',
  '9551': 'mEq',
  '9573': 'mmol',
  '8554': '%',
};

const RXNORM_QUANTIFIED_PREFIX_RE = /^\d+(?:\.\d+)?\s*(?:ML|HR|ACTUAT)\s+/i;
const RXNORM_CONC_RE = /\b(\d+(?:\.\d+)?)\s*(MG\/ML|MCG\/ML|MG\/ACTUAT|MG\/HR|MCG\/HR|UNT\/ML|IU\/ML|MEQ\/ML)(?=$|[\s/,;)\]])/i;
const RXNORM_SINGLE_RE = /\b(\d+(?:\.\d+)?)\s*(MG|MCG|UG|G|UNT|UNIT|UNITS|IU|MEQ|MMOL|%)(?=$|[\s/,;)\]])/i;

function suppressPartition(values, minCellCount, forceSuppressed = new Set()) {
  const sup = new Set();
  if (minCellCount <= 0) return { sup, hideTotal: false };
  for (let i = 0; i < values.length; i += 1) {
    const v = Number(values[i] ?? 0);
    if (forceSuppressed.has(i) || isSuppressedCount(v, minCellCount)) {
      sup.add(i);
    }
  }
  const posIndices = values
    .map((v, i) => ({ v: Number(v ?? 0), i }))
    .filter(x => x.v > 0);

  const supPos = posIndices.filter(x => sup.has(x.i));
  if (supPos.length === 0) return { sup, hideTotal: false };

  const candidates = posIndices
    .filter(x => !sup.has(x.i))
    .sort((a, b) => a.v - b.v);

  let supSum = supPos.reduce((acc, x) => acc + x.v, 0);
  while (
    candidates.length > 0
    && (supPos.length < 2 || supSum < minCellCount + supPos.length - 1)
  ) {
    const next = candidates.shift();
    sup.add(next.i);
    supPos.push(next);
    supSum += next.v;
  }

  const hideTotal = supPos.length < 2 || supSum < minCellCount + supPos.length - 1;
  return { sup, hideTotal };
}

function coupleSuppression(recVals, perVals, eraVals, minCellCount) {
  if (minCellCount <= 0) {
    return { sup: new Set(), hideTotal: false };
  }
  let forced = new Set();
  for (let iter = 0; iter < 8; iter += 1) {
    const p = suppressPartition(perVals, minCellCount, forced);
    const r = suppressPartition(recVals, minCellCount, p.sup);
    const e = suppressPartition(eraVals, minCellCount, r.sup);
    const merged = new Set([...p.sup, ...r.sup, ...e.sup]);
    if (merged.size === forced.size) {
      return { sup: merged, hideTotal: p.hideTotal || r.hideTotal || e.hideTotal };
    }
    forced = merged;
  }
  return { sup: forced, hideTotal: true };
}

function quantile(sorted, q) {
  if (!sorted.length) return null;
  if (sorted.length === 1) return sorted[0];
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  if (lo === hi) return sorted[lo];
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

function parseNumericDose(raw) {
  if (raw === null || raw === undefined) return NaN;
  const text = String(raw).trim();
  if (!text) return NaN;
  const direct = Number(text);
  if (Number.isFinite(direct)) return direct;
  // Range like "500-1000" -> midpoint
  const rangeMatch = text.match(/^(\d+(?:\.\d+)?)\s*[-–]\s*(\d+(?:\.\d+)?)$/);
  if (rangeMatch) {
    const lo = Number(rangeMatch[1]);
    const hi = Number(rangeMatch[2]);
    if (Number.isFinite(lo) && Number.isFinite(hi) && hi >= lo) {
      return (lo + hi) / 2;
    }
  }
  return NaN;
}

function parseRxNormUnitStrength(conceptName) {
  const text = String(conceptName ?? '').trim();
  if (!text) return null;
  // Skip multi-ingredient slash combinations (e.g. "Acetaminophen 325 MG / Hydrocodone 7.5 MG")
  if (/\s\/\s/.test(text)) return null;
  // Match concentration strengths first (e.g. "1 ML Epoetin Alfa 4000 UNT/ML" -> 4000 UNT/ML),
  // otherwise strip leading quantified container volume/duration prefix before matching single strengths.
  const stripped = text.replace(RXNORM_QUANTIFIED_PREFIX_RE, '');
  const match = text.match(RXNORM_CONC_RE) ?? stripped.match(RXNORM_SINGLE_RE);
  if (!match) return null;
  const val = Number(match[1]);
  if (!Number.isFinite(val) || val <= 0) return null;
  const rawUnit = match[2].toLowerCase();
  const unit = rawUnit === 'ug' ? 'mcg'
    : (rawUnit === 'unt' || rawUnit === 'units' ? 'unit'
      : (rawUnit === 'mg/ml' ? 'mg/mL'
        : (rawUnit === 'mcg/ml' ? 'mcg/mL'
          : (rawUnit === 'unt/ml' ? 'unit/mL'
            : (rawUnit === 'iu/ml' ? 'IU/mL'
              : (rawUnit === 'meq/ml' ? 'mEq/mL'
                : (rawUnit === 'iu' ? 'IU'
                  : (rawUnit === 'meq' ? 'mEq' : rawUnit))))))));
  return { value: val, unit };
}

function buildDoseEras(intervals, persistenceWindow) {
  // Intervals: [{ startMs, endMs, doseKey }]
  // Group by rounded doseKey per person and merge gaps <= persistenceWindow days
  if (!intervals.length) return 0;
  const byDose = new Map();
  for (const iv of intervals) {
    let list = byDose.get(iv.doseKey);
    if (!list) {
      list = [];
      byDose.set(iv.doseKey, list);
    }
    list.push(iv);
  }
  let eraCount = 0;
  const gapMs = persistenceWindow * 86_400_000;
  for (const list of byDose.values()) {
    list.sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
    let curEnd = list[0].endMs;
    eraCount += 1;
    for (let i = 1; i < list.length; i += 1) {
      if (list[i].startMs <= curEnd + gapMs) {
        if (list[i].endMs > curEnd) curEnd = list[i].endMs;
      } else {
        eraCount += 1;
        curEnd = list[i].endMs;
      }
    }
  }
  return eraCount;
}

function loadDrugStrength(tables, conceptNames) {
  const map = new Map();
  const dsAcc = tableAccessor(tables.drug_strength);
  if (!dsAcc || dsAcc.rows.length === 0) return map;
  const iDrug = dsAcc.index('drug_concept_id');
  const iAmt = dsAcc.index('amount_value');
  const iAmtU = dsAcc.index('amount_unit_concept_id');
  const iNum = dsAcc.index('numerator_value');
  const iNumU = dsAcc.index('numerator_unit_concept_id');
  const iDen = dsAcc.index('denominator_value');
  const iDenU = dsAcc.index('denominator_unit_concept_id');
  const iInv = dsAcc.index('invalid_reason');
  if (iDrug < 0) return map;

  const counts = new Map();
  for (const r of dsAcc.rows) {
    const inv = iInv >= 0 ? String(r[iInv] ?? '').trim() : '';
    if (inv) continue;
    const drugId = normalizeId(r[iDrug]);
    if (!drugId) continue;
    counts.set(drugId, (counts.get(drugId) ?? 0) + 1);
  }

  for (const r of dsAcc.rows) {
    const inv = iInv >= 0 ? String(r[iInv] ?? '').trim() : '';
    if (inv) continue;
    const drugId = normalizeId(r[iDrug]);
    if (!drugId) continue;
    // Skip multi-ingredient drug_strength entries (>1 ingredient row) to avoid conflating doses
    if ((counts.get(drugId) ?? 0) > 1) continue;
    const amt = iAmt >= 0 ? Number(r[iAmt]) : NaN;
    const num = iNum >= 0 ? Number(r[iNum]) : NaN;
    const den = iDen >= 0 ? Number(r[iDen]) : NaN;
    if (Number.isFinite(amt) && amt > 0) {
      const uid = iAmtU >= 0 ? normalizeId(r[iAmtU]) : null;
      const unit = (uid && (UNIT_CONCEPT_MAP[uid] ?? conceptNames.get(uid))) || 'unit';
      map.set(drugId, { kind: 'amount', value: amt, unit });
    } else if (Number.isFinite(num) && num > 0) {
      const uid = iNumU >= 0 ? normalizeId(r[iNumU]) : null;
      const unit = (uid && (UNIT_CONCEPT_MAP[uid] ?? conceptNames.get(uid))) || 'unit';
      const denVal = Number.isFinite(den) && den > 0 ? den : 1;
      const denUid = iDenU >= 0 ? normalizeId(r[iDenU]) : null;
      const denUnit = denUid ? (UNIT_CONCEPT_MAP[denUid] ?? conceptNames.get(denUid) ?? '') : '';
      map.set(drugId, {
        kind: 'concentration',
        value: num / denVal,
        unit: denVal !== 1 && denUnit ? `${unit} (from ${unit}/${denUnit})` : unit,
      });
    }
  }
  return map;
}

function findPrescriptionsTable(tables) {
  for (const [name, tbl] of Object.entries(tables)) {
    if (!tbl || !Array.isArray(tbl.columns) || !Array.isArray(tbl.rows) || tbl.rows.length === 0) continue;
    const lower = tbl.columns.map(c => c.toLowerCase());
    if (lower.includes('dose_val_rx') && lower.includes('dose_unit_rx') && (lower.includes('drug') || lower.includes('formulary_drug_cd'))) {
      return { name, acc: tableAccessor(tbl) };
    }
  }
  return null;
}

function formatDose(val) {
  if (val === null || val === undefined || !Number.isFinite(val)) return '—';
  if (val >= 100) return val.toFixed(1);
  if (val >= 1) return val.toFixed(2);
  return val.toFixed(3);
}

export function runDoseProfiler(dataset, params = {}) {
  const minCellCount = Math.max(0, Number(params.minCellCount ?? 5));
  const persistenceWindow = Math.max(0, Number(params.persistenceWindow ?? 30));
  const drugFilter = String(params.drugFilter ?? '').trim().toLowerCase();
  const maxDrugs = Math.max(5, Math.min(200, Number(params.maxDrugs ?? 50)));

  const tables = dataset.tables ?? {};
  const conceptNames = new Map();
  const cAcc = tableAccessor(tables.concept);
  if (cAcc) {
    const iId = cAcc.index('concept_id');
    const iName = cAcc.index('concept_name');
    for (const r of cAcc.rows) {
      const id = iId >= 0 ? normalizeId(r[iId]) : null;
      if (id && iName >= 0 && r[iName]) conceptNames.set(id, String(r[iName]));
    }
  }

  const deAcc = tableAccessor(tables.drug_exposure);
  const rxFound = findPrescriptionsTable(tables);

  if ((!deAcc || deAcc.rows.length === 0) && !rxFound) {
    throw new Error('No `drug_exposure` table (OMOP CDM) or `prescriptions` table (EHR dose_val_rx) was found.');
  }

  const drugBuckets = new Map();
  let totalInputRows = 0;
  const allPersons = new Set();
  let modeLabel = '';

  const ensureBucket = (key, meta) => {
    let b = drugBuckets.get(key);
    if (!b) {
      b = {
        key,
        drugId: meta.drugId,
        drugName: meta.drugName,
        doseSource: meta.doseSource,
        unit: meta.unit,
        persons: new Set(),
        exposures: 0,
        doses: [],
        dosePersons: new Set(),
        cumDoses: [],
        cumDosePersons: new Set(),
        daysList: [],
        daysPersons: new Set(),
        missingDays: 0,
        personIntervals: new Map(),
      };
      drugBuckets.set(key, b);
    }
    return b;
  };

  if (deAcc && deAcc.rows.length > 0) {
    modeLabel = 'OMOP drug_exposure';
    const drugStrength = loadDrugStrength(tables, conceptNames);
    const iPid = deAcc.index('person_id');
    const iDrug = deAcc.index('drug_concept_id');
    const iStart = deAcc.index('drug_exposure_start_date');
    const iEnd = deAcc.index('drug_exposure_end_date');
    const iDays = deAcc.index('days_supply');
    const iQty = deAcc.index('quantity');
    const iSrcVal = deAcc.index('drug_source_value');

    for (const r of deAcc.rows) {
      const drugId = iDrug >= 0 ? normalizeId(r[iDrug]) : null;
      const pid = iPid >= 0 ? normalizeId(r[iPid]) : null;
      if (!drugId || drugId === '0' || !pid) continue;
      const drugName = conceptNames.get(drugId) || (iSrcVal >= 0 && r[iSrcVal] ? String(r[iSrcVal]) : `Drug ${drugId}`);
      if (drugFilter && !drugName.toLowerCase().includes(drugFilter) && drugId !== drugFilter) continue;

      totalInputRows += 1;
      allPersons.add(pid);

      const startMs = iStart >= 0 ? parseIsoDate(r[iStart]) : null;
      const endMsRaw = iEnd >= 0 ? parseIsoDate(r[iEnd]) : null;
      const rawDays = iDays >= 0 ? Number(r[iDays]) : NaN;
      const rawQty = iQty >= 0 ? Number(r[iQty]) : NaN;

      let days = Number.isFinite(rawDays) && rawDays > 0 ? rawDays : NaN;
      let missingDays = false;
      if (!Number.isFinite(days)) {
        if (startMs !== null && endMsRaw !== null && endMsRaw >= startMs) {
          days = daysBetween(startMs, endMsRaw) + 1;
        } else {
          missingDays = true;
        }
      }

      const ds = drugStrength.get(drugId) ?? null;
      const rxParsed = !ds ? parseRxNormUnitStrength(drugName) : null;

      let doseSource = 'duration_only';
      let unit = 'days';
      let dailyDose = NaN;
      let cumDose = NaN;

      if (ds && ds.unit !== '%' && Number.isFinite(rawQty) && rawQty > 0 && Number.isFinite(days) && days > 0) {
        doseSource = 'drug_strength';
        unit = ds.unit;
        cumDose = ds.value * rawQty;
        dailyDose = cumDose / days;
      } else if (ds && ds.unit === '%' && Number.isFinite(rawQty) && rawQty > 0 && Number.isFinite(days) && days > 0) {
        doseSource = 'quantity_rate';
        unit = 'units/day';
        dailyDose = rawQty / days;
        cumDose = rawQty;
      } else if (ds) {
        doseSource = 'drug_strength_unit';
        unit = ds.unit;
        dailyDose = ds.value;
        if (ds.unit !== '%' && Number.isFinite(rawQty) && rawQty > 0) cumDose = ds.value * rawQty;
      } else if (rxParsed && rxParsed.unit !== '%' && Number.isFinite(rawQty) && rawQty > 0 && Number.isFinite(days) && days > 0) {
        doseSource = 'rxnorm_daily';
        unit = rxParsed.unit;
        cumDose = rxParsed.value * rawQty;
        dailyDose = cumDose / days;
      } else if (rxParsed && rxParsed.unit === '%' && Number.isFinite(rawQty) && rawQty > 0 && Number.isFinite(days) && days > 0) {
        doseSource = 'quantity_rate';
        unit = 'units/day';
        dailyDose = rawQty / days;
        cumDose = rawQty;
      } else if (rxParsed) {
        doseSource = 'rxnorm_unit_strength';
        unit = rxParsed.unit;
        dailyDose = rxParsed.value;
      } else if (Number.isFinite(rawQty) && rawQty > 0 && Number.isFinite(days) && days > 0) {
        doseSource = 'quantity_rate';
        unit = 'units/day';
        dailyDose = rawQty / days;
        cumDose = rawQty;
      }

      const bucketKey = `${drugId}|${doseSource}|${unit}`;
      const b = ensureBucket(bucketKey, { drugId, drugName, doseSource, unit });
      b.persons.add(pid);
      b.exposures += 1;
      if (missingDays) b.missingDays += 1;
      if (Number.isFinite(days) && days > 0) {
        b.daysList.push(days);
        b.daysPersons.add(pid);
      }
      if (Number.isFinite(dailyDose) && dailyDose > 0) {
        b.doses.push(dailyDose);
        b.dosePersons.add(pid);
      }
      if (Number.isFinite(cumDose) && cumDose > 0) {
        b.cumDoses.push(cumDose);
        b.cumDosePersons.add(pid);
      }

      if (startMs !== null) {
        const effEndMs = endMsRaw !== null && endMsRaw >= startMs
          ? endMsRaw
          : (Number.isFinite(days) && days > 0 ? startMs + (days - 1) * 86_400_000 : startMs);
        const doseKey = Number.isFinite(dailyDose) ? String(Math.round(dailyDose * 100) / 100) : 'na';
        let ivs = b.personIntervals.get(pid);
        if (!ivs) {
          ivs = [];
          b.personIntervals.set(pid, ivs);
        }
        ivs.push({ startMs, endMs: effEndMs, doseKey });
      }
    }
  } else if (rxFound) {
    modeLabel = `EHR ${rxFound.name}`;
    const acc = rxFound.acc;
    const iPid = acc.index('subject_id') >= 0 ? acc.index('subject_id') : acc.index('person_id');
    const iDrug = acc.index('drug') >= 0 ? acc.index('drug') : acc.index('formulary_drug_cd');
    const iDose = acc.index('dose_val_rx');
    const iUnit = acc.index('dose_unit_rx');
    const iFreq = acc.index('doses_per_24_hrs');
    const iStart = acc.index('starttime');
    const iEnd = acc.index('stoptime');

    for (const r of acc.rows) {
      const pid = iPid >= 0 ? normalizeId(r[iPid]) : null;
      const drugName = iDrug >= 0 && r[iDrug] ? String(r[iDrug]).trim() : null;
      if (!pid || !drugName) continue;
      if (drugFilter && !drugName.toLowerCase().includes(drugFilter)) continue;

      const unitRaw = iUnit >= 0 && r[iUnit] ? String(r[iUnit]).trim() : '';
      const doseVal = iDose >= 0 ? parseNumericDose(r[iDose]) : NaN;
      const freq = iFreq >= 0 && r[iFreq] !== null && r[iFreq] !== '' ? Number(r[iFreq]) : NaN;
      const hasFreq = Number.isFinite(freq) && freq > 0;

      totalInputRows += 1;
      allPersons.add(pid);

      const startMs = iStart >= 0 ? parseIsoDate(r[iStart]) : null;
      const endMs = iEnd >= 0 ? parseIsoDate(r[iEnd]) : null;
      let days = NaN;
      let missingDays = false;
      if (startMs !== null && endMs !== null && endMs >= startMs) {
        days = Math.max(1, daysBetween(startMs, endMs) + 1);
      } else {
        missingDays = true;
      }

      const validDose = Number.isFinite(doseVal) && doseVal > 0;
      const effDose = validDose ? (hasFreq ? doseVal * freq : doseVal) : NaN;
      const doseSource = validDose
        ? (hasFreq ? 'prescriptions_daily' : 'prescriptions_order')
        : 'duration_only';
      const unit = validDose ? (unitRaw || 'unit') : 'days';

      const bucketKey = `${drugName.toLowerCase()}|${doseSource}|${unit.toLowerCase()}`;
      const b = ensureBucket(bucketKey, { drugId: '—', drugName, doseSource, unit });
      b.persons.add(pid);
      b.exposures += 1;
      if (missingDays) b.missingDays += 1;
      if (Number.isFinite(days)) {
        b.daysList.push(days);
        b.daysPersons.add(pid);
      }
      if (Number.isFinite(effDose) && effDose > 0) {
        b.doses.push(effDose);
        b.dosePersons.add(pid);
        if (hasFreq && Number.isFinite(days)) {
          b.cumDoses.push(effDose * days);
          b.cumDosePersons.add(pid);
        }
      }
      if (startMs !== null) {
        const effEnd = endMs !== null && endMs >= startMs ? endMs : startMs;
        const doseKey = Number.isFinite(effDose) ? String(Math.round(effDose * 100) / 100) : 'na';
        let ivs = b.personIntervals.get(pid);
        if (!ivs) {
          ivs = [];
          b.personIntervals.set(pid, ivs);
        }
        ivs.push({ startMs, endMs: effEnd, doseKey });
      }
    }
  }

  if (drugBuckets.size === 0) {
    throw new Error(drugFilter
      ? `No drug exposures matched filter "${drugFilter}".`
      : 'No valid drug exposure records were found to profile.');
  }

  // Finalize era counts and sort by exposed persons descending
  const drugs = [...drugBuckets.values()].map(b => {
    let eraTotal = 0;
    for (const ivs of b.personIntervals.values()) {
      eraTotal += buildDoseEras(ivs, persistenceWindow);
    }
    const sortedDoses = b.doses.slice().sort((a, c) => a - c);
    const sortedCum = b.cumDoses.slice().sort((a, c) => a - c);
    const sortedDays = b.daysList.slice().sort((a, c) => a - c);
    const p25 = quantile(sortedDoses, 0.25);
    const med = quantile(sortedDoses, 0.5);
    const p75 = quantile(sortedDoses, 0.75);
    const medCum = quantile(sortedCum, 0.5);
    const medDays = quantile(sortedDays, 0.5);

    // Dose tiers relative to median: Low (< 0.75 * med), Standard (0.75..1.25 * med), High (> 1.25 * med)
    let lowTier = 0;
    let stdTier = 0;
    let highTier = 0;
    if (med !== null && med > 0) {
      const loCut = med * 0.75;
      const hiCut = med * 1.25;
      for (const v of sortedDoses) {
        if (v < loCut) lowTier += 1;
        else if (v > hiCut) highTier += 1;
        else stdTier += 1;
      }
    }

    return {
      ...b,
      personCount: b.persons.size,
      eraCount: eraTotal,
      p25,
      med,
      p75,
      medCum,
      medDays,
      lowTier,
      stdTier,
      highTier,
    };
  }).sort((a, b) => b.personCount - a.personCount || b.exposures - a.exposures || a.drugName.localeCompare(b.drugName));

  // Coupled complementary suppression across all drugs (persons, exposures, dose eras)
  const { sup: supSet, hideTotal } = coupleSuppression(
    drugs.map(d => d.exposures),
    drugs.map(d => d.personCount),
    drugs.map(d => d.eraCount),
    minCellCount,
  );

  const headers = [
    'drug_concept_id',
    'drug_name',
    'dose_source',
    'unit',
    'persons',
    'exposures',
    'dose_eras',
    'p25_dose',
    'median_dose',
    'p75_dose',
    'median_cum_dose',
    'median_days',
    'pct_missing_days',
  ];

  const rows = [];
  const tierRows = [];
  const plotCandidates = [];

  drugs.forEach((d, idx) => {
    const isSup = supSet.has(idx);
    const doseQuantSup = isSup || isSuppressedCount(d.doses.length, minCellCount) || isSuppressedCount(d.dosePersons.size, minCellCount);
    const cumQuantSup = isSup || isSuppressedCount(d.cumDoses.length, minCellCount) || isSuppressedCount(d.cumDosePersons.size, minCellCount);
    const daysQuantSup = isSup || isSuppressedCount(d.daysList.length, minCellCount) || isSuppressedCount(d.daysPersons.size, minCellCount);
    const missingPct = isSup || isSuppressedCount(d.missingDays, minCellCount) || isSuppressedCount(d.exposures - d.missingDays, minCellCount)
      ? (d.missingDays === 0 && !isSup ? '0.0%' : '[suppressed]')
      : `${((d.missingDays / d.exposures) * 100).toFixed(1)}%`;

    rows.push([
      d.drugId,
      d.drugName,
      d.doseSource,
      d.unit,
      isSup ? '[suppressed]' : d.personCount,
      isSup ? '[suppressed]' : d.exposures,
      isSup ? '[suppressed]' : d.eraCount,
      doseQuantSup ? (d.doses.length === 0 && !isSup ? '—' : '[suppressed]') : formatDose(d.p25),
      doseQuantSup ? (d.doses.length === 0 && !isSup ? '—' : '[suppressed]') : formatDose(d.med),
      doseQuantSup ? (d.doses.length === 0 && !isSup ? '—' : '[suppressed]') : formatDose(d.p75),
      cumQuantSup ? (d.cumDoses.length === 0 && !isSup ? '—' : '[suppressed]') : formatDose(d.medCum),
      daysQuantSup ? (d.daysList.length === 0 && !isSup ? '—' : '[suppressed]') : (d.medDays !== null ? d.medDays.toFixed(1) : '—'),
      missingPct,
    ]);

    // Dose tier distribution with per-drug complementary suppression
    if (d.doses.length > 0) {
      if (isSup || doseQuantSup) {
        tierRows.push([d.drugId, d.drugName, d.unit, '[suppressed]', '[suppressed]', '[suppressed]', '[suppressed]']);
      } else {
        const tiers = [d.lowTier, d.stdTier, d.highTier];
        const tierPart = suppressPartition(tiers, minCellCount);
        const hideAllTiers = tierPart.hideTotal || isSuppressedCount(d.exposures - d.doses.length, minCellCount);
        tierRows.push([
          d.drugId,
          d.drugName,
          d.unit,
          formatDose(d.med),
          hideAllTiers || tierPart.sup.has(0) ? '[suppressed]' : d.lowTier,
          hideAllTiers || tierPart.sup.has(1) ? '[suppressed]' : d.stdTier,
          hideAllTiers || tierPart.sup.has(2) ? '[suppressed]' : d.highTier,
        ]);
      }
    }

    if (!isSup && plotCandidates.length < 15) {
      plotCandidates.push({ d, doseQuantSup });
    }
  });

  // Disambiguate plotted bars whenever the same drugName appears across multiple dose/unit strata
  const DOSE_SOURCE_TAGS = {
    prescriptions_order: 'order',
    prescriptions_daily: 'daily',
    drug_strength: 'strength',
    rxnorm_unit_strength: 'rxnorm',
    duration_only: 'duration',
  };
  const plottedNameCounts = new Map();
  const plottedNameUnitCounts = new Map();
  for (const { d } of plotCandidates) {
    const nKey = d.drugName.toLowerCase();
    const nuKey = `${nKey}|${String(d.unit ?? '').toLowerCase()}`;
    plottedNameCounts.set(nKey, (plottedNameCounts.get(nKey) ?? 0) + 1);
    plottedNameUnitCounts.set(nuKey, (plottedNameUnitCounts.get(nuKey) ?? 0) + 1);
  }
  const usedLabels = new Set();
  const plotItems = plotCandidates.map(({ d, doseQuantSup }) => {
    const nKey = d.drugName.toLowerCase();
    const nuKey = `${nKey}|${String(d.unit ?? '').toLowerCase()}`;
    let label = d.drugName;
    if ((plottedNameCounts.get(nKey) ?? 0) > 1) {
      if ((plottedNameUnitCounts.get(nuKey) ?? 0) === 1) {
        label = `${d.drugName} (${d.unit})`;
      } else {
        const srcTag = DOSE_SOURCE_TAGS[d.doseSource] ?? d.doseSource;
        label = `${d.drugName} (${srcTag}, ${d.unit})`;
      }
    }
    if (usedLabels.has(label) && d.drugId && d.drugId !== '—') {
      label = `${label} [${d.drugId}]`;
    }
    usedLabels.add(label);
    return {
      label,
      value: d.personCount,
      displayValue: !doseQuantSup && d.med !== null
        ? `${d.personCount.toLocaleString('en-US')} pts (med ${formatDose(d.med)} ${d.unit})`
        : `${d.personCount.toLocaleString('en-US')} pts`,
    };
  });

  const drugsWithDose = drugs.filter(d => d.doses.length > 0 && d.doseSource !== 'quantity_rate').length;
  const totalEras = drugs.reduce((s, d) => s + d.eraCount, 0);
  const hideSummaryTotals = hideTotal
    || isSuppressedCount(allPersons.size, minCellCount)
    || isSuppressedCount(totalInputRows, minCellCount)
    || isSuppressedCount(totalEras, minCellCount);

  const stats = {
    'Source Mode': modeLabel,
    'Exposed Persons': hideSummaryTotals ? '[suppressed]' : allPersons.size,
    'Drug Exposures': hideSummaryTotals ? '[suppressed]' : totalInputRows,
    'Distinct Drugs': drugs.length,
    'Drugs with Dose': drugsWithDose,
    'Constant-Dose Eras': hideSummaryTotals ? '[suppressed]' : totalEras,
  };

  const tierHeaders = ['drug_concept_id', 'drug_name', 'unit', 'median_dose', 'low_dose_rows', 'standard_dose_rows', 'high_dose_rows'];
  const profileCsv = toCsv(headers, rows, { spreadsheetSafe: true });
  const tierCsv = toCsv(tierHeaders, tierRows, { spreadsheetSafe: true });
  const summaryJson = JSON.stringify({
    mode: modeLabel,
    persistenceWindowDays: persistenceWindow,
    minCellCount,
    stats,
    suppressedDrugCount: supSet.size,
  }, null, 2);

  const sourceBreakdown = new Map();
  for (const d of drugs) {
    sourceBreakdown.set(d.doseSource, (sourceBreakdown.get(d.doseSource) ?? 0) + 1);
  }
  const sourceNote = [...sourceBreakdown.entries()].map(([k, v]) => `${k}: ${v}`).join(', ');

  const note = `Profiled ${drugs.length} distinct drugs (${drugsWithDose} with parsed/recorded strength or dose; ${sourceNote}) across ${hideSummaryTotals ? '[suppressed]' : allPersons.size.toLocaleString('en-US')} persons using ${persistenceWindow}-day constant-dose era persistence.${supSet.size > 0 ? ` Small-cell suppression (<${minCellCount}) applied to ${supSet.size} drugs.` : ''}`;

  return {
    headers,
    rows: rows.slice(0, maxDrugs),
    count: rows.length,
    csv: profileCsv,
    transferCsv: toCsv(headers, rows, { spreadsheetSafe: false }),
    stats,
    plot: plotItems.length > 0
      ? {
        kind: 'hbar',
        title: 'Top Profiled Drugs by Exposed Persons & Median Dose',
        xLabel: 'Exposed persons',
        items: plotItems,
      }
      : null,
    note,
    artifacts: [
      { name: 'dose_profile_summary.csv', mime: 'text/csv', content: profileCsv, label: 'Drug dose profile CSV' },
      { name: 'dose_tier_distribution.csv', mime: 'text/csv', content: tierCsv, label: 'Dose-tier distribution CSV' },
      { name: 'dose_profile_summary.json', mime: 'application/json', content: summaryJson, label: 'Dose profile summary JSON' },
    ],
    details: {
      mode: modeLabel,
      distinctDrugs: drugs.length,
      drugsWithDose,
      exposedPersons: hideSummaryTotals ? '[suppressed]' : allPersons.size,
      totalExposures: hideSummaryTotals ? '[suppressed]' : totalInputRows,
      totalEras: hideSummaryTotals ? '[suppressed]' : totalEras,
      suppressedDrugCount: supSet.size,
    },
  };
}
