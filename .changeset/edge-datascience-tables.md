---
"@neurodesk/datascience-core": patch
"pivot-tables": patch
"data-wrangler": patch
"network-explorer": patch
---

Improve shared table parsing, column defaults, workspace controls, chart axis labels and Python package error reporting across Data Science apps:

- Detect semicolon-separated CSV files (including decimal commas) and name blank headers such as R `write.csv()` and pandas `to_csv()` index columns.
- Treat `?` as missing in JS and Python table analysis, log almost-numeric text columns, and leave identifier columns (`rownames`, `Unnamed: 0`, `rank`, sequential `0..n-1`/`1..n`) and mostly-missing numeric columns unchecked by default while naming the worst-missing column when complete rows are insufficient.
- Preserve valid method choices (`Summary`, `Calculation`, colour) across manual table loads, reset `Filter`/`Rename` when the active column changes, and re-tick an auto-excluded predictor when the target or group column changes.
- Support adding multi-table inputs one at a time, swapping table order, and preferring shared key columns with value overlap in Table Join.
- Format ISO-8601 timestamp and shared-prefix chart axis labels so tick labels stay readable, and collect full Pyodide package load errors with retry guidance.
- In Pivot Tables, report excluded rows and add an option to treat `NA`, `N/A`, `NaN` and `null` as literal categories.
- In Data Wrangler, compare `Equals` numerically on numeric columns and by trimmed text otherwise.
- In Network Explorer, prefer `Source`/`Target` and value-overlapping columns, trim node whitespace, keep literal `NA` node names, and report skipped rows.
