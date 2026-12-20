---
"@neurodesk/omop-core": minor
"omop-vocab-audit": minor
"omop-cohort-overlap": minor
"omop-network-aggregator": minor
"omop-dose-profiler": minor
"omop-lab-harmonizer": patch
"omop-plp": patch
"achilles-explorer": patch
"omop-oncology": patch
"omop-cohort-diagnostics": patch
"omop-disclosure-audit": patch
"omop-note-deid": patch
---

Add Wave 6 OMOP webapps (`omop-vocab-audit`, `omop-cohort-overlap`, `omop-network-aggregator`, `omop-dose-profiler`) bringing `omopapps.sciget.org` to 30 OMOP-native apps, plus OMOP polish fixes:

- **`omop-vocab-audit`**: Audits OMOP CDM clinical tables and ATLAS Concept Set / Circe JSON against loaded Athena vocabulary tables for deprecated (`D`/`U`), non-standard, domain-mismatched and unmapped concepts, resolves `Maps to` / `Concept replaced by` chains, and emits replacement mapping CSVs and upgraded Concept Set JSON.
- **`omop-cohort-overlap`**: Compares 2–6 cohorts simultaneously with exclusive UpSet intersections, pairwise Jaccard and Szymkiewicz-Simpson overlap matrices, baseline demographics and observation-period attrition with exact RREF linear-constraint anti-leak suppression.
- **`omop-network-aggregator`**: Combines privacy-safe multi-site OHDSI study results across effect estimates (FE IVW, DL random effects, Cochran Q, I^2, 95% prediction intervals, LOSO sensitivity), negative-count censored incidence rates (exact censoring bounds + Byar CIs), Table 1 summaries (Chan-Golub-LeVeque pooled SD/SMD), and federated CDM splits.
- **`omop-dose-profiler`**: Profiles daily doses, cumulative exposure, constant-dose eras and dose-tier distributions from OMOP `drug_strength`, clinical EHR `prescriptions`, or single-ingredient RxNorm Clinical Drug names with transparent dose provenance and coupled small-cell suppression.
- **Polish across existing OMOP apps**: Hide `"Find apps that open CSV files"` in privacy-isolated apps (`omop-disclosure-audit`, `omop-note-deid`), add MCHC `%` conversion + dimensionless analyte handling + explicit 50k CSV cap note in `omop-lab-harmonizer`, add dual-panel ROC + Calibration plot in `omop-plp`, label Achilles analyses 103/104/106/113/203 with gender strata in `achilles-explorer`, close per-line companion suppression edge case in `omop-oncology`, and normalize `person_years` decimal formatting in `omop-cohort-diagnostics`.
