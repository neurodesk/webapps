---
"@neurodesk/limbstack": patch
"limbstack": patch
---

Show "Preparing outputs…" in LimbStack while a run writes its files, and report completion only when they can be viewed and downloaded. Results appear sooner because the ZIP bundle is built when you download it instead of on every run, and the inputs of the eddy correction are no longer compressed.
