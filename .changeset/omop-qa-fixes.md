---
"@neurodesk/omop-core": patch
"omop-dqd": patch
"achilles-explorer": patch
"omop-cohort-diagnostics": patch
"omop-code-mapper": patch
"omop-table1": patch
---

Fix OMOP engine bugs from 26-app live QA (disclosure birth-year generalization consistency and vocabulary UUID false positive, propensity 1:1 caliper matching balance on asymmetric cohorts, SCCS per-arm zero-event handling, code mapper unmapped/rare/specimen-qualifier cleanup, vocab seed validation, OHDSI ingredient-only drug_era rollup, sentence-ending street address redaction, MIMIC source-scan heuristics, raw integer ID/year rendering) and add pinned OMOP clinical-examples-v4 datasets (PhysioNet MIMIC-IV Demo OMOP DQD JSON, precomputed Achilles and CohortDiagnostics CSV bundles, and expanded MIMIC lab measurement concepts).
