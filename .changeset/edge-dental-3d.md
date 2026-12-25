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
"tmj-space": patch
"tooth-segmentation": patch
---

Fix orientation, unit, tracing, and multi-series handling across the 3D dental webapps:

- Derive axial L/R and A/P orientation letters from the volume affine in TMJ Joint Space and Implant Site Planner, warn when bilateral right/left condyle centres are reversed in patient space, and render anatomical RAS-aligned 3-plane slices with orientation letters in DentalSegmentator.
- Make CBCT Panorama automatic dental arch fitting invariant to voxel storage order and grey-value offsets, exclude posterior cervical spine structures, and fall back with a clear manual-placement message when no plausible arch is found.
- Refuse mismatched scan units (e.g. millimetres vs inches or metres) and withhold quantitative wear on large extent or low surface coverage mismatches in IOS Superimpose.
- Scale the mandibular canal search budget with voxel spacing and add an admissible A* heuristic so high-resolution 0.25 mm CBCT scans trace reliably in Mandibular Canal Tracer.
- Replace NaN background voxels in float NIfTI scans with the volume minimum and emit a warning across all dental CBCT apps while still rejecting non-finite Float32 overflow.
- Add multi-start trimmed ICP with local basin-escape refinement and alignment discrepancy warnings for surface-only CBCT-IOS Fusion.
- Canonicalize voxel grids to RAS before tooth separation in Tooth Segmentation so results are invariant to file storage order, default midline placement to the detected arch centre, and warn when a manual midline is offset.
- Refuse multi-series DICOM selections with a clear message listing all detected volumes in DentalSegmentator, CBCT-IOS Fuse, Periapical CBCT, CBCT QA, and Ceph 3D.
- Add an optional ROI protocol JSON file input in CBCT QA and replace internal parameter names in visible warnings.
