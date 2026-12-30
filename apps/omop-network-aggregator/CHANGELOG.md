# omop-network-aggregator

## 0.2.20261230

### Minor Changes

- 3392278: Add Wave 6 OMOP webapps (`omop-vocab-audit`, `omop-cohort-overlap`, `omop-network-aggregator`, `omop-dose-profiler`) bringing `omopapps.sciget.org` to 30 OMOP-native apps, plus OMOP polish fixes:

  - **`omop-vocab-audit`**: Audits OMOP CDM clinical tables and ATLAS Concept Set / Circe JSON against loaded Athena vocabulary tables for deprecated (`D`/`U`), non-standard, domain-mismatched and unmapped concepts, resolves `Maps to` / `Concept replaced by` chains, and emits replacement mapping CSVs and upgraded Concept Set JSON.
  - **`omop-cohort-overlap`**: Compares 2–6 cohorts simultaneously with exclusive UpSet intersections, pairwise Jaccard and Szymkiewicz-Simpson overlap matrices, baseline demographics and observation-period attrition with exact RREF linear-constraint anti-leak suppression.
  - **`omop-network-aggregator`**: Combines privacy-safe multi-site OHDSI study results across effect estimates (FE IVW, DL random effects, Cochran Q, I^2, 95% prediction intervals, LOSO sensitivity), negative-count censored incidence rates (exact censoring bounds + Byar CIs), Table 1 summaries (Chan-Golub-LeVeque pooled SD/SMD), and federated CDM splits.
  - **`omop-dose-profiler`**: Profiles daily doses, cumulative exposure, constant-dose eras and dose-tier distributions from OMOP `drug_strength`, clinical EHR `prescriptions`, or single-ingredient RxNorm Clinical Drug names with transparent dose provenance and coupled small-cell suppression.
  - **Polish across existing OMOP apps**: Hide `"Find apps that open CSV files"` in privacy-isolated apps (`omop-disclosure-audit`, `omop-note-deid`), add MCHC `%` conversion + dimensionless analyte handling + explicit 50k CSV cap note in `omop-lab-harmonizer`, add dual-panel ROC + Calibration plot in `omop-plp`, label Achilles analyses 103/104/106/113/203 with gender strata in `achilles-explorer`, close per-line companion suppression edge case in `omop-oncology`, and normalize `person_years` decimal formatting in `omop-cohort-diagnostics`.

### Patch Changes

- 323974a: Fix SQL query execution, FHIR R4 conversion and multi-site evidence pooling in OMOP webapps:

  - **OMOP SQL Workbench**: evaluate `UNION`, `UNION ALL`, `INTERSECT` and `EXCEPT` queries (failing cleanly if a branch hits the browser row cap) and reject duplicate clauses; apply SQL three-valued logic to `NOT`, `AND`, `OR`, `BETWEEN` and `IN` over `NULL` values and handle `col = ''` / `col <> ''` against empty cells; raise an error on `LEFT JOIN` to missing non-vocabulary tables while noting optional vocabulary fallbacks; unify equivalent numeric values (`5` vs `5.0`) across set operations, `DISTINCT`, `COUNT(DISTINCT)`, `GROUP BY` and `JOIN` while keeping text columns distinct; align text-column `ORDER BY` with `MIN`/`MAX` using locale alphabetical ordering, keep `NULL`s last in both sort directions, compare `*_source_value` / `*_code` text columns without merging leading-zero codes and preserve exact 64-bit integer IDs.
  - **FHIR R4 to OMOP CDM**: skip `entered-in-error`, `not-done`, `not-taken`, `cancelled`, `draft`, `refuted`, `doNotPerform`, `intended`, `preparation` and `planned` resources and report skipped status counts; convert Observation panels that carry parent values or coded/string components; ignore `null` or blank quantity, range and supply values instead of turning them into `0`; resolve contained `#Medication` references; map `valueQuantity.comparator` signs to OMOP `operator_concept_id` and keep signed text in `value_source_value`.
  - **Network Meta & Calibration**: group multi-outcome, multi-analysis, multi-comparison and stratified CSVs before pooling, fall back from blank name columns to populated IDs (unifying partial blank names via unique ID-to-name mappings), disambiguate names shared by multiple IDs within one site while continuing to pool site-local IDs by name, and isolate empirical-null calibration strictly to matching analyses/comparisons (leaving groups with fewer than three matching negative controls uncalibrated, calibrating each negative-control row against its own analysis null, and noting incompatible ID-vs-name labels).
  - **Network Results Aggregator**: separate cohorts, outcomes, age groups and calendar years in incidence-rate tables, separate `analysis_id`, strata and target/comparator pairs (by ID or name, falling back cleanly from blank names to IDs across files and disambiguating names shared by multiple IDs within one site) in effect-estimate tables, count distinct contributing and censored sites, and warn when one site appears more than once in a group.

- Updated dependencies [4308431]
- Updated dependencies [1edb503]
- Updated dependencies [3b74b63]
- Updated dependencies [79cad65]
- Updated dependencies [813b07e]
- Updated dependencies [4980af0]
- Updated dependencies [2a773a7]
- Updated dependencies [7889509]
- Updated dependencies [7889509]
- Updated dependencies [a72c04c]
- Updated dependencies [a367397]
- Updated dependencies [9da3751]
- Updated dependencies [48e751b]
- Updated dependencies [323974a]
- Updated dependencies [1447798]
- Updated dependencies [0ee8538]
- Updated dependencies [d37c324]
- Updated dependencies [143efd0]
- Updated dependencies [3771a99]
- Updated dependencies [7889509]
- Updated dependencies [e5bb8a1]
- Updated dependencies [57d7cd4]
- Updated dependencies [20602fb]
- Updated dependencies [6aa9c25]
- Updated dependencies [79a366d]
- Updated dependencies [c35b57d]
- Updated dependencies [7bb26bb]
- Updated dependencies [85025fb]
- Updated dependencies [b1a3f1f]
- Updated dependencies [781ac80]
- Updated dependencies [1ba1091]
- Updated dependencies [38da56a]
- Updated dependencies [31e2913]
- Updated dependencies [3015640]
- Updated dependencies [12cf4af]
- Updated dependencies [f84e472]
- Updated dependencies [3ea3fe6]
- Updated dependencies [3392278]
- Updated dependencies [da7c159]
- Updated dependencies [d22628d]
- Updated dependencies [0f1fb3e]
- Updated dependencies [781ac80]
- Updated dependencies [db5a0bc]
- Updated dependencies [7ab0d1f]
- Updated dependencies [866b000]
- Updated dependencies [462553f]
- Updated dependencies [c1ece03]
- Updated dependencies [711a8f8]
- Updated dependencies [360d6a6]
- Updated dependencies [915a7cf]
- Updated dependencies [3f35cec]
- Updated dependencies [cf29a26]
- Updated dependencies [ec1f1fb]
- Updated dependencies [7e6a226]
- Updated dependencies [2561cf8]
- Updated dependencies [12a05b1]
- Updated dependencies [26af0f2]
- Updated dependencies [3f5657b]
- Updated dependencies [6c35f9c]
- Updated dependencies [4b8670f]
- Updated dependencies [83597e6]
- Updated dependencies [0252eb4]
- Updated dependencies [f65d3fe]
- Updated dependencies [2911aaa]
- Updated dependencies [340dd99]
- Updated dependencies [c3f08e0]
- Updated dependencies [33d2ee0]
  - @neurodesk/webapp-components@0.30.0
  - @neurodesk/omop-core@0.2.0
