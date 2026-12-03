---
"@neurodesk/webapp-components": patch
---

`getOrientationTransform` matches each voxel axis to right, anterior or superior by its direction, not by how far one voxel moves. A scan with thick slices and a tilt (a head CT with 5 mm slices and a gantry tilt of more than about 5 degrees) was read with its slice axis as the front-back axis, so anything that works on the reoriented volume, such as brain extraction, saw the head lying on its back. Scans with equal voxel sizes, and scans without tilt, are read as before.
