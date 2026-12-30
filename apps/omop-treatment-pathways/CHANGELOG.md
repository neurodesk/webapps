# omop-treatment-pathways

## 0.2.20261230

### Minor Changes

- 31e2913: Add the SciGet OMOP Webapps catalogue (`omopapps.sciget.org`), shared `@neurodesk/omop-core` package, and 18 OMOP CDM v5.3/v5.4 applications covering Phase 1 (OMOP CDM Inspector, OMOP Data Quality, Concept Set Explorer, OMOP Cohort Builder, Patient Timeline Viewer, Cohort Table 1 & Features), Phase 2 (Source Schema Scanner, Code Mapping Reviewer, Achilles Explorer, Cohort Diagnostics, Drug & Condition Eras, Propensity & Balance, Privacy & Disclosure Audit), and Phase 3 (Treatment Pathways, Self-Controlled Case Series, Patient-Level Prediction, Network Meta & Calibration, Measurement & Unit Auditor) with pinned OHDSI Eunomia, PhysioNet MIMIC-IV Clinical Demo v2.2, and OHDSI EmpiricalCalibration (Schuemie 2018) reference examples plus DuckDB-WASM Parquet support.

### Patch Changes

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
