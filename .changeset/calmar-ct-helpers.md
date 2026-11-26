---
"@neurodesk/calmar": patch
---

Add Hounsfield-unit helpers for a CT route: detect whether a volume is in Hounsfield units, cut it to the soft-tissue window the models need, and take skull and air out of a brain mask. Not used by the app or the command line yet.
