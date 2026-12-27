---
"openads": patch
"@neurodesk/openads": patch
---

Fix three issues in OpenADS (`apps/openads` and `@neurodesk/openads` CLI):

- Use the actual diffusion b-value (from `.bval`, BIDS `.json` `DiffusionBValue`, DICOM header tags, or explicit `--b-value`/`--b0-value` flags and browser fields) and compute `ADC = ln(S_low / S_high) / (b_high - b_low)` instead of silently assuming `b = 1000`. Refuse to compute ADC from DWI + b0 when no b-value is known, while continuing to accept pre-computed ADC maps without a b-value.
- Fix the CLI radiological text report (`*_radiological_report.txt`), which previously wrote `[object Object]` instead of the formatted report text.
- Display a shared false-detection and research-use notice in the web app results, text/JSON reports, and CLI output for both empty and non-empty masks.
