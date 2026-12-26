# Data Science workflows

The Data Science catalogue groups table preparation, exploratory plots, statistical
models, machine learning and scientific analysis. Cohort Explorer also appears
here for longitudinal measurements. The registry lists which sites serve each
app. Each app's automation contract records its inputs, parameters and outputs.

## Examples and reference checks

The ten original table apps start with the [Palmer Penguins study](public-measurements.md).
They also include the UNC growth study. In Table Cleaner, choose the growth
study, run the default cleaning settings, then select Cohort Explorer under
**Open CSV in another app**. The four visits each contain 27 participants.

Agreement Analysis uses [OSC-AUS-BPM v2](https://doi.org/10.5281/zenodo.20627164)
by Kauzlaričová et al. (2026), [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/).
Both methods measured systolic blood pressure during the same cuff cycle.
The [preparation script](../../scripts/examples/osc-aus-bpm.py) selects each
participant's earliest pair using the study's shifted timestamps. It sorts the
247 pairs by value and exports only the two readings in mmHg. To reproduce the
[pinned CSV](https://huggingface.co/datasets/neurodeskorg/webapps/tree/292386e89ec99520a2b05986ed8dcf8181bd587a/datascience/osc-aus-bpm-v2),
run `python3 scripts/examples/osc-aus-bpm.py "$TMPDIR/systolic.csv"`.

The mean oscillometric minus auscultatory difference is 2.61943 mmHg.
The limits of agreement are −9.39817 and 14.63703 mmHg using 1.96 sample
standard deviations on either side of the mean. The observer's reading is a
comparator. These results alone cannot establish clinical interchangeability.

### Public table studies

The [pinned tables and attribution](https://huggingface.co/datasets/neurodeskorg/webapps/tree/db2a49b80e6c3b2bece35209f8fe1a15625579d2/datascience/table-studies-v1)
support 22 more workflows. Selecting a study applies the same columns and settings
as the browser automation contract. The examples illustrate the methods on
particular observations. They cannot establish clinical performance.

- **Palmer Penguins** (Gorman et al., [CC0](https://allisonhorst.github.io/palmerpenguins/)).
  Heatmap Studio, DBSCAN, Hierarchical Clustering, Anomaly Detection, t-SNE,
  UMAP, PCA Explorer and K-Means use the four body measurements (excluding
  survey `year`). There are 342 complete rows. Contingency Tables uses the 333
  observations with recorded species and sex. Group Comparison and Bootstrap
  Explorer use the 152 Adélie records (`adelie.csv`) to compare body mass by
  sex within one species. ANOVA, Data Wrangler, Pivot Tables, Scatter Explorer
  and Distribution Plots also default to Palmer Penguins for multi-group,
  multi-variable exploration (ANOVA keeps the UNC growth study as a secondary
  repeated-measures example). Missing cells stay missing.
- **[Wisconsin Diagnostic](https://doi.org/10.24432/C5DW2B)** (Wolberg et al.,
  1993, UCI, [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/)).
  Remove sample IDs. Retain the means of radius, texture and smoothness.
  The outcome is 0 for benign and 1 for malignant. Logistic Regression
  fits all 569 observations. The five classifiers reserve 143 for testing
  with a stratified split and seed 42. Feature Selection uses only the other
  426. Model Benchmark compares four estimators on five shared folds.
  ROC Explorer uses out-of-fold probabilities from five stratified folds.
  Fit the scaler and logistic regression separately inside each training fold.
  The resulting ROC area is about 0.9791.
- **[Bike Sharing](https://doi.org/10.24432/C5W894)** (Fanaee-T, 2013, UCI,
  [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/)). Multiple
  Regression predicts daily rentals (`cnt`) from `temp`, `hum`, `windspeed`
  and `workingday` in `bikes-2011.csv`. Chart Studio plots the 731 sequential
  daily rental counts in `rentals.csv`. Table Join
  matches daily counts with normalised weather observations by date. Table
  Stack combines the 365 and 366 days of 2011 and 2012. Time Series fits a
  seven-day period to the uninterrupted counts. Forecast Studio uses the
  first 717 days in thousands of rentals for numerical stability. Multiply
  its 14 Holt forecasts by 1,000 and compare them with the final 14 daily
  counts in `rentals.csv`. The mean absolute error is about 2,543 rentals
  per day. Repeating the last training week twice yields about 2,522.
- **[Heart Failure Clinical Records](https://doi.org/10.24432/C5Z89R)** (UCI,
  2020, [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/)).
  Survival Analysis uses only days of follow-up and event status, sorted
  by time. The Kaplan–Meier curve has 96 deaths and 203 censored observations
  at 148 distinct times. It never reaches the median. Cox regression starts
  off because the example has no predictors.

To reproduce the files, use the Python versions below and run
`OPENBLAS_NUM_THREADS=1 OMP_NUM_THREADS=1 python3 scripts/examples/table-studies.py "$TMPDIR/table-studies"`.
The [preparation script](../../scripts/examples/table-studies.py) verifies each
source digest before extracting any values. Compare the output hashes with
the app manifests.

### Networks, signals, reliability and meta-analysis

The [public study notes](public-studies.md) describe the karate club network,
the MHEALTH walking interval, two PSG-IPA sleep scorers and the 13 BCG trials.
Each menu item selects its source columns and analysis settings. The automated
checks compare the exported tables and summaries with the reference values.

### Other teaching examples

The original small teaching tables come from [the example generator](../../scripts/examples/datascience.py)
with seed 1729. Their [pinned revision](https://huggingface.co/datasets/neurodeskorg/webapps/tree/570041257fca63b60229475082dadd4131d4fa85/datascience/starter-v1)
also supplies Pipeline Builder's four-step measurement workflow in the
`pipeline-builder/examples` directory. Regenerate the tables outside the
repository with `python3 scripts/examples/datascience.py "$TMPDIR/datascience-examples"`.
They exercise the software and carry no evidence of model performance on new data.

For a real repeated-measures example, use the [UNC growth study](analysis-examples.md)
in Mixed Effects or Cohort Explorer. It contains 108 observations on 27 subjects.
Use `subject` for the grouping column, `visit` for age in years and
`distance_mm` for distance in millimetres. In ANOVA, select repeated measures
with visit as the condition and subject as the second field. Each subject
contributes once at each age. An ordinary one-way comparison would ignore the
correlation of measurements within a subject.

The browser tests import pinned data, check a reference statistic and row count,
then download the CSV and JSON report. Apps with a figure also export an SVG.
Additional tests cover data transfers, spreadsheet protection, typed Parquet,
Excel cells, projection, saved settings and figure formats.

Run the [native reference tests](../../packages/datascience-core/test/reference.py)
with Python 3.12, NumPy 2.0.2, SciPy 1.14.1, pandas 2.2.3, statsmodels 0.14.4
and scikit-learn 1.5.2. These use the worker sources directly and need no
network access once those packages are installed.

```sh
OPENBLAS_NUM_THREADS=1 OMP_NUM_THREADS=1 python3 packages/datascience-core/test/reference.py
OPENBLAS_NUM_THREADS=1 OMP_NUM_THREADS=1 python3 packages/datascience-core/test/edge_models_test.py
pnpm --filter @neurodesk/datascience-core test
pnpm --filter format-converter test:e2e
```

The reference checks cover least squares, Welch's test, repeated measures,
ROC ties and class selection, categorical agreement, survival with tied
events and censoring, offset signals and deep single-linkage trees. All five
prediction tools have checks for reproducible classification and regression,
disjoint training and test records, and agreement between reported metrics
and the exported predictions.

## Data handling and interpretation

- Table operations run in browser workers. Numerical apps load Pyodide 0.27.0
  and the required wheels on demand. The converter uses DuckDB-Wasm and Arrow
  for Parquet and large delimited inputs. First use can require a substantial
  software download. Example and runtime assets are pinned in the offline lock.
- Ordinary UTF-8 CSV and TSV inputs support up to 16 MiB, 100,000 records,
  256 columns and one million cells. Individual algorithms apply smaller
  limits where their memory or time costs grow quickly. Format Converter
  accepts larger flat tables, up to 64 MiB for CSV, TSV and Parquet with
  at most 500,000 records and three million cells. Its Excel reader uses
  the first worksheet and cached formula results. Its outputs represent
  cell values as text and map nulls to empty fields.
- Blank fields, NA, N/A, NaN, null and ? count as missing measurements.
  Table Join, Pivot Tables and Distribution Plots can keep those codes as literal labels. Direct transfers pass
  unmodified labels to another app on the same site. Downloadable CSV and TSV
  files prefix possible formulas with an apostrophe. Browser automation and
  NeuroFlow return that same spreadsheet-safe CSV artifact, including when a
  workflow feeds it to another step. Use the direct app menu to retain exact
  labels such as `+/-` across steps.
- Save settings or a summary JSON to restore parameters in the same app.
  The input table must still supply the named columns. Reports and output
  tables may contain identifiers and original observations.
- Holdout models fit scaling on the training partition. Model Benchmark uses
  the same folds across estimators and fits preprocessing within each fold.
  The random splits assume independent rows. Separate related observations
  by subject or study when constructing an independent evaluation dataset.
  Fit any imputation and feature selection inside the training partition.
- Figures can display a sample for readability. The CSV contains the full
  result table. SVG is vector output. PNG and the image embedded in the
  single-page PDF use a 3200 by 2000 pixel rendering.
