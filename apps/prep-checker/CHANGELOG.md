# prep-checker

## 0.1.20261230

### Minor Changes

- 0a6c099: Add Wave 4 3D intraoral scan (STL/PLY/OBJ) web applications (`arch-analysis`, `occlusion-map`, `ios-superimpose`, `prep-checker`) plus 3D mesh I/O, BVH closest-point/raycasting, Horn 3D proper rigid Kabsch/trimmed ICP, software Z-buffered 3D mesh viewer, and synthetic Wave 4 STL phantoms in `@neurodesk/dental-core`.

### Patch Changes

- 6a37bff: Draw ROI overlays onto the `cbct-qa` canvas and PNG export, fit `cbct-panorama` starter arch splines inside bone, seed and guard the `implant-planner` crest guide, draw 3D reference planes after `ceph-3d` runs, normalize open-shell STL winding checks in `prep-checker`, guard the missing `Follow-up T2` tab in `periapical-cbct`, label undocumented-bite TMJ spaces clearly, fix `ceph-ai`/`dental-segmentator` toolbar state and label clamping, style Wave-6 report tables and numeric headers cleanly, fix result `View` routing and load progress reset, and underlay CBCT slices in `tooth-segmentation`.
- 711a8f8: Switch between the image and report using the viewer tabs or a result's View button. Replacing a scan removes the previous report.
- 8f21232: Publish Example Data Wave 2 bundles to Hugging Face (`neurodeskorg/webapps@6f80d6d7790bc000afe0b6e59d165cd7d8b60730`), wire 69 real-measured example bundles across 65 webapps with 207 offline attribution files (`README.md`, verbatim `LICENSE`, `NOTICE.txt`), clear `plasmid-verify` from `registry/upload-only.json`, mirror 12 formerly online-only dental publisher examples into the offline asset lock, and update example hydration, concurrency guards, and disclosures across 15 apps (`cbct-qa`, `ceph-3d`, `cbct-ceph`, `pa-ceph`, `smile-design`, `canal-tracer`, `dental-film-ruler`, `cbct-panorama`, `implant-planner`, `canal-curvature`, `bone-level`, `mandible-indices`, `surfannotate`, `cryo-em`, and `study-deidentify`).
- Updated dependencies [4308431]
- Updated dependencies [1edb503]
- Updated dependencies [3b74b63]
- Updated dependencies [79cad65]
- Updated dependencies [813b07e]
- Updated dependencies [4980af0]
- Updated dependencies [2a773a7]
- Updated dependencies [7889509]
- Updated dependencies [7889509]
- Updated dependencies [6a37bff]
- Updated dependencies [86a4b26]
- Updated dependencies [1280a29]
- Updated dependencies [a4dce63]
- Updated dependencies [0a6c099]
- Updated dependencies [5db8eda]
- Updated dependencies [a72c04c]
- Updated dependencies [81c0361]
- Updated dependencies [33203b6]
- Updated dependencies [d37c324]
- Updated dependencies [143efd0]
- Updated dependencies [3771a99]
- Updated dependencies [7889509]
- Updated dependencies [e5bb8a1]
- Updated dependencies [57d7cd4]
- Updated dependencies [20602fb]
- Updated dependencies [6aa9c25]
- Updated dependencies [810f1a9]
- Updated dependencies [c35b57d]
- Updated dependencies [7bb26bb]
- Updated dependencies [85025fb]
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
  - @neurodesk/dental-core@0.2.0

## 0.0.20261216

### Patch Changes

- Add a verified online example from the original publisher. Keep measured inputs separate from editable estimates and offline bundles.

## 0.0.20261215

### Patch Changes

- Use local files while a suitable, redistributable public example is unavailable. Keep simulated files in regression tests only.
