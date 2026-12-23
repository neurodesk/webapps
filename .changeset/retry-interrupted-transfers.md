---
"@neurodesk/webapp-components": patch
---

Automatically retry stalled (`TimeoutError`) and mid-body interrupted example downloads in `fetchModel` and `nd-example-selector` (`transferRetries: TRANSFER_RETRIES`), while preserving immediate errors on HTTP status failures, pre-header network refusals, integrity mismatches, and caller aborts.
