---
"@neurodesk/vesselcharter": patch
"vesselcharter": patch
"simcortex": patch
---

- Fall back to the discrete skeleton voxel center when a smoothed VesselCharter centerline point or junction centroid drifts outside the trilinear 0.5-isosurface, eliminating spurious 0 mm and sub-voxel diameter artifacts on thin 7T vessel bends and aligning `#diameterMax` lower bound with `#diameterMin`.
- Await SimCortex's initial NiiVue preview render before resolving input/example loading and skip redundant WebGL volume and surface redraws, eliminating post-load main-thread stalls on software WebGL.
