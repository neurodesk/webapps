---
"laynii": patch
"@neurodesk/laynii": patch
---

Preserve layers containing ±Inf signal values in `parseProfileText` and plot laminar profiles by `row.layer` against the maximum layer number so affected layers leave clean gaps instead of being dropped or mislabeled; distinguish NaN vs ±Inf warnings; instantiate a fresh WASM module per runner call; fix `exactLayerCounts` truncation/mask scaling, `ndim=2`, NIfTI-2, and 64-bit integer header handling; emit dot-free `-output` stems in native CLI provenance; avoid redundant main-thread rim validation; and update `apps/laynii/AGENTS.md` and `docs/quality/laynii-native-parity.md`.
