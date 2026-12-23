---
"@neurodesk/datascience-core": patch
"agreement-analysis": patch
"anomaly-detection": patch
"anova": patch
"bootstrap-explorer": patch
"contingency-tables": patch
"dbscan": patch
"forecast-studio": patch
"group-comparison": patch
"logistic-regression": patch
"missing-data": patch
"mixed-effects": patch
"model-benchmark": patch
"outlier-check": patch
"power-calculator": patch
"reliability-analysis": patch
"signal-explorer": patch
"survival-analysis": patch
---

Keep a persistent Pyodide worker warm across runs in `@neurodesk/datascience-core` (eliminating 12–47 s cold boots on repeated runs while terminating only on busy cancel, worker crash, or pagehide), exclude target/group columns from `Select all` with client-side distinct-column checks, surface user-facing field validation errors via `showFieldError()`, add multi-table input preview switching for `table-join` and `table-stack`, list converted non-CSV files first and log their filenames in `format-converter`, and fix plotting/inspection issues across `figures.js` and `charts.js` (nice rounded ticks, zero-aligned residual axes, non-negative all-zero bar charts, untruncated bar labels, distinct Group/Cluster heatmap palettes and legends, Kaplan–Meier `[0, 1]` y-axis with `+` censoring ticks, ARIMA 95% prediction interval bands, bar error bars, 34+ node radial network labels, confusion matrix visualization, and hover/keyboard hit regions).

Fix app-specific issues in `reliability-analysis` (clean numeric ICC validation, visible `#featuresSection` in Cronbach alpha mode, and plots for all three measures), `signal-explorer` (apply bandpass filter before Spectrum and `Peak Hz`), `survival-analysis` (lazy `PHReg` import and `numpy`-only loading for Kaplan–Meier), `anova` (numeric factor sorting and One-way note/control visibility), `contingency-tables` (category-pair x-axis labels and integer ticks), `group-comparison` (hide unused selectors and plot Mean ± SD / Median IQR), `bootstrap-explorer` (hide Group in Mean/Median and validate 2-group Permutation client-side), `dbscan` (raw physical plot coordinates and cluster/noise legend), `forecast-studio` (plot ARIMA 95% prediction bands and hide ARIMA orders under Holt), `power-calculator` (smooth multi-resolution curve for large planned sample sizes), `mixed-effects` (report `z`, `p`, and 95% CI in fixed-effects table), and sibling plot metadata (`missing-data`, `outlier-check`, `model-benchmark`, `anomaly-detection`, `agreement-analysis`, `logistic-regression`).
