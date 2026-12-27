---
"elastix": patch
"@neurodesk/elastix": patch
"n4": patch
"@neurodesk/n4": patch
"@neurodesk/edgereg": patch
"fireants": patch
"@neurodesk/fireants": patch
---

Elastix and N4 now use the viewer's image coordinates when NIfTI headers disagree and explain when a sheared image needs resampling. N4 and FireANTs stop oversized gzip files and explain damaged input. EdgeReg warns when a better-scoring mask placement differs by at least one voxel but the original alignment is kept. FireANTs separates shear from rotation, retries mirrored or collapsed registrations and warns if the problem persists.
