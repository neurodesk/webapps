/**
 * Canonical OMOP CDM v5.3, v5.4 and v5.5 table metadata used for local schema
 * detection, validation, data quality checks and cohort building.
 */

export const OMOP_TABLES = {
  person: {
    group: 'clinical',
    primaryKey: 'person_id',
    required: ['person_id', 'gender_concept_id', 'year_of_birth', 'race_concept_id', 'ethnicity_concept_id'],
    conceptCols: ['gender_concept_id', 'race_concept_id', 'ethnicity_concept_id'],
    hasPersonId: true,
  },
  observation_period: {
    group: 'clinical',
    primaryKey: 'observation_period_id',
    required: ['observation_period_id', 'person_id', 'observation_period_start_date', 'observation_period_end_date', 'period_type_concept_id'],
    startDate: 'observation_period_start_date',
    endDate: 'observation_period_end_date',
    conceptCols: ['period_type_concept_id'],
    hasPersonId: true,
  },
  visit_occurrence: {
    group: 'clinical',
    domain: 'Visit',
    primaryKey: 'visit_occurrence_id',
    required: ['visit_occurrence_id', 'person_id', 'visit_concept_id', 'visit_start_date', 'visit_end_date', 'visit_type_concept_id'],
    startDate: 'visit_start_date',
    endDate: 'visit_end_date',
    domainConceptCol: 'visit_concept_id',
    conceptCols: ['visit_concept_id', 'visit_type_concept_id'],
    hasPersonId: true,
    v54Cols: ['admitted_from_concept_id', 'discharged_to_concept_id'],
    v53Cols: ['admitting_source_concept_id', 'discharge_to_concept_id'],
  },
  visit_detail: {
    group: 'clinical',
    domain: 'Visit',
    primaryKey: 'visit_detail_id',
    required: ['visit_detail_id', 'person_id', 'visit_detail_concept_id', 'visit_detail_start_date', 'visit_detail_end_date', 'visit_detail_type_concept_id'],
    startDate: 'visit_detail_start_date',
    endDate: 'visit_detail_end_date',
    domainConceptCol: 'visit_detail_concept_id',
    conceptCols: ['visit_detail_concept_id', 'visit_detail_type_concept_id'],
    hasPersonId: true,
    v54Cols: ['admitted_from_concept_id', 'discharged_to_concept_id', 'parent_visit_detail_id'],
    v53Cols: ['admitting_source_concept_id', 'discharge_to_concept_id', 'visit_detail_parent_id'],
  },
  condition_occurrence: {
    group: 'clinical',
    domain: 'Condition',
    primaryKey: 'condition_occurrence_id',
    required: ['condition_occurrence_id', 'person_id', 'condition_concept_id', 'condition_start_date', 'condition_type_concept_id'],
    startDate: 'condition_start_date',
    endDate: 'condition_end_date',
    domainConceptCol: 'condition_concept_id',
    conceptCols: ['condition_concept_id', 'condition_type_concept_id'],
    hasPersonId: true,
  },
  drug_exposure: {
    group: 'clinical',
    domain: 'Drug',
    primaryKey: 'drug_exposure_id',
    required: ['drug_exposure_id', 'person_id', 'drug_concept_id', 'drug_exposure_start_date', 'drug_exposure_end_date', 'drug_type_concept_id'],
    startDate: 'drug_exposure_start_date',
    endDate: 'drug_exposure_end_date',
    domainConceptCol: 'drug_concept_id',
    conceptCols: ['drug_concept_id', 'drug_type_concept_id'],
    hasPersonId: true,
  },
  procedure_occurrence: {
    group: 'clinical',
    domain: 'Procedure',
    primaryKey: 'procedure_occurrence_id',
    required: ['procedure_occurrence_id', 'person_id', 'procedure_concept_id', 'procedure_date', 'procedure_type_concept_id'],
    startDate: 'procedure_date',
    endDate: 'procedure_end_date',
    domainConceptCol: 'procedure_concept_id',
    conceptCols: ['procedure_concept_id', 'procedure_type_concept_id'],
    hasPersonId: true,
    v54Cols: ['procedure_end_date'],
  },
  device_exposure: {
    group: 'clinical',
    domain: 'Device',
    primaryKey: 'device_exposure_id',
    required: ['device_exposure_id', 'person_id', 'device_concept_id', 'device_exposure_start_date', 'device_type_concept_id'],
    startDate: 'device_exposure_start_date',
    endDate: 'device_exposure_end_date',
    domainConceptCol: 'device_concept_id',
    conceptCols: ['device_concept_id', 'device_type_concept_id'],
    hasPersonId: true,
    v54Cols: ['production_id', 'unit_concept_id'],
  },
  measurement: {
    group: 'clinical',
    domain: 'Measurement',
    primaryKey: 'measurement_id',
    required: ['measurement_id', 'person_id', 'measurement_concept_id', 'measurement_date', 'measurement_type_concept_id'],
    startDate: 'measurement_date',
    domainConceptCol: 'measurement_concept_id',
    conceptCols: ['measurement_concept_id', 'measurement_type_concept_id'],
    hasPersonId: true,
    v54Cols: ['unit_source_concept_id', 'measurement_event_id'],
    v55Cols: ['value_as_source_concept_id'],
  },
  observation: {
    group: 'clinical',
    domain: 'Observation',
    primaryKey: 'observation_id',
    required: ['observation_id', 'person_id', 'observation_concept_id', 'observation_date', 'observation_type_concept_id'],
    startDate: 'observation_date',
    domainConceptCol: 'observation_concept_id',
    conceptCols: ['observation_concept_id', 'observation_type_concept_id'],
    hasPersonId: true,
    v54Cols: ['value_source_value', 'observation_event_id'],
    v55Cols: ['value_as_date', 'unit_source_concept_id', 'value_as_source_concept_id'],
  },
  death: {
    group: 'clinical',
    domain: 'Death',
    primaryKey: 'person_id',
    required: ['person_id', 'death_date'],
    startDate: 'death_date',
    conceptCols: ['death_type_concept_id', 'cause_concept_id'],
    hasPersonId: true,
  },
  note: {
    group: 'clinical',
    domain: 'Note',
    primaryKey: 'note_id',
    required: ['note_id', 'person_id', 'note_date', 'note_type_concept_id', 'note_class_concept_id', 'note_text', 'encoding_concept_id', 'language_concept_id'],
    startDate: 'note_date',
    conceptCols: ['note_type_concept_id', 'note_class_concept_id'],
    hasPersonId: true,
    v54Cols: ['note_event_id'],
  },
  note_nlp: {
    group: 'clinical',
    primaryKey: 'note_nlp_id',
    required: ['note_nlp_id', 'note_id', 'lexical_variant', 'nlp_date'],
    startDate: 'nlp_date',
    hasPersonId: false,
  },
  specimen: {
    group: 'clinical',
    domain: 'Specimen',
    primaryKey: 'specimen_id',
    required: ['specimen_id', 'person_id', 'specimen_concept_id', 'specimen_type_concept_id', 'specimen_date'],
    startDate: 'specimen_date',
    domainConceptCol: 'specimen_concept_id',
    conceptCols: ['specimen_concept_id', 'specimen_type_concept_id'],
    hasPersonId: true,
    v55Cols: ['visit_occurrence_id', 'visit_detail_id'],
  },
  fact_relationship: {
    group: 'clinical',
    required: ['domain_concept_id_1', 'fact_id_1', 'domain_concept_id_2', 'fact_id_2', 'relationship_concept_id'],
    hasPersonId: false,
  },
  location: {
    group: 'health_system',
    primaryKey: 'location_id',
    required: ['location_id'],
    hasPersonId: false,
    v54Cols: ['country_concept_id', 'latitude', 'longitude'],
  },
  care_site: {
    group: 'health_system',
    primaryKey: 'care_site_id',
    required: ['care_site_id'],
    hasPersonId: false,
  },
  provider: {
    group: 'health_system',
    primaryKey: 'provider_id',
    required: ['provider_id'],
    hasPersonId: false,
  },
  payer_plan_period: {
    group: 'health_economics',
    primaryKey: 'payer_plan_period_id',
    required: ['payer_plan_period_id', 'person_id', 'payer_plan_period_start_date', 'payer_plan_period_end_date'],
    startDate: 'payer_plan_period_start_date',
    endDate: 'payer_plan_period_end_date',
    hasPersonId: true,
  },
  cost: {
    group: 'health_economics',
    primaryKey: 'cost_id',
    required: ['cost_id', 'cost_event_id', 'cost_domain_id', 'cost_type_concept_id'],
    hasPersonId: false,
  },
  drug_era: {
    group: 'derived',
    domain: 'Drug Era',
    primaryKey: 'drug_era_id',
    required: ['drug_era_id', 'person_id', 'drug_concept_id', 'drug_era_start_date', 'drug_era_end_date'],
    startDate: 'drug_era_start_date',
    endDate: 'drug_era_end_date',
    domainConceptCol: 'drug_concept_id',
    conceptCols: ['drug_concept_id'],
    hasPersonId: true,
  },
  dose_era: {
    group: 'derived',
    domain: 'Dose Era',
    primaryKey: 'dose_era_id',
    required: ['dose_era_id', 'person_id', 'drug_concept_id', 'unit_concept_id', 'dose_value', 'dose_era_start_date', 'dose_era_end_date'],
    startDate: 'dose_era_start_date',
    endDate: 'dose_era_end_date',
    domainConceptCol: 'drug_concept_id',
    conceptCols: ['drug_concept_id', 'unit_concept_id'],
    hasPersonId: true,
  },
  condition_era: {
    group: 'derived',
    domain: 'Condition Era',
    primaryKey: 'condition_era_id',
    required: ['condition_era_id', 'person_id', 'condition_concept_id', 'condition_era_start_date', 'condition_era_end_date'],
    startDate: 'condition_era_start_date',
    endDate: 'condition_era_end_date',
    domainConceptCol: 'condition_concept_id',
    conceptCols: ['condition_concept_id'],
    hasPersonId: true,
  },
  episode: {
    group: 'derived',
    primaryKey: 'episode_id',
    required: ['episode_id', 'person_id', 'episode_concept_id', 'episode_start_date', 'episode_object_concept_id', 'episode_type_concept_id'],
    startDate: 'episode_start_date',
    endDate: 'episode_end_date',
    domainConceptCol: 'episode_concept_id',
    hasPersonId: true,
    v54Only: true,
  },
  episode_event: {
    group: 'derived',
    required: ['episode_id', 'event_id', 'episode_event_field_concept_id'],
    hasPersonId: false,
    v54Only: true,
  },
  cdm_source: {
    group: 'metadata',
    required: ['cdm_source_name', 'cdm_source_abbreviation', 'cdm_holder', 'cdm_release_date', 'cdm_version'],
    v54Cols: ['cdm_version_concept_id'],
    v55Cols: ['cdm_release_identifier'],
    hasPersonId: false,
  },
  metadata: {
    group: 'metadata',
    required: ['metadata_concept_id', 'metadata_type_concept_id', 'name'],
    hasPersonId: false,
  },
  concept: {
    group: 'vocabulary',
    primaryKey: 'concept_id',
    required: ['concept_id', 'concept_name', 'domain_id', 'vocabulary_id', 'concept_class_id', 'concept_code', 'valid_start_date', 'valid_end_date'],
    hasPersonId: false,
  },
  vocabulary: {
    group: 'vocabulary',
    primaryKey: 'vocabulary_id',
    required: ['vocabulary_id', 'vocabulary_name', 'vocabulary_concept_id'],
    hasPersonId: false,
  },
  domain: {
    group: 'vocabulary',
    primaryKey: 'domain_id',
    required: ['domain_id', 'domain_name', 'domain_concept_id'],
    hasPersonId: false,
  },
  concept_class: {
    group: 'vocabulary',
    primaryKey: 'concept_class_id',
    required: ['concept_class_id', 'concept_class_name', 'concept_class_concept_id'],
    hasPersonId: false,
  },
  concept_relationship: {
    group: 'vocabulary',
    required: ['concept_id_1', 'concept_id_2', 'relationship_id', 'valid_start_date', 'valid_end_date'],
    hasPersonId: false,
  },
  relationship: {
    group: 'vocabulary',
    primaryKey: 'relationship_id',
    required: ['relationship_id', 'relationship_name', 'is_hierarchical', 'defines_ancestry', 'reverse_relationship_id', 'relationship_concept_id'],
    hasPersonId: false,
  },
  concept_synonym: {
    group: 'vocabulary',
    required: ['concept_id', 'concept_synonym_name', 'language_concept_id'],
    hasPersonId: false,
  },
  concept_ancestor: {
    group: 'vocabulary',
    required: ['ancestor_concept_id', 'descendant_concept_id', 'min_levels_of_separation', 'max_levels_of_separation'],
    hasPersonId: false,
  },
  source_to_concept_map: {
    group: 'vocabulary',
    required: ['source_code', 'source_concept_id', 'source_vocabulary_id', 'target_concept_id', 'target_vocabulary_id', 'valid_start_date', 'valid_end_date'],
    hasPersonId: false,
  },
  drug_strength: {
    group: 'vocabulary',
    required: ['drug_concept_id', 'ingredient_concept_id', 'valid_start_date', 'valid_end_date'],
    hasPersonId: false,
  },
  pack_content: {
    group: 'vocabulary',
    required: ['pack_concept_id', 'drug_concept_id'],
    hasPersonId: false,
    v55Only: true,
  },
  concept_metadata: {
    group: 'vocabulary',
    required: [],
    hasPersonId: false,
    v55Only: true,
  },
  concept_relationship_metadata: {
    group: 'vocabulary',
    required: ['concept_id_1', 'concept_id_2', 'relationship_id'],
    hasPersonId: false,
    v55Only: true,
  },
  cohort: {
    group: 'results',
    required: ['cohort_definition_id', 'subject_id', 'cohort_start_date', 'cohort_end_date'],
    startDate: 'cohort_start_date',
    endDate: 'cohort_end_date',
    hasPersonId: false,
  },
  cohort_definition: {
    group: 'results',
    primaryKey: 'cohort_definition_id',
    required: ['cohort_definition_id', 'cohort_definition_name'],
    hasPersonId: false,
  },
  cohort_attribute: {
    group: 'results',
    required: ['cohort_definition_id', 'subject_id', 'cohort_start_date', 'cohort_end_date', 'attribute_definition_id'],
    startDate: 'cohort_start_date',
    endDate: 'cohort_end_date',
    hasPersonId: false,
    v53Only: true,
  },
};

export const CLINICAL_DOMAIN_TABLES = [
  'condition_occurrence',
  'drug_exposure',
  'drug_era',
  'condition_era',
  'procedure_occurrence',
  'measurement',
  'observation',
  'visit_occurrence',
  'device_exposure',
  'specimen',
];

export const GENDER_LABELS = {
  8507: 'Male',
  8532: 'Female',
  8551: 'Unknown',
  8570: 'Ambiguous',
  0: 'Unmapped (0)',
};

export function normalizeTableName(filename) {
  const base = String(filename ?? '')
    .split(/[\\/]/)
    .pop()
    .replace(/\.(parquet|csv|tsv|txt|gz)$/i, '')
    .replace(/\.(csv|tsv)$/i, '')
    .trim()
    .toLowerCase();
  return base;
}

export function isKnownOmopTable(name) {
  return Object.hasOwn(OMOP_TABLES, name);
}

/**
 * Detect OMOP CDM version (v5.3 vs v5.4) from cdm_source first,
 * then structural table/column indicators.
 */
export function detectCdmVersion(tables) {
  const cdmSource = tables.cdm_source;
  if (cdmSource?.rows?.length) {
    const versionIdx = cdmSource.columns.indexOf('cdm_version');
    if (versionIdx >= 0) {
      const raw = Array.from(String(cdmSource.rows[0][versionIdx] ?? ''), ch => {
        const code = ch.charCodeAt(0);
        return (code <= 31 || code === 127 || code === 0x2028 || code === 0x2029) ? ' ' : ch;
      }).join('').replace(/\s+/g, ' ').trim().slice(0, 64);
      if (raw) {
        const match = raw.match(/v?(\d+\.\d+(?:\.\d+)?)/i);
        return { version: match ? `v${match[1]}` : raw, source: 'cdm_source' };
      }
    }
  }
  let v55Signals = 0;
  let v54Signals = 0;
  let v53Signals = 0;
  for (const [name, spec] of Object.entries(OMOP_TABLES)) {
    const table = tables[name];
    if (!table) continue;
    const cols = new Set(table.columns);
    if (spec.v55Only) v55Signals += 2;
    if (spec.v54Only) v54Signals += 2;
    if (spec.v53Only) v53Signals += 2;
    for (const col of spec.v55Cols ?? []) {
      if (cols.has(col)) v55Signals += 1;
    }
    for (const col of spec.v54Cols ?? []) {
      if (cols.has(col)) v54Signals += 1;
    }
    for (const col of spec.v53Cols ?? []) {
      if (cols.has(col)) v53Signals += 1;
    }
  }
  if (v55Signals > 0 && v55Signals + v54Signals >= v53Signals) return { version: 'v5.5 (inferred)', source: 'schema' };
  if (v54Signals > v53Signals) return { version: 'v5.4 (inferred)', source: 'schema' };
  if (v53Signals > v54Signals) return { version: 'v5.3 (inferred)', source: 'schema' };
  return { version: 'v5.x (unverified)', source: 'unknown' };
}
