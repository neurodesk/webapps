---
"@neurodesk/limbstack": patch
"limbstack": patch
---

Mask edits are no longer lost: while an edit is open, a run, download, new study or TractStudio handoff cannot start until you apply or cancel it. Left and right masks of one muscle, such as `left_GM` and `right_GM`, now give separate results (`GM_L`, `GM_R`) instead of overwriting each other. Loading a new study now clears the report, tracts and pending result views of the previous one.
