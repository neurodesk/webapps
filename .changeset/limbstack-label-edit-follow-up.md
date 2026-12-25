---
"@neurodesk/limbstack": patch
"limbstack": patch
---

Applying a muscle label edit now respects the "Track muscle fibres" option: when it is unchecked, LimbStack updates the labels and muscle metrics without tracking fibres or adding tract files, updates the status bar accordingly, and disables "Re-run tractography" until fibre tracking is turned back on. Erased muscles stay listed in the label editor with their original names and colours while that label edit is in use, so you can paint them back under their own names, and uploaded label maps keep their detected label space across edits. Muscle labels whose header offset differs from the stitched FSE by float32 rounding, including the built-in calf example, now open in the label editor.
