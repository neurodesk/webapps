---
"@neurodesk/dental-core": patch
"canal-tracer": patch
"cbct-ios-fuse": patch
"cbct-panorama": patch
"cbct-qa": patch
"ceph-3d": patch
"dental-segmentator": patch
"implant-planner": patch
"ios-superimpose": patch
"periapical-cbct": patch
"third-molar": patch
"tmj-space": patch
"tooth-segmentation": patch
---

Fix orientation, unit, tracing, and multi-series handling across the 3D dental webapps:

- Derive axial L/R and A/P orientation letters from the volume affine (supporting both plain and typed arrays) in TMJ Joint Space and Implant Site Planner, warn when bilateral right/left condyle centres are reversed in patient space, and render anatomical RAS-aligned 3-plane slices with orientation letters in DentalSegmentator.
- Reorder loaded CBCT volumes to RAS+ on load in CBCT Panorama, make automatic dental arch fitting invariant to voxel storage order, exterior padding, metal outliers, and grey-value offsets, exclude posterior cervical spine and soft-tissue-only gaps, and fall back with a clear manual-placement message when no continuous supported arch is found.
- Refuse mismatched scan units near standard unit ratios (10×, 25.4×, 1000× and their inverses), withhold wear quantification and deviation maps when both scans fall outside the plausible millimetre range, and judge overlap on the smaller scan in IOS Superimpose so partial-arch scans quantify wear reliably.
- Scale the mandibular canal search budget with voxel spacing, add an admissible A* heuristic for high-resolution 0.25 mm CBCT scans, and stop early on unreachable solid-bone paths in Mandibular Canal Tracer.
- Replace NaN background voxels in float NIfTI scans with the volume minimum and surface the warning on the page and in reports across dental CBCT apps while still rejecting non-finite Float32 overflow.
- Add multi-start trimmed ICP with starting-pose preservation and alignment discrepancy warnings for surface-only CBCT-IOS Fusion.
- Canonicalize voxel grids to RAS before tooth separation in Tooth Segmentation, estimate automatic midline from anterior arch symmetry (omitting FDI on one-sided, overcrowded, or ambiguous anterior splits), and always honor a supplied manual midline.
- Ignore few-slice scout/localizer images with a notice when one 3D CBCT volume remains while refusing multi-series 3D DICOM selections in DentalSegmentator, CBCT-IOS Fuse, Periapical CBCT, CBCT QA, Ceph 3D, and Third Molar Risk.
- Add an optional ROI protocol JSON file input in CBCT QA, clear stale results when a new protocol is loaded, and replace internal parameter names in visible warnings.
