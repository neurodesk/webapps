# SciGet Data Science

The [Data Science catalogue](../../docs/architecture/catalogue-sites.md) covers a
range of table workflows. Each app runs on a CPU in a browser worker.
Under **Output**, choose **Open in another webapp** to send one result table
to an app on the same site. This preserves the original cell text. Download
any other results before leaving. CSV downloads retain their protection
against spreadsheet formulas. The JSON summary records the input name,
app version, settings, row counts and method-specific results.

| Task | App | Result |
| --- | --- | --- |
| Audit a file before analysis | Table Profile | Types, distinct and missing counts, quartiles, sample deviations and duplicate row count |
| Tidy records | Table Cleaner | Optional whitespace trimming, normalized headers, removal of incomplete rows and exact duplicates |
| Make measurements comparable | Feature Scaling | Sample z-scores or min–max scaling and the parameters for each feature |
| Compare categories | Group Summary | Counts, missing values, mean, sample deviation and five-number summary by group |
| Inspect a distribution | Histogram | Equal-width bin bounds, counts and fractions, with manual or Sturges bin count |
| Investigate extremes | Outlier Check | Per-row flags and adjustable interquartile range fences |
| Measure pairwise relationships | Correlation Matrix | Pearson or Spearman correlations with average ranks for ties |
| Fit one predictor | Linear Regression | Least squares line with intercept, fitted values, residuals, R² and root mean squared error |
| Examine variation | PCA Explorer | First two scores, axis weights, centring and scaling parameters and variance fractions |
| Partition observations | K-Means | Cluster assignments, sizes, centres in original units and within-cluster sum of squares |

## Example workflow

Load Palmer Penguins in Table Profile. The 344 observations include 342
measured bill lengths. In Group Summary, compare bill length by recorded
sex. In Heatmap Studio, the same table opens with four body measurements
and species as the annotation. The measurements determine the clusters.
Use the species labels to inspect the result. Cluster numbers are arbitrary.

The shared picker applies the example's `automation.parameters` to the parsed
columns before enabling analysis. This lets browser agents and people start
with the same settings. See [study sources and examples](../../docs/quality/datascience.md).

## Table and method conventions

- Use one UTF-8 file with unique column names; blank headers are named
  `column_1`, `column_2`, and so on, Excel `sep=` directives are skipped, and
  semicolon-delimited CSVs (including European decimal commas and thousands
  dots) are detected automatically. The limits are 16 MiB,
  100,000 data rows, 256 columns and one million data cells. A multivariate
  analysis selects up to 32 numeric features by default, skipping ID labels,
  blank-header sequential row indices (`0..n-1` or `1..n`), unique `rank`
  columns, zero-padded integer codes and mostly missing columns. Review the
  selection before fitting.
- Empty or whitespace-only cells, `NA`, `N/A`, `NaN`, `null` and `?` are
  missing, ignoring case. In one-column files, each blank record after the
  header counts as missing, including trailing blank records. A column is
  numeric if at least one measurement is present and all present values are
  finite decimal numbers. Original fields stay strings until selected for
  calculation. CSV export protects spreadsheet readers from formula-like text.
- Summaries and scaling use available values per column. Quartiles interpolate
  at zero-based sorted position `p × (n − 1)`. Correlation, regression, PCA and
  clustering use rows complete across the chosen features. Row annotations
  preserve input order and leave skipped measurements blank.
- PCA diagonalizes the sample covariance matrix after centring and optional
  standardization. K-Means starts with the first complete observation, then
  chooses successive points farthest from their nearest centre. Input order
  breaks ties. The plot uses the first two features and the fit uses all
  selected features. Empty clusters stop the analysis. If membership still
  changes after 100 iterations, the last partition is marked provisional,
  with `converged: false` in the summary.
- Tables in the viewer are previews. Download CSV for all rows at full
  precision and PNG for charts. Exports can contain original identifiers.

The shared package handles parsing, rendering, worker lifetime and downloads.
Each app owns its method in `src/analysis.js` and its automation contract in
`automation.json`. The browser and automation use the same analysis worker.
