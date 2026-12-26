---
"@neurodesk/omop-core": patch
---

Fix OMOP file loading, date handling, and shared workspace behaviour across the OMOP catalogue:

- **Duplicate and sharded tables:** Append disjoint matching-header table shards (such as split `part1/` and `part2/` exports), skip identical duplicate rows or files without doubling counts, warn clearly on conflicting primary keys across files, refuse loading multiple separate ZIP archives that contain overlapping OMOP tables, and surface loader warnings in the workspace report, technical log, status bar, and exported summary JSON.
- **Delimiters and encodings:** Detect semicolon (`;`) and pipe (`|`) delimiters as well as UTF-16LE/BE (with or without BOM) and UTF-8 BOM files, and refuse recognized OMOP tables whose headers parse as a single unreadable column.
- **Sodium (`Na`) and UCUM units:** Preserve exact `Na` (sodium), quoted `"NA"`, and vocabulary-table `NA` codes in text/code columns while treating all `NA` spellings in ID, date, numeric, and flag columns (and bare `NA` in clinical text columns) as missing, and include `concept_code` in `buildConceptLookup` so `unit_concept_id` resolves against loaded `concept.csv` when `unit_source_value` is empty.
- **Non-ISO and unreadable dates:** Normalize unambiguous non-ISO dates (such as `M/D/YYYY`, `D/M/YYYY`, `YYYY/MM/DD`, and `DD-MON-YYYY`) on OMOP tables with a visible warning, and report ambiguous or unreadable date columns by format shape and count without guessing or echoing row-level values.
- **Workspace settings and error messages:** Keep user-edited settings intact when loading local files, and keep loaded file names visible in local error messages while continuing to redact patient IDs.
