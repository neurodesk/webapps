# laynii

## 0.2.20261230

### Minor Changes

- 219baac: Add the LayNii webapp (`LN2_LAYERS` and `LN2_PROFILE`) backed by a reproducible single-threaded Emscripten WebAssembly build of LayNii v2.10.0 (`@neurodesk/laynii`), including equidistant/equivolume cortical layering, thickness and curvature outputs, laminar profile SVG/CSV reporting, pinned occipital and 7T motor examples, and WebMCP automation.
- bef8686: Enable the shared responsive inline viewer contrast controls (Min/Max, W/L, Auto, Reset, and time-sliced background refinement) across 53 NiiVue webapps.

### Patch Changes

- 3d1ccb1: Preserve layers containing ±Inf signal values in `parseProfileText` and plot laminar profiles by `row.layer` against the maximum layer number so affected layers leave clean gaps instead of being dropped or mislabeled; distinguish NaN vs ±Inf warnings; instantiate a fresh WASM module per runner call; fix `exactLayerCounts` truncation/mask scaling, `ndim=2`, NIfTI-2, and 64-bit integer header handling; emit dot-free `-output` stems in native CLI provenance; avoid redundant main-thread rim validation; and update `apps/laynii/AGENTS.md` and `docs/quality/laynii-native-parity.md`.
- 0f1fb3e: Open a selected result directly in another app on the same site. The result picker lists apps that accept the file format, leaves original inputs out and keeps individual downloads available. Table transfers preserve the original cell text while downloaded CSV files keep their spreadsheet protection.
- 5c6daeb: Add Wave 9 MRI portable Node CLIs, native release workflows, and GE SIGNAWorks / Philips PRIDE scanner contracts for T2 Mapping, ASL Perfusion, LayNii, and BrainQCNet.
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
- Updated dependencies [3d1ccb1]
- Updated dependencies [219baac]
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
- Updated dependencies [5c6daeb]
- Updated dependencies [33d2ee0]
  - @neurodesk/webapp-components@0.30.0
  - @neurodesk/runtime-support@0.11.0
  - @neurodesk/laynii@0.2.20261230
