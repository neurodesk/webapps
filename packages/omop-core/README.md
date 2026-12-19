# SciGet OMOP

The [OMOP Webapps catalogue](../../docs/architecture/catalogue-sites.md) provides
local-in-browser workflows for OMOP Common Data Model (CDM v5.3 and v5.4) clinical
datasets and portable OHDSI artifacts. All processing runs inside browser Web Workers
without uploading patient records.

| Task | App | Primary Output |
| --- | --- | --- |
| Inventory tables, dates and mapping coverage | OMOP CDM Inspector | Per-table row, person, date, schema-gap and unmapped (`concept_id = 0`) inventory CSV |
| Run Kahn-framework data quality checks | OMOP Data Quality | Conformance, Completeness and Plausibility scorecard CSV + DQD JSON |
| Search vocabularies and resolve concept sets | Concept Set Explorer | Resolved `concept_id` CSV + ATLAS Concept Set JSON |
| Build and audit patient cohorts | OMOP Cohort Builder | Standard OMOP `cohort` CSV, attrition table, DuckDB SQL and Circe JSON |
| Review individual clinical histories | Patient Timeline Viewer | Chronological patient event table CSV + multi-track timeline plot |
| Extract baseline features and Table 1 | Cohort Table 1 & Features | Patient-level feature CSV (handoff-ready for Survival/Logistic apps) + Table 1 SMD CSV |

## Data handling and privacy

- Accepts OMOP CDM ZIP archives, multi-file CSV/TSV/Parquet selections, Local Folder
  Mounts, and OHDSI JSON artifacts (DQD results, ATLAS Concept Sets, Circe definitions).
- CSV and TSV tables parse locally in pure JavaScript; Parquet tables load lazily via
  DuckDB-WASM (`@duckdb/duckdb-wasm@1.30.0`, pinned in the offline lock).
- Aggregate apps support configurable OHDSI small-cell suppression (`minCellCount`).
- CSV downloads apply spreadsheet formula-injection protection; same-site **Open in
  another webapp** transfers preserve original values for downstream statistical tools.
