---
"b1-b0-mapping": patch
"dce-mri": patch
"@neurodesk/b1-b0-mapping": patch
"@neurodesk/dce-mri": patch
"asl-perfusion": patch
"mt-mri": patch
"pet-suvr": patch
"r2star-iron": patch
"t1-mapping": patch
"t2-mapping": patch
"tumor-kinetics": patch
"@neurodesk/asl-perfusion": patch
"@neurodesk/b1-b0-mapping": patch
"@neurodesk/cartilage-t1rho": patch
"@neurodesk/cest-mri": patch
"@neurodesk/dce-mri": patch
"@neurodesk/dixon-fat": patch
"@neurodesk/dsc-mri": patch
"@neurodesk/ivim-dki": patch
"@neurodesk/microct-bone": patch
"@neurodesk/mt-mri": patch
"@neurodesk/myelin-water": patch
"@neurodesk/pc-flow": patch
"@neurodesk/pet-kinetics": patch
"@neurodesk/r2star-iron": patch
"@neurodesk/t1-mapping": patch
"@neurodesk/t2-mapping": patch
"@neurodesk/analysis-workspace": patch
---

B1 and B0 mapping require scan-specific flip angles, timing and field strength for the selected method. DCE requires verified RF excitation spacing and flip angle for SPGR conversion. Matching sidecars can supply these values.

MTsat and variable flip angle T1 mapping now read flip angles and repetition times from matching JSON files or ask for them. Both recognize BIDS excitation repetition times. Replacing a B1+ map or mask keeps the scan and discards the old companion. Browser automation can load split DICOM echoes and their timings. The workspace explains when NIfTI-2 scans cannot be previewed.

Command-line readers warn when they assume millimetres for uncoded spatial units. ASL, T2 and PET SUVR tables and CSVs identify population standard deviations. Tumor Kinetics uses its usual thresholds for missing optional settings and respects an explicit zero diameter.
