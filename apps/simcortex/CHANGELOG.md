# simcortex

## 0.0.20261230

### Patch Changes

- c4921a5: Integrate the SimCortex v2.0.0 browser reconstruction engine and Neurodesk workspace, with verified deployment assets required for reconstruction.
- c5b53c1: - Fall back to the discrete skeleton voxel center when a smoothed VesselCharter centerline point or junction centroid drifts outside the trilinear 0.5-isosurface or yields a sub-voxel grazed diameter, eliminating spurious 0 mm and sub-voxel diameter artifacts on thin 7T vessel bends, and align `#diameterMin`/`#diameterMax` native input bounds (`min="0.001"`, `step="any"`).
  - Await SimCortex's initial NiiVue preview render before committing input/example state, preserve or restore the prior MRI on mid-render cancellation or Undo, surface preview display errors, and skip redundant WebGL volume and surface redraws to eliminate post-load main-thread stalls on software WebGL.
- b5f1b77: Keep the last voxel's value when opening a signed 64-bit NIfTI image. The viewer previously showed zero there.
- 0b67773: Fix SimCortex N4 bias-field correction crashing on sub-millimetre (~0.5 mm) whole-head T1-weighted MRIs whose 200 mm B-spline padded grid exceeds 512³ voxels by replacing full padded-grid allocations with virtual zero-padding and slice-wise cropped B-spline evaluation, and reduce peak preprocessing memory across gzip volume decoding, 6-connected mask morphology, recursive Gaussian smoothing, and pipeline input lifetimes while preserving exact numerical parity with ANTsPy.
- 12a05b1: Add `{ button: true }` support to `renderInfoIcon()` and `bindInfoTooltips()` with click/tap toggle, outside dismissal, WCAG hover/Escape handling, and sidebar button styling exclusions, plus shared colour-swatch rows, narrow-viewport viewer info wrapping, and `screenshotLabel` on `createViewerToolbar()`.

  Draw native and MNI152 mesh crossings as adjustable slice contours and consolidate
  navigation and output controls. Improve inferior marker legibility and allow
  page scrolling over viewer gutters. Sample immutable segmentation labels in
  storage order and apply opacity and class visibility to filled and outlined overlays.

  Bound display-only MRI previews while retaining the original validated input for
  reconstruction. Keep the soft ribbon deformation input available as a download
  with an accessible explanation of its scientific meaning.

- Updated dependencies [4308431]
- Updated dependencies [1edb503]
- Updated dependencies [3b74b63]
- Updated dependencies [79cad65]
- Updated dependencies [813b07e]
- Updated dependencies [769d02d]
- Updated dependencies [4980af0]
- Updated dependencies [2a773a7]
- Updated dependencies [7889509]
- Updated dependencies [7889509]
- Updated dependencies [a72c04c]
- Updated dependencies [0bc3260]
- Updated dependencies [d37c324]
- Updated dependencies [143efd0]
- Updated dependencies [a48f3eb]
- Updated dependencies [b08a944]
- Updated dependencies [3771a99]
- Updated dependencies [7889509]
- Updated dependencies [e5bb8a1]
- Updated dependencies [57d7cd4]
- Updated dependencies [20602fb]
- Updated dependencies [6aa9c25]
- Updated dependencies [c35b57d]
- Updated dependencies [7bb26bb]
- Updated dependencies [dd6faf3]
- Updated dependencies [85025fb]
- Updated dependencies [b1a3f1f]
- Updated dependencies [781ac80]
- Updated dependencies [1ba1091]
- Updated dependencies [0f1fb3e]
- Updated dependencies [781ac80]
- Updated dependencies [db5a0bc]
- Updated dependencies [7ab0d1f]
- Updated dependencies [866b000]
- Updated dependencies [462553f]
- Updated dependencies [c1ece03]
- Updated dependencies [711a8f8]
- Updated dependencies [360d6a6]
- Updated dependencies [915a7cf]
- Updated dependencies [3f35cec]
- Updated dependencies [cf29a26]
- Updated dependencies [ec1f1fb]
- Updated dependencies [7e6a226]
- Updated dependencies [2561cf8]
- Updated dependencies [12a05b1]
- Updated dependencies [26af0f2]
- Updated dependencies [3f5657b]
- Updated dependencies [6c35f9c]
- Updated dependencies [4b8670f]
- Updated dependencies [83597e6]
- Updated dependencies [0252eb4]
- Updated dependencies [f65d3fe]
- Updated dependencies [2911aaa]
- Updated dependencies [340dd99]
- Updated dependencies [c3f08e0]
- Updated dependencies [33d2ee0]
  - @neurodesk/webapp-components@0.30.0
  - @neurodesk/runtime-support@0.11.0
