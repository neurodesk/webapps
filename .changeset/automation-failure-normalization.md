---
"@neurodesk/webapp-components": patch
---

Normalize automation failure snapshots in `registerAppAutomation` with a shared `failureFrom` helper so uncloneable `candidates` or null-prototype thrown values preserve the original failure message instead of raising a secondary `DataCloneError` or unhandled rejection.
