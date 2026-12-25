---
"@neurodesk/omop-core": patch
"omop-sql-studio": patch
"omop-fhir-bridge": patch
"omop-meta-calibration": patch
"omop-network-aggregator": patch
---

Fix SQL query execution, FHIR R4 conversion and multi-site evidence pooling in OMOP webapps:

- **OMOP SQL Workbench**: evaluate `UNION`, `UNION ALL`, `INTERSECT` and `EXCEPT` queries (failing cleanly if a branch hits the browser row cap) and reject duplicate clauses; apply SQL three-valued logic to `NOT`, `AND`, `OR`, `BETWEEN` and `IN` over `NULL` values and handle `col = ''` / `col <> ''` against empty cells; raise an error on `LEFT JOIN` to missing non-vocabulary tables while noting optional vocabulary fallbacks; compare `*_source_value` / `*_code` text columns without merging leading-zero codes while keeping numeric/scientific-notation comparisons accurate; preserve exact 64-bit integer IDs in `MIN`, `MAX` and `ORDER BY`.
- **FHIR R4 to OMOP CDM**: skip `entered-in-error`, `not-done`, `not-taken`, `cancelled`, `draft`, `refuted`, `doNotPerform`, `intended`, `preparation` and `planned` resources and report skipped status counts; convert Observation panels that carry parent values or coded/string components; resolve contained `#Medication` references; map `valueQuantity.comparator` signs to OMOP `operator_concept_id` and keep signed text in `value_source_value`.
- **Network Meta & Calibration**: group multi-outcome, multi-analysis and multi-comparison CSVs before pooling instead of combining distinct outcomes into one risk ratio.
- **Network Results Aggregator**: separate cohorts, outcomes, age groups and calendar years in incidence-rate tables, separate `analysis_id` and target/comparator pairs (by ID or name) in effect-estimate tables, count distinct sites and warn when one site appears more than once in a group.
