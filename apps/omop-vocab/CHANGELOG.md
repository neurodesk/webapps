# omop-vocab

## 0.2.20261230

### Minor Changes

- 31e2913: Add the SciGet OMOP Webapps catalogue (`omopapps.sciget.org`), shared `@neurodesk/omop-core` package, and 18 OMOP CDM v5.3/v5.4 applications covering Phase 1 (OMOP CDM Inspector, OMOP Data Quality, Concept Set Explorer, OMOP Cohort Builder, Patient Timeline Viewer, Cohort Table 1 & Features), Phase 2 (Source Schema Scanner, Code Mapping Reviewer, Achilles Explorer, Cohort Diagnostics, Drug & Condition Eras, Propensity & Balance, Privacy & Disclosure Audit), and Phase 3 (Treatment Pathways, Self-Controlled Case Series, Patient-Level Prediction, Network Meta & Calibration, Measurement & Unit Auditor) with pinned OHDSI Eunomia, PhysioNet MIMIC-IV Clinical Demo v2.2, and OHDSI EmpiricalCalibration (Schuemie 2018) reference examples plus DuckDB-WASM Parquet support.

### Patch Changes

- 0ee8538: Fix data quality, vocabulary, Ares, Achilles, ETL, and code-mapping accuracy issues across `@neurodesk/omop-core` and its OMOP webapps:

  - **OMOP DQD & Ares Explorer (`omop-dqd`, `omop-ares-explorer`)**: Treat `failed === 1` as the authoritative DQD failure flag and fall back to `passed` only when `failed` is absent, so DQD JSON exports written with `passed: 0` and `failed: 0` import with their true pass rate. Add ISO date datatype checks per date column and restrict temporal check denominators to evaluable rows (marking 0-denominator checks `NOT_APPLICABLE` instead of `PASS`).
  - **OMOP Code Mapper (`omop-code-mapper`)**: Emit one row per standard target for multi-target `Maps to` relationships (such as combination drugs), skip `concept_id = 0` name lookup so Athena's `"No matching concept"` row does not hijack lexical matching, preserve declared `source_vocabulary_id` in `source_to_concept_map.csv`, and parse comma-formatted frequencies while warning on unreadable values.
  - **OMOP Ares Explorer (`omop-ares-explorer`)**: Read AresIndexer CSV outputs (`cdmsource.csv`, `records-by-domain.csv`, `domain-summary-*.csv`) and row-oriented JSON summaries (`person.json`, `observationperiod.json`), warn when an archive lacks recognized Ares/Achilles/DQD files, and skip unused per-concept drilldown entries so archives with more than 1,024 files load cleanly.
  - **OMOP ETL Designer (`omop-etl-designer`)**: Stop generating `ROW_NUMBER()` for foreign keys (referencing source patient keys or `NULL` with TODO notes instead), filter `death` rows with `WHERE deathdate IS NOT NULL`, assign surrogate primary keys once outside `UNION ALL` branches, and validate custom mapping overrides against canonical OMOP columns while reporting unused overrides.
  - **OMOP Vocabulary Explorer (`omop-vocab`)**: Export all resolved concepts in the ATLAS Concept Set JSON instead of truncating search exports to 50 items.
  - **Achilles Explorer (`achilles-explorer`)**: Include date-shifted birth years above 2100 and observation years above 2030, and compute imported `share_pct` against record totals for `x01` record-count analyses (or leave blank for non-person analyses) so shares never exceed 100%.
  - **OmopSketch (`omop-sketch`)**: Compute `non_standard_pct` over looked-up rows, mark domains `Not assessable` / `WARNING` when mapped concepts are absent from the loaded concept table, and report the unfound share.
  - **OMOP Vocabulary Upgrade Auditor (`omop-vocab-audit`)**: Mark `Standard & Valid` as `Not assessable` when no `concept` table is loaded, omit the `"active, standard, and domain-aligned"` claim and bar, and include a `NOT_ASSESSABLE` notice row in the table and findings CSV.

- 38da56a: Fix critical, high, and medium/low OMOP audit findings across `@neurodesk/omop-core` and all 36 OMOP webapps:

  - **Critical fixes:** Preserve date-shifted epoch bounds and longitudinal durations in `omop-synthetic-gen` (eliminating single-day `2024-12-31` collapse on MIMIC-IV Demo), fix `omop-note-deid` given+surname scanning so capitalized prefixes (`Patient John Smith`) no longer bypass name redaction, and read `bundle.jsonArtifacts` in `omop-vocab-audit` so standalone and paired ATLAS Concept Set / Circe JSON auditing and `upgraded_concept_set.json` export work end-to-end.
  - **High fixes:** Pass hit-region arrays (`setCanvasHitRegions(canvas, regions, { width, height })`) across all 6 OMOP chart renderers to restore hover tooltips and keyboard navigation on all 36 apps; render `item.displayValue` and dynamic label widths in `drawHbar`/`drawLovePlot`/`drawForestPlot` and widen `drawRocCalibration` panel spacing; clamp top-coded age >89 `observation_period` dates in `omop-disclosure-audit`; inner-join `observation_period` and clinical domains to `person` in `achilles-explorer`; import `omop-source-scan` `missing_pct`/`rows_total` accurately in `omop-etl-designer`; preserve horizon at-risk counts before administrative censoring in `omop-survival`; and honor verbatim ATLAS Circe JSON age criteria without silently applying sidebar `minAge = 18` in `omop-cohort-builder`.
  - **Pre-run visibility & Medium/Low fixes:** Replace zero/contradictory pre-run previews and misleading `CDM Version: v5.x (unverified)` cards across `omop-fhir-bridge`, `omop-strategus-studio`, `omop-ares-explorer`, `omop-synthetic-eval`, `omop-vocab`, and non-CDM tabular inputs; preserve Results on sidebar edits; preserve 4-decimal p-values (`formatPValue`), uniform column decimals, and comma-free birth years; fix `omop-fhir-bridge` `'Maps to'` traversal, `omop-sql-studio` custom SQL auto-switch & descriptive chart labels, `omop-cdm-migrator` `cohort_attribute` deprecation & `cdm_source` exemption, `omop-code-mapper` privacy non-leakage, `omop-lab-harmonizer` & `omop-oncology` KPI over-suppression, `omop-dose-profiler` bar label disambiguation, `omop-dqd` FAIL-first sorting & preview capping, `omop-propensity` reverse `1:k` matching, `omop-patient-viewer` concept resolution, `omop-cohort-diagnostics` imported plots/labels, `omop-network-aggregator` apostrophe normalization, and `minCellCount = 0` suppression copy.

- d22628d: Add Synthetic OMOP Generator & Tokenizer (`omop-synthetic-gen`) with 7D regularized Gaussian-copula OMOP CDM v5.4/v5.5 synthesis and MEDS/ETHOS clinical event tokenization, add pinned Australian open-code, ATLAS Circe JSON, ATLAS Concept Set JSON, and CDM v5.5 teaching examples, and fix Ares root index-file handling and ETL override target-table sanitization.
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
