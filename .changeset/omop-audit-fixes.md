---
"@neurodesk/omop-core": patch
"omop-cdm-migrator": patch
"omop-etl-designer": patch
"omop-fhir-bridge": patch
"omop-inspector": patch
"omop-lab-harmonizer": patch
"omop-meta-calibration": patch
"omop-sql-studio": patch
"omop-strategus-studio": patch
"omop-synthetic-eval": patch
"omop-vocab": patch
"omop-vocab-audit": patch
---

Fix critical, high, and medium/low OMOP audit findings across `@neurodesk/omop-core` and all 36 OMOP webapps:

- **Critical fixes:** Preserve date-shifted epoch bounds and longitudinal durations in `omop-synthetic-gen` (eliminating single-day `2024-12-31` collapse on MIMIC-IV Demo), fix `omop-note-deid` given+surname scanning so capitalized prefixes (`Patient John Smith`) no longer bypass name redaction, and read `bundle.jsonArtifacts` in `omop-vocab-audit` so standalone and paired ATLAS Concept Set / Circe JSON auditing and `upgraded_concept_set.json` export work end-to-end.
- **High fixes:** Pass hit-region arrays (`setCanvasHitRegions(canvas, regions, { width, height })`) across all 6 OMOP chart renderers to restore hover tooltips and keyboard navigation on all 36 apps; render `item.displayValue` and dynamic label widths in `drawHbar`/`drawLovePlot`/`drawForestPlot` and widen `drawRocCalibration` panel spacing; clamp top-coded age >89 `observation_period` dates in `omop-disclosure-audit`; inner-join `observation_period` and clinical domains to `person` in `achilles-explorer`; import `omop-source-scan` `missing_pct`/`rows_total` accurately in `omop-etl-designer`; preserve horizon at-risk counts before administrative censoring in `omop-survival`; and honor verbatim ATLAS Circe JSON age criteria without silently applying sidebar `minAge = 18` in `omop-cohort-builder`.
- **Pre-run visibility & Medium/Low fixes:** Replace zero/contradictory pre-run previews and misleading `CDM Version: v5.x (unverified)` cards across `omop-fhir-bridge`, `omop-strategus-studio`, `omop-ares-explorer`, `omop-synthetic-eval`, `omop-vocab`, and non-CDM tabular inputs; preserve Results on sidebar edits; preserve 4-decimal p-values (`formatPValue`), uniform column decimals, and comma-free birth years; fix `omop-fhir-bridge` `'Maps to'` traversal, `omop-sql-studio` custom SQL auto-switch & descriptive chart labels, `omop-cdm-migrator` `cohort_attribute` deprecation & `cdm_source` exemption, `omop-code-mapper` privacy non-leakage, `omop-lab-harmonizer` & `omop-oncology` KPI over-suppression, `omop-dose-profiler` bar label disambiguation, `omop-dqd` FAIL-first sorting & preview capping, `omop-propensity` reverse `1:k` matching, `omop-patient-viewer` concept resolution, `omop-cohort-diagnostics` imported plots/labels, `omop-network-aggregator` apostrophe normalization, and `minCellCount = 0` suppression copy.
