---
"@neurodesk/datascience-core": patch
"pivot-tables": patch
"distribution-plots": patch
"data-wrangler": patch
"network-explorer": patch
"table-join": patch
---

Improve table loading, default settings, charts and error reporting across Data Science apps:

- Detect semicolon-separated CSV files, skip Excel `sep=` headers, convert European decimal commas and thousands dots with visible notices, and name blank headers.
- Treat `?` as missing in table analyses, leave `rownames`, `Unnamed: 0`, unique `rank`, blank-header row indices and mostly missing numeric columns unchecked by default, and name the worst-missing column when too few complete rows remain.
- Keep user-chosen `Summary`, `Calculation` and colour settings across table loads, reset `Filter` and `Rename` when the column changes, and re-tick an auto-excluded predictor when the target or group changes.
- Allow dropping or choosing multi-table inputs one at a time, swapping tables together with their keys, and preferring shared key columns in Table Join.
- Format ISO-8601 timestamp and shared-prefix axis labels cleanly and show full download errors with retry advice when Python packages fail to load.
- Report excluded rows and add a literal-categories option in Pivot Tables and Distribution Plots.
- Compare `Equals` numerically on ordinary numeric columns and by trimmed text on identifiers and text columns in Data Wrangler.
- Prefer `Source`/`Target` and overlapping node columns, trim node whitespace, keep literal `NA` node names, and report skipped rows in Network Explorer.
