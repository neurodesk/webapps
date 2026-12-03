---
"@neurodesk/vesselcharter": patch
"vesselcharter": patch
"simcortex": patch
---

- Fall back to the discrete skeleton voxel center when a smoothed VesselCharter centerline point or junction centroid drifts outside the trilinear 0.5-isosurface or yields a sub-voxel grazed diameter, eliminating spurious 0 mm and sub-voxel diameter artifacts on thin 7T vessel bends, and align `#diameterMin`/`#diameterMax` native input bounds (`min="0.001"`, `step="any"`).
- Await SimCortex's initial NiiVue preview render before committing input/example state, preserve or restore the prior MRI on mid-render cancellation or Undo, surface preview display errors, and skip redundant WebGL volume and surface redraws to eliminate post-load main-thread stalls on software WebGL.
