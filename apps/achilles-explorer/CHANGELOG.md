# achilles-explorer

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

- 12cf4af: Fix OMOP engine bugs from 26-app live QA (disclosure birth-year generalization consistency and vocabulary UUID false positive, propensity 1:1 caliper matching balance on asymmetric cohorts, SCCS per-arm zero-event handling, code mapper unmapped/rare/specimen-qualifier cleanup, vocab seed validation, OHDSI ingredient-only drug_era rollup, sentence-ending street address redaction, MIMIC source-scan heuristics, raw integer ID/year rendering) and add pinned OMOP clinical-examples-v4 datasets (PhysioNet MIMIC-IV Demo OMOP DQD JSON, precomputed Achilles and CohortDiagnostics CSV bundles, and expanded MIMIC lab measurement concepts).
- 3392278: Add Wave 6 OMOP webapps (`omop-vocab-audit`, `omop-cohort-overlap`, `omop-network-aggregator`, `omop-dose-profiler`) bringing `omopapps.sciget.org` to 30 OMOP-native apps, plus OMOP polish fixes:

  - **`omop-vocab-audit`**: Audits OMOP CDM clinical tables and ATLAS Concept Set / Circe JSON against loaded Athena vocabulary tables for deprecated (`D`/`U`), non-standard, domain-mismatched and unmapped concepts, resolves `Maps to` / `Concept replaced by` chains, and emits replacement mapping CSVs and upgraded Concept Set JSON.
  - **`omop-cohort-overlap`**: Compares 2–6 cohorts simultaneously with exclusive UpSet intersections, pairwise Jaccard and Szymkiewicz-Simpson overlap matrices, baseline demographics and observation-period attrition with exact RREF linear-constraint anti-leak suppression.
  - **`omop-network-aggregator`**: Combines privacy-safe multi-site OHDSI study results across effect estimates (FE IVW, DL random effects, Cochran Q, I^2, 95% prediction intervals, LOSO sensitivity), negative-count censored incidence rates (exact censoring bounds + Byar CIs), Table 1 summaries (Chan-Golub-LeVeque pooled SD/SMD), and federated CDM splits.
  - **`omop-dose-profiler`**: Profiles daily doses, cumulative exposure, constant-dose eras and dose-tier distributions from OMOP `drug_strength`, clinical EHR `prescriptions`, or single-ingredient RxNorm Clinical Drug names with transparent dose provenance and coupled small-cell suppression.
  - **Polish across existing OMOP apps**: Hide `"Find apps that open CSV files"` in privacy-isolated apps (`omop-disclosure-audit`, `omop-note-deid`), add MCHC `%` conversion + dimensionless analyte handling + explicit 50k CSV cap note in `omop-lab-harmonizer`, add dual-panel ROC + Calibration plot in `omop-plp`, label Achilles analyses 103/104/106/113/203 with gender strata in `achilles-explorer`, close per-line companion suppression edge case in `omop-oncology`, and normalize `person_years` decimal formatting in `omop-cohort-diagnostics`.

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
