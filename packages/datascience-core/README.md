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

Load the synthetic coordinates in Table Profile. The 120 rows contain two
numeric coordinates, an identifier and a group label. In Group Summary, choose
the same example to compare the first coordinate across the three groups.
In K-Means, use the two coordinates and three clusters. The group label stays
in the output for comparison and does not enter the fit. Cluster numbers are
arbitrary. The synthetic examples exercise the workflow and provide no evidence
about predictive performance on independent observations.

## Table and method conventions

- Use one UTF-8 file with unique, nonempty headers. The limits are 16 MiB,
  100,000 data rows, 256 columns and one million data cells. A multivariate
  analysis selects the first 32 numeric features by default, skipping ID
  labels and zero-padded integer codes. Review the selection before fitting.
- Empty or whitespace-only cells, `NA`, `N/A`, `NaN` and `null` are missing,
  ignoring case. In one-column files, each blank record after the header
  counts as missing, including trailing blank records. A column is numeric if at least one measurement is present
  and all present values are finite decimal numbers. Original fields stay
  strings until selected for calculation. CSV export protects spreadsheet
  readers from formula-like text.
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
