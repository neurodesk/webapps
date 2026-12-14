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

The ten small teaching tables come from [the example generator](../../scripts/examples/datascience.py)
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
- Blank fields, NA, N/A, NaN and null count as missing measurements.
  Table Join can match the last four as literal codes. Direct transfers pass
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
