---
"@neurodesk/limbstack": patch
"limbstack": patch
---

Muscle label edits now stay in use for later runs of the same study, as body mask edits already did. Before, pressing Process limb stacks or applying a body mask edit replaced them with the original labels, and cancelling the re-tracking discarded them. The status bar says that they are kept after a cancelled or failed re-tracking. If you change the muscle segmentation setting or the added files, or switch to or from the arm, the next run does not use the edits and says so. Masks whose names contain words such as `registered` or `axial`, for example `GM_L_registered`, are now recognised as left or right.
