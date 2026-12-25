# GlioMODA app notes

- Engine and model manifest live in `packages/gliomoda` and `models/gliomoda.manifest.json`.
- Native full-head preprocessing (multi-sequence rigid co-registration to the centre sequence `t1c → t1n → t2f → t2w`, rigid SRI24 alignment via single composed transform with `@neurodesk/greedy`, skull stripping with SynthStrip / MindGrab / BET, and native-grid probability back-projection) lives in the shared `@neurodesk/brats-preprocess` package; do not copy preprocessing logic into `apps/gliomoda` or `packages/gliomoda`.
- In `--preprocess auto` (default), inputs already on the 240 × 240 × 155 1 mm cardinal SRI24 grid AND skull-stripped bypass preprocessing for byte-identical regression; skull-on SRI24 inputs, off-grid inputs, or mismatched-affine multi-sequence inputs run preprocessing and map probabilities back to the centre sequence's native grid. `--preprocess never` enforces strict atlas-grid refusal.
- Keep `app_scoped_runtime_families: [ort-web-asyncify]`, `isolationFallback()`, `betAssets()`, and `mindgrabAssets()` + `mindgrabFromAssetPath()` so threaded WASM, WebGPU, BET, MindGrab and SynthStrip all work in isolated and fallback contexts.
