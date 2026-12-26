---
"@neurodesk/omop-core": patch
"omop-sql-studio": patch
"omop-fhir-bridge": patch
"omop-meta-calibration": patch
"omop-network-aggregator": patch
---

Fix SQL query execution, FHIR R4 conversion and multi-site evidence pooling in OMOP webapps:

- **OMOP SQL Workbench**: evaluate `UNION`, `UNION ALL`, `INTERSECT` and `EXCEPT` queries (failing cleanly if a branch hits the browser row cap) and reject duplicate clauses; apply SQL three-valued logic to `NOT`, `AND`, `OR`, `BETWEEN` and `IN` over `NULL` values and handle `col = ''` / `col <> ''` against empty cells; raise an error on `LEFT JOIN` to missing non-vocabulary tables while noting optional vocabulary fallbacks; unify equivalent numeric values (`5` vs `5.0`) across set operations, `DISTINCT`, `COUNT(DISTINCT)`, `GROUP BY` and `JOIN` while keeping text columns distinct; align text-column `ORDER BY` with `MIN`/`MAX` using locale alphabetical ordering, keep `NULL`s last in both sort directions, compare `*_source_value` / `*_code` text columns without merging leading-zero codes and preserve exact 64-bit integer IDs.
- **FHIR R4 to OMOP CDM**: skip `entered-in-error`, `not-done`, `not-taken`, `cancelled`, `draft`, `refuted`, `doNotPerform`, `intended`, `preparation` and `planned` resources and report skipped status counts; convert Observation panels that carry parent values or coded/string components; ignore `null` or blank quantity, range and supply values instead of turning them into `0`; resolve contained `#Medication` references; map `valueQuantity.comparator` signs to OMOP `operator_concept_id` and keep signed text in `value_source_value`.
- **Network Meta & Calibration**: group multi-outcome, multi-analysis, multi-comparison and stratified CSVs before pooling, fall back from blank name columns to populated IDs (unifying partial blank names via unique ID-to-name mappings), disambiguate names shared by multiple IDs within one site while continuing to pool site-local IDs by name, and isolate empirical-null calibration strictly to matching analyses/comparisons (leaving groups with fewer than three matching negative controls uncalibrated, calibrating each negative-control row against its own analysis null, and noting incompatible ID-vs-name labels).
- **Network Results Aggregator**: separate cohorts, outcomes, age groups and calendar years in incidence-rate tables, separate `analysis_id`, strata and target/comparator pairs (by ID or name, falling back cleanly from blank names to IDs across files and disambiguating names shared by multiple IDs within one site) in effect-estimate tables, count distinct contributing and censored sites, and warn when one site appears more than once in a group.
