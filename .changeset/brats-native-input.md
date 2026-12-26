---
"aurora": minor
"gliomoda": minor
"@neurodesk/aurora": minor
"@neurodesk/gliomoda": minor
"@neurodesk/brats-preprocess": minor
---

Add native full-head MRI preprocessing (two-pass composed rigid SRI24 alignment, SynthStrip/MindGrab/BET skull stripping, calibrated anatomical QC, unified NIfTI orientation handling, and native-grid probability back-projection) to AURORA and GlioMODA CLIs and web apps via the shared `@neurodesk/brats-preprocess` package, plus GlioMODA's `--sequences` CLI/scanner sequence-set contract.
