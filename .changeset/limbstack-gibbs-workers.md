---
"@neurodesk/degibbs": patch
"degibbs": patch
"limbstack": patch
---

LimbStack removes Gibbs ringing on up to four workers instead of one thread, with the same results. The Degibbs app and LimbStack now share the worker pool in `@neurodesk/degibbs/pool`.
