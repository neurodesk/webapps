---
"@neurodesk/runtime-support": patch
"@neurodesk/omop-core": patch
"@neurodesk/datascience-core": patch
"@neurodesk/webapp-components": patch
"ceph-tracer": patch
"pipeline-builder": patch
"omop-utilization": patch
"omop-survival": patch
---

Speed up webapp loads and analysis workflows: cache content-addressed shared styles and chunks immutably with bounded stale-while-revalidate caching on bundled assets; move `coi-serviceworker` navigation manifest prefetch and client persistence off the critical navigation path using `waitUntil`; fix OMOP `allowedTables` ZIP filtering and table completeness for Utilization and Survival; prewarm Pyodide in the background after Data Science table previews; aggregate the Pipeline Builder catalog into a single `neuroflow-catalog.json` request; encode Ceph Tracer annotated PNGs in a Web Worker; and lazily load `NiftiUtils` inside automation NIfTI probing.
