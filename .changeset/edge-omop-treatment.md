---
"@neurodesk/omop-core": patch
"omop-treatment-pathways": patch
"omop-oncology": patch
"omop-synthetic-gen": patch
"omop-utilization": patch
"omop-era-builder": patch
"omop-dose-profiler": patch
"omop-strategus-studio": patch
"omop-propensity": patch
"omop-sccs": patch
---

Fix edge-case accuracy, ID preservation, validation, and transparent reporting across OMOP treatment, utilization, era, dosing, Strategus, synthetic generation, propensity, and SCCS workflows:

- Treatment Pathways: attribute combination drug products to every matching seed ingredient regardless of input order.
- Oncology Episodes: preserve 64-bit `drug_exposure_id` and `episode_id` values without precision loss, share active standard Drug Ingredient selection with Era Builder (falling back to blank `standard_concept`/`domain_id` only when no active Drug ingredient carries them), and warn when `concept_ancestor` is loaded without a usable `concept` table.
- Synthetic OMOP Generator: report per-person browser row-budget caps and affected patient counts in the summary cards, notes, table CSV, vocabulary JSON, and `cdm_source.csv`.
- Utilization Profiler: restrict `observation_period` person-time to persons in `person` when loaded and report excluded orphan periods.
- Era Builder: set null `condition_end_date` to `condition_start_date + 1 day` per OHDSI `condition_era` SQL, and warn visibly when `rollupToIngredient` is enabled without a usable `concept_ancestor` table.
- Dose Profiler: avoid multiplying `%` concentrations by quantity/days (report as `quantity_rate` instead and exclude `quantity_rate` from "Drugs with Dose").
- Strategus Studio: match the exported R script's JSON filename to the downloaded governed specification file via a single `specFilename` source, and validate CohortIncidence `irDesign` `targetDefs`, `outcomeDefs`, and `timeAtRiskDefs` membership and ordering.
- Propensity & Balance: display `—` and warn when matching retains zero pairs instead of reporting `0.000` post-matching SMD.
- Self-Controlled Case Series: refuse risk windows that end before they start across all case exposures (taking exposure length into account and suppressing counts as `<k` or `[suppressed]` when small-cell protected) and warn when a subset of shorter exposures is omitted.
