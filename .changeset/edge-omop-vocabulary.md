---
"@neurodesk/omop-core": patch
"omop-dqd": patch
"omop-code-mapper": patch
"omop-ares-explorer": patch
"omop-etl-designer": patch
"omop-vocab": patch
"achilles-explorer": patch
"omop-sketch": patch
"omop-vocab-audit": patch
---

Fix data quality, vocabulary, Ares, Achilles, ETL, and code-mapping accuracy issues across `@neurodesk/omop-core` and its OMOP webapps:

- **OMOP DQD & Ares Explorer (`omop-dqd`, `omop-ares-explorer`)**: Treat `failed === 1` as the authoritative DQD failure flag and fall back to `passed` only when `failed` is absent, so DQD JSON exports written with `passed: 0` and `failed: 0` import with their true pass rate. Add ISO date datatype checks per date column and restrict temporal check denominators to evaluable rows (marking 0-denominator checks `NOT_APPLICABLE` instead of `PASS`).
- **OMOP Code Mapper (`omop-code-mapper`)**: Emit one row per standard target for multi-target `Maps to` relationships (such as combination drugs), skip `concept_id = 0` name lookup so Athena's `"No matching concept"` row does not hijack lexical matching, preserve declared `source_vocabulary_id` in `source_to_concept_map.csv`, and parse comma-formatted frequencies while warning on unreadable values.
- **OMOP Ares Explorer (`omop-ares-explorer`)**: Read AresIndexer CSV outputs (`cdmsource.csv`, `records-by-domain.csv`, `domain-summary-*.csv`) and row-oriented JSON summaries (`person.json`, `observationperiod.json`), warn when an archive lacks recognized Ares/Achilles/DQD files, and skip unused per-concept drilldown entries so archives with more than 1,024 files load cleanly.
- **OMOP ETL Designer (`omop-etl-designer`)**: Stop generating `ROW_NUMBER()` for foreign keys (referencing source patient keys or `NULL` with TODO notes instead), filter `death` rows with `WHERE deathdate IS NOT NULL`, assign surrogate primary keys once outside `UNION ALL` branches, and validate custom mapping overrides against canonical OMOP columns while reporting unused overrides.
- **OMOP Vocabulary Explorer (`omop-vocab`)**: Export all resolved concepts in the ATLAS Concept Set JSON instead of truncating search exports to 50 items.
- **Achilles Explorer (`achilles-explorer`)**: Include date-shifted birth years above 2100 and observation years above 2030, and compute imported `share_pct` against record totals for `x01` record-count analyses (or leave blank for non-person analyses) so shares never exceed 100%.
- **OmopSketch (`omop-sketch`)**: Compute `non_standard_pct` over looked-up rows, mark domains `Not assessable` / `WARNING` when mapped concepts are absent from the loaded concept table, and report the unfound share.
- **OMOP Vocabulary Upgrade Auditor (`omop-vocab-audit`)**: Mark `Standard & Valid` as `Not assessable` when no `concept` table is loaded, omit the `"active, standard, and domain-aligned"` claim and bar, and include a `NOT_ASSESSABLE` notice row in the table and findings CSV.
