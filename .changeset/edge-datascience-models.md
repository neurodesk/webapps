---
"@neurodesk/datascience-core": patch
"mixed-effects": patch
"bootstrap-explorer": patch
"survival-analysis": patch
"multiple-regression": patch
"logistic-regression": patch
"reliability-analysis": patch
"forecast-studio": patch
"k-means": patch
"feature-selection": patch
"synthetic-data": patch
"nearest-neighbours": patch
---

Improve numerical reliability and diagnostics across Data Science statistical and modelling apps:

- **Mixed Effects Models:** Profile the 1D REML variance ratio directly instead of relying on local optimizers that can stall far from the optimum or report false singular-covariance warnings, and warn when near-zero residual variance reaches the upper optimization limit.
- **Bootstrap Explorer:** Scale the permutation tie tolerance to the magnitude of the measurements so tied splits on offset values are counted accurately.
- **Survival Analysis:** Use a floating-point tolerance when finding the Kaplan–Meier median at 0.5 survival, and standardize Cox regression predictors before fitting so large-scale covariates converge reliably.
- **Multiple Regression & Logistic Regression:** Centre and scale predictors before checking rank (with a rounding-aware singular-value tolerance) and fitting, then transform coefficients, standard errors and intervals back to original units so full-rank predictors on very different scales are accepted while collinear pairs are still rejected.
- **Reliability Analysis:** Normalize trailing `.0` on integer Cohen's kappa labels cell by cell (preserving distinct codes such as `1.1` vs `1.10` and `01` vs `1`) and warn when two raters share no matching category labels.
- **Forecast Studio:** Fit Holt smoothing on a standardized series from multiple starting values and keep the lowest SSE so oscillatory or large-scale series converge to a better fit.
- **K-Means:** Use seeded k-means++ restarts (up to ten, reduced for very large tables) with per-restart progress reporting keeping the lowest inertia, show inertia in the summary cards, and warn when a cluster contains only one row.
- **Feature Selection:** Leave constant numeric columns unchecked at load and skip any constant columns passed during analysis with a clear notice (refusing only when all selected features are constant).
- **Synthetic Data Generator & Plot Sampling:** Use deterministic stratified sampling for large scatter plots so alternating groups do not disappear, keep exported filenames prefixed with `generated_` even when a reference table is loaded, and show a numeric distribution comparison table when a reference table is loaded.
- **K-Nearest Neighbours:** Check the neighbour count against the training split size and show a clear message instead of the raw library error.
