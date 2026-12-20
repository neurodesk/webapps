---
"@neurodesk/webapp-components": patch
"@neurodesk/dental-core": patch
"block-map": patch
"brain2print": patch
"ceph-ai": patch
"coverage-qc": patch
"eeg-explorer": patch
"fastprep": patch
"fnirs-explorer": patch
"implant-planner": patch
"interval-tools": patch
"mri2vid": patch
"periapical-cbct": patch
"plasmid-verify": patch
"read-mapper": patch
"syncro": patch
"tree-view": patch
"variant-effects": patch
---

Fix 9 UI and example-workflow bugs surfaced by catalog-wide browser testing: preserve `.nd-btn-primary` hover contrast outside `.nd-section-content` (`zarro`), cap `.nd-viewer-legend` height with vertical scrolling (`limbstack`), return `depth` from `extractOrthoSlice()` (`dental-segmentator`), theme standalone `mri2vid` builds, add interactive WebGPU-to-WASM startup fallback in `syncro`, adopt `ProgressManager` + cancellation and remove legacy step numbers in `brain2print`, remove inert viewer tabs and blank-canvas flash on dataset load in `fastprep`, remove the internal `crestMmJson` leak from interactive `implant-planner` errors, and replace undefined `nd-checkbox`/`nd-checkbox-label` classes with `nd-check` across 11 apps.
