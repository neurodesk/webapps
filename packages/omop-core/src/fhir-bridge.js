import { strToU8, zipSync } from 'fflate';
import {
  isSuppressedCount,
  suppressSmallCell,
  toCsv,
} from './privacy.js';

// Standard OMOP CDM v5.4 vocabulary concept mappings for FHIR R4 codes
const FHIR_GENDER_MAP = new Map([
  ['female', 8532],
  ['male', 8507],
  ['other', 0],
  ['unknown', 0],
]);

const FHIR_OMB_RACE_MAP = new Map([
  ['2106-3', 8527], // White
  ['2054-5', 8516], // Black or African American
  ['2028-9', 8515], // Asian
  ['1002-5', 8657], // American Indian or Alaska Native
  ['2076-8', 8557], // Native Hawaiian or Other Pacific Islander
]);

const FHIR_OMB_ETHNICITY_MAP = new Map([
  ['2135-2', 38003563], // Hispanic or Latino
  ['2186-5', 38003564], // Not Hispanic or Latino
]);

const FHIR_ENCOUNTER_CLASS_MAP = new Map([
  ['IMP', 9201],    // Inpatient Visit
  ['ACUTE', 9201],  // Inpatient Acute
  ['NONAC', 9201],  // Inpatient Non-Acute
  ['AMB', 9202],    // Outpatient Visit
  ['EMER', 9203],   // Emergency Room Visit
  ['OBSENC', 581385], // Observation Room
  ['HH', 581476],   // Home Visit
  ['VR', 5083],     // Telehealth / Virtual
  ['SS', 9201],     // Short Stay
]);

// Standard UCUM unit strings -> OMOP unit_concept_id
const FHIR_UCUM_UNIT_MAP = new Map([
  ['mm[hg]', 8876],
  ['mmhg', 8876],
  ['/min', 8541],
  ['beats/min', 8541],
  ['{beats}/min', 8541],
  ['breaths/min', 8541],
  ['%', 8554],
  ['[degf]', 9289],
  ['degf', 9289],
  ['cel', 586323],
  ['degc', 586323],
  ['kg', 9529],
  ['cm', 8582],
  ['kg/m2', 9531],
  ['mg/dl', 8840],
  ['mmol/l', 8753],
  ['g/dl', 8713],
]);

// Standard OMOP CDM Meas Value Operator concept_ids for FHIR Quantity.comparator
const FHIR_COMPARATOR_MAP = new Map([
  ['<', 4171756],
  ['<=', 4171754],
  ['=', 4172703],
  ['>=', 4171755],
  ['>', 4172704],
]);

// FHIR R4 resource statuses that indicate a record did not occur or is invalid
const EXCLUDED_FHIR_STATUSES = new Set([
  'entered-in-error',
  'not-done',
  'not-taken',
  'cancelled',
  'draft',
]);

// Per-resource FHIR R4 statuses representing planned/intended/unstarted records that did not occur
const EXCLUDED_STATUSES_BY_TYPE = new Map([
  ['Encounter', new Set(['planned'])],
  ['Procedure', new Set(['preparation'])],
  ['MedicationStatement', new Set(['intended'])],
]);

// FHIR R4 Condition.verificationStatus codes that exclude a condition from clinical occurrence tables
const EXCLUDED_CONDITION_VERIFICATION = new Set([
  'entered-in-error',
  'refuted',
]);

// Common standard LOINC vital-sign & lab codes -> OMOP Measurement concept_id
const COMMON_LOINC_MAP = new Map([
  ['8480-6', 3004249], // Systolic blood pressure
  ['8462-4', 3012888], // Diastolic blood pressure
  ['85354-9', 3004249], // Blood pressure panel
  ['8867-4', 3027018], // Heart rate
  ['9279-1', 3024171], // Respiratory rate
  ['8310-5', 3020891], // Body temperature
  ['2708-6', 3016502], // Oxygen saturation in Arterial blood
  ['59408-5', 40762499], // Oxygen saturation in Arterial blood by Pulse oximetry
  ['29463-7', 3025315], // Body weight
  ['8302-2', 3036277], // Body height
  ['39156-5', 3038553], // Body mass index (BMI)
  ['2345-7', 3004501], // Glucose [Mass/volume] in Serum or Plasma
  ['2160-0', 3016723], // Creatinine [Mass/volume] in Serum or Plasma
  ['718-7', 3000963],  // Hemoglobin [Mass/volume] in Blood
  ['4548-4', 3004410], // Hemoglobin A1c/Hemoglobin.total in Blood
]);

// FHIR R4 coding.system URI -> canonical OMOP vocabulary_id
function inferOmopVocabulary(system) {
  const s = String(system ?? '').trim().toLowerCase();
  if (!s) return '';
  if (s.includes('snomed.info/sct')) return 'SNOMED';
  if (s.includes('loinc.org')) return 'LOINC';
  if (s.includes('rxnorm')) return 'RxNorm';
  if (s.includes('icd-10-cm') || s.includes('icd10cm') || s.includes('diagnosis-icd10')) return 'ICD10CM';
  if (s.includes('icd-10-pcs') || s.includes('icd10pcs') || s.includes('procedure-icd10')) return 'ICD10PCS';
  if (s.includes('icd-10') || s.includes('icd10')) return 'ICD10';
  if (s.includes('icd-9-cm') || s.includes('icd9cm') || s.includes('diagnosis-icd9')) return 'ICD9CM';
  if (s.includes('icd-9-proc') || s.includes('icd9proc') || s.includes('procedure-icd9')) return 'ICD9Proc';
  if (s.includes('ama-assn.org/go/cpt') || s.endsWith('/cpt')) return 'CPT4';
  if (s.includes('/cvx')) return 'CVX';
  if (s.includes('/ndc') || s.endsWith('-ndc')) return 'NDC';
  if (s.includes('whocc.no/atc') || s.endsWith('/atc')) return 'ATC';
  if (s.includes('hcpcs')) return 'HCPCS';
  return '';
}

function extractDateParts(iso) {
  if (!iso || typeof iso !== 'string') return { iso: '', year: '', month: '', day: '' };
  const s = iso.trim();
  const full = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (full) return { iso: `${full[1]}-${full[2]}-${full[3]}`, year: Number(full[1]), month: Number(full[2]), day: Number(full[3]) };
  const ym = s.match(/^(\d{4})-(\d{2})$/);
  if (ym) return { iso: `${ym[1]}-${ym[2]}-01`, year: Number(ym[1]), month: Number(ym[2]), day: '' };
  const y = s.match(/^(\d{4})$/);
  if (y) return { iso: `${y[1]}-01-01`, year: Number(y[1]), month: '', day: '' };
  return { iso: '', year: '', month: '', day: '' };
}

function extractDate(iso) {
  return extractDateParts(iso).iso;
}

function refLookupKeys(refObj) {
  const ref = (typeof refObj === 'string' ? refObj : refObj?.reference)?.trim() ?? '';
  if (!ref) return [];
  const keys = [ref];
  if (/^urn:uuid:/i.test(ref)) {
    keys.push(ref.slice(9));
  } else if (ref.includes('/')) {
    const parts = ref.split('/');
    const tail = parts[parts.length - 1];
    const typeTail = parts.length >= 2 ? `${parts[parts.length - 2]}/${tail}` : '';
    if (typeTail && typeTail !== ref) keys.push(typeTail);
    if (tail && tail !== ref) keys.push(tail);
  }
  return keys;
}

function resourceRegistrationKeys(res, fullUrl) {
  const keys = [];
  const url = String(fullUrl ?? '').trim();
  if (url) {
    keys.push(url);
    if (/^urn:uuid:/i.test(url)) keys.push(url.slice(9));
  }
  const id = res?.id !== undefined && res?.id !== null ? String(res.id).trim() : '';
  if (id) {
    if (res.resourceType) keys.push(`${res.resourceType}/${id}`);
    keys.push(`urn:uuid:${id}`);
    keys.push(id);
  }
  return [...new Set(keys)];
}

function resolveRefFromMap(refObj, map) {
  for (const key of refLookupKeys(refObj)) {
    if (map.has(key)) return map.get(key);
  }
  return undefined;
}

function extractPrimaryCoding(codeable) {
  const codings = Array.isArray(codeable?.coding) ? codeable.coding : [];
  const first = codings[0] ?? {};
  return {
    code: String(first.code ?? '').trim(),
    system: String(first.system ?? '').trim(),
    display: String(first.display ?? codeable?.text ?? '').trim(),
  };
}

function resolveContainedMedication(res, refObj) {
  const ref = (typeof refObj === 'string' ? refObj : refObj?.reference)?.trim() ?? '';
  if (!ref.startsWith('#') || !Array.isArray(res?.contained)) return undefined;
  const targetId = ref.slice(1);
  if (!targetId) return undefined;
  const found = res.contained.find(
    c => c?.resourceType === 'Medication' && String(c.id ?? '').trim() === targetId,
  );
  return found ? extractPrimaryCoding(found.code) : undefined;
}

function getExcludedResourceStatus(res) {
  const rType = res?.resourceType;
  const status = String(res?.status ?? '').trim().toLowerCase();
  if (status && EXCLUDED_FHIR_STATUSES.has(status)) return status;
  const typeExcluded = EXCLUDED_STATUSES_BY_TYPE.get(rType);
  if (status && typeExcluded?.has(status)) return status;
  if (rType === 'MedicationRequest' && res.doNotPerform === true) {
    return 'do-not-perform';
  }
  if (rType === 'Condition' && res.verificationStatus) {
    const codings = Array.isArray(res.verificationStatus.coding) ? res.verificationStatus.coding : [];
    for (const c of codings) {
      const code = String(c?.code ?? '').trim().toLowerCase();
      if (EXCLUDED_CONDITION_VERIFICATION.has(code)) return code;
    }
    const txt = String(res.verificationStatus.text ?? '').trim().toLowerCase();
    if (EXCLUDED_CONDITION_VERIFICATION.has(txt)) return txt;
  }
  return null;
}

function parseFiniteNumber(val) {
  if (val === null || val === undefined || typeof val === 'boolean') return NaN;
  if (typeof val === 'string' && val.trim() === '') return NaN;
  const n = Number(val);
  return Number.isFinite(n) ? n : NaN;
}

function extractObservationValue(obj) {
  if (!obj || typeof obj !== 'object') return null;
  if (obj.valueQuantity && Number.isFinite(parseFiniteNumber(obj.valueQuantity.value))) {
    return { kind: 'quantity', qty: obj.valueQuantity };
  }
  const intVal = parseFiniteNumber(obj.valueInteger);
  if (Number.isFinite(intVal)) {
    return { kind: 'number', value: intVal, text: '', sourceValue: String(intVal) };
  }
  if (obj.valueCodeableConcept) {
    const vc = obj.valueCodeableConcept;
    const primary = extractPrimaryCoding(vc);
    const text = String(vc.text ?? primary.display ?? primary.code ?? '').trim();
    if (text || primary.code) {
      return { kind: 'coded', codeable: vc, text, code: primary.code, sourceValue: primary.code || text };
    }
  }
  if (typeof obj.valueString === 'string' && obj.valueString.trim() !== '') {
    const text = obj.valueString.trim();
    return { kind: 'string', text, sourceValue: text };
  }
  if (typeof obj.valueBoolean === 'boolean') {
    const text = String(obj.valueBoolean);
    return { kind: 'string', text, sourceValue: text };
  }
  if (typeof obj.valueDateTime === 'string' && obj.valueDateTime.trim() !== '') {
    const text = obj.valueDateTime.trim();
    return { kind: 'string', text, sourceValue: text };
  }
  if (typeof obj.valueTime === 'string' && obj.valueTime.trim() !== '') {
    const text = obj.valueTime.trim();
    return { kind: 'string', text, sourceValue: text };
  }
  if (obj.valuePeriod && (obj.valuePeriod.start || obj.valuePeriod.end)) {
    const text = `${obj.valuePeriod.start ?? ''}..${obj.valuePeriod.end ?? ''}`;
    return { kind: 'string', text, sourceValue: text };
  }
  if (obj.valueRange) {
    const lo = parseFiniteNumber(obj.valueRange.low?.value);
    const hi = parseFiniteNumber(obj.valueRange.high?.value);
    if (Number.isFinite(lo) || Number.isFinite(hi)) {
      const text = `${Number.isFinite(lo) ? lo : ''}..${Number.isFinite(hi) ? hi : ''}`;
      return { kind: 'string', text, sourceValue: text };
    }
  }
  if (obj.valueRatio) {
    const num = parseFiniteNumber(obj.valueRatio.numerator?.value);
    const den = parseFiniteNumber(obj.valueRatio.denominator?.value);
    if (Number.isFinite(num) && Number.isFinite(den)) {
      const text = `${num}/${den}`;
      return { kind: 'string', text, sourceValue: text };
    }
  }
  return null;
}

function extractUsCoreCode(extensions, profileSubstr) {
  if (!Array.isArray(extensions)) return { code: '', display: '' };
  for (const ext of extensions) {
    if (String(ext?.url ?? '').includes(profileSubstr) && Array.isArray(ext.extension)) {
      const omb = ext.extension.find(sub => sub.url === 'ombCategory' && sub.valueCoding);
      if (omb?.valueCoding) {
        return {
          code: String(omb.valueCoding.code ?? ''),
          display: String(omb.valueCoding.display ?? ''),
        };
      }
      const txt = ext.extension.find(sub => sub.url === 'text' && sub.valueString);
      if (txt?.valueString) return { code: '', display: String(txt.valueString) };
    }
  }
  return { code: '', display: '' };
}

function suppressPartition(counts, minCellCount, forcedIdx = null) {
  const supIdx = new Set();
  if (minCellCount <= 0) return { supIdx, suppressTotal: false };
  if (forcedIdx) {
    for (const i of forcedIdx) {
      if (i >= 0 && i < counts.length) supIdx.add(i);
    }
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
 * Collect FHIR R4 entries `{ resource, fullUrl }` preserving Bundle `entry.fullUrl`
 * so `urn:uuid:` transaction Bundle references resolve accurately.
 */
export function collectFhirEntries(jsonArtifacts) {
  const entries = [];
  for (const art of jsonArtifacts ?? []) {
    const data = art?.data;
    if (!data) continue;
    if (Array.isArray(data)) {
      for (const item of data) {
        if (item?.resourceType === 'Bundle' && Array.isArray(item.entry)) {
          for (const entry of item.entry) {
            if (entry?.resource?.resourceType) {
              entries.push({ resource: entry.resource, fullUrl: entry.fullUrl ?? '' });
            }
          }
        } else if (item?.resourceType) {
          entries.push({ resource: item, fullUrl: '' });
        }
      }
    } else if (data.resourceType === 'Bundle' && Array.isArray(data.entry)) {
      for (const entry of data.entry) {
        if (entry?.resource?.resourceType) {
          entries.push({ resource: entry.resource, fullUrl: entry.fullUrl ?? '' });
        }
      }
    } else if (data.resourceType) {
      entries.push({ resource: data, fullUrl: '' });
    }
  }
  return entries;
}

/**
 * Collect all FHIR R4 resources from uploaded JSON Bundles, standalone resources, or NDJSON arrays.
 */
export function collectFhirResources(jsonArtifacts) {
  return collectFhirEntries(jsonArtifacts).map(e => e.resource);
}

/**
 * HL7 FHIR R4 -> OMOP CDM v5.4 Converter & Mapping Auditor.
 * Maps FHIR R4 Patient, Encounter, Condition, Medication, MedicationRequest, MedicationStatement,
 * Procedure, and Observation (including blood-pressure component panels) into OMOP CDM v5.4 tables
 * and packages a downloadable, handoff-ready OMOP CDM v5.4 ZIP archive locally in browser memory.
 */
export function runFhirToOmopBridge(bundle, params = {}) {
  const minCellCount = Math.max(0, Number(params.minCellCount ?? 5));
  const includeSourceValues = params.includeSourceValues !== false;

  const entries = collectFhirEntries(bundle.jsonArtifacts);
  if (!entries.length) {
    throw new Error('Load a FHIR R4 Bundle JSON, NDJSON file, or ZIP archive of FHIR R4 resources.');
  }

  // Optional vocabulary lookup if user also provided Athena concept.csv (+ optional concept_relationship.csv).
  // Indexes BOTH standard and non-standard concepts by vocabulary_id + concept_code and resolves
  // non-standard codes (ICD-10-CM, ICD-9-CM, NDC, ATC, etc.) via active 'Maps to' relationships.
  const vocabCodeMap = new Map();
  const conceptById = new Map();
  if (bundle.tables?.concept?.rows?.length) {
    const cols = bundle.tables.concept.columns;
    const idI = cols.indexOf('concept_id');
    const codeI = cols.indexOf('concept_code');
    const vocabI = cols.indexOf('vocabulary_id');
    const domI = cols.indexOf('domain_id');
    const stdI = cols.indexOf('standard_concept');
    const invI = cols.indexOf('invalid_reason');
    if (idI >= 0 && codeI >= 0 && vocabI >= 0) {
      for (const r of bundle.tables.concept.rows) {
        const cid = Number(r[idI]);
        if (!Number.isFinite(cid) || cid <= 0) continue;
        const code = String(r[codeI] ?? '').trim();
        const vocab = String(r[vocabI] ?? '').trim().toUpperCase();
        const domain = domI >= 0 ? String(r[domI] ?? '').trim() : '';
        const standard = stdI >= 0 ? String(r[stdI] ?? '').trim().toUpperCase() : 'S';
        const invalid = invI >= 0 ? String(r[invI] ?? '').trim() : '';
        const rec = { cid, domain, standard, invalid };
        conceptById.set(cid, rec);
        if (code && vocab) {
          const key = `${vocab}\t${code}`;
          let list = vocabCodeMap.get(key);
          if (!list) {
            list = [];
            vocabCodeMap.set(key, list);
          }
          list.push(rec);
        }
      }
    }
  }

  const mapsToMap = new Map();
  if (bundle.tables?.concept_relationship?.rows?.length) {
    const cols = bundle.tables.concept_relationship.columns;
    const c1I = cols.indexOf('concept_id_1');
    const c2I = cols.indexOf('concept_id_2');
    const relI = cols.indexOf('relationship_id');
    const invI = cols.indexOf('invalid_reason');
    if (c1I >= 0 && c2I >= 0 && relI >= 0) {
      for (const r of bundle.tables.concept_relationship.rows) {
        if (invI >= 0 && String(r[invI] ?? '').trim()) continue;
        if (String(r[relI] ?? '').trim().toLowerCase() !== 'maps to') continue;
        const c1 = Number(r[c1I]);
        const c2 = Number(r[c2I]);
        if (!Number.isFinite(c1) || !Number.isFinite(c2) || c1 <= 0 || c2 <= 0) continue;
        let targets = mapsToMap.get(c1);
        if (!targets) {
          targets = [];
          mapsToMap.set(c1, targets);
        }
        targets.push(c2);
      }
    }
  }

  // Pass 0: index Medication resources by fullUrl, Medication/<id>, urn:uuid:<id>, and bare id
  const medByRef = new Map();
  for (const { resource: res, fullUrl } of entries) {
    if (res.resourceType === 'Medication') {
      const coding = extractPrimaryCoding(res.code);
      for (const k of resourceRegistrationKeys(res, fullUrl)) {
        medByRef.set(k, coding);
      }
    }
  }

  // Deterministic synthetic integer ID maps (never echo raw FHIR UUIDs/MRNs in aggregate reports)
  const personIdMap = new Map();
  const uniquePersonIds = new Set();
  const encounterIdMap = new Map();
  const encounterDateMap = new Map();
  const personMinDate = new Map();
  const personMaxDate = new Map();
  const personDeathDate = new Map();
  let nextPersonId = 1;

  const recordPersonDate = (pid, isoDate) => {
    if (!pid || !isoDate) return;
    const prevMin = personMinDate.get(pid);
    const prevMax = personMaxDate.get(pid);
    if (!prevMin || isoDate < prevMin) personMinDate.set(pid, isoDate);
    if (!prevMax || isoDate > prevMax) personMaxDate.set(pid, isoDate);
  };

  const getOrCreatePersonId = refObj => {
    const existing = resolveRefFromMap(refObj, personIdMap);
    if (existing) return existing;
    const keys = refLookupKeys(refObj);
    if (!keys.length) return 0;
    const pid = nextPersonId++;
    uniquePersonIds.add(pid);
    for (const k of keys) personIdMap.set(k, pid);
    return pid;
  };

  const personRows = [];
  const deathRows = [];
  const visitRows = [];
  const condRows = [];
  const drugRows = [];
  const procRows = [];
  const measRows = [];
  const obsRows = [];

  const resourceStats = new Map();
  const unmappedCodes = new Map();
  const skippedByStatus = new Map();
  let skippedNoValueObs = 0;

  const trackStat = (rType, omopTable, mapped = false) => {
    let st = resourceStats.get(rType);
    if (!st) {
      st = { rType, omopTable, inputCount: 0, outputRows: 0, mappedStandard: 0, skippedStatus: 0 };
      resourceStats.set(rType, st);
    }
    st.inputCount += 1;
    if (mapped) st.mappedStandard += 1;
    return st;
  };

  const trackSkippedStatus = (st, status) => {
    st.skippedStatus += 1;
    skippedByStatus.set(status, (skippedByStatus.get(status) ?? 0) + 1);
  };

  const trackUnmapped = (domain, coding) => {
    if (!coding.code && !coding.display && !coding.system) return;
    const sys = coding.system || 'unknown';
    const code = includeSourceValues ? coding.code : '[omitted]';
    const display = includeSourceValues ? coding.display : '[omitted]';
    const key = includeSourceValues ? `${domain}\t${sys}\t${code}` : `${domain}\t${sys}`;
    let entry = unmappedCodes.get(key);
    if (!entry) {
      entry = { domain, system: sys, code, display, count: 0 };
      unmappedCodes.set(key, entry);
    }
    entry.count += 1;
  };

  const resolveStandardConcepts = (coding, expectedDomain) => {
    if (!coding.code) return [];
    const domainMatches = dom => !expectedDomain || !dom || dom.toLowerCase() === expectedDomain.toLowerCase();
    const vocab = inferOmopVocabulary(coding.system);
    if (vocab) {
      const candidates = vocabCodeMap.get(`${vocab.toUpperCase()}\t${coding.code}`);
      if (candidates?.length) {
        // 1. Prefer direct active standard concept(s) matching expected domain
        const directHits = new Set();
        for (const cand of candidates) {
          if (cand.standard === 'S' && !cand.invalid && domainMatches(cand.domain)) {
            directHits.add(cand.cid);
          }
        }
        if (directHits.size > 0) {
          return [...directHits].sort((a, b) => a - b);
        }
        // 2. Follow active 'Maps to' relationships from non-standard/deprecated source concepts to ALL distinct
        //    domain-matched standard targets (OHDSI 1-to-many standard mapping semantics, deterministically sorted).
        const mappedHits = new Set();
        for (const cand of candidates) {
          const targetIds = mapsToMap.get(cand.cid);
          if (!targetIds?.length) continue;
          for (const targetId of targetIds) {
            const target = conceptById.get(targetId);
            if (target && target.standard === 'S' && !target.invalid && domainMatches(target.domain)) {
              mappedHits.add(target.cid);
            }
          }
        }
        if (mappedHits.size > 0) {
          return [...mappedHits].sort((a, b) => a - b);
        }
      }
      if (vocab === 'LOINC' && (expectedDomain === 'Measurement' || expectedDomain === 'Observation') && COMMON_LOINC_MAP.has(coding.code)) {
        return [COMMON_LOINC_MAP.get(coding.code)];
      }
    }
    return [];
  };

  // Pass 1: Patients (register fullUrl + Patient/id + urn:uuid:id + id)
  for (const { resource: res, fullUrl } of entries) {
    if (res.resourceType !== 'Patient') continue;
    const st = trackStat('Patient', 'person', false);
    const keys = resourceRegistrationKeys(res, fullUrl);
    let pid = 0;
    for (const k of keys) {
      if (personIdMap.has(k)) {
        pid = personIdMap.get(k);
        break;
      }
    }
    if (!pid) {
      pid = nextPersonId++;
      uniquePersonIds.add(pid);
    }
    for (const k of keys) personIdMap.set(k, pid);

    const genderKey = String(res.gender ?? 'unknown').toLowerCase();
    const genderCid = FHIR_GENDER_MAP.get(genderKey) ?? 0;
    const bParts = extractDateParts(res.birthDate);
    const race = extractUsCoreCode(res.extension, 'us-core-race');
    const eth = extractUsCoreCode(res.extension, 'us-core-ethnicity');
    const raceCid = FHIR_OMB_RACE_MAP.get(race.code) ?? 0;
    const ethCid = FHIR_OMB_ETHNICITY_MAP.get(eth.code) ?? 0;
    if (genderCid > 0) st.mappedStandard += 1;

    personRows.push([
      pid,
      genderCid,
      bParts.year,
      bParts.month,
      bParts.day,
      '', // birth_datetime
      raceCid,
      ethCid,
      '', '', '', // location_id, provider_id, care_site_id
      '', // person_source_value intentionally blank to avoid raw identifier propagation
      includeSourceValues ? genderKey : '',
      0,
      includeSourceValues ? (race.display || race.code) : '',
      0,
      includeSourceValues ? (eth.display || eth.code) : '',
      0,
    ]);
    st.outputRows += 1;

    const decDate = extractDate(res.deceasedDateTime);
    if (decDate) {
      personDeathDate.set(pid, decDate);
      recordPersonDate(pid, decDate);
      deathRows.push([pid, decDate, res.deceasedDateTime ?? '', 32817, 0, '', 0]);
    }
  }

  // Pass 2: Encounters -> visit_occurrence (v5.4 column names!)
  for (const { resource: res, fullUrl } of entries) {
    if (res.resourceType !== 'Encounter') continue;
    const st = trackStat('Encounter', 'visit_occurrence', false);
    const excludedStatus = getExcludedResourceStatus(res);
    if (excludedStatus) {
      trackSkippedStatus(st, excludedStatus);
      continue;
    }
    const vid = visitRows.length + 1;
    const encKeys = resourceRegistrationKeys(res, fullUrl);
    for (const k of encKeys) encounterIdMap.set(k, vid);

    const pid = getOrCreatePersonId(res.subject);
    const clsCode = String(res.class?.code ?? '').toUpperCase();
    const visitCid = FHIR_ENCOUNTER_CLASS_MAP.get(clsCode) ?? 0;
    if (visitCid > 0) st.mappedStandard += 1;

    const startDate = extractDate(res.period?.start);
    const endDate = extractDate(res.period?.end) || startDate;
    if (startDate) {
      for (const k of encKeys) encounterDateMap.set(k, startDate);
    }
    recordPersonDate(pid, startDate);
    recordPersonDate(pid, endDate);

    const admitSrc = extractPrimaryCoding(res.hospitalization?.admitSource);
    const dischDisp = extractPrimaryCoding(res.hospitalization?.dischargeDisposition);

    visitRows.push([
      vid,
      pid,
      visitCid,
      startDate,
      res.period?.start ?? '',
      endDate,
      res.period?.end ?? '',
      32817, // EHR type_concept_id
      '', '', // provider_id, care_site_id
      includeSourceValues ? (res.class?.display || clsCode) : '',
      0,
      0,
      includeSourceValues ? (admitSrc.display || admitSrc.code) : '',
      0,
      includeSourceValues ? (dischDisp.display || dischDisp.code) : '',
      '',
    ]);
    st.outputRows += 1;
  }

  // Pass 3: Conditions, MedicationRequests, MedicationStatements, Procedures, Observations
  for (const { resource: res } of entries) {
    const rType = res.resourceType;
    if (rType === 'Condition') {
      const st = trackStat('Condition', 'condition_occurrence', false);
      const excludedStatus = getExcludedResourceStatus(res);
      if (excludedStatus) {
        trackSkippedStatus(st, excludedStatus);
        continue;
      }
      const pid = getOrCreatePersonId(res.subject);
      const vid = resolveRefFromMap(res.encounter, encounterIdMap) ?? '';
      const encDate = resolveRefFromMap(res.encounter, encounterDateMap) ?? '';
      const coding = extractPrimaryCoding(res.code);
      const cids = resolveStandardConcepts(coding, 'Condition');
      if (cids.length > 0) st.mappedStandard += 1;
      else trackUnmapped('Condition', coding);

      const startDate = extractDate(res.onsetDateTime)
        || extractDate(res.recordedDate)
        || extractDate(res.onsetPeriod?.start)
        || encDate
        || '';
      const endDate = extractDate(res.abatementDateTime) || extractDate(res.abatementPeriod?.end) || '';
      recordPersonDate(pid, startDate);
      recordPersonDate(pid, endDate);

      const targetCids = cids.length > 0 ? cids : [0];
      for (const cid of targetCids) {
        condRows.push([
          condRows.length + 1,
          pid,
          cid,
          startDate,
          res.onsetDateTime ?? res.recordedDate ?? '',
          endDate,
          res.abatementDateTime ?? '',
          32817,
          0, '', '', vid, '',
          includeSourceValues ? coding.code : '',
          0,
          '',
        ]);
        st.outputRows += 1;
      }
    } else if (rType === 'MedicationRequest' || rType === 'MedicationStatement') {
      const st = trackStat(rType, 'drug_exposure', false);
      const excludedStatus = getExcludedResourceStatus(res);
      if (excludedStatus) {
        trackSkippedStatus(st, excludedStatus);
        continue;
      }
      const pid = getOrCreatePersonId(res.subject);
      const vid = resolveRefFromMap(res.encounter, encounterIdMap) ?? '';
      const encDate = resolveRefFromMap(res.encounter, encounterDateMap) ?? '';
      let coding = extractPrimaryCoding(res.medicationCodeableConcept);
      if (!coding.code && res.medicationReference) {
        const resolved = resolveContainedMedication(res, res.medicationReference)
          ?? resolveRefFromMap(res.medicationReference, medByRef);
        coding = resolved ?? {
          code: '[unresolved_medication_ref]',
          system: 'unresolved-medication-reference',
          display: String(res.medicationReference.display ?? ''),
        };
      }
      const cids = resolveStandardConcepts(coding, 'Drug');
      if (cids.length > 0) st.mappedStandard += 1;
      else trackUnmapped('Drug', coding);

      const startDate = extractDate(res.authoredOn)
        || extractDate(res.effectiveDateTime)
        || extractDate(res.effectivePeriod?.start)
        || extractDate(res.dispenseRequest?.validityPeriod?.start)
        || encDate
        || '';
      const endDate = extractDate(res.dispenseRequest?.validityPeriod?.end)
        || extractDate(res.effectivePeriod?.end)
        || startDate;
      recordPersonDate(pid, startDate);
      recordPersonDate(pid, endDate);

      const daysSupply = parseFiniteNumber(res.dispenseRequest?.expectedSupplyDuration?.value);
      const qty = parseFiniteNumber(res.dispenseRequest?.quantity?.value);
      // 32838 = EHR prescription (MedicationRequest); 32817 = EHR (MedicationStatement)
      const drugTypeCid = rType === 'MedicationRequest' ? 32838 : 32817;
      const targetCids = cids.length > 0 ? cids : [0];
      for (const cid of targetCids) {
        drugRows.push([
          drugRows.length + 1,
          pid,
          cid,
          startDate,
          res.authoredOn ?? res.effectiveDateTime ?? '',
          endDate,
          res.dispenseRequest?.validityPeriod?.end ?? '',
          '',
          drugTypeCid,
          '', '',
          Number.isFinite(qty) ? qty : '',
          Number.isFinite(daysSupply) ? Math.round(daysSupply) : '',
          '', 0, '', '', vid, '',
          includeSourceValues && coding.code !== '[unresolved_medication_ref]' ? coding.code : '',
          0, '', '',
        ]);
        st.outputRows += 1;
      }
    } else if (rType === 'Procedure') {
      const st = trackStat('Procedure', 'procedure_occurrence', false);
      const excludedStatus = getExcludedResourceStatus(res);
      if (excludedStatus) {
        trackSkippedStatus(st, excludedStatus);
        continue;
      }
      const pid = getOrCreatePersonId(res.subject);
      const vid = resolveRefFromMap(res.encounter, encounterIdMap) ?? '';
      const encDate = resolveRefFromMap(res.encounter, encounterDateMap) ?? '';
      const coding = extractPrimaryCoding(res.code);
      const cids = resolveStandardConcepts(coding, 'Procedure');
      if (cids.length > 0) st.mappedStandard += 1;
      else trackUnmapped('Procedure', coding);

      const startDate = extractDate(res.performedDateTime)
        || extractDate(res.performedPeriod?.start)
        || encDate
        || '';
      const endDate = extractDate(res.performedPeriod?.end) || startDate;
      recordPersonDate(pid, startDate);
      recordPersonDate(pid, endDate);

      const targetCids = cids.length > 0 ? cids : [0];
      for (const cid of targetCids) {
        procRows.push([
          procRows.length + 1,
          pid,
          cid,
          startDate,
          res.performedDateTime ?? res.performedPeriod?.start ?? '',
          endDate,
          res.performedPeriod?.end ?? '',
          32817,
          0, '', '', vid, '',
          includeSourceValues ? coding.code : '',
          0, '',
        ]);
        st.outputRows += 1;
      }
    } else if (rType === 'Observation') {
      const st = trackStat('Observation', 'measurement / observation', false);
      const excludedStatus = getExcludedResourceStatus(res);
      if (excludedStatus) {
        trackSkippedStatus(st, excludedStatus);
        continue;
      }
      const pid = getOrCreatePersonId(res.subject);
      const vid = resolveRefFromMap(res.encounter, encounterIdMap) ?? '';
      const encDate = resolveRefFromMap(res.encounter, encounterDateMap) ?? '';
      const obsDate = extractDate(res.effectiveDateTime)
        || extractDate(res.effectivePeriod?.start)
        || extractDate(res.issued)
        || encDate
        || '';
      recordPersonDate(pid, obsDate);

      const components = Array.isArray(res.component) && res.component.length ? res.component : null;
      let anyMapped = false;
      let emittedForObs = 0;

      const emitMeasurement = (coding, valQty, refRange) => {
        const cids = resolveStandardConcepts(coding, 'Measurement');
        if (cids.length > 0) anyMapped = true;
        else trackUnmapped('Measurement', coding);
        const unitRaw = String(valQty?.code ?? valQty?.unit ?? '').trim();
        const unitCid = FHIR_UCUM_UNIT_MAP.get(unitRaw.toLowerCase()) ?? 0;
        const comparator = String(valQty?.comparator ?? '').trim();
        const operatorCid = FHIR_COMPARATOR_MAP.get(comparator) ?? 0;
        const rawValWithComp = comparator
          ? `${comparator}${valQty.value}${unitRaw ? ` ${unitRaw}` : ''}`.slice(0, 50)
          : '';
        const low = parseFiniteNumber(refRange?.[0]?.low?.value);
        const high = parseFiniteNumber(refRange?.[0]?.high?.value);
        const measVal = parseFiniteNumber(valQty.value);
        const targetCids = cids.length > 0 ? cids : [0];
        for (const cid of targetCids) {
          measRows.push([
            measRows.length + 1,
            pid,
            cid,
            obsDate,
            res.effectiveDateTime ?? '',
            '',
            32817,
            operatorCid,
            measVal,
            0,
            unitCid,
            Number.isFinite(low) ? low : '',
            Number.isFinite(high) ? high : '',
            '', vid, '',
            includeSourceValues ? coding.code : '',
            0,
            includeSourceValues ? unitRaw : '',
            0,
            includeSourceValues ? rawValWithComp : '',
            '', '',
          ]);
          st.outputRows += 1;
          emittedForObs += 1;
        }
      };

      const emitObservation = (coding, valInfo) => {
        const cids = resolveStandardConcepts(coding, 'Observation');
        if (cids.length > 0) anyMapped = true;
        else trackUnmapped('Observation', coding);
        const valNum = valInfo?.kind === 'number' ? valInfo.value : '';
        const valStr = valInfo?.text ?? '';
        const valSrc = valInfo?.sourceValue ?? valStr;
        const valConceptId = valInfo?.kind === 'coded'
          ? (resolveStandardConcepts(extractPrimaryCoding(valInfo.codeable), '')[0] ?? 0)
          : 0;
        const targetCids = cids.length > 0 ? cids : [0];
        for (const cid of targetCids) {
          obsRows.push([
            obsRows.length + 1,
            pid,
            cid,
            obsDate,
            res.effectiveDateTime ?? '',
            32817,
            valNum,
            includeSourceValues ? String(valStr).slice(0, 60) : '',
            valConceptId,
            0, 0, '', vid, '',
            includeSourceValues ? coding.code : '',
            0, '', '',
            includeSourceValues ? String(valSrc).slice(0, 50) : '',
            '', '',
          ]);
          st.outputRows += 1;
          emittedForObs += 1;
        }
      };

      const parentVal = extractObservationValue(res);
      if (parentVal?.kind === 'quantity') {
        emitMeasurement(extractPrimaryCoding(res.code), parentVal.qty, res.referenceRange);
      } else if (parentVal) {
        emitObservation(extractPrimaryCoding(res.code), parentVal);
      }

      if (components) {
        for (const comp of components) {
          const compVal = extractObservationValue(comp);
          if (compVal?.kind === 'quantity') {
            emitMeasurement(extractPrimaryCoding(comp.code), compVal.qty, comp.referenceRange ?? res.referenceRange);
          } else if (compVal) {
            emitObservation(extractPrimaryCoding(comp.code), compVal);
          }
        }
        if (emittedForObs === 0) {
          skippedNoValueObs += 1;
        }
      } else if (!parentVal) {
        emitObservation(extractPrimaryCoding(res.code), null);
      }
      if (anyMapped) st.mappedStandard += 1;
    } else if (rType && rType !== 'Patient' && rType !== 'Encounter' && rType !== 'Medication') {
      trackStat(rType, 'skipped (unmapped resource type)', false);
    }
  }

  // Synthesize valid observation_period spanning earliest to latest date per person (truncated at death)
  const obsPeriodRows = [];
  for (const pid of uniquePersonIds) {
    const start = personMinDate.get(pid);
    let end = personMaxDate.get(pid) || start;
    const dec = personDeathDate.get(pid);
    if (dec && end && dec < end) end = dec;
    if (start && end && start <= end) {
      obsPeriodRows.push([obsPeriodRows.length + 1, pid, start, end, 32817]);
    }
  }

  // Package OMOP CDM v5.4 ZIP archive (with official v5.4 headers)
  const cdmSourceHeaders = [
    'cdm_source_name', 'cdm_source_abbreviation', 'cdm_holder', 'source_description',
    'source_documentation_reference', 'cdm_etl_reference', 'source_release_date',
    'cdm_release_date', 'cdm_version', 'cdm_version_concept_id', 'vocabulary_version',
  ];
  const todayIso = new Date().toISOString().slice(0, 10);
  const cdmSourceRows = [[
    'FHIR R4 to OMOP CDM v5.4 Export', 'FHIR2OMOP', 'Local Browser Conversion',
    'Converted locally from HL7 FHIR R4 resources in browser memory', '', '', todayIso, todayIso,
    'v5.4', 756265, 'v5.0',
  ]];

  const omopFiles = {
    'omop_v5.4/cdm_source.csv': strToU8(toCsv(cdmSourceHeaders, cdmSourceRows, { spreadsheetSafe: false })),
    'omop_v5.4/person.csv': strToU8(toCsv([
      'person_id', 'gender_concept_id', 'year_of_birth', 'month_of_birth', 'day_of_birth', 'birth_datetime',
      'race_concept_id', 'ethnicity_concept_id', 'location_id', 'provider_id', 'care_site_id',
      'person_source_value', 'gender_source_value', 'gender_source_concept_id',
      'race_source_value', 'race_source_concept_id', 'ethnicity_source_value', 'ethnicity_source_concept_id',
    ], personRows, { spreadsheetSafe: false })),
    'omop_v5.4/observation_period.csv': strToU8(toCsv([
      'observation_period_id', 'person_id', 'observation_period_start_date', 'observation_period_end_date', 'period_type_concept_id',
    ], obsPeriodRows, { spreadsheetSafe: false })),
    'omop_v5.4/visit_occurrence.csv': strToU8(toCsv([
      'visit_occurrence_id', 'person_id', 'visit_concept_id', 'visit_start_date', 'visit_start_datetime',
      'visit_end_date', 'visit_end_datetime', 'visit_type_concept_id', 'provider_id', 'care_site_id',
      'visit_source_value', 'visit_source_concept_id', 'admitted_from_concept_id', 'admitted_from_source_value',
      'discharged_to_concept_id', 'discharged_to_source_value', 'preceding_visit_occurrence_id',
    ], visitRows, { spreadsheetSafe: false })),
    'omop_v5.4/condition_occurrence.csv': strToU8(toCsv([
      'condition_occurrence_id', 'person_id', 'condition_concept_id', 'condition_start_date', 'condition_start_datetime',
      'condition_end_date', 'condition_end_datetime', 'condition_type_concept_id', 'condition_status_concept_id',
      'stop_reason', 'provider_id', 'visit_occurrence_id', 'visit_detail_id', 'condition_source_value',
      'condition_source_concept_id', 'condition_status_source_value',
    ], condRows, { spreadsheetSafe: false })),
    'omop_v5.4/drug_exposure.csv': strToU8(toCsv([
      'drug_exposure_id', 'person_id', 'drug_concept_id', 'drug_exposure_start_date', 'drug_exposure_start_datetime',
      'drug_exposure_end_date', 'drug_exposure_end_datetime', 'verbatim_end_date', 'drug_type_concept_id',
      'stop_reason', 'refills', 'quantity', 'days_supply', 'sig', 'route_concept_id', 'lot_number',
      'provider_id', 'visit_occurrence_id', 'visit_detail_id', 'drug_source_value', 'drug_source_concept_id',
      'route_source_value', 'dose_unit_source_value',
    ], drugRows, { spreadsheetSafe: false })),
    'omop_v5.4/procedure_occurrence.csv': strToU8(toCsv([
      'procedure_occurrence_id', 'person_id', 'procedure_concept_id', 'procedure_date', 'procedure_datetime',
      'procedure_end_date', 'procedure_end_datetime', 'procedure_type_concept_id', 'modifier_concept_id',
      'quantity', 'provider_id', 'visit_occurrence_id', 'visit_detail_id', 'procedure_source_value',
      'procedure_source_concept_id', 'modifier_source_value',
    ], procRows, { spreadsheetSafe: false })),
    'omop_v5.4/measurement.csv': strToU8(toCsv([
      'measurement_id', 'person_id', 'measurement_concept_id', 'measurement_date', 'measurement_datetime',
      'measurement_time', 'measurement_type_concept_id', 'operator_concept_id', 'value_as_number',
      'value_as_concept_id', 'unit_concept_id', 'range_low', 'range_high', 'provider_id',
      'visit_occurrence_id', 'visit_detail_id', 'measurement_source_value', 'measurement_source_concept_id',
      'unit_source_value', 'unit_source_concept_id', 'value_source_value',
      'measurement_event_id', 'meas_event_field_concept_id',
    ], measRows, { spreadsheetSafe: false })),
    'omop_v5.4/observation.csv': strToU8(toCsv([
      'observation_id', 'person_id', 'observation_concept_id', 'observation_date', 'observation_datetime',
      'observation_type_concept_id', 'value_as_number', 'value_as_string', 'value_as_concept_id',
      'qualifier_concept_id', 'unit_concept_id', 'provider_id', 'visit_occurrence_id', 'visit_detail_id',
      'observation_source_value', 'observation_source_concept_id', 'unit_source_value', 'qualifier_source_value',
      'value_source_value', 'observation_event_id', 'obs_event_field_concept_id',
    ], obsRows, { spreadsheetSafe: false })),
  };
  if (deathRows.length) {
    omopFiles['omop_v5.4/death.csv'] = strToU8(toCsv([
      'person_id', 'death_date', 'death_datetime', 'death_type_concept_id', 'cause_concept_id',
      'cause_source_value', 'cause_source_concept_id',
    ], deathRows, { spreadsheetSafe: false }));
  }

  const omopZipBytes = zipSync(omopFiles, { level: 6 });

  // Build aggregate coverage audit table with coupled complementary small-cell suppression.
  // Guard BOTH 1-to-many expansion AND row loss (`|outputRows - inputCount| > 0`) whenever the delta is
  // small (< minCellCount) or mapping coverage is suppressed, so `omop_rows_emitted - fhir_resources`
  // never leaks a suppressed mapped/dropped resource count.
  const domainsForResourceType = rType => {
    if (rType === 'Condition') return ['Condition'];
    if (rType === 'MedicationRequest' || rType === 'MedicationStatement') return ['Drug'];
    if (rType === 'Procedure') return ['Procedure'];
    if (rType === 'Observation') return ['Measurement', 'Observation'];
    return [];
  };

  // Precompute per-domain unmapped worklist partitions on the FULL unmappedList BEFORE truncating to 500
  // rows so omitted small-count tail codes (e.g. 500 codes of count 5 + 1 singleton at index 500) still
  // pull a visible companion inside the domain rather than leaking via `domain_total - visible_sum = 1`!
  const unmappedList = [...unmappedCodes.values()].sort((a, b) => b.count - a.count);
  const unmappedByDomainFull = new Map();
  unmappedList.forEach((u, idx) => {
    if (!unmappedByDomainFull.has(u.domain)) unmappedByDomainFull.set(u.domain, []);
    unmappedByDomainFull.get(u.domain).push(idx);
  });
  const domainUnmappedParts = new Map();
  const domainUnmappedTotalUnsafe = new Set();
  for (const [domain, idxs] of unmappedByDomainFull.entries()) {
    const part = suppressPartition(idxs.map(i => unmappedList[i].count), minCellCount);
    domainUnmappedParts.set(domain, part);
    if (part.suppressTotal) domainUnmappedTotalUnsafe.add(domain);
  }

  const statList = [...resourceStats.values()].sort((a, b) => b.inputCount - a.inputCount);
  const rowMapSup = statList.map(st => (
    isSuppressedCount(st.mappedStandard, minCellCount)
    || isSuppressedCount(st.inputCount - st.mappedStandard, minCellCount)
    || domainsForResourceType(st.rType).some(d => domainUnmappedTotalUnsafe.has(d))
  ));
  const forcedRowIdx = new Set();
  statList.forEach((st, idx) => {
    const rowDelta = Math.abs(st.outputRows - st.inputCount);
    const hasUnsafeZeroMappedWorklist = st.mappedStandard === 0
      && domainsForResourceType(st.rType).some(d => domainUnmappedTotalUnsafe.has(d));
    if (
      (rowDelta > 0 && (isSuppressedCount(rowDelta, minCellCount) || rowMapSup[idx]))
      || hasUnsafeZeroMappedWorklist
    ) {
      forcedRowIdx.add(idx);
    }
  });
  let inPart = suppressPartition(statList.map(s => s.inputCount), minCellCount, forcedRowIdx);
  let outPart = suppressPartition(statList.map(s => s.outputRows), minCellCount, inPart.supIdx);
  if (outPart.supIdx.size > inPart.supIdx.size) {
    inPart = suppressPartition(statList.map(s => s.inputCount), minCellCount, outPart.supIdx);
    outPart = suppressPartition(statList.map(s => s.outputRows), minCellCount, inPart.supIdx);
  }
  const supIdx = outPart.supIdx;

  const headers = ['fhir_resource_type', 'omop_cdm_table', 'fhir_resources', 'omop_rows_emitted', 'standard_mapped_pct'];
  const rows = statList.map((st, idx) => {
    const sup = supIdx.has(idx);
    const mapSup = sup || rowMapSup[idx];
    const pct = st.inputCount > 0 ? `${((st.mappedStandard / st.inputCount) * 100).toFixed(1)}%` : '0.0%';
    return [
      st.rType,
      st.omopTable,
      sup ? '[suppressed]' : String(st.inputCount),
      sup ? '[suppressed]' : String(st.outputRows),
      mapSup ? '[suppressed]' : pct,
    ];
  });

  // Suppress unmapped worklist entries for any domain whose resource row OR mapping coverage is suppressed,
  // AND enforce full-list per-domain complementary suppression before slicing the CSV export to 500 rows!
  const suppressedDomains = new Set();
  statList.forEach((st, idx) => {
    if (!supIdx.has(idx) && !rowMapSup[idx]) return;
    for (const d of domainsForResourceType(st.rType)) suppressedDomains.add(d);
  });

  const unmappedSupSet = new Set();
  for (const [domain, idxs] of unmappedByDomainFull.entries()) {
    if (suppressedDomains.has(domain)) {
      for (const i of idxs) unmappedSupSet.add(i);
      continue;
    }
    const part = domainUnmappedParts.get(domain);
    for (const localIdx of part.supIdx) unmappedSupSet.add(idxs[localIdx]);
  }
  // Place visible entries first (descending frequency) and suppressed entries AFTER them sorted
  // lexicographically by (domain, system, code) — completely independent of frequency — so
  // frequency-dependent row positioning can never establish a lower bound on a suppressed row!
  const visibleUnmapped = [];
  const hiddenUnmapped = [];
  unmappedList.forEach((u, idx) => {
    if (unmappedSupSet.has(idx)) hiddenUnmapped.push(u);
    else visibleUnmapped.push(u);
  });
  hiddenUnmapped.sort((a, b) => (
    a.domain.localeCompare(b.domain)
    || a.system.localeCompare(b.system)
    || a.code.localeCompare(b.code)
  ));
  const orderedUnmapped = [
    ...visibleUnmapped.map(u => ({ u, rare: false })),
    ...hiddenUnmapped.map(u => ({ u, rare: true })),
  ].slice(0, 500);
  const unmappedHeaders = ['domain', 'code_system', 'source_code', 'display_name', 'frequency'];
  const unmappedRows = orderedUnmapped.map(({ u, rare }) => [
    u.domain,
    u.system,
    rare ? '[suppressed]' : u.code,
    rare ? '[suppressed]' : u.display,
    rare ? '[suppressed]' : String(u.count),
  ]);

  const totalResources = statList.reduce((s, x) => s + x.inputCount, 0);
  const totalOmopRows = personRows.length + obsPeriodRows.length + visitRows.length + condRows.length
    + drugRows.length + procRows.length + measRows.length + obsRows.length + deathRows.length;

  // Mask totals whenever any resource row is suppressed so neither FHIR Resources nor OMOP Rows
  // Emitted can be combined with unmapped-code worklist counts or skipped resource types to recover a hidden cell.
  const patientIdx = statList.findIndex(s => s.rType === 'Patient');
  const patientSup = patientIdx >= 0 && supIdx.has(patientIdx);
  const extraTableLeak = isSuppressedCount(deathRows.length, minCellCount)
    || isSuppressedCount(obsPeriodRows.length, minCellCount)
    || isSuppressedCount(Math.max(0, personRows.length - obsPeriodRows.length), minCellCount);

  const displayTotalRes = (supIdx.size > 0 || inPart.suppressTotal)
    ? '[suppressed]'
    : suppressSmallCell(totalResources, minCellCount);
  const displayPersons = patientSup ? '[suppressed]' : suppressSmallCell(personRows.length, minCellCount);
  const displayTotalOmop = (supIdx.size > 0 || outPart.suppressTotal || patientSup || extraTableLeak)
    ? '[suppressed]'
    : suppressSmallCell(totalOmopRows, minCellCount);

  const chartItems = statList
    .map((st, idx) => ({ st, idx }))
    .filter(({ idx, st }) => !supIdx.has(idx) && st.outputRows > 0)
    .map(({ st }) => ({ label: `${st.rType} → ${st.omopTable}`, value: st.outputRows }));

  const distinctUnmappedSystems = new Set(unmappedList.map(u => u.system)).size;
  const unmappedKpiValue = includeSourceValues ? unmappedList.length : distinctUnmappedSystems;

  // Report skipped resources by excluded FHIR status and valueless component observations,
  // enforcing small-cell suppression whenever minCellCount > 0.
  const skippedStatusEntries = [...skippedByStatus.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  const skippedStatusTotal = skippedStatusEntries.reduce((s, [, n]) => s + n, 0);
  const statusTotalSuppressed = minCellCount > 0 && (
    supIdx.size > 0 || isSuppressedCount(skippedStatusTotal, minCellCount)
  );
  const statusPart = suppressPartition(skippedStatusEntries.map(([, n]) => n), minCellCount);
  const displaySkippedStatusTotal = statusTotalSuppressed
    ? '[suppressed]'
    : suppressSmallCell(skippedStatusTotal, minCellCount);
  const displaySkippedByStatus = {};
  const skippedStatusParts = [];
  skippedStatusEntries.forEach(([status, count], idx) => {
    const val = (statusTotalSuppressed || statusPart.supIdx.has(idx)) ? '[suppressed]' : count;
    displaySkippedByStatus[status] = val;
    skippedStatusParts.push(`${status}: ${val}`);
  });
  const skippedStatusNote = skippedStatusTotal > 0
    ? (statusTotalSuppressed
      ? ' Skipped [suppressed] resource(s) with excluded FHIR status (e.g. entered-in-error, not-done, cancelled, draft, refuted).'
      : ` Skipped ${displaySkippedStatusTotal} resource(s) by status (${skippedStatusParts.join(', ')}).`)
    : '';

  const noValueSuppressed = minCellCount > 0 && (
    supIdx.size > 0 || isSuppressedCount(skippedNoValueObs, minCellCount)
  );
  const displaySkippedNoValueObs = noValueSuppressed
    ? '[suppressed]'
    : suppressSmallCell(skippedNoValueObs, minCellCount);
  const noValueNote = skippedNoValueObs > 0
    ? ` ${displaySkippedNoValueObs} component Observation(s) had no convertible value and emitted 0 rows.`
    : '';

  const stats = {
    'FHIR Resources': displayTotalRes,
    'OMOP Persons': displayPersons,
    'OMOP Rows Emitted': displayTotalOmop,
    'OMOP Tables Built': Object.keys(omopFiles).length,
    [includeSourceValues ? 'Unmapped Distinct Codes' : 'Unmapped Code Systems']: unmappedKpiValue,
    'Target CDM': 'v5.4 (756265)',
  };
  if (skippedStatusTotal > 0) {
    stats['Skipped (Status)'] = statusTotalSuppressed
      ? '[suppressed]'
      : `${displaySkippedStatusTotal} (${skippedStatusParts.join(', ')})`;
  }

  return {
    headers,
    rows,
    count: rows.length,
    csv: toCsv(headers, rows, { spreadsheetSafe: true }),
    transferCsv: toCsv(headers, rows, { spreadsheetSafe: false }),
    unmappedCsv: toCsv(unmappedHeaders, unmappedRows, { spreadsheetSafe: true }),
    omopZipBytes,
    stats,
    details: {
      totalResources: displayTotalRes,
      persons: displayPersons,
      totalOmopRows: displayTotalOmop,
      tablesEmitted: Object.keys(omopFiles).length,
      unmappedCodeCount: unmappedKpiValue,
      skippedStatusTotal: skippedStatusTotal > 0 ? displaySkippedStatusTotal : 0,
      skippedByStatus: displaySkippedByStatus,
      skippedNoValueObs: skippedNoValueObs > 0 ? displaySkippedNoValueObs : 0,
      minCellCount,
    },
    plot: chartItems.length
      ? {
          kind: 'hbar',
          title: 'OMOP CDM v5.4 rows emitted by FHIR R4 resource type',
          xLabel: 'OMOP rows',
          items: chartItems,
        }
      : null,
    note: `Converted ${displayTotalRes} HL7 FHIR R4 resource(s) (${displayPersons} persons) into ${Object.keys(omopFiles).length} OMOP CDM v5.4 CSV tables (${displayTotalOmop} total rows) locally in browser memory.${skippedStatusNote}${noValueNote} Small-cell suppression (<${minCellCount}) protects the aggregate mapping audit and unmapped-code frequencies; the exported OMOP v5.4 ZIP is row-level and can be opened directly in other OMOP webapps on the same host.`,
  };
}
