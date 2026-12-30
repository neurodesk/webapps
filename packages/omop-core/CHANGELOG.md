# @neurodesk/omop-core

## 0.2.0

### Minor Changes

- 31e2913: Add the SciGet OMOP Webapps catalogue (`omopapps.sciget.org`), shared `@neurodesk/omop-core` package, and 18 OMOP CDM v5.3/v5.4 applications covering Phase 1 (OMOP CDM Inspector, OMOP Data Quality, Concept Set Explorer, OMOP Cohort Builder, Patient Timeline Viewer, Cohort Table 1 & Features), Phase 2 (Source Schema Scanner, Code Mapping Reviewer, Achilles Explorer, Cohort Diagnostics, Drug & Condition Eras, Propensity & Balance, Privacy & Disclosure Audit), and Phase 3 (Treatment Pathways, Self-Controlled Case Series, Patient-Level Prediction, Network Meta & Calibration, Measurement & Unit Auditor) with pinned OHDSI Eunomia, PhysioNet MIMIC-IV Clinical Demo v2.2, and OHDSI EmpiricalCalibration (Schuemie 2018) reference examples plus DuckDB-WASM Parquet support.
- f84e472: Add Wave 4 OMOP CDM applications (`omop-cdm-migrator`, `omop-survival`, `omop-utilization`, `omop-note-deid`) with shared engines and step-curve charting in `@neurodesk/omop-core` plus pinned PhysioNet MIMIC-IV Demo and OHDSI Eunomia examples.
- 3ea3fe6: Add Wave 5 OMOP CDM applications (`omop-sql-studio`, `omop-fhir-bridge`, `omop-phenotype-eval`, `omop-oncology`), `.ndjson`/`.ndjson.gz` bundle loading in `@neurodesk/omop-core`, pinned PhysioNet MIMIC-IV Demo on FHIR v2.1.0 example data, and cross-app `result_inputs` handoff across non-privacy OMOP apps.
- 3392278: Add Wave 6 OMOP webapps (`omop-vocab-audit`, `omop-cohort-overlap`, `omop-network-aggregator`, `omop-dose-profiler`) bringing `omopapps.sciget.org` to 30 OMOP-native apps, plus OMOP polish fixes:

  - **`omop-vocab-audit`**: Audits OMOP CDM clinical tables and ATLAS Concept Set / Circe JSON against loaded Athena vocabulary tables for deprecated (`D`/`U`), non-standard, domain-mismatched and unmapped concepts, resolves `Maps to` / `Concept replaced by` chains, and emits replacement mapping CSVs and upgraded Concept Set JSON.
  - **`omop-cohort-overlap`**: Compares 2–6 cohorts simultaneously with exclusive UpSet intersections, pairwise Jaccard and Szymkiewicz-Simpson overlap matrices, baseline demographics and observation-period attrition with exact RREF linear-constraint anti-leak suppression.
  - **`omop-network-aggregator`**: Combines privacy-safe multi-site OHDSI study results across effect estimates (FE IVW, DL random effects, Cochran Q, I^2, 95% prediction intervals, LOSO sensitivity), negative-count censored incidence rates (exact censoring bounds + Byar CIs), Table 1 summaries (Chan-Golub-LeVeque pooled SD/SMD), and federated CDM splits.
  - **`omop-dose-profiler`**: Profiles daily doses, cumulative exposure, constant-dose eras and dose-tier distributions from OMOP `drug_strength`, clinical EHR `prescriptions`, or single-ingredient RxNorm Clinical Drug names with transparent dose provenance and coupled small-cell suppression.
  - **Polish across existing OMOP apps**: Hide `"Find apps that open CSV files"` in privacy-isolated apps (`omop-disclosure-audit`, `omop-note-deid`), add MCHC `%` conversion + dimensionless analyte handling + explicit 50k CSV cap note in `omop-lab-harmonizer`, add dual-panel ROC + Calibration plot in `omop-plp`, label Achilles analyses 103/104/106/113/203 with gender strata in `achilles-explorer`, close per-line companion suppression edge case in `omop-oncology`, and normalize `person_years` decimal formatting in `omop-cohort-diagnostics`.

- da7c159: Add Wave 7 OMOP VRE webapps (`omop-etl-designer`, `omop-ares-explorer`, `omop-synthetic-eval`, `omop-strategus-studio`, `omop-sketch`), full OMOP CDM v5.5 schema and migration support (`schema.js`, `omop-cdm-migrator`), and pinned primary-source Australian Synthea QLD (CC-BY-4.0), MIMIC-IV Demo OMOP v0.9 (ODbL-1.0), OHDSI Ares 3-database, and OHDSI Strategus v1.6.0 examples.
- d22628d: Add Synthetic OMOP Generator & Tokenizer (`omop-synthetic-gen`) with 7D regularized Gaussian-copula OMOP CDM v5.4/v5.5 synthesis and MEDS/ETHOS clinical event tokenization, add pinned Australian open-code, ATLAS Circe JSON, ATLAS Concept Set JSON, and CDM v5.5 teaching examples, and fix Ares root index-file handling and ETL override target-table sanitization.

### Patch Changes

- a367397: Fixes OMOP cohort building, Table 1, diagnostics, phenotype evaluation, and cohort overlap edge cases discovered on real OHDSI datasets:

  - Cohort Builder now keeps all repeat events for Circe cohorts without `AdditionalCriteria`, applies `PrimaryCriteriaLimit` before age filtering in `AdditionalCriteria`, clips and drops periods per `CensorWindow`, collapses eras in exported SQL (using running max end date and `EraPad`) before `CensorWindow` so SQL matches browser rows, omits skipped missing-table inclusion rules from SQL with a comment, supports ATLAS WebAPI `.expression` exports, criteria without `CodesetId` (any visit/event), and Circe unmapped `CONCEPT_ID: 0`, defaults null event end dates to start + 1 day (or `days_supply` for drugs), and emits CDM v5.3-compatible procedure SQL without `procedure_end_date`.
  - Missing or empty `concept_ancestor` tables now trigger a clear warning across Cohort Builder, Table 1, Cohort Diagnostics, Phenotype Evaluation, and Cohort Overlap, and Table 1 reports the Charlson Comorbidity Index as not computable instead of scoring partial matches.
  - Table 1 excludes subjects with any prior outcome on or before index (not limited to the covariate lookback) and matches full comma-separated lists of `cohort_definition_id` values in uploaded `cohort.csv` mode.
  - Cohort Diagnostics reports incidence rates as not computable (`—`) with a warning when `observation_period` is absent or person-time is zero, instead of `0 (0–0)`.
  - Phenotype Evaluation now refuses with a clear error when the candidate or reference table is missing or when a concept set matches zero records.
  - Cohort Overlap warns explicitly and names omitted cohorts whenever more than 6 cohorts are provided.

- 9da3751: Fix OMOP file loading, date handling, and shared workspace behaviour across the OMOP catalogue:

  - **Duplicate and sharded tables:** Append disjoint matching-header table shards (such as split `part1/` and `part2/` exports), skip identical duplicate rows or files without doubling counts, warn clearly on conflicting primary keys across files, refuse loading multiple separate ZIP archives that contain overlapping OMOP tables, and surface loader warnings in the workspace report, technical log, status bar, and exported summary JSON.
  - **Delimiters and encodings:** Detect semicolon (`;`) and pipe (`|`) delimiters as well as UTF-16LE/BE (with or without BOM) and UTF-8 BOM files, and refuse recognized OMOP tables whose headers parse as a single unreadable column.
  - **Sodium (`Na`) and UCUM units:** Preserve exact `Na` (sodium), quoted `"NA"`, and vocabulary-table `NA` codes in text/code columns while treating all `NA` spellings in ID, date, numeric, and flag columns (and bare `NA` in clinical text columns) as missing, and include `concept_code` in `buildConceptLookup` so `unit_concept_id` resolves against loaded `concept.csv` when `unit_source_value` is empty.
  - **Non-ISO and unreadable dates:** Normalize unambiguous non-ISO dates (such as `M/D/YYYY`, `D/M/YYYY`, `YYYY/MM/DD`, and `DD-MON-YYYY`) on OMOP tables with a visible warning, and report ambiguous or unreadable date columns by format shape and count without guessing or echoing row-level values.
  - **Workspace settings and error messages:** Keep user-edited settings intact when loading local files, and keep loaded file names visible in local error messages while continuing to redact patient IDs.

- 48e751b: Fix privacy, de-identification and disclosure safeguards across Clinical Note De-ID, Source Schema Scanner, and Privacy & Disclosure Audit:

  - **Clinical Note De-ID**: extract only 4-digit years from calendar-validated non-ISO `note_date` columns (clearing ambiguous 2-digit-year or invalid/unparseable dates rather than leaking day/month), redact additional date formats (2-digit year, dotted, compact `YYYYMMDD`, shifted 21xx/22xx years, lowercase month names, yearless day-month, coordinated and date-context short `M/D`), Unicode/accented/particle/initial names, ALL-CAPS honorifics (preserving radiology targets), signature labels, Markdown-bold and attached/spaced MRN/ID labels, compact 90+ age/sex shorthand, ordinal/ALL-CAPS/alphanumeric/PO Box addresses, and international/compact E.164 phone numbers; reword the 0-match audit row to advise manual review instead of claiming "Verified clean".
  - **Source Schema Scanner**: widen identifier and direct person-name column censoring (including concatenated/numbered forms, `*_nbr`, entity `*_code`, bare entity keys, joined IDs, and `*_name` person columns), omit individual UUID/PHI values from frequency lists, detect UUID/PHI/high-cardinality IDs and cross-table foreign keys to censored entity pools while preserving clinical code and standard OMOP vocabulary enumeration columns, and report a summary preview in the note with the full censored-column list in the mapping JSON.
  - **Privacy & Disclosure Audit**: verify complementary cell suppression against integer lower bounds (`[suppressed] >= 1`) with fail-closed LP bounds protection and omit the primary/secondary suppression split from published outputs so zeros and metadata cannot combine with marginals to recover suppressed counts; evaluate per-person ages against death, valid observation end, or latest clinical event in date-shifted datasets while ignoring and never shifting open-end sentinel dates, computing k-anonymity on actual exported birth years, and suppressing small birth-year anomaly counts and complements.

- 323974a: Fix SQL query execution, FHIR R4 conversion and multi-site evidence pooling in OMOP webapps:

  - **OMOP SQL Workbench**: evaluate `UNION`, `UNION ALL`, `INTERSECT` and `EXCEPT` queries (failing cleanly if a branch hits the browser row cap) and reject duplicate clauses; apply SQL three-valued logic to `NOT`, `AND`, `OR`, `BETWEEN` and `IN` over `NULL` values and handle `col = ''` / `col <> ''` against empty cells; raise an error on `LEFT JOIN` to missing non-vocabulary tables while noting optional vocabulary fallbacks; unify equivalent numeric values (`5` vs `5.0`) across set operations, `DISTINCT`, `COUNT(DISTINCT)`, `GROUP BY` and `JOIN` while keeping text columns distinct; align text-column `ORDER BY` with `MIN`/`MAX` using locale alphabetical ordering, keep `NULL`s last in both sort directions, compare `*_source_value` / `*_code` text columns without merging leading-zero codes and preserve exact 64-bit integer IDs.
  - **FHIR R4 to OMOP CDM**: skip `entered-in-error`, `not-done`, `not-taken`, `cancelled`, `draft`, `refuted`, `doNotPerform`, `intended`, `preparation` and `planned` resources and report skipped status counts; convert Observation panels that carry parent values or coded/string components; ignore `null` or blank quantity, range and supply values instead of turning them into `0`; resolve contained `#Medication` references; map `valueQuantity.comparator` signs to OMOP `operator_concept_id` and keep signed text in `value_source_value`.
  - **Network Meta & Calibration**: group multi-outcome, multi-analysis, multi-comparison and stratified CSVs before pooling, fall back from blank name columns to populated IDs (unifying partial blank names via unique ID-to-name mappings), disambiguate names shared by multiple IDs within one site while continuing to pool site-local IDs by name, and isolate empirical-null calibration strictly to matching analyses/comparisons (leaving groups with fewer than three matching negative controls uncalibrated, calibrating each negative-control row against its own analysis null, and noting incompatible ID-vs-name labels).
  - **Network Results Aggregator**: separate cohorts, outcomes, age groups and calendar years in incidence-rate tables, separate `analysis_id`, strata and target/comparator pairs (by ID or name, falling back cleanly from blank names to IDs across files and disambiguating names shared by multiple IDs within one site) in effect-estimate tables, count distinct contributing and censored sites, and warn when one site appears more than once in a group.

- 1447798: Fix edge-case accuracy, ID preservation, validation, and transparent reporting across OMOP treatment, utilization, era, dosing, Strategus, synthetic generation, propensity, and SCCS workflows:

  - Treatment Pathways: attribute combination drug products to every matching seed ingredient regardless of input order.
  - Oncology Episodes: preserve 64-bit `drug_exposure_id` and `episode_id` values without precision loss, share active standard Drug Ingredient selection with Era Builder (falling back to blank `standard_concept`/`domain_id` only when no active Drug ingredient carries them), and warn when `concept_ancestor` is loaded without a usable `concept` table.
  - Synthetic OMOP Generator: report per-person browser row-budget caps and affected patient counts in the summary cards, notes, table CSV, vocabulary JSON, and `cdm_source.csv`.
  - Utilization Profiler: restrict `observation_period` person-time to persons in `person` when loaded and report excluded orphan periods.
  - Era Builder: set null `condition_end_date` to `condition_start_date + 1 day` per OHDSI `condition_era` SQL, and warn visibly when `rollupToIngredient` is enabled without a usable `concept_ancestor` table.
  - Dose Profiler: avoid multiplying `%` concentrations by quantity/days (report as `quantity_rate` instead and exclude `quantity_rate` from "Drugs with Dose").
  - Strategus Studio: match the exported R script's JSON filename to the downloaded governed specification file via a single `specFilename` source, and validate CohortIncidence `irDesign` `targetDefs`, `outcomeDefs`, and `timeAtRiskDefs` membership and ordering.
  - Propensity & Balance: display `—` and warn when matching retains zero pairs instead of reporting `0.000` post-matching SMD.
  - Self-Controlled Case Series: refuse risk windows that end before they start across all case exposures (taking exposure length into account and suppressing counts as `<k` or `[suppressed]` when small-cell protected) and warn when a subset of shorter exposures is omitted.

- 0ee8538: Fix data quality, vocabulary, Ares, Achilles, ETL, and code-mapping accuracy issues across `@neurodesk/omop-core` and its OMOP webapps:

  - **OMOP DQD & Ares Explorer (`omop-dqd`, `omop-ares-explorer`)**: Treat `failed === 1` as the authoritative DQD failure flag and fall back to `passed` only when `failed` is absent, so DQD JSON exports written with `passed: 0` and `failed: 0` import with their true pass rate. Add ISO date datatype checks per date column and restrict temporal check denominators to evaluable rows (marking 0-denominator checks `NOT_APPLICABLE` instead of `PASS`).
  - **OMOP Code Mapper (`omop-code-mapper`)**: Emit one row per standard target for multi-target `Maps to` relationships (such as combination drugs), skip `concept_id = 0` name lookup so Athena's `"No matching concept"` row does not hijack lexical matching, preserve declared `source_vocabulary_id` in `source_to_concept_map.csv`, and parse comma-formatted frequencies while warning on unreadable values.
  - **OMOP Ares Explorer (`omop-ares-explorer`)**: Read AresIndexer CSV outputs (`cdmsource.csv`, `records-by-domain.csv`, `domain-summary-*.csv`) and row-oriented JSON summaries (`person.json`, `observationperiod.json`), warn when an archive lacks recognized Ares/Achilles/DQD files, and skip unused per-concept drilldown entries so archives with more than 1,024 files load cleanly.
  - **OMOP ETL Designer (`omop-etl-designer`)**: Stop generating `ROW_NUMBER()` for foreign keys (referencing source patient keys or `NULL` with TODO notes instead), filter `death` rows with `WHERE deathdate IS NOT NULL`, assign surrogate primary keys once outside `UNION ALL` branches, and validate custom mapping overrides against canonical OMOP columns while reporting unused overrides.
  - **OMOP Vocabulary Explorer (`omop-vocab`)**: Export all resolved concepts in the ATLAS Concept Set JSON instead of truncating search exports to 50 items.
  - **Achilles Explorer (`achilles-explorer`)**: Include date-shifted birth years above 2100 and observation years above 2030, and compute imported `share_pct` against record totals for `x01` record-count analyses (or leave blank for non-person analyses) so shares never exceed 100%.
  - **OmopSketch (`omop-sketch`)**: Compute `non_standard_pct` over looked-up rows, mark domains `Not assessable` / `WARNING` when mapped concepts are absent from the loaded concept table, and report the unfound share.
  - **OMOP Vocabulary Upgrade Auditor (`omop-vocab-audit`)**: Mark `Standard & Valid` as `Not assessable` when no `concept` table is loaded, omit the `"active, standard, and domain-aligned"` claim and bar, and include a `NOT_ASSESSABLE` notice row in the table and findings CSV.

- 79a366d: Scrub more clinician names, signatures, phone numbers and pager extensions from clinical notes. Review every note and title for missed identifiers before sharing. OMOP reports now flag date orders inferred from other columns and explain how to match negative controls when analysis names are ambiguous.
- 38da56a: Fix critical, high, and medium/low OMOP audit findings across `@neurodesk/omop-core` and all 36 OMOP webapps:

  - **Critical fixes:** Preserve date-shifted epoch bounds and longitudinal durations in `omop-synthetic-gen` (eliminating single-day `2024-12-31` collapse on MIMIC-IV Demo), fix `omop-note-deid` given+surname scanning so capitalized prefixes (`Patient John Smith`) no longer bypass name redaction, and read `bundle.jsonArtifacts` in `omop-vocab-audit` so standalone and paired ATLAS Concept Set / Circe JSON auditing and `upgraded_concept_set.json` export work end-to-end.
  - **High fixes:** Pass hit-region arrays (`setCanvasHitRegions(canvas, regions, { width, height })`) across all 6 OMOP chart renderers to restore hover tooltips and keyboard navigation on all 36 apps; render `item.displayValue` and dynamic label widths in `drawHbar`/`drawLovePlot`/`drawForestPlot` and widen `drawRocCalibration` panel spacing; clamp top-coded age >89 `observation_period` dates in `omop-disclosure-audit`; inner-join `observation_period` and clinical domains to `person` in `achilles-explorer`; import `omop-source-scan` `missing_pct`/`rows_total` accurately in `omop-etl-designer`; preserve horizon at-risk counts before administrative censoring in `omop-survival`; and honor verbatim ATLAS Circe JSON age criteria without silently applying sidebar `minAge = 18` in `omop-cohort-builder`.
  - **Pre-run visibility & Medium/Low fixes:** Replace zero/contradictory pre-run previews and misleading `CDM Version: v5.x (unverified)` cards across `omop-fhir-bridge`, `omop-strategus-studio`, `omop-ares-explorer`, `omop-synthetic-eval`, `omop-vocab`, and non-CDM tabular inputs; preserve Results on sidebar edits; preserve 4-decimal p-values (`formatPValue`), uniform column decimals, and comma-free birth years; fix `omop-fhir-bridge` `'Maps to'` traversal, `omop-sql-studio` custom SQL auto-switch & descriptive chart labels, `omop-cdm-migrator` `cohort_attribute` deprecation & `cdm_source` exemption, `omop-code-mapper` privacy non-leakage, `omop-lab-harmonizer` & `omop-oncology` KPI over-suppression, `omop-dose-profiler` bar label disambiguation, `omop-dqd` FAIL-first sorting & preview capping, `omop-propensity` reverse `1:k` matching, `omop-patient-viewer` concept resolution, `omop-cohort-diagnostics` imported plots/labels, `omop-network-aggregator` apostrophe normalization, and `minCellCount = 0` suppression copy.

- 3015640: Extend clinical note de-identification to redact explicitly labeled national phone numbers without a leading `+` (including optional bracketed tags such as `Phone (home):`, German slash area codes, and follow-on numbers separated by `/`, `,`, `or`, `and`, or spaces) and untitled clinician or signature names:

  - single surnames after same-line colon clinician labels (`Attending:`, `PCP:`, `Provider:`, `Clinician:`, `Physician:`, `Surgeon:`) or `Signed`/`Dictated`/`Authored by` when followed by end-of-line/punctuation/person verbs and backed by surname evidence (following credential, particle/prefix/hyphen/international suffix shape, or bundled common surname list; unknown bare single surnames without evidence remain unchanged as before);
  - colon-less signature phrases (`Signed by Olga White`, compound 4-token names like `Signed by Mary Ann Garcia Lopez, RN`, plus `Verified`/`Reviewed`/`Prepared`/`Referred`/`Ordered`/`Completed by` when person evidence is present);
  - untitled names anchored by trailing clinical credentials (up to 4 tokens including middle initials such as `John A. Smith Jones, MD`, plus `Wei Nguyen, MD` and `Rhonda Ackerman, Ph.D.`), restricting ambiguous bare credentials (`MD`, `DO`, `RN`, `NP`, `PA`) to delimiter/signature followers and requiring person evidence before trailing verbs while guarding clinical eponyms and explicit tumor/disease `-oma` stems without blocking real surnames like `Koroma` or `Thoma`.

  Preserves adjacent phone numbers, trailing 2-digit-year dates and `HH:MM` clock times, clinic-hour ranges followed by weekdays/daily/am/pm, spaced dates, distance/clinical units, `Patient: Jones, Mr J` comma-honorific headers, `Next Of Kin`, `Dragon NaturallySpeaking`/`Dragon Medical One`, and honorific placeholders such as `Dr. X.`.

- 12cf4af: Fix OMOP engine bugs from 26-app live QA (disclosure birth-year generalization consistency and vocabulary UUID false positive, propensity 1:1 caliper matching balance on asymmetric cohorts, SCCS per-arm zero-event handling, code mapper unmapped/rare/specimen-qualifier cleanup, vocab seed validation, OHDSI ingredient-only drug_era rollup, sentence-ending street address redaction, MIMIC source-scan heuristics, raw integer ID/year rendering) and add pinned OMOP clinical-examples-v4 datasets (PhysioNet MIMIC-IV Demo OMOP DQD JSON, precomputed Achilles and CohortDiagnostics CSV bundles, and expanded MIMIC lab measurement concepts).
- Updated dependencies [4308431]
- Updated dependencies [1edb503]
- Updated dependencies [3b74b63]
- Updated dependencies [79cad65]
- Updated dependencies [813b07e]
- Updated dependencies [4980af0]
- Updated dependencies [2a773a7]
- Updated dependencies [7889509]
- Updated dependencies [7889509]
- Updated dependencies [959fc5c]
- Updated dependencies [a72c04c]
- Updated dependencies [982e4ae]
- Updated dependencies [17134d3]
- Updated dependencies [22265bc]
- Updated dependencies [d37c324]
- Updated dependencies [6d55e93]
- Updated dependencies [6ced0e0]
- Updated dependencies [660fa9c]
- Updated dependencies [2ecbbc9]
- Updated dependencies [143efd0]
- Updated dependencies [a17de10]
- Updated dependencies [4e438d0]
- Updated dependencies [0dc579c]
- Updated dependencies [3771a99]
- Updated dependencies [7889509]
- Updated dependencies [e5bb8a1]
- Updated dependencies [57d7cd4]
- Updated dependencies [20602fb]
- Updated dependencies [6aa9c25]
- Updated dependencies [b5c18c1]
- Updated dependencies [c35b57d]
- Updated dependencies [7bb26bb]
- Updated dependencies [85025fb]
- Updated dependencies [b1a3f1f]
- Updated dependencies [781ac80]
- Updated dependencies [1ba1091]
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
  - @neurodesk/genomics-core@0.2.0
