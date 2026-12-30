---
"@neurodesk/datascience-core": patch
"@neurodesk/omop-core": patch
"@neurodesk/genomics-core": patch
"@neurodesk/analysis-workspace": patch
---

Reduce startup JavaScript. Data Science apps no longer bundle the CSV parser on the main thread and fetch the SVG writer only on SVG export. Genomics input previewers load per file type. Settings validation in the Data Science and OMOP workspaces loads on first use. Apps that only download files import the narrow download module.
