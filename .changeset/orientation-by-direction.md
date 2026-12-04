---
"@neurodesk/webapp-components": patch
---

`getOrientationTransform` matches each voxel axis to right, anterior or superior by its normalised direction using global maximum agreement across all six axis permutations, rather than greedily by raw column magnitude. A scan with thick slices and a tilt (such as a head CT with 5 mm slices and a gantry tilt above ~5 degrees) was previously read with its slice axis as anterior-posterior, so reoriented processing such as brain extraction saw the head rotated onto its back. Axis-aligned and moderately oblique (<45°) scans are read as before, while extreme (>45°) oblique rotations now select the globally closest axis assignment (matching nibabel).
