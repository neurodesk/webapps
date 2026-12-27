---
"elastix": patch
"@neurodesk/elastix": patch
"n4": patch
"@neurodesk/n4": patch
"@neurodesk/edgereg": patch
"@neurodesk/fireants": patch
---

Elastix and N4 now use the viewer's image coordinates when NIfTI headers disagree and explain when a sheared image needs resampling. N4 and FireANTs stop oversized gzip files and explain damaged input. EdgeReg warns when it keeps a mask placement despite a better score from the other starting position. FireANTs separates shear from rotation when deciding whether to retry registration.
