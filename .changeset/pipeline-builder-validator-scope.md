---
"pipeline-builder": patch
---

Scope NeuroFlow WASM validation in `pipeline-builder` to the subset of catalog tools referenced by the workflow's steps, eliminating O(total-catalog-size) JSON reparsing on every step edit and binding check.
