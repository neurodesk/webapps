---
"openads": patch
"@neurodesk/openads": patch
---

Fix three issues in OpenADS (`apps/openads` and `@neurodesk/openads` CLI):

- Use the actual diffusion b-value (from exact-stem `.bval` or BIDS `.json` sidecars — including those written by `dcm2niix` — or explicit `--b-value`/`--b0-value` flags and browser fields) and compute `ADC = ln(S_low / S_high) / (b_high - b_low)` instead of silently assuming `b = 1000`. Refuse missing, conflicting, or ambiguous b-values, record b-value provenance (including `assumed 0` when low-b is omitted for a separate `b0` scan), and continue accepting pre-computed ADC maps without a b-value.
- Fix the CLI radiological text report (`*_radiological_report.txt`), which previously wrote `[object Object]` instead of the formatted report text.
- Display a shared false-detection and research-use notice in the web app results, text/JSON reports, and CLI output for both empty and non-empty masks.
