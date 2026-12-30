# omop-meta-calibration

## 0.2.20261230

### Minor Changes

- 31e2913: Add the SciGet OMOP Webapps catalogue (`omopapps.sciget.org`), shared `@neurodesk/omop-core` package, and 18 OMOP CDM v5.3/v5.4 applications covering Phase 1 (OMOP CDM Inspector, OMOP Data Quality, Concept Set Explorer, OMOP Cohort Builder, Patient Timeline Viewer, Cohort Table 1 & Features), Phase 2 (Source Schema Scanner, Code Mapping Reviewer, Achilles Explorer, Cohort Diagnostics, Drug & Condition Eras, Propensity & Balance, Privacy & Disclosure Audit), and Phase 3 (Treatment Pathways, Self-Controlled Case Series, Patient-Level Prediction, Network Meta & Calibration, Measurement & Unit Auditor) with pinned OHDSI Eunomia, PhysioNet MIMIC-IV Clinical Demo v2.2, and OHDSI EmpiricalCalibration (Schuemie 2018) reference examples plus DuckDB-WASM Parquet support.

### Patch Changes

- 323974a: Fix SQL query execution, FHIR R4 conversion and multi-site evidence pooling in OMOP webapps:

  - **OMOP SQL Workbench**: evaluate `UNION`, `UNION ALL`, `INTERSECT` and `EXCEPT` queries (failing cleanly if a branch hits the browser row cap) and reject duplicate clauses; apply SQL three-valued logic to `NOT`, `AND`, `OR`, `BETWEEN` and `IN` over `NULL` values and handle `col = ''` / `col <> ''` against empty cells; raise an error on `LEFT JOIN` to missing non-vocabulary tables while noting optional vocabulary fallbacks; unify equivalent numeric values (`5` vs `5.0`) across set operations, `DISTINCT`, `COUNT(DISTINCT)`, `GROUP BY` and `JOIN` while keeping text columns distinct; align text-column `ORDER BY` with `MIN`/`MAX` using locale alphabetical ordering, keep `NULL`s last in both sort directions, compare `*_source_value` / `*_code` text columns without merging leading-zero codes and preserve exact 64-bit integer IDs.
  - **FHIR R4 to OMOP CDM**: skip `entered-in-error`, `not-done`, `not-taken`, `cancelled`, `draft`, `refuted`, `doNotPerform`, `intended`, `preparation` and `planned` resources and report skipped status counts; convert Observation panels that carry parent values or coded/string components; ignore `null` or blank quantity, range and supply values instead of turning them into `0`; resolve contained `#Medication` references; map `valueQuantity.comparator` signs to OMOP `operator_concept_id` and keep signed text in `value_source_value`.
  - **Network Meta & Calibration**: group multi-outcome, multi-analysis, multi-comparison and stratified CSVs before pooling, fall back from blank name columns to populated IDs (unifying partial blank names via unique ID-to-name mappings), disambiguate names shared by multiple IDs within one site while continuing to pool site-local IDs by name, and isolate empirical-null calibration strictly to matching analyses/comparisons (leaving groups with fewer than three matching negative controls uncalibrated, calibrating each negative-control row against its own analysis null, and noting incompatible ID-vs-name labels).
  - **Network Results Aggregator**: separate cohorts, outcomes, age groups and calendar years in incidence-rate tables, separate `analysis_id`, strata and target/comparator pairs (by ID or name, falling back cleanly from blank names to IDs across files and disambiguating names shared by multiple IDs within one site) in effect-estimate tables, count distinct contributing and censored sites, and warn when one site appears more than once in a group.

- 38da56a: Fix critical, high, and medium/low OMOP audit findings across `@neurodesk/omop-core` and all 36 OMOP webapps:

  - **Critical fixes:** Preserve date-shifted epoch bounds and longitudinal durations in `omop-synthetic-gen` (eliminating single-day `2024-12-31` collapse on MIMIC-IV Demo), fix `omop-note-deid` given+surname scanning so capitalized prefixes (`Patient John Smith`) no longer bypass name redaction, and read `bundle.jsonArtifacts` in `omop-vocab-audit` so standalone and paired ATLAS Concept Set / Circe JSON auditing and `upgraded_concept_set.json` export work end-to-end.
  - **High fixes:** Pass hit-region arrays (`setCanvasHitRegions(canvas, regions, { width, height })`) across all 6 OMOP chart renderers to restore hover tooltips and keyboard navigation on all 36 apps; render `item.displayValue` and dynamic label widths in `drawHbar`/`drawLovePlot`/`drawForestPlot` and widen `drawRocCalibration` panel spacing; clamp top-coded age >89 `observation_period` dates in `omop-disclosure-audit`; inner-join `observation_period` and clinical domains to `person` in `achilles-explorer`; import `omop-source-scan` `missing_pct`/`rows_total` accurately in `omop-etl-designer`; preserve horizon at-risk counts before administrative censoring in `omop-survival`; and honor verbatim ATLAS Circe JSON age criteria without silently applying sidebar `minAge = 18` in `omop-cohort-builder`.
  - **Pre-run visibility & Medium/Low fixes:** Replace zero/contradictory pre-run previews and misleading `CDM Version: v5.x (unverified)` cards across `omop-fhir-bridge`, `omop-strategus-studio`, `omop-ares-explorer`, `omop-synthetic-eval`, `omop-vocab`, and non-CDM tabular inputs; preserve Results on sidebar edits; preserve 4-decimal p-values (`formatPValue`), uniform column decimals, and comma-free birth years; fix `omop-fhir-bridge` `'Maps to'` traversal, `omop-sql-studio` custom SQL auto-switch & descriptive chart labels, `omop-cdm-migrator` `cohort_attribute` deprecation & `cdm_source` exemption, `omop-code-mapper` privacy non-leakage, `omop-lab-harmonizer` & `omop-oncology` KPI over-suppression, `omop-dose-profiler` bar label disambiguation, `omop-dqd` FAIL-first sorting & preview capping, `omop-propensity` reverse `1:k` matching, `omop-patient-viewer` concept resolution, `omop-cohort-diagnostics` imported plots/labels, `omop-network-aggregator` apostrophe normalization, and `minCellCount = 0` suppression copy.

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
