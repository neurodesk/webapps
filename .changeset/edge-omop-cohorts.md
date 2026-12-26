---
"@neurodesk/omop-core": patch
"omop-cohort-builder": patch
"omop-table1": patch
"omop-cohort-diagnostics": patch
"omop-phenotype-eval": patch
"omop-cohort-overlap": patch
---

Fixes OMOP cohort building, Table 1, diagnostics, phenotype evaluation, and cohort overlap edge cases discovered on real OHDSI datasets:

- Cohort Builder now keeps all repeat events for Circe cohorts without `AdditionalCriteria`, applies `PrimaryCriteriaLimit` before age filtering in `AdditionalCriteria`, clips and drops periods per `CensorWindow`, collapses eras in exported SQL (using running max end date and `EraPad`) before `CensorWindow` so SQL matches browser rows, omits skipped missing-table inclusion rules from SQL with a comment, supports ATLAS WebAPI `.expression` exports, criteria without `CodesetId` (any visit/event), and Circe unmapped `CONCEPT_ID: 0`, defaults null event end dates to start + 1 day (or `days_supply` for drugs), and emits CDM v5.3-compatible procedure SQL without `procedure_end_date`.
- Missing or empty `concept_ancestor` tables now trigger a clear warning across Cohort Builder, Table 1, Cohort Diagnostics, Phenotype Evaluation, and Cohort Overlap, and Table 1 reports the Charlson Comorbidity Index as not computable instead of scoring partial matches.
- Table 1 excludes subjects with any prior outcome on or before index (not limited to the covariate lookback) and matches full comma-separated lists of `cohort_definition_id` values in uploaded `cohort.csv` mode.
- Cohort Diagnostics reports incidence rates as not computable (`—`) with a warning when `observation_period` is absent or person-time is zero, instead of `0 (0–0)`.
- Phenotype Evaluation now refuses with a clear error when the candidate or reference table is missing or when a concept set matches zero records.
- Cohort Overlap warns explicitly and names omitted cohorts whenever more than 6 cohorts are provided.
