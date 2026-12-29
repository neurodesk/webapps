import { OMOP_TABLES } from './schema.js';
import {
  isSuppressedCount,
  suppressSmallCell,
  toCsv,
} from './privacy.js';

function stripControlChars(text, replacement = ' ') {
  return Array.from(String(text ?? ''), ch => {
    const code = ch.charCodeAt(0);
    return (code <= 31 || code === 127 || code === 0x2028 || code === 0x2029) ? replacement : ch;
  }).join('');
}

function sanitizeJinja(text) {
  return stripControlChars(text, ' ').replace(/[{}%]/g, '');
}

function sqlIdent(name) {
  return `"${sanitizeJinja(name).replace(/"/g, '""').trim() || 'col'}"`;
}

function safeModelIdent(name) {
  const cleaned = sanitizeJinja(name).toLowerCase().replace(/[^a-z0-9_]+/g, '_').replace(/^_+|_+$/g, '');
  return cleaned || 'table';
}

function sqlCommentSafe(text) {
  return sanitizeJinja(text).replace(/\s+/g, ' ').trim();
}

const SOURCE_TABLE_TARGETS = [
  { re: /^(?:patients?|person|demographics?|subjects?)$/i, target: 'person', confidence: 'HIGH' },
  { re: /^(?:admissions?|encounters?|visits?|visit_occurrence|icustays?|transfers?)$/i, target: 'visit_occurrence', confidence: 'HIGH' },
  { re: /^(?:visit_detail|services?)$/i, target: 'visit_detail', confidence: 'MEDIUM' },
  { re: /^(?:conditions?|diagnos(?:is|es)(?:_icd)?|problems?|condition_occurrence)$/i, target: 'condition_occurrence', confidence: 'HIGH' },
  { re: /^(?:medications?|prescriptions?|drugs?|pharmacy|emar|immunizations?|drug_exposure)$/i, target: 'drug_exposure', confidence: 'HIGH' },
  { re: /^(?:procedures?(?:_icd)?|procedure_occurrence|surger(?:y|ies))$/i, target: 'procedure_occurrence', confidence: 'HIGH' },
  { re: /^(?:labevents?|labs?|measurements?|vitals?|chartevents?|measurement)$/i, target: 'measurement', confidence: 'HIGH' },
  { re: /^(?:observations?|allergies?|social_history|careplans?|observation)$/i, target: 'observation', confidence: 'HIGH' },
  { re: /^(?:devices?|implants?|supplies?|device_exposure)$/i, target: 'device_exposure', confidence: 'HIGH' },
  { re: /^(?:specimens?|microbiology(?:events)?|pathology|specimen)$/i, target: 'specimen', confidence: 'HIGH' },
  { re: /^(?:organizations?|hospitals?|clinics?|care_sites?|care_site)$/i, target: 'care_site', confidence: 'HIGH' },
  { re: /^(?:providers?|clinicians?|physicians?|practitioners?|provider)$/i, target: 'provider', confidence: 'HIGH' },
  { re: /^(?:locations?|addresses?|location)$/i, target: 'location', confidence: 'HIGH' },
  { re: /^(?:payers?|payer_transitions?|insurance|payer_plan_period)$/i, target: 'payer_plan_period', confidence: 'MEDIUM' },
  { re: /^(?:claims?|billing|cost)$/i, target: 'cost', confidence: 'MEDIUM' },
  { re: /^(?:deaths?|mortality|death)$/i, target: 'death', confidence: 'HIGH' },
  { re: /^(?:notes?|discharge_summaries?|clinical_notes?|note)$/i, target: 'note', confidence: 'HIGH' },
];

function inferTargetTable(sourceTable) {
  const clean = String(sourceTable ?? '').trim().toLowerCase();
  if (Object.hasOwn(OMOP_TABLES, clean)) {
    return { target: clean, confidence: 'HIGH' };
  }
  for (const rule of SOURCE_TABLE_TARGETS) {
    if (rule.re.test(clean)) return { target: rule.target, confidence: rule.confidence };
  }
  return { target: 'observation', confidence: 'LOW' };
}

function inferColumnMapping(targetTable, sourceCol, inferredType, targetCdmVersion) {
  const col = String(sourceCol ?? '').trim().toLowerCase();
  const isV55 = targetCdmVersion === '5.5';

  // Exact OMOP column name match when target table already owns it
  if (targetTable === 'person') {
    if (/^(?:id|person_id|subject_id|patient_id|patient)$/i.test(col)) {
      return { targetCol: 'person_id', confidence: 'HIGH', rule: 'Direct / deterministic surrogate integer key', dq: 'not_null, unique' };
    }
    if (/^(?:gender|sex|gender_source_value)$/i.test(col)) {
      return { targetCol: 'gender_concept_id', confidence: 'HIGH', rule: 'Map M->8507, F->8532 via concept lookup; retain source in gender_source_value', dq: 'not_null, accepted_values(8507,8532,0)' };
    }
    if (/^(?:birthdate|birth_date|dob|date_of_birth|birth_datetime)$/i.test(col)) {
      return { targetCol: 'year_of_birth', confidence: 'HIGH', rule: 'EXTRACT(YEAR FROM birth_date) + month_of_birth, day_of_birth', dq: 'not_null, range(1850..current_year)' };
    }
    if (/^(?:year_of_birth|anchor_year)$/i.test(col)) {
      return { targetCol: 'year_of_birth', confidence: 'HIGH', rule: col === 'anchor_year' ? 'anchor_year - anchor_age' : 'Direct integer year', dq: 'not_null' };
    }
    if (/^(?:deathdate|death_date|dod)$/i.test(col)) {
      return { targetCol: 'death.death_date', confidence: 'HIGH', rule: 'Route non-null rows to death.death_date', dq: 'date_after_birth' };
    }
    if (/^(?:race|race_source_value)$/i.test(col)) {
      return { targetCol: 'race_concept_id', confidence: 'HIGH', rule: 'Map to standard OMOP Race concept_id (0 if unmapped)', dq: 'not_null' };
    }
    if (/^(?:ethnicity|ethnicity_source_value)$/i.test(col)) {
      return { targetCol: 'ethnicity_concept_id', confidence: 'HIGH', rule: 'Map to standard OMOP Ethnicity concept_id (0 if unmapped)', dq: 'not_null' };
    }
    if (/^(?:zip|postcode|postal_code|address|city|state|county|lat|lon|latitude|longitude)$/i.test(col)) {
      return { targetCol: `location.${col === 'postcode' || col === 'postal_code' ? 'zip' : col === 'lat' ? 'latitude' : col === 'lon' ? 'longitude' : col}`, confidence: 'MEDIUM', rule: 'Normalize into location table and link via person.location_id', dq: 'relationships(location)' };
    }
    if (/^(?:ssn|drivers|passport|first|last|maiden|name|phone|email)$/i.test(col)) {
      return { targetCol: 'DROP_PHI', confidence: 'HIGH', rule: 'Direct HIPAA Safe Harbor identifier — exclude from OMOP CDM', dq: 'phi_excluded' };
    }
  }

  // Common foreign keys across clinical domain tables
  if (/^(?:patient|patient_id|subject_id|person_id)$/i.test(col)) {
    return { targetCol: 'person_id', confidence: 'HIGH', rule: 'Foreign key lookup to person.person_id', dq: 'not_null, relationships(person)' };
  }
  if (/^(?:encounter|encounter_id|hadm_id|visit_id|visit_occurrence_id)$/i.test(col)) {
    if (targetTable === 'visit_occurrence') {
      return { targetCol: 'visit_occurrence_id', confidence: 'HIGH', rule: 'Primary key for visit_occurrence', dq: 'not_null, unique' };
    }
    if (targetTable === 'specimen') {
      return isV55
        ? { targetCol: 'visit_occurrence_id', confidence: 'HIGH', rule: 'Direct v5.5 FK specimen.visit_occurrence_id', cdmNote: 'CDM v5.5 new field', dq: 'relationships(visit_occurrence)' }
        : { targetCol: 'UNMAPPED (v5.5 only)', confidence: 'LOW', rule: 'specimen.visit_occurrence_id requires OMOP CDM v5.5', cdmNote: 'Upgrade target to v5.5', dq: 'optional' };
    }
    return { targetCol: 'visit_occurrence_id', confidence: 'HIGH', rule: 'Foreign key lookup to visit_occurrence.visit_occurrence_id', dq: 'relationships(visit_occurrence)' };
  }
  if (/^(?:stay_id|visit_detail_id|icustay_id)$/i.test(col)) {
    if (targetTable === 'specimen') {
      return isV55
        ? { targetCol: 'visit_detail_id', confidence: 'HIGH', rule: 'Direct v5.5 FK specimen.visit_detail_id', cdmNote: 'CDM v5.5 new field', dq: 'relationships(visit_detail)' }
        : { targetCol: 'UNMAPPED (v5.5 only)', confidence: 'LOW', rule: 'specimen.visit_detail_id requires OMOP CDM v5.5', cdmNote: 'Upgrade target to v5.5', dq: 'optional' };
    }
    return { targetCol: 'visit_detail_id', confidence: 'HIGH', rule: 'Foreign key lookup to visit_detail.visit_detail_id', dq: 'relationships(visit_detail)' };
  }
  if (/^(?:provider|provider_id|clinician_id)$/i.test(col)) {
    return { targetCol: 'provider_id', confidence: 'HIGH', rule: targetTable === 'provider' ? 'Primary key' : 'FK lookup to provider.provider_id', dq: targetTable === 'provider' ? 'not_null, unique' : 'relationships(provider)' };
  }
  if (/^(?:organization|organization_id|care_site_id|hospital_id)$/i.test(col)) {
    return { targetCol: 'care_site_id', confidence: 'HIGH', rule: targetTable === 'care_site' ? 'Primary key' : 'FK lookup to care_site.care_site_id', dq: targetTable === 'care_site' ? 'not_null, unique' : 'relationships(care_site)' };
  }

  // Domain-specific rules
  if (targetTable === 'visit_occurrence') {
    if (/^(?:id|visit_occurrence_id|hadm_id)$/i.test(col)) return { targetCol: 'visit_occurrence_id', confidence: 'HIGH', rule: 'Primary key', dq: 'not_null, unique' };
    if (/^(?:start|admittime|intime|visit_start_date|visit_start_datetime)$/i.test(col)) return { targetCol: 'visit_start_date', confidence: 'HIGH', rule: 'CAST(col AS DATE) + visit_start_datetime', dq: 'not_null' };
    if (/^(?:stop|dischtime|outtime|visit_end_date|visit_end_datetime)$/i.test(col)) return { targetCol: 'visit_end_date', confidence: 'HIGH', rule: 'COALESCE(CAST(col AS DATE), visit_start_date)', dq: 'not_null, end_gte_start' };
    if (/^(?:encounterclass|admission_type|visit_concept_id)$/i.test(col)) return { targetCol: 'visit_concept_id', confidence: 'HIGH', rule: 'Map inpatient->9201, outpatient/ambulatory/wellness->9202, emergency->9203', dq: 'not_null' };
    if (/^(?:admission_location|admitting_source|admitted_from)$/i.test(col)) return { targetCol: 'admitted_from_source_value', confidence: 'HIGH', rule: 'CDM v5.4+ column name (renamed from admitting_source_value)', cdmNote: 'v5.4+ naming', dq: 'optional' };
    if (/^(?:discharge_location|discharge_to|discharged_to)$/i.test(col)) return { targetCol: 'discharged_to_source_value', confidence: 'HIGH', rule: 'CDM v5.4+ column name (renamed from discharge_to_source_value)', cdmNote: 'v5.4+ naming', dq: 'optional' };
    if (/^(?:code|description|reasoncode|reasondescription)$/i.test(col)) return { targetCol: 'visit_source_value', confidence: 'MEDIUM', rule: 'Retain source encounter code/label in visit_source_value', dq: 'optional' };
  }

  if (targetTable === 'condition_occurrence') {
    if (/^(?:code|icd_code|diagnosis_code|condition_code|condition_source_value)$/i.test(col)) return { targetCol: 'condition_concept_id', confidence: 'HIGH', rule: 'Map source code via concept_relationship (Maps to) + store raw in condition_source_value', dq: 'not_null, standard_concept' };
    if (/^(?:description|icd_title|condition_name)$/i.test(col)) return { targetCol: 'condition_source_value', confidence: 'MEDIUM', rule: 'Retain descriptive source value alongside source code', dq: 'optional' };
    if (/^(?:start|onset_date|chartdate|condition_start_date)$/i.test(col)) return { targetCol: 'condition_start_date', confidence: 'HIGH', rule: 'CAST(col AS DATE)', dq: 'not_null' };
    if (/^(?:stop|end_date|resolution_date|condition_end_date)$/i.test(col)) return { targetCol: 'condition_end_date', confidence: 'HIGH', rule: 'CAST(col AS DATE)', dq: 'end_gte_start' };
    if (/^(?:seq_num|diagnosis_rank|condition_status)$/i.test(col)) return { targetCol: 'condition_status_concept_id', confidence: 'MEDIUM', rule: 'Map seq_num=1 to Primary Diagnosis (32902)', dq: 'optional' };
  }

  if (targetTable === 'drug_exposure') {
    if (/^(?:code|ndc|drug|drug_name|rxnorm_code|medication_code|drug_source_value)$/i.test(col)) return { targetCol: 'drug_concept_id', confidence: 'HIGH', rule: 'Map RxNorm/NDC/AMT via concept_relationship (Maps to) + store raw in drug_source_value', dq: 'not_null, standard_concept' };
    if (/^(?:description|medication_name|product_name)$/i.test(col)) return { targetCol: 'drug_source_value', confidence: 'MEDIUM', rule: 'Store raw medication description in drug_source_value', dq: 'optional' };
    if (/^(?:start|starttime|date|charttime|drug_exposure_start_date)$/i.test(col)) return { targetCol: 'drug_exposure_start_date', confidence: 'HIGH', rule: 'CAST(col AS DATE)', dq: 'not_null' };
    if (/^(?:stop|stoptime|end_date|drug_exposure_end_date)$/i.test(col)) return { targetCol: 'drug_exposure_end_date', confidence: 'HIGH', rule: 'COALESCE(CAST(col AS DATE), drug_exposure_start_date)', dq: 'not_null, end_gte_start' };
    if (/^(?:dispenses|quantity|dose_val_rx|doses_per_24_hrs)$/i.test(col)) return { targetCol: 'quantity', confidence: 'MEDIUM', rule: 'Cast numeric quantity; verify unit alignment with drug_strength', dq: 'non_negative' };
    if (/^(?:route|route_source_value)$/i.test(col)) return { targetCol: 'route_source_value', confidence: 'HIGH', rule: 'Map route to route_concept_id + retain raw string', dq: 'optional' };
    if (/^(?:dose_unit_rx|unit)$/i.test(col)) return { targetCol: 'dose_unit_source_value', confidence: 'HIGH', rule: 'Store raw dose unit string', dq: 'optional' };
    if (/^(?:days_supply)$/i.test(col)) return { targetCol: 'days_supply', confidence: 'HIGH', rule: 'Direct integer days_supply', dq: 'non_negative' };
  }

  if (targetTable === 'procedure_occurrence') {
    if (/^(?:code|icd_code|cpt_code|procedure_code|procedure_source_value)$/i.test(col)) return { targetCol: 'procedure_concept_id', confidence: 'HIGH', rule: 'Map SNOMED/ICD/CPT/ACHI via Maps to + store raw in procedure_source_value', dq: 'not_null, standard_concept' };
    if (/^(?:description|procedure_name)$/i.test(col)) return { targetCol: 'procedure_source_value', confidence: 'MEDIUM', rule: 'Store source procedure label', dq: 'optional' };
    if (/^(?:start|date|chartdate|procedure_date)$/i.test(col)) return { targetCol: 'procedure_date', confidence: 'HIGH', rule: 'CAST(col AS DATE)', dq: 'not_null' };
    if (/^(?:stop|end_date|procedure_end_date)$/i.test(col)) return { targetCol: 'procedure_end_date', confidence: 'HIGH', rule: 'CDM v5.4+ optional procedure_end_date', cdmNote: 'v5.4+ field', dq: 'end_gte_start' };
  }

  if (targetTable === 'measurement') {
    if (/^(?:code|itemid|loinc|test_code|measurement_source_value)$/i.test(col)) return { targetCol: 'measurement_concept_id', confidence: 'HIGH', rule: 'Map LOINC/itemid to standard Measurement concept_id', dq: 'not_null, standard_concept' };
    if (/^(?:charttime|date|start|measurement_date)$/i.test(col)) return { targetCol: 'measurement_date', confidence: 'HIGH', rule: 'CAST(col AS DATE)', dq: 'not_null' };
    if (/^(?:valuenum|value_as_number|numeric_value|result_num)$/i.test(col)) return { targetCol: 'value_as_number', confidence: 'HIGH', rule: 'Cast numeric measurement value', dq: 'plausible_range' };
    if (/^(?:value|value_source_value|result_text)$/i.test(col)) {
      return isV55
        ? { targetCol: 'value_as_source_concept_id', confidence: 'MEDIUM', rule: 'Store raw string in value_source_value and source concept in v5.5 value_as_source_concept_id', cdmNote: 'CDM v5.5 new field', dq: 'optional' }
        : { targetCol: 'value_source_value', confidence: 'HIGH', rule: 'Store raw measurement value string', dq: 'optional' };
    }
    if (/^(?:valueuom|units?|unit_source_value)$/i.test(col)) return { targetCol: 'unit_source_value', confidence: 'HIGH', rule: 'Map UCUM unit to unit_concept_id + unit_source_concept_id', dq: 'ucum_valid' };
    if (/^(?:ref_range_lower|range_low)$/i.test(col)) return { targetCol: 'range_low', confidence: 'HIGH', rule: 'Direct numeric lower reference bound', dq: 'optional' };
    if (/^(?:ref_range_upper|range_high)$/i.test(col)) return { targetCol: 'range_high', confidence: 'HIGH', rule: 'Direct numeric upper reference bound', dq: 'range_high_gte_low' };
  }

  if (targetTable === 'observation') {
    if (/^(?:code|observation_code|allergy_code|observation_source_value)$/i.test(col)) return { targetCol: 'observation_concept_id', confidence: 'HIGH', rule: 'Map to standard Observation concept_id', dq: 'not_null, standard_concept' };
    if (/^(?:start|date|chartdate|observation_date)$/i.test(col)) return { targetCol: 'observation_date', confidence: 'HIGH', rule: 'CAST(col AS DATE)', dq: 'not_null' };
    if (/^(?:description|value|category|type|severity1|reaction1)$/i.test(col)) {
      return isV55 && /date/i.test(inferredType || '')
        ? { targetCol: 'value_as_date', confidence: 'MEDIUM', rule: 'Store date-typed observation value in v5.5 observation.value_as_date', cdmNote: 'CDM v5.5 new field', dq: 'optional' }
        : { targetCol: 'value_as_string', confidence: 'MEDIUM', rule: isV55 ? 'Store in value_as_string / value_source_value (and v5.5 value_as_source_concept_id)' : 'Store in value_as_string / value_source_value', dq: 'optional' };
    }
    if (/^(?:units?|unit_source_value)$/i.test(col)) {
      return isV55
        ? { targetCol: 'unit_source_concept_id', confidence: 'MEDIUM', rule: 'Map unit to unit_concept_id and v5.5 observation.unit_source_concept_id', cdmNote: 'CDM v5.5 new field', dq: 'optional' }
        : { targetCol: 'unit_source_value', confidence: 'HIGH', rule: 'Store raw observation unit string', dq: 'optional' };
    }
    if (/date/i.test(col) && isV55 && !/^(?:start|stop|observation_date)$/i.test(col)) {
      return { targetCol: 'value_as_date', confidence: 'MEDIUM', rule: 'Store auxiliary date value in CDM v5.5 observation.value_as_date', cdmNote: 'CDM v5.5 new field', dq: 'optional' };
    }
  }

  if (targetTable === 'device_exposure') {
    if (/^(?:code|udi|device_code|device_source_value)$/i.test(col)) return { targetCol: col === 'udi' ? 'unique_device_id' : 'device_concept_id', confidence: 'HIGH', rule: col === 'udi' ? 'Direct UDI string' : 'Map device code via Maps to', dq: 'not_null' };
    if (/^(?:start|device_exposure_start_date)$/i.test(col)) return { targetCol: 'device_exposure_start_date', confidence: 'HIGH', rule: 'CAST(col AS DATE)', dq: 'not_null' };
    if (/^(?:stop|device_exposure_end_date)$/i.test(col)) return { targetCol: 'device_exposure_end_date', confidence: 'HIGH', rule: 'CAST(col AS DATE)', dq: 'end_gte_start' };
    if (/^(?:description)$/i.test(col)) return { targetCol: 'device_source_value', confidence: 'MEDIUM', rule: 'Store source device description', dq: 'optional' };
  }

  if (targetTable === 'care_site') {
    if (/^(?:id|care_site_id)$/i.test(col)) return { targetCol: 'care_site_id', confidence: 'HIGH', rule: 'Primary key', dq: 'not_null, unique' };
    if (/^(?:name|care_site_name)$/i.test(col)) return { targetCol: 'care_site_name', confidence: 'HIGH', rule: 'Direct facility name', dq: 'not_null' };
    if (/^(?:speciality|specialty|place_of_service)$/i.test(col)) return { targetCol: 'place_of_service_concept_id', confidence: 'MEDIUM', rule: 'Map facility type to Place of Service concept', dq: 'optional' };
  }

  if (targetTable === 'provider') {
    if (/^(?:id|provider_id)$/i.test(col)) return { targetCol: 'provider_id', confidence: 'HIGH', rule: 'Primary key', dq: 'not_null, unique' };
    if (/^(?:name|provider_name)$/i.test(col)) return { targetCol: 'provider_name', confidence: 'MEDIUM', rule: 'Store clinician display name (omit if de-identifying providers)', dq: 'optional' };
    if (/^(?:speciality|specialty|specialty_source_value)$/i.test(col)) return { targetCol: 'specialty_concept_id', confidence: 'HIGH', rule: 'Map clinician specialty via standard Specialty vocabulary', dq: 'optional' };
    if (/^(?:gender)$/i.test(col)) return { targetCol: 'gender_concept_id', confidence: 'HIGH', rule: 'Map M->8507, F->8532', dq: 'optional' };
  }

  if (targetTable === 'cost') {
    if (/^(?:total_claim_cost|base_cost|total_cost|payer_coverage|base_encounter_cost)$/i.test(col)) {
      return { targetCol: col.includes('coverage') ? 'paid_by_payer' : 'total_charge', confidence: 'MEDIUM', rule: 'Numeric monetary amount into cost table', dq: 'non_negative' };
    }
  }

  if (/^(?:total_cost|base_cost|base_encounter_cost|total_claim_cost|payer_coverage|healthcare_expenses|healthcare_coverage|income)$/i.test(col)) {
    return { targetCol: 'cost.total_charge', confidence: 'LOW', rule: 'Optional health-economics route to cost table', dq: 'non_negative' };
  }

  return { targetCol: 'UNMAPPED', confidence: 'UNMAPPED', rule: 'Review in Rabbit-in-a-Hat / Carrot-Mapper or drop if non-clinical', dq: 'manual_review' };
}

function inferColumnType(values) {
  let nonNull = 0;
  let intCount = 0;
  let floatCount = 0;
  let dateCount = 0;
  const isoDateRe = /^\d{4}-\d{2}-\d{2}(?:[T\s]\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?Z?)?$/;
  for (const v of values) {
    if (v === null || v === undefined || v === '') continue;
    nonNull += 1;
    const s = String(v).trim();
    if (isoDateRe.test(s)) {
      dateCount += 1;
    } else if (/^-?\d+$/.test(s)) {
      intCount += 1;
    } else if (/^-?\d+(?:\.\d+)?$/.test(s)) {
      floatCount += 1;
    }
  }
  if (!nonNull) return 'empty';
  if (dateCount / nonNull >= 0.85) return 'date/timestamp';
  if (intCount / nonNull >= 0.9) return 'integer';
  if ((intCount + floatCount) / nonNull >= 0.9) return 'numeric';
  return 'varchar';
}

const OMOP_EXTRA_COLUMNS = {
  person: [
    'month_of_birth', 'day_of_birth', 'birth_datetime', 'location_id', 'provider_id', 'care_site_id',
    'person_source_value', 'gender_source_value', 'gender_source_concept_id', 'race_source_value',
    'race_source_concept_id', 'ethnicity_source_value', 'ethnicity_source_concept_id',
  ],
  observation_period: [],
  visit_occurrence: [
    'visit_start_datetime', 'visit_end_datetime', 'provider_id', 'care_site_id', 'visit_source_value',
    'visit_source_concept_id', 'admitted_from_source_value', 'admitting_source_value',
    'discharged_to_source_value', 'discharge_to_source_value', 'preceding_visit_occurrence_id',
  ],
  visit_detail: [
    'visit_detail_start_datetime', 'visit_detail_end_datetime', 'provider_id', 'care_site_id',
    'visit_detail_source_value', 'visit_detail_source_concept_id', 'admitted_from_source_value',
    'admitting_source_value', 'discharged_to_source_value', 'discharge_to_source_value',
    'preceding_visit_detail_id', 'visit_occurrence_id',
  ],
  condition_occurrence: [
    'condition_start_datetime', 'condition_end_datetime', 'stop_reason', 'provider_id',
    'visit_occurrence_id', 'visit_detail_id', 'condition_source_value', 'condition_source_concept_id',
    'condition_status_source_value', 'condition_status_concept_id',
  ],
  drug_exposure: [
    'drug_exposure_start_datetime', 'drug_exposure_end_datetime', 'verbatim_end_date', 'stop_reason',
    'refills', 'quantity', 'days_supply', 'sig', 'route_concept_id', 'lot_number', 'provider_id',
    'visit_occurrence_id', 'visit_detail_id', 'drug_source_value', 'drug_source_concept_id',
    'route_source_value', 'dose_unit_source_value',
  ],
  procedure_occurrence: [
    'procedure_datetime', 'procedure_end_datetime', 'modifier_concept_id', 'quantity', 'provider_id',
    'visit_occurrence_id', 'visit_detail_id', 'procedure_source_value', 'procedure_source_concept_id',
    'modifier_source_value',
  ],
  device_exposure: [
    'device_exposure_start_datetime', 'device_exposure_end_datetime', 'unique_device_id', 'quantity',
    'provider_id', 'visit_occurrence_id', 'visit_detail_id', 'device_source_value',
    'device_source_concept_id', 'unit_source_value', 'unit_source_concept_id',
  ],
  measurement: [
    'measurement_datetime', 'measurement_time', 'operator_concept_id', 'value_as_number',
    'value_as_concept_id', 'unit_concept_id', 'range_low', 'range_high', 'provider_id',
    'visit_occurrence_id', 'visit_detail_id', 'measurement_source_value', 'measurement_source_concept_id',
    'unit_source_value', 'value_source_value', 'meas_event_field_concept_id',
  ],
  observation: [
    'observation_datetime', 'value_as_number', 'value_as_string', 'value_as_concept_id',
    'qualifier_concept_id', 'unit_concept_id', 'provider_id', 'visit_occurrence_id', 'visit_detail_id',
    'observation_source_value', 'observation_source_concept_id', 'unit_source_value',
    'qualifier_source_value', 'obs_event_field_concept_id',
  ],
  death: ['death_datetime', 'cause_source_value', 'cause_source_concept_id'],
  note: [
    'note_datetime', 'note_title', 'provider_id', 'visit_occurrence_id', 'visit_detail_id',
    'note_source_value', 'note_event_field_concept_id',
  ],
  note_nlp: [
    'section_concept_id', 'snippet', 'offset', 'note_nlp_concept_id', 'note_nlp_source_concept_id',
    'nlp_system', 'nlp_datetime', 'term_exists', 'term_temporal', 'term_modifiers',
  ],
  specimen: [
    'specimen_datetime', 'quantity', 'unit_concept_id', 'anatomic_site_concept_id',
    'disease_status_concept_id', 'specimen_source_id', 'specimen_source_value', 'unit_source_value',
    'anatomic_site_source_value', 'disease_status_source_value',
  ],
  fact_relationship: [],
  location: [
    'address_1', 'address_2', 'city', 'state', 'zip', 'county', 'location_source_value',
    'country_source_value',
  ],
  care_site: ['care_site_name', 'place_of_service_concept_id', 'location_id', 'care_site_source_value', 'place_of_service_source_value'],
  provider: [
    'provider_name', 'npi', 'dea', 'specialty_concept_id', 'care_site_id', 'year_of_birth',
    'gender_concept_id', 'provider_source_value', 'specialty_source_value', 'specialty_source_concept_id',
    'gender_source_value', 'gender_source_concept_id',
  ],
  payer_plan_period: [
    'payer_concept_id', 'payer_source_value', 'payer_source_concept_id', 'plan_concept_id',
    'plan_source_value', 'plan_source_concept_id', 'sponsor_concept_id', 'sponsor_source_value',
    'sponsor_source_concept_id', 'family_source_value', 'stop_reason_concept_id',
    'stop_reason_source_value', 'stop_reason_source_concept_id',
  ],
  cost: [
    'currency_concept_id', 'total_charge', 'total_cost', 'total_paid', 'paid_by_payer',
    'paid_by_patient', 'paid_patient_copay', 'paid_patient_coinsurance', 'paid_patient_deductible',
    'paid_by_primary', 'paid_ingredient_cost', 'paid_dispensing_fee', 'payer_plan_period_id',
    'amount_allowed', 'revenue_code_concept_id', 'revenue_code_source_value', 'drg_concept_id',
    'drg_source_value',
  ],
  drug_era: ['drug_exposure_count', 'gap_days'],
  dose_era: [],
  condition_era: ['condition_occurrence_count'],
  episode: [
    'episode_start_datetime', 'episode_end_datetime', 'episode_parent_id', 'episode_number',
    'episode_source_value', 'episode_source_concept_id',
  ],
  episode_event: [],
  cdm_source: ['source_description', 'source_documentation_reference', 'cdm_etl_reference', 'source_release_date', 'vocabulary_version'],
  metadata: ['value_as_string', 'value_as_concept_id', 'value_as_number', 'metadata_date', 'metadata_datetime', 'metadata_id'],
  concept: ['standard_concept', 'invalid_reason'],
  vocabulary: ['vocabulary_reference', 'vocabulary_version'],
  domain: [],
  concept_class: [],
  concept_relationship: ['invalid_reason'],
  relationship: [],
  concept_synonym: [],
  concept_ancestor: [],
  source_to_concept_map: ['source_code_description', 'invalid_reason'],
  drug_strength: [
    'amount_value', 'amount_unit_concept_id', 'numerator_value', 'numerator_unit_concept_id',
    'denominator_value', 'denominator_unit_concept_id', 'box_size', 'invalid_reason',
  ],
  pack_content: ['amount', 'box_size'],
  concept_metadata: ['concept_id', 'metadata_concept_id', 'value_as_string', 'value_as_concept_id', 'value_as_number'],
  concept_relationship_metadata: ['metadata_concept_id', 'value_as_string', 'value_as_concept_id', 'value_as_number'],
  cohort: [],
  cohort_definition: ['cohort_definition_description', 'definition_type_concept_id', 'cohort_definition_syntax', 'subject_concept_id', 'cohort_initiation_date'],
  cohort_attribute: ['value_as_number', 'value_as_concept_id'],
};

const OMOP_V53_ONLY_EXTRA_COLUMNS = {
  visit_occurrence: ['admitting_source_value', 'discharge_to_source_value'],
  visit_detail: ['admitting_source_value', 'discharge_to_source_value'],
};

const OMOP_V54_PLUS_EXTRA_COLUMNS = {
  visit_occurrence: ['admitted_from_source_value', 'discharged_to_source_value'],
  visit_detail: ['admitted_from_source_value', 'discharged_to_source_value'],
  procedure_occurrence: ['procedure_end_date', 'procedure_end_datetime'],
  device_exposure: ['unit_source_value', 'unit_source_concept_id'],
  measurement: ['meas_event_field_concept_id'],
  observation: ['obs_event_field_concept_id'],
  note: ['note_event_field_concept_id'],
  location: ['country_source_value'],
  metadata: ['metadata_id'],
};

function getValidOmopColumnsForVersion(targetCdmVersion) {
  const ver = String(targetCdmVersion ?? '5.5').replace(/^v/i, '');
  const is53 = ver === '5.3';
  const is55 = ver === '5.5';
  const map = {};
  for (const [tbl, spec] of Object.entries(OMOP_TABLES)) {
    if (spec.v53Only && !is53) continue;
    if (spec.v54Only && is53) continue;
    if (spec.v55Only && !is55) continue;
    const v53Extras = new Set(OMOP_V53_ONLY_EXTRA_COLUMNS[tbl] ?? []);
    const v54PlusExtras = new Set(OMOP_V54_PLUS_EXTRA_COLUMNS[tbl] ?? []);
    const cols = new Set([
      ...(spec.primaryKey ? [spec.primaryKey] : []),
      ...(spec.required ?? []),
      ...(spec.conceptCols ?? []),
      ...(spec.startDate ? [spec.startDate] : []),
      ...(spec.endDate ? [spec.endDate] : []),
      ...(spec.domainConceptCol ? [spec.domainConceptCol] : []),
      ...(OMOP_EXTRA_COLUMNS[tbl] ?? []),
    ]);
    if (is53) {
      for (const c of spec.v53Cols ?? []) cols.add(c);
      for (const c of spec.v54Cols ?? []) cols.delete(c);
      for (const c of spec.v55Cols ?? []) cols.delete(c);
      for (const c of v54PlusExtras) cols.delete(c);
    } else {
      for (const c of spec.v54Cols ?? []) cols.add(c);
      for (const c of spec.v53Cols ?? []) cols.delete(c);
      for (const c of v53Extras) cols.delete(c);
      if (is55) {
        for (const c of spec.v55Cols ?? []) cols.add(c);
      } else {
        for (const c of spec.v55Cols ?? []) cols.delete(c);
      }
    }
    map[tbl] = cols;
  }
  return map;
}

function parseCustomOverrides(rawJson, targetCdmVersion = '5.5') {
  if (!rawJson || !String(rawJson).trim()) return { overrides: new Map(), warnings: [] };
  try {
    const validTables = getValidOmopColumnsForVersion(targetCdmVersion);
    const parsed = JSON.parse(String(rawJson));
    const overrides = new Map();
    const skippedTables = [];
    const skippedColumns = [];
    const list = Array.isArray(parsed)
      ? parsed
      : (Array.isArray(parsed?.mappings) ? parsed.mappings : []);
    for (const item of list) {
      const srcTbl = String(item.source_table ?? item.sourceTable ?? '').trim().toLowerCase();
      const srcCol = String(item.source_column ?? item.sourceColumn ?? '').trim().toLowerCase();
      const tgtTbl = String(item.omop_target_table ?? item.targetTable ?? '').trim().toLowerCase();
      const rawTgtCol = String(item.omop_target_column ?? item.targetColumn ?? '').trim();
      const tgtCol = rawTgtCol.toUpperCase() === 'DROP_PHI' || rawTgtCol.toUpperCase() === 'UNMAPPED'
        ? rawTgtCol.toUpperCase()
        : safeModelIdent(rawTgtCol);
      if (srcTbl && srcCol && tgtTbl && tgtCol) {
        if (tgtCol !== 'DROP_PHI' && tgtCol !== 'UNMAPPED' && !Object.hasOwn(validTables, tgtTbl)) {
          skippedTables.push(sanitizeJinja(tgtTbl));
          continue;
        }
        const validCols = validTables[tgtTbl];
        if (tgtCol !== 'DROP_PHI' && tgtCol !== 'UNMAPPED' && validCols && !validCols.has(tgtCol)) {
          skippedColumns.push(`${tgtTbl}.${tgtCol}`);
          continue;
        }
        const safeTgtTbl = Object.hasOwn(validTables, tgtTbl)
          ? tgtTbl
          : (tgtCol === 'DROP_PHI' ? '—' : safeModelIdent(tgtTbl));
        overrides.set(`${srcTbl}.${srcCol}`, {
          targetTable: safeTgtTbl,
          targetCol: tgtCol,
          rule: sanitizeJinja(item.transform_rule ?? item.rule ?? 'User JSON override').trim() || 'User JSON override',
        });
      }
    }
    const warnings = [];
    if (skippedTables.length) {
      warnings.push(`Ignored ${skippedTables.length} override(s) targeting unknown or CDM v${targetCdmVersion}-unsupported OMOP table(s): ${[...new Set(skippedTables)].slice(0, 5).join(', ')}`);
    }
    if (skippedColumns.length) {
      warnings.push(`Ignored ${skippedColumns.length} override(s) targeting unknown or CDM v${targetCdmVersion}-unsupported OMOP column(s): ${[...new Set(skippedColumns)].slice(0, 5).join(', ')}`);
    }
    return { overrides, warnings };
  } catch (err) {
    return { overrides: new Map(), warnings: [`Custom mapping JSON ignored (invalid JSON: ${err.message})`] };
  }
}

const NON_PATIENT_LOOKUP_RE = /^(?:payers?|organizations?|hospitals?|clinics?|care_sites?|care_site|providers?|clinicians?|physicians?|practitioners?|provider|locations?|addresses?|location|cdm_source|metadata|vocabulary|domain|concept|concept_class|concept_relationship|relationship|concept_synonym|concept_ancestor|source_to_concept_map|drug_strength|pack_content|concept_metadata|concept_relationship_metadata|d_items|d_labitems|d_icd_diagnoses|d_icd_procedures|d_hcpcs)$/i;

const PATIENT_KEY_COL_NORM_RE = /^(?:patient|mrn|ssn|nationalid|(?:patient|pat|person|subject|member|beneficiary|enrollee|visit|visitoccurrence|visitdetail|encounter|admission|hadm|stay|case|medicalrecord|mrn|chart|account|record)(?:id|identifier|num|number|no|key|code|sourcevalue))$/;

function isPatientLevelTable(src) {
  const name = String(src.sourceTable ?? '').trim().toLowerCase();
  const hasPatientKey = (src.cols ?? []).some(c => PATIENT_KEY_COL_NORM_RE.test(String(c.name ?? '').replace(/[^a-z0-9]/gi, '').toLowerCase()));
  if (hasPatientKey) return true;
  if (/^(?:patients?|person|demographics?|subjects?)$/i.test(name)) return true;
  if (NON_PATIENT_LOOKUP_RE.test(name)) return false;
  return true;
}

function isSourceScanProfile(tables) {
  const names = Object.keys(tables);
  if (names.length !== 1) return null;
  const tbl = tables[names[0]];
  const cols = new Set((tbl.columns ?? []).map(c => c.toLowerCase()));
  if (cols.has('table_name') && cols.has('column_name') && cols.has('inferred_type')) {
    return tbl;
  }
  return null;
}

/**
 * OMOP ETL Schema Designer & dbt Exporter.
 * Browser equivalent of Rabbit-in-a-Hat + Carrot-Mapper/CDM + dbt-synthea / dqdbt.
 * Profiles raw source EHR tables (or an imported omop-source-scan report), maps columns
 * to OMOP CDM v5.4 or v5.5, and emits reproducible dbt SQL models and Carrot/dqdbt specs.
 */
export function runEtlDesigner(bundle, params = {}) {
  const { tables } = bundle;
  const targetCdmVersion = String(params.targetCdmVersion ?? '5.5') === '5.4' ? '5.4' : '5.5';
  const includeDqdbtTests = params.includeDqdbtTests !== false;
  const minCellCount = Math.max(0, Number(params.minCellCount ?? 5));
  const { overrides, warnings: parseOverrideWarnings } = parseCustomOverrides(params.customMappingJson, targetCdmVersion);
  const overrideWarnings = [...parseOverrideWarnings];
  const matchedOverrideKeys = new Set();

  const tableNames = Object.keys(tables).sort((a, b) => a.localeCompare(b));
  if (!tableNames.length) {
    throw new Error('Load source EHR CSV/ZIP files or an omop-source-scan CSV to design an OMOP ETL specification.');
  }

  const scanProfile = isSourceScanProfile(tables);
  const mode = scanProfile ? 'source-scan-profile' : 'raw-source-tables';

  // Extract normalized schema entries: { sourceTable, rowCount, rowCountSuppressed, cols: [{ name, type, nonNullCount, nonNullPct }] }
  const sourceTables = [];
  if (scanProfile) {
    const hdr = scanProfile.columns.map(c => c.toLowerCase());
    const idxTbl = hdr.indexOf('table_name');
    const idxCol = hdr.indexOf('column_name');
    const idxType = hdr.indexOf('inferred_type');
    const idxNonNullPct = hdr.indexOf('non_null_pct');
    const idxMissingPct = hdr.indexOf('missing_pct');
    const idxRows = hdr.indexOf('rows') >= 0 ? hdr.indexOf('rows') : hdr.indexOf('rows_total');
    const idxRowsScanned = hdr.indexOf('rows_scanned');
    const idxNonNullScanned = hdr.indexOf('non_null_scanned');
    const grouped = new Map();
    for (const row of scanProfile.rows ?? []) {
      const tName = String(row[idxTbl] ?? '').trim().toLowerCase();
      const cName = String(row[idxCol] ?? '').trim().toLowerCase();
      if (!tName || !cName) continue;
      if (!grouped.has(tName)) grouped.set(tName, { sourceTable: tName, rowCount: null, rowCountSuppressed: false, cols: [] });
      const entry = grouped.get(tName);
      if (idxRows >= 0) {
        const rawRows = row[idxRows] === null || row[idxRows] === undefined ? '' : String(row[idxRows]).trim().replace(/^'/, '');
        if (rawRows !== '' && rawRows !== '—') {
          if (rawRows.startsWith('<') || rawRows === '[suppressed]') {
            entry.rowCountSuppressed = true;
          } else {
            const parsedRows = Number(rawRows);
            if (Number.isFinite(parsedRows)) entry.rowCount = parsedRows;
          }
        }
      }
      let rowsScanned = null;
      let rowsScannedSuppressed = false;
      if (idxRowsScanned >= 0) {
        const rawSc = row[idxRowsScanned] === null || row[idxRowsScanned] === undefined ? '' : String(row[idxRowsScanned]).trim().replace(/^'/, '');
        if (rawSc !== '' && rawSc !== '—') {
          if (rawSc.startsWith('<') || rawSc === '[suppressed]') rowsScannedSuppressed = true;
          else if (Number.isFinite(Number(rawSc))) rowsScanned = Number(rawSc);
        }
      }
      let nonNullCount = null;
      let nonNullSuppressed = false;
      if (idxNonNullScanned >= 0) {
        const rawNn = row[idxNonNullScanned] === null || row[idxNonNullScanned] === undefined ? '' : String(row[idxNonNullScanned]).trim().replace(/^'/, '');
        if (rawNn !== '' && rawNn !== '—') {
          if (rawNn.startsWith('<') || rawNn === '[suppressed]') nonNullSuppressed = true;
          else if (Number.isFinite(Number(rawNn))) nonNullCount = Number(rawNn);
        }
      }
      let nonNullPct = null;
      if (idxNonNullPct >= 0) {
        const raw = row[idxNonNullPct] === null || row[idxNonNullPct] === undefined
          ? ''
          : String(row[idxNonNullPct]).trim().replace(/^'/, '').replace('%', '');
        if (raw !== '' && raw !== '—' && raw !== '[suppressed]') {
          const val = Number(raw);
          if (Number.isFinite(val)) nonNullPct = Math.max(0, Math.min(100, val));
        }
      }
      if (nonNullPct === null && idxMissingPct >= 0) {
        const raw = row[idxMissingPct] === null || row[idxMissingPct] === undefined
          ? ''
          : String(row[idxMissingPct]).trim().replace(/^'/, '').replace('%', '');
        if (raw !== '' && raw !== '—' && raw !== '[suppressed]') {
          const val = Number(raw);
          if (Number.isFinite(val)) nonNullPct = Math.max(0, Math.min(100, 100 - val));
        }
      }
      entry.cols.push({
        name: cName,
        type: String(row[idxType] ?? 'varchar'),
        nonNullPct,
        nonNullCount,
        rowsScanned,
        countSuppressed: rowsScannedSuppressed || nonNullSuppressed,
      });
    }
    for (const entry of grouped.values()) sourceTables.push(entry);
  } else {
    for (const tName of tableNames) {
      const tbl = tables[tName];
      const headers = tbl.columns ?? [];
      const rows = tbl.rows ?? [];
      const sampleLimit = Math.min(rows.length, 5000);
      const cols = headers.map((colName, cIdx) => {
        const sampleVals = [];
        let nonNullCount = 0;
        for (let r = 0; r < rows.length; r += 1) {
          const val = rows[r][cIdx];
          if (val !== null && val !== undefined && val !== '') {
            nonNullCount += 1;
            if (sampleVals.length < sampleLimit) sampleVals.push(val);
          }
        }
        return {
          name: String(colName).toLowerCase(),
          type: inferColumnType(sampleVals),
          nonNullCount,
          nonNullPct: rows.length > 0 ? (nonNullCount / rows.length) * 100 : 0,
        };
      });
      sourceTables.push({ sourceTable: tName, rowCount: rows.length, rowCountSuppressed: false, cols });
    }
  }

  // Complementary suppression check on patient-level table row counts (exempt non-patient reference/lookup tables)
  const rawRowCounts = sourceTables.map(t => t.rowCount).filter(n => n !== null);
  const patientTables = sourceTables.filter(isPatientLevelTable);
  const hasPatientRowCounts = patientTables.some(t => t.rowCount !== null || t.rowCountSuppressed);
  const anyTableRowSuppressed = patientTables.some(
    t => t.rowCountSuppressed || (t.rowCount !== null && isSuppressedCount(t.rowCount, minCellCount)),
  );
  const totalSourceRows = rawRowCounts.reduce((acc, n) => acc + n, 0);

  const mappingRows = [];
  const targetCoverage = new Map(); // omopTable -> { sources: Set, mappedCols: Set, mappings: [] }
  const personKeyBySourceTable = new Map(); // sourceTable -> sourceCol mapped to person.person_id
  let totalColumns = 0;
  let mappedColumns = 0;
  let phiDroppedColumns = 0;
  let v55SpecificCols = 0;

  for (const src of sourceTables) {
    const inferredTbl = inferTargetTable(src.sourceTable);
    const isPatientTbl = isPatientLevelTable(src);
    const rowCountSup = isPatientTbl && (src.rowCountSuppressed || (src.rowCount !== null && isSuppressedCount(src.rowCount, minCellCount)));

    for (const col of src.cols) {
      totalColumns += 1;
      const overrideKey = `${src.sourceTable}.${col.name}`;
      const override = overrides.get(overrideKey);
      if (override) matchedOverrideKeys.add(overrideKey);
      let targetTable = override ? override.targetTable : inferredTbl.target;
      let mapped;
      if (override) {
        mapped = {
          targetCol: override.targetCol,
          confidence: 'OVERRIDE',
          rule: override.rule,
          cdmNote: 'User override',
          dq: 'custom_rule',
        };
      } else {
        mapped = inferColumnMapping(targetTable, col.name, col.type, targetCdmVersion);
        if (mapped.targetCol.includes('.')) {
          const [crossTbl, crossCol] = mapped.targetCol.split('.');
          targetTable = crossTbl;
          mapped = { ...mapped, targetCol: crossCol };
        }
      }

      if (mapped.targetCol === 'DROP_PHI') {
        phiDroppedColumns += 1;
      } else if (mapped.targetCol !== 'UNMAPPED' && !mapped.targetCol.startsWith('UNMAPPED ')) {
        mappedColumns += 1;
        if (targetTable === 'person' && mapped.targetCol === 'person_id' && !personKeyBySourceTable.has(src.sourceTable)) {
          personKeyBySourceTable.set(src.sourceTable, col.name);
        }
        if (!targetCoverage.has(targetTable)) {
          targetCoverage.set(targetTable, { sources: new Set(), mappedCols: new Set(), mappings: [] });
        }
        const cov = targetCoverage.get(targetTable);
        cov.sources.add(src.sourceTable);
        cov.mappedCols.add(mapped.targetCol);
        cov.mappings.push({
          sourceTable: src.sourceTable,
          sourceCol: col.name,
          targetCol: mapped.targetCol,
          inferredType: col.type,
          rule: mapped.rule,
          dq: mapped.dq,
        });
      }

      if (mapped.cdmNote && mapped.cdmNote.includes('v5.5')) v55SpecificCols += 1;

      // Privacy-safe completeness %: suppress if patient-table row count, nonNullCount, or nullCount is small
      // (including imported k=0 source-scan profiles re-evaluated under a stricter active minCellCount).
      let completenessDisplay = '—';
      const denomRows = col.rowsScanned ?? src.rowCount;
      if (denomRows !== null && col.nonNullCount !== null) {
        const nullCount = Math.max(0, denomRows - col.nonNullCount);
        if (
          isPatientTbl
          && (
            rowCountSup
            || col.countSuppressed
            || isSuppressedCount(denomRows, minCellCount)
            || isSuppressedCount(col.nonNullCount, minCellCount)
            || isSuppressedCount(nullCount, minCellCount)
          )
        ) {
          completenessDisplay = '[suppressed]';
        } else if (denomRows > 0) {
          completenessDisplay = `${((col.nonNullCount / denomRows) * 100).toFixed(1)}%`;
        } else {
          completenessDisplay = '0.0%';
        }
      } else if (col.nonNullPct !== null) {
        let pctUnsafe = rowCountSup || Boolean(col.countSuppressed);
        if (!pctUnsafe && isPatientTbl && col.nonNullCount !== null && isSuppressedCount(col.nonNullCount, minCellCount)) {
          pctUnsafe = true;
        }
        if (!pctUnsafe && isPatientTbl && denomRows !== null && denomRows > 0 && minCellCount > 0) {
          const estNonNull = Math.round((col.nonNullPct / 100) * denomRows);
          const estNull = Math.max(0, denomRows - estNonNull);
          if (isSuppressedCount(denomRows, minCellCount) || isSuppressedCount(estNonNull, minCellCount) || isSuppressedCount(estNull, minCellCount)) {
            pctUnsafe = true;
          }
        }
        completenessDisplay = pctUnsafe ? '[suppressed]' : `${col.nonNullPct.toFixed(1)}%`;
      } else if (isPatientTbl && (rowCountSup || col.countSuppressed)) {
        completenessDisplay = '[suppressed]';
      }

      mappingRows.push([
        src.sourceTable,
        col.name,
        col.type,
        completenessDisplay,
        mapped.targetCol === 'DROP_PHI' ? '— (PHI excluded)' : targetTable,
        mapped.targetCol,
        mapped.confidence,
        mapped.rule,
        mapped.cdmNote ?? `CDM v${targetCdmVersion}`,
        includeDqdbtTests ? (mapped.dq ?? 'optional') : 'disabled',
      ]);
    }
  }

  const unusedOverrides = [...overrides.keys()].filter(k => !matchedOverrideKeys.has(k));
  if (unusedOverrides.length) {
    overrideWarnings.push(
      `Unused override(s) did not match any loaded source table/column: ${unusedOverrides.slice(0, 5).join(', ')}`,
    );
  }

  // Evaluate required OMOP columns per covered target table
  const targetAudit = [];
  const dbtSqlSections = [
    `-- Auto-generated dbt-core OMOP CDM v${targetCdmVersion} ETL Models`,
    '-- Generated locally in browser by SciGet OMOP ETL Designer (Rabbit-in-a-Hat / Carrot-CDM / dbt-synthea pattern)',
    '-- Review concept mapping joins (@vocabSchema.concept_relationship) before running dbt build.',
    '',
  ];
  const carrotRules = {};
  const dqdbtModels = [];

  const sortedTargets = [...targetCoverage.entries()].sort((a, b) => a[0].localeCompare(b[0]));

  // Pre-scan every target table whose primary key will be synthesized via ROW_NUMBER
  // (mixed or missing source PKs) so downstream foreign keys never emit raw source IDs
  // that cannot match the synthesized surrogate keys.
  const synthesizedPkByCol = new Map();
  for (const [omopTable, cov] of sortedTargets) {
    const spec = OMOP_TABLES[omopTable];
    const surrogatePk = spec?.primaryKey && !(omopTable === 'death' && spec.primaryKey === 'person_id')
      ? spec.primaryKey
      : null;
    if (!surrogatePk) continue;
    const bySrc = new Map();
    for (const m of cov.mappings) {
      if (!bySrc.has(m.sourceTable)) bySrc.set(m.sourceTable, []);
      bySrc.get(m.sourceTable).push(m);
    }
    const allHavePk = [...bySrc.values()].every(maps => maps.some(m => m.targetCol === surrogatePk));
    const anyHasPk = [...bySrc.values()].some(maps => maps.some(m => m.targetCol === surrogatePk));
    if (!allHavePk) {
      synthesizedPkByCol.set(surrogatePk, { omopTable, mixed: anyHasPk && bySrc.size > 1 });
    }
  }
  const OMOP_FK_TARGET_PK = {
    preceding_visit_occurrence_id: 'visit_occurrence_id',
    preceding_visit_detail_id: 'visit_detail_id',
    parent_visit_detail_id: 'visit_detail_id',
    visit_detail_parent_id: 'visit_detail_id',
    episode_parent_id: 'episode_id',
  };
  const unresolvedCrosswalkRefs = [];

  for (const [omopTable, cov] of sortedTargets) {
    const spec = OMOP_TABLES[omopTable];
    const requiredCols = spec?.required ?? [];
    const missingRequired = requiredCols.filter(req => !cov.mappedCols.has(req));
    targetAudit.push({
      omopTable,
      sourceTables: [...cov.sources],
      mappedColumns: cov.mappedCols.size,
      requiredTotal: requiredCols.length,
      missingRequired,
      readiness: missingRequired.length === 0 ? 'READY' : 'NEEDS_DEFAULTS',
    });

    // Build dbt SQL model for each source -> OMOP target pair with aligned UNION ALL columns
    const bySource = new Map();
    for (const m of cov.mappings) {
      if (!bySource.has(m.sourceTable)) bySource.set(m.sourceTable, []);
      bySource.get(m.sourceTable).push(m);
    }

    // Unified ordered column list across all source branches + missing required columns
    const unifiedTargetCols = [];
    const unifiedSet = new Set();
    for (const maps of bySource.values()) {
      for (const m of maps) {
        if (!unifiedSet.has(m.targetCol)) {
          unifiedSet.add(m.targetCol);
          unifiedTargetCols.push(m.targetCol);
        }
      }
    }
    for (const req of missingRequired) {
      if (!unifiedSet.has(req)) {
        unifiedSet.add(req);
        unifiedTargetCols.push(req);
      }
    }

    const surrogatePk = spec?.primaryKey && !(omopTable === 'death' && spec.primaryKey === 'person_id')
      ? spec.primaryKey
      : null;
    const allBranchesHavePk = Boolean(surrogatePk) && [...bySource.values()].every(
      maps => maps.some(m => m.targetCol === surrogatePk),
    );
    const anyBranchHasPk = Boolean(surrogatePk) && [...bySource.values()].some(
      maps => maps.some(m => m.targetCol === surrogatePk),
    );
    const needsSurrogatePk = Boolean(surrogatePk && !allBranchesHavePk);
    const useOuterPk = needsSurrogatePk && bySource.size > 1;
    const keepSourcePkCrosswalk = useOuterPk && anyBranchHasPk;
    const sourcePkCrosswalkCol = keepSourcePkCrosswalk ? `_source_${surrogatePk}` : null;
    const branchTargetCols = useOuterPk
      ? unifiedTargetCols.filter(c => c !== surrogatePk)
      : unifiedTargetCols;

    const selectBlocks = [];
    for (const [srcTbl, maps] of bySource.entries()) {
      const mapByTarget = new Map();
      for (const m of maps) {
        if (!mapByTarget.has(m.targetCol)) mapByTarget.set(m.targetCol, m);
      }
      const items = branchTargetCols.map(targetCol => {
        const m = mapByTarget.get(targetCol);
        if (m) {
          const referencedPk = OMOP_FK_TARGET_PK[targetCol] ?? targetCol;
          const isSelfRefFk = Object.hasOwn(OMOP_FK_TARGET_PK, targetCol);
          const synthParent = synthesizedPkByCol.get(referencedPk);
          if (synthParent && (synthParent.omopTable !== omopTable || isSelfRefFk)) {
            unresolvedCrosswalkRefs.push({ ref: `${omopTable}.${targetCol}`, pk: referencedPk });
            return {
              expr: `    NULL AS ${sqlIdent(targetCol)}`,
              comment: `TODO: resolve via ${synthParent.omopTable} surrogate-key crosswalk on ${sqlCommentSafe(srcTbl)}.${sqlCommentSafe(m.sourceCol)}`,
            };
          }
          const srcExpr = sqlIdent(m.sourceCol);
          if (targetCol === 'year_of_birth' && /^(?:birthdate|birth_date|dob|date_of_birth|birth_datetime)$/i.test(m.sourceCol)) {
            return {
              expr: `    EXTRACT(YEAR FROM CAST(${srcExpr} AS DATE)) AS ${sqlIdent(targetCol)}`,
              comment: `derived from ${sqlCommentSafe(srcTbl)}.${sqlCommentSafe(m.sourceCol)}`,
            };
          }
          if (targetCol.endsWith('_concept_id')) {
            return {
              expr: `    COALESCE(0, 0) AS ${sqlIdent(targetCol)}`,
              comment: `map from ${sqlCommentSafe(srcTbl)}.${sqlCommentSafe(m.sourceCol)}`,
            };
          }
          if (targetCol.endsWith('_date')) {
            return { expr: `    CAST(${srcExpr} AS DATE) AS ${sqlIdent(targetCol)}`, comment: null };
          }
          return { expr: `    ${srcExpr} AS ${sqlIdent(targetCol)}`, comment: null };
        }
        if (targetCol === surrogatePk && needsSurrogatePk && !useOuterPk) {
          return {
            expr: `    ROW_NUMBER() OVER () AS ${sqlIdent(targetCol)}`,
            comment: `surrogate primary key for CDM v${targetCdmVersion}`,
          };
        }
        if (targetCol === 'person_id' && personKeyBySourceTable.has(srcTbl)) {
          const synthPerson = synthesizedPkByCol.get('person_id');
          if (synthPerson && synthPerson.omopTable !== omopTable) {
            unresolvedCrosswalkRefs.push({ ref: `${omopTable}.person_id`, pk: 'person_id' });
            return {
              expr: `    NULL AS ${sqlIdent(targetCol)}`,
              comment: `TODO: resolve via person surrogate-key crosswalk on ${sqlCommentSafe(srcTbl)}.${sqlCommentSafe(personKeyBySourceTable.get(srcTbl))}`,
            };
          }
          return {
            expr: `    ${sqlIdent(personKeyBySourceTable.get(srcTbl))} AS ${sqlIdent(targetCol)}`,
            comment: 'TODO: join to person model on source patient key',
          };
        }
        if (targetCol.endsWith('_concept_id')) {
          return {
            expr: `    0 AS ${sqlIdent(targetCol)}`,
            comment: missingRequired.includes(targetCol)
              ? `required CDM v${targetCdmVersion} column (derive in ETL)`
              : 'not present in this source branch',
          };
        }
        return {
          expr: `    NULL AS ${sqlIdent(targetCol)}`,
          comment: missingRequired.includes(targetCol)
            ? (targetCol.endsWith('_id')
              ? `TODO: required CDM v${targetCdmVersion} foreign key (derive in ETL)`
              : `required CDM v${targetCdmVersion} column (derive in ETL)`)
            : 'not present in this source branch',
        };
      });
      if (keepSourcePkCrosswalk) {
        const srcPkMap = mapByTarget.get(surrogatePk);
        items.unshift(srcPkMap
          ? {
              expr: `    CAST(${sqlIdent(srcPkMap.sourceCol)} AS VARCHAR) AS ${sqlIdent(sourcePkCrosswalkCol)}`,
              comment: `preserve source key from ${sqlCommentSafe(srcTbl)}.${sqlCommentSafe(srcPkMap.sourceCol)} for downstream FK crosswalk`,
            }
          : {
              expr: `    NULL AS ${sqlIdent(sourcePkCrosswalkCol)}`,
              comment: 'no source primary key in this branch',
            });
      }

      const formattedLines = items.map((item, idx) => {
        const comma = idx < items.length - 1 ? ',' : '';
        const note = item.comment ? ` -- ${item.comment}` : '';
        return `${item.expr}${comma}${note}`;
      });
      const deathDateMap = omopTable === 'death' ? mapByTarget.get('death_date') : null;
      const whereClause = deathDateMap
        ? `\nWHERE ${sqlIdent(deathDateMap.sourceCol)} IS NOT NULL`
        : '';
      selectBlocks.push(
        `SELECT\n${formattedLines.join('\n')}\nFROM {{ source('raw', '${safeModelIdent(srcTbl)}') }}${whereClause}`
      );
    }

    dbtSqlSections.push(`-- model: models/omop/${safeModelIdent(omopTable)}.sql`);
    dbtSqlSections.push(`{{ config(materialized='table', tags=['omop_cdm_v${targetCdmVersion.replace('.', '')}']) }}`);
    if (useOuterPk) {
      const pkComment = anyBranchHasPk
        ? 'surrogate primary key across unioned branches (partial source PK coverage)'
        : 'surrogate primary key across unioned branches';
      const outerCols = [
        { expr: `    ROW_NUMBER() OVER () AS ${sqlIdent(surrogatePk)}`, comment: pkComment },
        ...branchTargetCols.map(c => ({ expr: `    ${sqlIdent(c)}`, comment: null })),
      ];
      const outerLines = outerCols.map((item, idx) => {
        const comma = idx < outerCols.length - 1 ? ',' : '';
        const note = item.comment ? ` -- ${item.comment}` : '';
        return `${item.expr}${comma}${note}`;
      });
      dbtSqlSections.push(
        `WITH combined AS (\n${selectBlocks.join('\nUNION ALL\n')}\n)\nSELECT\n${outerLines.join('\n')}\nFROM combined\n`
      );
    } else {
      dbtSqlSections.push(`${selectBlocks.join('\nUNION ALL\n')}\n`);
    }

    // Carrot-CDM mapping JSON block
    carrotRules[omopTable] = {};
    for (const m of cov.mappings) {
      const ruleKey = `${m.sourceTable}__${m.sourceCol}`;
      carrotRules[omopTable][ruleKey] = {
        source_table: m.sourceTable,
        source_field: m.sourceCol,
        target_field: m.targetCol,
        transform_rule: m.rule,
      };
    }

    if (includeDqdbtTests) {
      const safeTable = safeModelIdent(omopTable);
      dqdbtModels.push({
        name: safeTable,
        description: `OMOP CDM v${targetCdmVersion} ${safeTable} table`,
        columns: requiredCols.map(req => ({
          name: req,
          tests: req === spec?.primaryKey ? ['not_null', 'unique'] : ['not_null'],
        })),
      });
    }
  }

  const mixedPkTables = [...synthesizedPkByCol.values()].filter(v => v.mixed).map(v => v.omopTable);
  const affectedSynthTables = [...new Set([
    ...mixedPkTables,
    ...unresolvedCrosswalkRefs
      .map(entry => synthesizedPkByCol.get(entry.pk)?.omopTable)
      .filter(Boolean),
  ])];
  if (affectedSynthTables.length > 0) {
    const fkDetail = unresolvedCrosswalkRefs.length
      ? `; downstream foreign key(s) (${[...new Set(unresolvedCrosswalkRefs.map(e => e.ref))].join(', ')}) emitted as NULL with crosswalk TODO`
      : '';
    overrideWarnings.push(
      `Synthesized ROW_NUMBER() primary keys for ${affectedSynthTables.join(', ')}${fkDetail}`,
    );
  }
  const overrideWarning = overrideWarnings.length ? overrideWarnings.join('; ') : null;

  const carrotSpec = {
    metadata: {
      generator: 'SciGet OMOP ETL Designer',
      target_cdm_version: `v${targetCdmVersion}`,
      mode,
      source_table_count: sourceTables.length,
      mapped_omop_table_count: targetCoverage.size,
      mapped_column_count: mappedColumns,
      phi_columns_excluded: phiDroppedColumns,
    },
    cdm_rules: carrotRules,
    required_column_audit: targetAudit,
    dqdbt_schema: includeDqdbtTests ? { version: 2, models: dqdbtModels } : null,
  };

  const chartItems = [...targetCoverage.entries()]
    .map(([omopTable, cov]) => ({ label: omopTable, value: cov.mappedCols.size }))
    .sort((a, b) => b.value - a.value)
    .slice(0, 12);

  const headers = [
    'source_table', 'source_column', 'inferred_type', 'completeness_pct',
    'omop_target_table', 'omop_target_column', 'mapping_confidence',
    'transform_rule', 'cdm_version_note', 'dq_test',
  ];

  const mappedPct = totalColumns > 0 ? `${((mappedColumns / totalColumns) * 100).toFixed(1)}%` : '0.0%';

  const displayTotalSourceRows = anyTableRowSuppressed
    ? '[suppressed]'
    : (rawRowCounts.length
      ? (hasPatientRowCounts ? suppressSmallCell(totalSourceRows, minCellCount) : String(totalSourceRows))
      : 'Profile-only');

  return {
    headers,
    rows: mappingRows.slice(0, 500),
    count: mappingRows.length,
    csv: toCsv(headers, mappingRows, { spreadsheetSafe: true }),
    transferCsv: toCsv(headers, mappingRows, { spreadsheetSafe: false }),
    dbtSql: `${dbtSqlSections.join('\n')}\n`,
    carrotSpecJson: `${JSON.stringify(carrotSpec, null, 2)}\n`,
    stats: {
      'Target CDM Version': `v${targetCdmVersion}`,
      'Source Tables': sourceTables.length,
      'OMOP Target Tables': targetCoverage.size,
      'Mapped Columns': `${mappedColumns} / ${totalColumns} (${mappedPct})`,
      'PHI Columns Excluded': phiDroppedColumns,
      'Total Source Rows': displayTotalSourceRows,
    },
    details: {
      targetCdmVersion: `v${targetCdmVersion}`,
      mode,
      sourceTableCount: sourceTables.length,
      omopTargetTableCount: targetCoverage.size,
      totalColumns,
      mappedColumns,
      unmappedColumns: totalColumns - mappedColumns - phiDroppedColumns,
      phiDroppedColumns,
      v55SpecificCols,
      totalSourceRows: rawRowCounts.length || anyTableRowSuppressed ? displayTotalSourceRows : null,
      targetAudit,
      minCellCount,
      warning: overrideWarning,
    },
    plot: chartItems.length
      ? {
          kind: 'hbar',
          title: `Mapped source columns per OMOP CDM v${targetCdmVersion} target table`,
          xLabel: 'Mapped columns',
          items: chartItems,
        }
      : null,
    note: `Designed OMOP CDM v${targetCdmVersion} ETL specification across ${sourceTables.length} source table(s) (${mappedColumns}/${totalColumns} columns mapped to ${targetCoverage.size} OMOP target tables; ${phiDroppedColumns} direct PHI column(s) marked for exclusion). Exported dbt-core SQL models and Carrot-CDM/dqdbt JSON specification with zero patient-level values.${overrideWarning ? ` Warning: ${overrideWarning}.` : ''}`,
  };
}
