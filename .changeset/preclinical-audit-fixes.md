---
"brkraw": patch
"rodent-atlas": patch
"cardiac-cine": patch
---

Fix preclinical webapp audit defects: auto-preview the selected Bruker scan immediately after loading a study ZIP and clear/refresh stale NiiVue volumes on scan, slice-pack, or orientation changes in `brkraw`; include official Allen Mouse Brain CCFv3 acronyms and structure names alongside numeric IDs in `rodent-atlas` outputs/charts and overlay `Transferred atlas` onto the subject mouse MRI; and display `"—"` instead of blank `""` for unavailable Cardiac Output in `cardiac-cine` when heart rate is omitted.
