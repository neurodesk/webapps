---
"synthseg": patch
"@neurodesk/synthseg": patch
"spinalcordtoolbox": patch
"vesselboost": patch
"deface": patch
"@neurodesk/deface": patch
"brainqcnet": patch
"@neurodesk/brainqcnet": patch
"browserqc": patch
"@neurodesk/browserqc": patch
"brain2print": patch
"@neurodesk/brain2print": patch
"limbstack": patch
"@neurodesk/limbstack": patch
"musclemap": patch
"seedseg": patch
"@neurodesk/seedseg": patch
"brainchomp": patch
"@neurodesk/brainchomp": patch
---

Fix edge-case handling across segmentation and image quality-control apps:

- **SynthSeg**: require Hounsfield air and soft-tissue bands (including zero-padded full and clipped CTs) before auto-enabling CT mode so MRI scans with negative interpolation undershoot are not clipped to 0–80 HU, and report in the status bar when CT mode is enabled automatically.
- **Spinal Cord Toolbox**: validate morphometry slice indices against the cord mask's superior-inferior slice count before running (locking controls during header validation so superseded runs cannot publish), fail clearly when a morphometry CSV has no numeric metrics, and prefix downloaded masks with the input file stem.
- **VesselBoost**: prefix downloaded vessel and brain masks with the input file stem.
- **Deface**: warn in the output panel, log, and status bar when the input header lacks anatomical orientation or when an implausible fraction of voxels or tissue is removed.
- **BrainQCNet**: replace non-finite (NaN/Inf) voxels with zero during foreground cropping with an analysis-log warning instead of turning affected slices black, and validate areas-per-axis limits immediately after cropping before model download or slice classification.
- **BrowserQC**: reject 4D multi-volume and non-scalar images at load with a clear message, replace non-finite (NaN/Inf) float voxels with 0 in calculation data with a status and log warning (refusing all-non-finite or zero-contrast images immediately), forward the last line of MindGrab's error log on worker failure, and explain that tissue-composition CSF is the brain-mask remainder outside GM and WM while `csf.nii` exports ventricles only.
- **Brain2Print**: reject 4D multi-volume and RGB/complex NIfTI-1 and NIfTI-2 images at load and before segmentation with a clear message.
- **LimbStack**: warn in the status bar, analysis log, seam notes, and metrics table when stitched stations leave a slice gap, and refuse 4D series missing `.bval`/`.bvec` files instead of finishing with zero outputs.
- **MuscleMap**: catch per-scan segmentation errors so completed segmentations stay listed and downloadable, name the failing file, and continue processing remaining scans.
- **SeedSeg**: reorient nnU-Net v2 inputs to canonical axial LAS order from the NIfTI affine before inference and map probabilities back to the input voxel grid so marker detection does not depend on stored axis order.
- **Brainchomp**: detect rodent scans whose physical field of view looks ×10 human-scaled, warn with a one-click option to divide voxel sizes by 10 (preserving and scaling qform/sform transforms), and allow explicit large-FOV overrides in the UI, CLI, and automation contract.
