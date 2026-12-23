import { buildConceptLookup, tableAccessor } from './loader.js';
import {
  formatSuppressedPercent,
  isSuppressedCount,
  suppressSmallCell,
  toCsv,
} from './privacy.js';

const NON_SERUM_CONC_EXCLUDE = /\bratio\b|\/(?:creatinine|hdl|ldl|albumin)|c[- ]reactive|\bcrp\b|a1c|glycat|glycohemoglobin|urine|urinary|csf|stool|feces|ascites|pleural|peritoneal|joint|synovial|body fluid|clearance|egfr|\bgfr\b|microalbumin|fetal|percent|%/i;

// Exact IUPAC / UCUM clinical analyte conversion specifications.
// Every spec guards against ratios, non-serum fluids, CRP and HbA1c collisions,
// and only checks physiological plausibility when the harmonized unit matches its target scale.
const ANALYTE_SPECS = [
  {
    key: 'glucose',
    matchName: /\bglucose\b/i,
    excludeName: NON_SERUM_CONC_EXCLUDE,
    conventionalUnit: 'mg/dL',
    siUnit: 'mmol/L',
    siToConv: v => v * 18.0156,
    convToSi: v => v / 18.0156,
    plausibleConv: [10, 1500],
  },
  {
    key: 'creatinine',
    matchName: /\bcreatinine\b/i,
    excludeName: NON_SERUM_CONC_EXCLUDE,
    conventionalUnit: 'mg/dL',
    siUnit: 'umol/L',
    siToConv: v => v / 88.4,
    convToSi: v => v * 88.4,
    plausibleConv: [0.05, 40],
  },
  {
    key: 'cholesterol',
    matchName: /\bcholesterol\b|\bhdl\b|\bldl\b/i,
    excludeName: NON_SERUM_CONC_EXCLUDE,
    conventionalUnit: 'mg/dL',
    siUnit: 'mmol/L',
    siToConv: v => v * 38.665,
    convToSi: v => v / 38.665,
    plausibleConv: [10, 1500],
  },
  {
    key: 'triglycerides',
    matchName: /\btriglyceride/i,
    excludeName: NON_SERUM_CONC_EXCLUDE,
    conventionalUnit: 'mg/dL',
    siUnit: 'mmol/L',
    siToConv: v => v * 88.57,
    convToSi: v => v / 88.57,
    plausibleConv: [10, 5000],
  },
  {
    key: 'bilirubin',
    matchName: /\bbilirubin\b/i,
    excludeName: NON_SERUM_CONC_EXCLUDE,
    conventionalUnit: 'mg/dL',
    siUnit: 'umol/L',
    siToConv: v => v / 17.104,
    convToSi: v => v * 17.104,
    plausibleConv: [0, 80],
  },
  {
    key: 'calcium',
    matchName: /\bcalcium\b/i,
    excludeName: NON_SERUM_CONC_EXCLUDE,
    conventionalUnit: 'mg/dL',
    siUnit: 'mmol/L',
    siToConv: v => v * 4.008,
    convToSi: v => v / 4.008,
    plausibleConv: [2, 25],
  },
  {
    // Urea Nitrogen (BUN): molar mass of N2 = 28.0134 g/mol -> 1 mmol/L = 2.801 mg/dL
    key: 'bun',
    matchName: /urea nitrogen|\bbun\b/i,
    excludeName: NON_SERUM_CONC_EXCLUDE,
    conventionalUnit: 'mg/dL',
    siUnit: 'mmol/L',
    siToConv: v => v * 2.801,
    convToSi: v => v / 2.801,
    plausibleConv: [1, 300],
  },
  {
    // Whole Urea (CH4N2O): molar mass = 60.056 g/mol -> 1 mmol/L = 6.006 mg/dL
    key: 'urea',
    matchName: /\burea\b/i,
    excludeName: /urea nitrogen|\bbun\b|\bratio\b|urine|urinary|clearance|%/i,
    conventionalUnit: 'mg/dL',
    siUnit: 'mmol/L',
    siToConv: v => v * 6.006,
    convToSi: v => v / 6.006,
    plausibleConv: [2, 650],
  },
  {
    key: 'mchc',
    matchName: /\bmchc\b|mean corpuscular hemoglobin concentration/i,
    excludeName: null,
    conventionalUnit: 'g/dL',
    siUnit: 'g/L',
    siToConv: v => v / 10,
    convToSi: v => v * 10,
    plausibleConv: [18, 45],
  },
  {
    key: 'hemoglobin_protein',
    matchName: /\bhemoglobin\b|\balbumin\b|\btotal protein\b/i,
    excludeName: NON_SERUM_CONC_EXCLUDE,
    conventionalUnit: 'g/dL',
    siUnit: 'g/L',
    siToConv: v => v / 10,
    convToSi: v => v * 10,
    plausibleConv: [0.5, 30],
  },
  {
    key: 'temperature',
    matchName: /\btemperature\b/i,
    excludeName: null,
    conventionalUnit: 'Cel',
    siUnit: 'Cel',
    plausibleConv: [25, 45],
  },
  {
    key: 'weight',
    matchName: /body weight|\bweight\b/i,
    excludeName: /molecular|birth weight percentile|z[- ]score/i,
    conventionalUnit: 'kg',
    siUnit: 'kg',
    plausibleConv: [0.3, 400],
  },
  {
    key: 'height',
    matchName: /body height|\bheight\b/i,
    excludeName: /percentile|z[- ]score/i,
    conventionalUnit: 'cm',
    siUnit: 'cm',
    plausibleConv: [20, 260],
  },
];

// Verified OMOP UCUM unit_concept_id fallback map (concept.csv lookup always takes precedence!)
const UNIT_CONCEPT_CANON = {
  8840: 'mg/dL',
  8753: 'mmol/L',
  8749: 'umol/L',
  8713: 'g/dL',
  8636: 'g/L',
  586323: 'Cel',
  9289: '[degF]',
  9529: 'kg',
  8739: '[lb_av]',
  8582: 'cm',
  9330: '[in_i]',
  9546: 'm',
  8588: 'mm',
  8876: 'mm[Hg]',
  8554: '%',
};

function normalizeUnitString(rawUnit) {
  const s = String(rawUnit ?? '').trim();
  if (!s || s === '0') return '';
  const low = s.toLowerCase().replace(/\s+/g, '');
  if (low === 'mg/dl' || low === 'mg%') return 'mg/dL';
  if (low === 'mg/l') return 'mg/L';
  if (low === 'mmol/l') return 'mmol/L';
  if (low === 'mmol/mol') return 'mmol/mol';
  if (low === 'umol/l' || low === 'µmol/l' || low === 'μmol/l' || low === 'mcmol/l') return 'umol/L';
  if (low === 'g/dl' || low === 'gm/dl') return 'g/dL';
  if (low === 'g/l' || low === 'gm/l') return 'g/L';
  if (low === 'cel' || low === 'c' || low === '°c' || low === 'degc' || low === '[degc]') return 'Cel';
  if (low === '[degf]' || low === 'f' || low === '°f' || low === 'degf') return '[degF]';
  if (low === 'kg' || low === 'kilogram' || low === 'kilograms') return 'kg';
  if (low === '[lb_av]' || low === 'lb' || low === 'lbs' || low === 'pound' || low === 'pounds') return '[lb_av]';
  if (low === 'g' || low === 'gm' || low === 'grams') return 'g';
  if (low === 'cm' || low === 'centimeter') return 'cm';
  if (low === 'mm' || low === 'millimeter') return 'mm';
  if (low === '[in_i]' || low === 'in' || low === 'inch' || low === 'inches') return '[in_i]';
  if (low === 'm' || low === 'meter') return 'm';
  if (low === 'mm[hg]' || low === 'mmhg') return 'mm[Hg]';
  if (low === '%' || low === 'percent') return '%';
  return s;
}

function normalizeUnit(rawUnit, unitConceptId, concepts = null) {
  const ucid = Number(unitConceptId);
  if (Number.isFinite(ucid) && ucid > 0) {
    // Prefer loaded Athena concept.csv UCUM concept_code over static fallback
    const hit = concepts?.get(String(ucid));
    if (hit?.concept_code) {
      return normalizeUnitString(hit.concept_code);
    }
    if (UNIT_CONCEPT_CANON[ucid]) {
      return UNIT_CONCEPT_CANON[ucid];
    }
  }
  return normalizeUnitString(rawUnit);
}

/**
 * Convert a single clinical measurement value from `fromUnit` into the target unit system
 * (`conventional` or `si`) using exact UCUM / molecular-weight factors.
 */
export function convertClinicalUnit(value, fromUnit, analyteName, targetSystem = 'conventional') {
  if (!Number.isFinite(value) || !fromUnit) {
    return { value, unit: fromUnit || '', converted: false, spec: null };
  }
  const spec = ANALYTE_SPECS.find(s => (
    s.matchName.test(analyteName) && (!s.excludeName || !s.excludeName.test(analyteName))
  )) ?? null;

  // Universal physical unit conversions (temperature, weight, height)
  if (fromUnit === '[degF]') {
    return { value: ((value - 32) * 5) / 9, unit: 'Cel', converted: true, spec };
  }
  if (fromUnit === '[lb_av]') {
    return { value: value * 0.45359237, unit: 'kg', converted: true, spec };
  }
  if (fromUnit === 'g' && spec?.key === 'weight') {
    return { value: value / 1000, unit: 'kg', converted: true, spec };
  }
  if (fromUnit === '[in_i]') {
    return { value: value * 2.54, unit: 'cm', converted: true, spec };
  }
  if (fromUnit === 'm' && spec?.key === 'height') {
    return { value: value * 100, unit: 'cm', converted: true, spec };
  }
  if (fromUnit === 'mm' && spec?.key === 'height') {
    return { value: value / 10, unit: 'cm', converted: true, spec };
  }

  // MCHC % is numerically equivalent to g/dL (1% = 1 g/dL = 10 g/L)
  if (spec?.key === 'mchc' && fromUnit === '%') {
    if (targetSystem === 'si') {
      return { value: value * 10, unit: 'g/L', converted: true, spec };
    }
    return { value, unit: 'g/dL', converted: true, spec };
  }

  // Analyte-specific molar <-> mass conversions
  if (spec && spec.siToConv && spec.convToSi) {
    const targetUnit = targetSystem === 'si' ? spec.siUnit : spec.conventionalUnit;
    if (fromUnit === targetUnit) {
      return { value, unit: targetUnit, converted: false, spec };
    }
    if (targetSystem === 'conventional' && fromUnit === spec.siUnit) {
      return { value: spec.siToConv(value), unit: spec.conventionalUnit, converted: true, spec };
    }
    if (targetSystem === 'si' && fromUnit === spec.conventionalUnit) {
      return { value: spec.convToSi(value), unit: spec.siUnit, converted: true, spec };
    }
  }

  // Generic g/L <-> g/dL fallback only when compatible (never touches mg/L or mmol/mol!)
  if (targetSystem === 'conventional' && fromUnit === 'g/L') {
    return { value: value / 10, unit: 'g/dL', converted: true, spec };
  }
  if (targetSystem === 'si' && fromUnit === 'g/dL') {
    return { value: value * 10, unit: 'g/L', converted: true, spec };
  }

  return { value, unit: fromUnit, converted: false, spec };
}

function quantile(sorted, p) {
  if (!sorted.length) return NaN;
  const idx = p * (sorted.length - 1);
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  if (lo === hi) return sorted[lo];
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (idx - lo);
}

/**
 * Complementary suppression on a 1D count vector summing to a published total.
 * Absorbs additional positive cells until `supIdx.size >= 2` AND the suppressed sum
 * provides sufficient slack (`supSum >= minCellCount + lbSum - 1`, where `lbSum` sums
 * each positive hidden cell's observable lower bound, e.g. 1 or its listed-unit count)
 * so integer bounds can never pin or narrow hidden cells below `minCellCount`.
 * If no visible cells remain, marks `suppressTotal = true`.
 */
function suppressCountPartition(counts, minCellCount, forcedSupIdx = null, lowerBounds = null) {
  const supIdx = new Set();
  if (minCellCount <= 0) return { supIdx, suppressTotal: false };
  if (forcedSupIdx) {
    for (const idx of forcedSupIdx) {
      if (idx >= 0 && idx < counts.length) supIdx.add(idx);
    }
  }
  counts.forEach((v, idx) => {
    if (isSuppressedCount(v, minCellCount)) supIdx.add(idx);
  });

  const cellLb = idx => (lowerBounds ? Math.max(1, Number(lowerBounds[idx]) || 1) : 1);
  let supSum = 0;
  let positiveSupCount = 0;
  let lbSum = 0;
  for (const idx of supIdx) {
    const v = counts[idx];
    supSum += v;
    if (v > 0) {
      positiveSupCount += 1;
      lbSum += cellLb(idx);
    }
  }

  const needsMore = () => {
    if (supIdx.size === 0) return false;
    if (supIdx.size === 1) return true;
    if (positiveSupCount === 1) return true;
    if (positiveSupCount > 0 && supSum < minCellCount + lbSum - 1) return true;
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
    positiveSupCount += 1;
    lbSum += cellLb(minIdx);
  }

  const total = counts.reduce((a, b) => a + b, 0);
  const suppressTotal = isSuppressedCount(total, minCellCount) || needsMore();
  return { supIdx, suppressTotal };
}

function parseIdFilter(text) {
  if (!text) return new Set();
  return new Set(String(text).split(/[\s,;]+/).map(s => Number(s.trim())).filter(n => Number.isInteger(n) && n > 0));
}

function findMeasurementSource(tables) {
  if (tables.measurement && tables.measurement.rows.length) {
    return { name: 'measurement', acc: tableAccessor(tables.measurement), isOmop: true };
  }
  // Mode A: standalone raw lab CSV with value & test/concept columns
  for (const [name, tbl] of Object.entries(tables)) {
    const acc = tableAccessor(tbl);
    if (!acc || !acc.rows.length) continue;
    const hasVal = ['value_as_number', 'value', 'result', 'numeric_value'].some(c => acc.has(c));
    const hasLab = ['measurement_concept_id', 'test_name', 'lab_name', 'analyte', 'loinc'].some(c => acc.has(c));
    if (hasVal && hasLab) return { name, acc, isOmop: false };
  }
  return null;
}

const MAX_HARMONIZED_EXPORT_ROWS = 250_000;

/**
 * OMOP Measurement & UCUM Unit Auditor / Harmonizer:
 * Audits measurement concepts for missing numeric values, missing units, multi-unit mixing,
 * reference-range excursions and physiological plausibility, applies exact UCUM conversions
 * to conventional or SI units without mutating source columns, and enforces complementary
 * small-cell suppression across concepts and within-concept unit partitions in the aggregate report.
 */
export function runLabHarmonizer(bundle, params = {}) {
  const { tables } = bundle;
  const targetUnitSystem = String(params.targetUnitSystem ?? 'conventional') === 'si' ? 'si' : 'conventional';
  const conceptFilter = parseIdFilter(params.conceptIds);
  const minCellCount = Math.max(0, Number(params.minCellCount ?? 5));

  const src = findMeasurementSource(tables);
  if (!src) {
    throw new Error('Load an OMOP CDM dataset with measurement.csv or a lab CSV with test_name/measurement_concept_id, value, and unit columns.');
  }

  const concepts = buildConceptLookup(tables);
  const { acc } = src;
  const cidIdx = acc.index('measurement_concept_id');
  const nameIdx = ['test_name', 'lab_name', 'analyte', 'measurement_source_value', 'loinc'].map(c => acc.index(c)).find(i => i >= 0) ?? -1;
  const pidIdx = ['person_id', 'patient_id', 'subject_id'].map(c => acc.index(c)).find(i => i >= 0) ?? -1;
  const dtIdx = ['measurement_date', 'date', 'result_date'].map(c => acc.index(c)).find(i => i >= 0) ?? -1;
  const valIdx = ['value_as_number', 'value', 'result', 'numeric_value'].map(c => acc.index(c)).find(i => i >= 0) ?? -1;
  const valCidIdx = acc.index('value_as_concept_id');
  const unitCidIdx = acc.index('unit_concept_id');
  const unitSrcIdx = ['unit_source_value', 'unit', 'units', 'ucum'].map(c => acc.index(c)).find(i => i >= 0) ?? -1;
  const loIdx = acc.index('range_low');
  const hiIdx = acc.index('range_high');

  const groups = new Map();
  const harmonizedRows = [];
  let totalRows = 0;
  let numericRows = 0;
  let missingUnitNumeric = 0;
  let convertedRows = 0;
  let outOfRangeRows = 0;
  let implausibleRows = 0;

  for (const r of acc.rows) {
    const cid = cidIdx >= 0 && r[cidIdx] !== null ? Number(r[cidIdx]) : 0;
    if (conceptFilter.size && !conceptFilter.has(cid)) continue;

    const conceptName = (cid > 0 ? concepts.get(String(cid))?.concept_name : null)
      ?? (nameIdx >= 0 && r[nameIdx] !== null ? String(r[nameIdx]).trim() : `Concept ${cid}`);
    const groupKey = cid > 0 ? String(cid) : conceptName;

    totalRows += 1;
    let g = groups.get(groupKey);
    if (!g) {
      g = {
        cid,
        name: conceptName,
        total: 0,
        persons: new Set(),
        numeric: 0,
        qualitative: 0,
        missingUnit: 0,
        converted: 0,
        outOfRange: 0,
        implausible: 0,
        flaggedRows: 0,
        unitCounts: new Map(),
        convertedByUnit: new Map(),
        harmonizedUnits: new Set(),
        values: [],
      };
      groups.set(groupKey, g);
    }
    g.total += 1;
    if (pidIdx >= 0 && r[pidIdx] !== null) g.persons.add(String(r[pidIdx]));

    const rawVal = valIdx >= 0 ? r[valIdx] : null;
    const numVal = rawVal !== null && rawVal !== '' ? Number(rawVal) : NaN;
    const valCid = valCidIdx >= 0 && r[valCidIdx] !== null ? Number(r[valCidIdx]) : 0;
    const unitCid = unitCidIdx >= 0 && r[unitCidIdx] !== null ? Number(r[unitCidIdx]) : 0;
    const rawUnit = unitSrcIdx >= 0 && r[unitSrcIdx] !== null ? String(r[unitSrcIdx]).trim() : '';
    const canonUnit = normalizeUnit(rawUnit, unitCid, concepts);

    if (Number.isFinite(numVal)) {
      numericRows += 1;
      g.numeric += 1;
      if (!canonUnit) {
        missingUnitNumeric += 1;
        g.missingUnit += 1;
      } else {
        g.unitCounts.set(canonUnit, (g.unitCounts.get(canonUnit) ?? 0) + 1);
      }

      const conv = convertClinicalUnit(numVal, canonUnit, conceptName, targetUnitSystem);
      if (conv.converted) {
        convertedRows += 1;
        g.converted += 1;
        if (canonUnit) g.convertedByUnit.set(canonUnit, (g.convertedByUnit.get(canonUnit) ?? 0) + 1);
      }
      g.harmonizedUnits.add(conv.unit || '(missing)');
      g.values.push(conv.value);

      // Reference range check (evaluated on original scale matching range_low / range_high)
      const rLo = loIdx >= 0 && r[loIdx] !== null && r[loIdx] !== '' ? Number(r[loIdx]) : NaN;
      const rHi = hiIdx >= 0 && r[hiIdx] !== null && r[hiIdx] !== '' ? Number(r[hiIdx]) : NaN;
      const isOor = (Number.isFinite(rLo) && numVal < rLo) || (Number.isFinite(rHi) && numVal > rHi);
      if (isOor) {
        outOfRangeRows += 1;
        g.outOfRange += 1;
      }

      // Physiological plausibility check ONLY when harmonized unit matches the spec's known scale!
      let isImp = false;
      if (conv.spec?.plausibleConv && (conv.unit === conv.spec.conventionalUnit || conv.unit === conv.spec.siUnit)) {
        const convVal = conv.unit === conv.spec.siUnit && conv.spec.siToConv
          ? conv.spec.siToConv(conv.value)
          : conv.value;
        const [pLo, pHi] = conv.spec.plausibleConv;
        if (convVal < pLo || convVal > pHi) {
          isImp = true;
          implausibleRows += 1;
          g.implausible += 1;
        }
      }
      if (isOor || isImp) g.flaggedRows += 1;

      if (harmonizedRows.length < MAX_HARMONIZED_EXPORT_ROWS) {
        harmonizedRows.push([
          pidIdx >= 0 ? (r[pidIdx] ?? '') : '',
          dtIdx >= 0 ? (r[dtIdx] ?? '') : '',
          cid,
          conceptName,
          numVal,
          canonUnit || '—',
          Number(conv.value.toFixed(4)),
          conv.unit || '—',
          conv.converted ? 'Yes' : 'No',
        ]);
      }
    } else if (valCid > 0) {
      g.qualitative += 1;
    }
  }

  if (!totalRows) {
    throw new Error('No measurement records matched the selected filter.');
  }

  const sortedGroups = [...groups.values()].sort((a, b) => b.total - a.total || a.name.localeCompare(b.name));

  // Precompute within-concept unit partitions `[...unitCounts, g.missingUnit]` BEFORE concept-level
  // converted/missing suppression so any concept with a suppressed unit also suppresses its `converted_rows`
  // (preventing `numeric_rows - converted_rows` from revealing a hidden unit count!).
  const conceptUnitData = sortedGroups.map(g => {
    const unitList = [...g.unitCounts.entries()].sort((a, b) => b[1] - a[1]);
    const unitPart = suppressCountPartition([...unitList.map(([, cnt]) => cnt), g.missingUnit], minCellCount);
    return { unitList, unitPart };
  });
  const unitSupConceptIdx = new Set();
  const unitTotalSupConceptIdx = new Set();
  conceptUnitData.forEach(({ unitPart }, idx) => {
    if (unitPart.supIdx.size > 0) unitSupConceptIdx.add(idx);
    if (unitPart.suppressTotal) unitTotalSupConceptIdx.add(idx);
  });

  // Complementary suppression across concepts for every additive column (records, numeric, converted, missingUnit, flagged).
  // Any concept with < minCellCount persons is forced into totalPart/numPart so single-row suppression never leaks via summary totals.
  const personSmallIdx = new Set();
  const conceptLowerBounds = sortedGroups.map((g, idx) => {
    if (isSuppressedCount(g.persons.size, minCellCount)) personSmallIdx.add(idx);
    const { unitList } = conceptUnitData[idx];
    return Math.max(1, unitList.length + (g.numeric > 0 && g.missingUnit > 0 ? 1 : 0));
  });
  const totalPart = suppressCountPartition(sortedGroups.map(g => g.total), minCellCount, personSmallIdx, conceptLowerBounds);
  const numPart = suppressCountPartition(sortedGroups.map(g => g.numeric), minCellCount, new Set([...totalPart.supIdx, ...unitTotalSupConceptIdx]), conceptLowerBounds);
  const convForcedIdx = new Set([...numPart.supIdx, ...unitSupConceptIdx]);
  const missForcedIdx = new Set([...numPart.supIdx, ...unitSupConceptIdx]);
  sortedGroups.forEach((g, idx) => {
    if (isSuppressedCount(g.numeric - g.converted, minCellCount)) convForcedIdx.add(idx);
    if (isSuppressedCount(g.numeric - g.missingUnit, minCellCount)) missForcedIdx.add(idx);
  });
  const convPart = suppressCountPartition(sortedGroups.map(g => g.converted), minCellCount, convForcedIdx);
  const missPart = suppressCountPartition(sortedGroups.map(g => g.missingUnit), minCellCount, missForcedIdx);
  const flagPart = suppressCountPartition(sortedGroups.map(g => g.flaggedRows), minCellCount, numPart.supIdx);
  const oorPart = suppressCountPartition(sortedGroups.map(g => g.outOfRange), minCellCount, flagPart.supIdx);
  const impPart = suppressCountPartition(sortedGroups.map(g => g.implausible), minCellCount, flagPart.supIdx);

  let multiUnitConcepts = 0;

  const headers = [
    'concept_id',
    'measurement_name',
    'records',
    'persons',
    'numeric_rows',
    'missing_unit_pct',
    'distinct_units',
    'unit_status',
    'converted_rows',
    'target_unit',
    'median_iqr',
    'flagged_rows',
  ];

  const rows = [];
  sortedGroups.forEach((g, idx) => {
    const { unitList, unitPart } = conceptUnitData[idx];
    const isMultiUnit = unitList.length >= 2;
    if (isMultiUnit) multiUnitConcepts += 1;

    const missingUnitSupInConcept = unitPart.supIdx.has(unitList.length) || missPart.supIdx.has(idx);

    const recSup = totalPart.supIdx.has(idx);
    const numSup = numPart.supIdx.has(idx) || unitPart.suppressTotal;
    const convSup = convPart.supIdx.has(idx);
    const flagSup = flagPart.supIdx.has(idx);

    // Dimensionless analytes (INR, pH, specific gravity, ratios, hematology H/I/L indices) naturally carry no unit
    const isDimensionless = /\binr\b|\bph\b|specific gravity|\bratio\b|\bindex\b|\bscore\b|^[hil]$/i.test(g.name.trim());

    // When `records` or `numeric_rows` is suppressed for this concept, also mask EVERY unit count
    // inside `distinct_units`. Sort suppressed units lexicographically by unit name (independent of
    // frequency!) so descending count order can never imply `first >= second` across hidden units.
    const unitSummary = unitList.length
      ? (() => {
          const visibleEntries = [];
          const hiddenEntries = [];
          unitList.forEach(([u, cnt], uIdx) => {
            if (recSup || numSup || unitPart.supIdx.has(uIdx)) hiddenEntries.push(u);
            else visibleEntries.push([u, cnt]);
          });
          hiddenEntries.sort((a, b) => a.localeCompare(b));
          return [
            ...visibleEntries.map(([u, cnt]) => `${u} (${String(cnt)})`),
            ...hiddenEntries.map(u => `${u} ([suppressed])`),
          ].join('; ');
        })()
      : (g.numeric > 0 ? (isDimensionless ? 'Dimensionless' : 'Missing units') : 'No numeric values');

    let status = 'OK';
    if (isMultiUnit) status = 'MULTI_UNIT';
    else if (g.numeric > 0 && g.missingUnit > 0 && !isDimensionless) status = 'MISSING_UNIT';
    else if (g.numeric === 0) status = 'NULL_NUMERIC';
    else if (g.implausible > 0) status = 'IMPLAUSIBLE';

    const realHarmonizedUnits = [...g.harmonizedUnits].filter(u => u !== '(missing)');
    const singleHarmonizedScale = g.harmonizedUnits.size === 1 && realHarmonizedUnits.length === 1;
    let medIqr = '—';
    if (g.values.length && !numSup) {
      if (!singleHarmonizedScale && g.harmonizedUnits.size > 1) {
        medIqr = 'Mixed units';
      } else {
        const s = [...g.values].sort((a, b) => a - b);
        const med = quantile(s, 0.5);
        const q25 = quantile(s, 0.25);
        const q75 = quantile(s, 0.75);
        medIqr = `${med.toFixed(2)} (${q25.toFixed(2)}–${q75.toFixed(2)})`;
      }
    }

    const targetUnitLabel = realHarmonizedUnits.length === 1
      ? realHarmonizedUnits[0]
      : (realHarmonizedUnits.length > 1 ? 'Mixed' : '—');

    rows.push([
      g.cid,
      g.name,
      recSup ? '[suppressed]' : String(g.total),
      recSup ? '[suppressed]' : String(g.persons.size),
      numSup ? '[suppressed]' : String(g.numeric),
      g.numeric > 0 && !numSup && !missingUnitSupInConcept && unitPart.supIdx.size === 0
        ? formatSuppressedPercent(g.missingUnit, g.numeric, minCellCount, 1)
        : '—',
      unitSummary,
      status,
      convSup ? '[suppressed]' : String(g.converted),
      targetUnitLabel,
      medIqr,
      flagSup ? '[suppressed]' : String(g.flaggedRows),
    ]);
  });

  const harmHeaders = ['person_id', 'measurement_date', 'measurement_concept_id', 'measurement_name', 'source_value', 'source_unit', 'harmonized_value', 'harmonized_unit', 'converted'];
  const chartItems = sortedGroups
    .map((g, idx) => ({ g, idx }))
    .filter(({ idx }) => !totalPart.supIdx.has(idx))
    .slice(0, 12)
    .map(({ g }) => ({ label: g.name, value: g.total }));

  // Exact unit-level opacity checks across the full 3-way partition of numeric rows:
  //   A = converted (named unit, converted)
  //   B = missingUnit (no unit, never converted)
  //   C = unconvertedWithUnit (named unit, not converted)
  // with A + B + C = numeric. Every published grand total (Numeric, Converted, Missing) and their
  // joint remainder C = Numeric - Converted - Missing must leave >= 2 truly opaque concept rows with
  // sufficient slack above the per-slot lower bounds (counting visible unit names even when numeric_rows is hidden!).
  const rowOpacity = sortedGroups.map((g, idx) => {
    const { unitList, unitPart } = conceptUnitData[idx];
    const isNumHidden = totalPart.supIdx.has(idx) || numPart.supIdx.has(idx) || unitTotalSupConceptIdx.has(idx);
    const unconverted = Math.max(0, g.numeric - g.converted);
    const nonMissing = Math.max(0, g.numeric - g.missingUnit);
    const unconvNamed = Math.max(0, g.numeric - g.converted - g.missingUnit);

    let unknownConv = 0;
    let unknownConvLb = 0;
    let unknownUnconv = 0;
    let unknownUnconvLb = 0;
    let unknownMiss = 0;
    let unknownMissLb = 0;
    let unknownPres = 0;
    let unknownPresLb = 0;
    let unknownC = 0;
    let unknownCLb = 0;
    let hasSmallHiddenConvSlot = false;
    let hasSmallHiddenUnconvSlot = false;
    let hasSmallHiddenPresSlot = false;

    if (isNumHidden) {
      let convUnitNames = 0;
      let nonConvUnitNames = 0;
      for (const [uName, cnt] of unitList) {
        const cCnt = g.convertedByUnit.get(uName) ?? 0;
        const ncCnt = Math.max(0, cnt - cCnt);
        if (cCnt > 0) {
          convUnitNames += 1;
          if (isSuppressedCount(cCnt, minCellCount)) hasSmallHiddenConvSlot = true;
        }
        if (ncCnt > 0) {
          nonConvUnitNames += 1;
          if (isSuppressedCount(ncCnt, minCellCount)) hasSmallHiddenUnconvSlot = true;
        }
        if (isSuppressedCount(cnt, minCellCount)) hasSmallHiddenPresSlot = true;
      }
      if (isSuppressedCount(g.missingUnit, minCellCount)) hasSmallHiddenUnconvSlot = true;
      if (g.converted > 0) {
        unknownConv = g.converted;
        unknownConvLb = Math.max(1, convUnitNames);
      }
      if (unconverted > 0) {
        unknownUnconv = unconverted;
        unknownUnconvLb = Math.max(1, nonConvUnitNames + (g.missingUnit > 0 ? 1 : 0));
      }
      if (g.missingUnit > 0) {
        unknownMiss = g.missingUnit;
        unknownMissLb = 1;
      }
      if (nonMissing > 0) {
        unknownPres = nonMissing;
        unknownPresLb = Math.max(1, unitList.length);
      }
      if (unconvNamed > 0) {
        unknownC = unconvNamed;
        unknownCLb = Math.max(1, nonConvUnitNames);
      }
    } else {
      let hidConv = 0;
      let hidConvSlots = 0;
      let hidNcNamed = 0;
      let hidNcNamedSlots = 0;
      for (const uIdx of unitPart.supIdx) {
        if (uIdx < unitList.length) {
          const [uName, cnt] = unitList[uIdx];
          const cCnt = g.convertedByUnit.get(uName) ?? 0;
          const ncCnt = Math.max(0, cnt - cCnt);
          if (cCnt > 0) {
            hidConv += cCnt;
            hidConvSlots += 1;
            if (isSuppressedCount(cCnt, minCellCount)) hasSmallHiddenConvSlot = true;
          }
          if (ncCnt > 0) {
            hidNcNamed += ncCnt;
            hidNcNamedSlots += 1;
            if (isSuppressedCount(ncCnt, minCellCount)) hasSmallHiddenUnconvSlot = true;
          }
          if (isSuppressedCount(cnt, minCellCount)) hasSmallHiddenPresSlot = true;
        }
      }
      const hidMiss = unitPart.supIdx.has(unitList.length) ? g.missingUnit : 0;
      if (isSuppressedCount(hidMiss, minCellCount)) hasSmallHiddenUnconvSlot = true;
      const hidMissSlots = hidMiss > 0 ? 1 : 0;
      const hidNonConv = hidNcNamed + hidMiss;
      const hidNonConvSlots = hidNcNamedSlots + hidMissSlots;
      const hidPres = hidConv + hidNcNamed;
      const hidPresSlots = hidConvSlots + hidNcNamedSlots;

      if (hidConv > 0 && hidNonConv > 0) {
        unknownConv = hidConv;
        unknownConvLb = hidConvSlots;
        unknownUnconv = hidNonConv;
        unknownUnconvLb = hidNonConvSlots;
      }
      if (hidMiss > 0 && hidPres > 0) {
        unknownMiss = hidMiss;
        unknownMissLb = hidMissSlots;
        unknownPres = hidPres;
        unknownPresLb = hidPresSlots;
      }
      if (hidNcNamed > 0 && (hidConv > 0 || hidMiss > 0)) {
        unknownC = hidNcNamed;
        unknownCLb = hidNcNamedSlots;
      }
    }
    return {
      isNumHidden,
      unconverted,
      nonMissing,
      unconvNamed,
      unknownConv,
      unknownConvLb,
      unknownUnconv,
      unknownUnconvLb,
      unknownMiss,
      unknownMissLb,
      unknownPres,
      unknownPresLb,
      unknownC,
      unknownCLb,
      hasSmallHiddenConvSlot,
      hasSmallHiddenUnconvSlot,
      hasSmallHiddenPresSlot,
    };
  });

  let opaqueConvRows = 0;
  let opaqueConvSum = 0;
  let opaqueConvLb = 0;
  let opaqueUnconvRows = 0;
  let opaqueUnconvSum = 0;
  let opaqueUnconvLb = 0;
  let allConvOpaqueVisibleNum = true;
  let hasSensitiveConv = false;
  let hasSensitiveUnconv = false;

  for (const idx of convPart.supIdx) {
    const g = sortedGroups[idx];
    const op = rowOpacity[idx];
    if (
      isSuppressedCount(g.converted, minCellCount)
      || isSuppressedCount(op.unknownConv, minCellCount)
      || (op.unknownConv > 0 && (op.hasSmallHiddenConvSlot || op.unknownConv < minCellCount + op.unknownConvLb - 1))
    ) {
      hasSensitiveConv = true;
    }
    if (
      isSuppressedCount(op.unconverted, minCellCount)
      || isSuppressedCount(op.unknownUnconv, minCellCount)
      || (op.unknownUnconv > 0 && (op.hasSmallHiddenUnconvSlot || op.unknownUnconv < minCellCount + op.unknownUnconvLb - 1))
    ) {
      hasSensitiveUnconv = true;
    }
    if (op.unknownConv > 0) {
      opaqueConvRows += 1;
      opaqueConvSum += op.unknownConv;
      opaqueConvLb += op.unknownConvLb;
      if (op.isNumHidden) allConvOpaqueVisibleNum = false;
    }
    if (op.unknownUnconv > 0) {
      opaqueUnconvRows += 1;
      opaqueUnconvSum += op.unknownUnconv;
      opaqueUnconvLb += op.unknownUnconvLb;
      if (op.isNumHidden) allConvOpaqueVisibleNum = false;
    }
  }
  const convDirectInsufficient = hasSensitiveConv && (
    opaqueConvRows < 2
    || opaqueConvSum < minCellCount + opaqueConvLb - 1
    || (allConvOpaqueVisibleNum && opaqueUnconvSum < minCellCount + opaqueUnconvLb - 1)
  );
  const convComplementInsufficient = hasSensitiveUnconv && (
    opaqueUnconvRows < 2
    || opaqueUnconvSum < minCellCount + opaqueUnconvLb - 1
    || (allConvOpaqueVisibleNum && opaqueConvSum < minCellCount + opaqueConvLb - 1)
  );
  const convOpaqueInsufficient = minCellCount > 0 && (convDirectInsufficient || convComplementInsufficient);

  let opaqueMissRows = 0;
  let opaqueMissSum = 0;
  let opaqueMissLb = 0;
  let opaquePresRows = 0;
  let opaquePresSum = 0;
  let opaquePresLb = 0;
  let allMissOpaqueVisibleNum = true;
  let hasSensitiveMiss = false;
  let hasSensitivePres = false;

  for (const idx of missPart.supIdx) {
    const g = sortedGroups[idx];
    const op = rowOpacity[idx];
    if (isSuppressedCount(g.missingUnit, minCellCount) || isSuppressedCount(op.unknownMiss, minCellCount)) {
      hasSensitiveMiss = true;
    }
    if (
      isSuppressedCount(op.nonMissing, minCellCount)
      || isSuppressedCount(op.unknownPres, minCellCount)
      || (op.unknownPres > 0 && (op.hasSmallHiddenPresSlot || op.unknownPres < minCellCount + op.unknownPresLb - 1))
    ) {
      hasSensitivePres = true;
    }
    if (op.unknownMiss > 0) {
      opaqueMissRows += 1;
      opaqueMissSum += op.unknownMiss;
      opaqueMissLb += op.unknownMissLb;
      if (op.isNumHidden) allMissOpaqueVisibleNum = false;
    }
    if (op.unknownPres > 0) {
      opaquePresRows += 1;
      opaquePresSum += op.unknownPres;
      opaquePresLb += op.unknownPresLb;
      if (op.isNumHidden) allMissOpaqueVisibleNum = false;
    }
  }
  const missDirectInsufficient = hasSensitiveMiss && (
    opaqueMissRows < 2
    || opaqueMissSum < minCellCount + opaqueMissLb - 1
    || (allMissOpaqueVisibleNum && opaquePresSum < minCellCount + opaquePresLb - 1)
  );
  const missComplementInsufficient = hasSensitivePres && (
    opaquePresRows < 2
    || opaquePresSum < minCellCount + opaquePresLb - 1
    || (allMissOpaqueVisibleNum && opaqueMissSum < minCellCount + opaqueMissLb - 1)
  );
  const missOpaqueInsufficient = minCellCount > 0 && (missDirectInsufficient || missComplementInsufficient);

  // Joint 3-way partition guard for C = Numeric - Converted - Missing (unconverted rows with a named unit).
  // Publishing both Converted and Missing alongside known Numeric total exposes C_hidden = (Numeric - Converted - Missing) - C_visible;
  // withhold both KPIs whenever C_total or C_hidden is small, or only 1 opaque row carries hidden C (or slack < k),
  // preventing `Numeric - Converted - Missing` from reconstructing suppressed non-converting units!
  const unconvNamedTotal = Math.max(0, numericRows - convertedRows - missingUnitNumeric);
  let opaqueCRows = 0;
  let opaqueCSum = 0;
  let opaqueCLb = 0;
  let anyRowHasHiddenC = false;
  let allNumRowsVisible = true;
  rowOpacity.forEach(op => {
    if (op.isNumHidden) allNumRowsVisible = false;
    if (op.unknownC > 0) {
      anyRowHasHiddenC = true;
      opaqueCRows += 1;
      opaqueCSum += op.unknownC;
      opaqueCLb += op.unknownCLb;
    }
  });

  let supUnflagged = 0;
  for (const idx of flagPart.supIdx) supUnflagged += Math.max(0, sortedGroups[idx].numeric - sortedGroups[idx].flaggedRows);

  const displayTotalRows = totalPart.suppressTotal
    ? '[suppressed]'
    : suppressSmallCell(totalRows, minCellCount);
  const displayNumericRows = (
    numPart.suppressTotal
    || isSuppressedCount(totalRows - numericRows, minCellCount)
  ) ? '[suppressed]' : suppressSmallCell(numericRows, minCellCount);

  const rawConvSup = convPart.suppressTotal
    || convOpaqueInsufficient
    || isSuppressedCount(numericRows - convertedRows, minCellCount)
    || (convPart.supIdx.size > 0 && isSuppressedCount(opaqueUnconvSum, minCellCount));
  const rawMissSup = missPart.suppressTotal
    || missOpaqueInsufficient
    || isSuppressedCount(numericRows - missingUnitNumeric, minCellCount)
    || (missPart.supIdx.size > 0 && isSuppressedCount(opaquePresSum, minCellCount));

  const numericTotalKnown = displayNumericRows !== '[suppressed]' || allNumRowsVisible;
  const threeWayJointUnsafe = minCellCount > 0
    && numericTotalKnown
    && !rawConvSup
    && !rawMissSup
    && (
      isSuppressedCount(unconvNamedTotal, minCellCount)
      || (anyRowHasHiddenC && (
        opaqueCRows < 2
        || isSuppressedCount(opaqueCSum, minCellCount)
        || opaqueCSum < minCellCount + opaqueCLb - 1
      ))
    );

  const displayConvertedRows = (rawConvSup || threeWayJointUnsafe)
    ? '[suppressed]'
    : suppressSmallCell(convertedRows, minCellCount);
  const displayMissingUnit = (rawMissSup || threeWayJointUnsafe)
    ? '[suppressed]'
    : suppressSmallCell(missingUnitNumeric, minCellCount);
  const displayOutOfRange = (
    flagPart.suppressTotal
    || oorPart.suppressTotal
    || isSuppressedCount(numericRows - outOfRangeRows, minCellCount)
    || (flagPart.supIdx.size > 0 && isSuppressedCount(supUnflagged, minCellCount))
  ) ? '[suppressed]' : suppressSmallCell(outOfRangeRows, minCellCount);
  const displayImplausible = (
    flagPart.suppressTotal
    || impPart.suppressTotal
    || isSuppressedCount(numericRows - implausibleRows, minCellCount)
    || (flagPart.supIdx.size > 0 && isSuppressedCount(supUnflagged, minCellCount))
  ) ? '[suppressed]' : suppressSmallCell(implausibleRows, minCellCount);
  const displayHarmonizedExported = (
    numPart.suppressTotal
    || isSuppressedCount(totalRows - numericRows, minCellCount)
  ) ? '[suppressed]' : suppressSmallCell(harmonizedRows.length, minCellCount);
  const harmonizedTruncated = numericRows > MAX_HARMONIZED_EXPORT_ROWS;

  return {
    headers,
    rows: rows.slice(0, 500),
    count: rows.length,
    csv: toCsv(headers, rows, { spreadsheetSafe: true }),
    transferCsv: toCsv(headers, rows, { spreadsheetSafe: false }),
    harmonizedCsv: harmonizedRows.length ? toCsv(harmHeaders, harmonizedRows, { spreadsheetSafe: true }) : '',
    stats: {
      'Measurement Rows': displayTotalRows,
      'Distinct Concepts': sortedGroups.length,
      'Numeric Values': displayNumericRows,
      'Multi-Unit Concepts': multiUnitConcepts,
      'UCUM Converted': displayConvertedRows,
      'Missing Units (Numeric)': displayMissingUnit,
    },
    details: {
      sourceTable: src.name,
      targetUnitSystem,
      totalRows: displayTotalRows,
      numericRows: displayNumericRows,
      multiUnitConcepts,
      convertedRows: displayConvertedRows,
      missingUnitNumeric: displayMissingUnit,
      outOfRangeRows: displayOutOfRange,
      implausibleRows: displayImplausible,
      harmonizedExportedRows: displayHarmonizedExported,
      harmonizedTruncated,
      minCellCount,
    },
    plot: chartItems.length
      ? {
          kind: 'hbar',
          title: `Top measurement concepts by record volume (target: ${targetUnitSystem.toUpperCase()})`,
          xLabel: 'Records',
          items: chartItems,
        }
      : null,
    note: `Audited ${displayTotalRows} measurement rows across ${sortedGroups.length} concepts (${displayNumericRows} numeric; ${multiUnitConcepts} multi-unit concepts; ${displayConvertedRows} UCUM conversions to ${targetUnitSystem.toUpperCase()}).${harmonizedTruncated ? ` Downloadable harmonized CSV is capped at ${MAX_HARMONIZED_EXPORT_ROWS.toLocaleString('en-US')} numeric rows.` : ''}${minCellCount > 0 ? ` Complementary small-cell suppression (<${minCellCount}) and omitted extremes apply to the aggregate audit report only; the optional harmonized CSV is row-level and unsuppressed.` : ''}`,
  };
}
