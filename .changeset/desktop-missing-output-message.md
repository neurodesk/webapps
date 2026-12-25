---
"@neurodesk/desktop": patch
---

When a batch job without an automation contract reaches its time limit while it waits for its outputs, the error now says how many arrived. Before, it could say only that the job timed out or that the operation was aborted.
