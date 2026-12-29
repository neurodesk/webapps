---
"aurora": patch
"gliomoda": patch
"@neurodesk/aurora": patch
"@neurodesk/gliomoda": patch
"@neurodesk/brats-preprocess": patch
---

Show the same full analysis-scope and research-use notice on every AURORA and GlioMODA result (browser UI, automation reports, CLI `qc-report.json` `notices`, and CLI stdout), including atlas-bypass and `--skull-strip none` runs: "Only tissue inside the extracted brain is analysed. Tumours at the skull base or outside the brain, and very small tumours, can be missed. Check the brain mask. An empty result does not exclude disease. Research use only, not for diagnosis."
