---
"format-converter": patch
---

Preserve exact digits for JSON integer identifiers above 2^53, accept JSON Lines files, and replace raw JSON and legacy `.xls` parser errors with clear guidance. Speed up large Excel workbook loading, ignore blank trailing columns and rows while naming remaining blank header cells, treat formula cells with empty cached text as empty cells, and format Excel dates and times from their number formats without UTC zone suffixes. Switch DuckDB-Wasm to the exception-handling build, detect the delimiter for large delimited files, and report download or read errors clearly when offline or given damaged input.
