# AURORA app notes

- Engine and model manifest live in `packages/aurora` and `models/aurora.manifest.json`.
- Native full-head preprocessing (rigid SRI24 alignment with `@neurodesk/greedy`, skull stripping with SynthStrip / MindGrab / BET via `@neurodesk/synthstrip` and `@neurodesk/brain-extraction`, and native-grid probability back-projection) lives in the shared `@neurodesk/brats-preprocess` package; do not duplicate preprocessing logic inside `apps/aurora` or `packages/aurora`.
- In `--preprocess auto` (default), inputs already on the 240 × 240 × 155 1 mm cardinal SRI24 grid AND skull-stripped bypass preprocessing for byte-identical regression; skull-on SRI24 inputs and off-grid inputs are preprocessed and mapped back to the native input grid. `--preprocess never` enforces strict atlas-grid refusal.
- MONAI `BasicUNet` expects nibabel `(X, Y, Z)` tensor order (`roi_size = [192, 192, 32]`), unlike nnU-Net's `(Z, Y, X)`; preserve the axis reordering in `packages/aurora/src/pipeline.js`.
- Preserve upstream's two independent sigmoid channels (label `1` peritumoral oedema, label `2` metastasis enhancing + necrosis overwriting `1`) and deterministic `tta = false` baseline.
- Keep `app_scoped_runtime_families: [ort-web-asyncify]`, `isolationFallback()`, `betAssets()`, and `mindgrabAssets()` + `mindgrabFromAssetPath()` so threaded WASM, WebGPU, BET, MindGrab and SynthStrip all work in isolated and fallback contexts.
