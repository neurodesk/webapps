# denoise

## 0.2.20261230

### Patch Changes

- Updated dependencies [4308431]
- Updated dependencies [1edb503]
- Updated dependencies [3b74b63]
- Updated dependencies [79cad65]
- Updated dependencies [813b07e]
- Updated dependencies [4980af0]
- Updated dependencies [2a773a7]
- Updated dependencies [7889509]
- Updated dependencies [7889509]
- Updated dependencies [a72c04c]
- Updated dependencies [d37c324]
- Updated dependencies [143efd0]
- Updated dependencies [3771a99]
- Updated dependencies [7889509]
- Updated dependencies [e5bb8a1]
- Updated dependencies [57d7cd4]
- Updated dependencies [20602fb]
- Updated dependencies [6aa9c25]
- Updated dependencies [c35b57d]
- Updated dependencies [7bb26bb]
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
  - @neurodesk/denoise@0.2.20261230

## 0.2.20261224

### Minor Changes

- 267d72f: Add WebGPU compute-shader acceleration for Zero-Shot Noise2Noise with automatic CPU fallback, extract the shared denoising core into `@neurodesk/denoise`, and ship a portable Node command line (`denoise`) packaged via `exes/node-cli`.
- Enable the shared responsive inline viewer contrast controls (Min/Max, W/L, Auto, Reset, and time-sliced background refinement) across 53 NiiVue webapps.

### Patch Changes

- Publish Example Data Wave 2 bundles to Hugging Face (`neurodeskorg/webapps@6f80d6d7790bc000afe0b6e59d165cd7d8b60730`), wire 69 real-measured example bundles across 65 webapps with 207 offline attribution files (`README.md`, verbatim `LICENSE`, `NOTICE.txt`), clear `plasmid-verify` from `registry/upload-only.json`, mirror 12 formerly online-only dental publisher examples into the offline asset lock, and update example hydration, concurrency guards, and disclosures across 15 apps (`cbct-qa`, `ceph-3d`, `cbct-ceph`, `pa-ceph`, `smile-design`, `canal-tracer`, `dental-film-ruler`, `cbct-panorama`, `implant-planner`, `canal-curvature`, `bone-level`, `mandible-indices`, `surfannotate`, `cryo-em`, and `study-deidentify`).
- Fix microscopy webapp audit defects across 14 apps: render an immediate strided stack preview on load and use `*_display-grid.nii.gz` for non-registered crops in `lightsheet-atlas`; replace prior stain layers when switching examples and suppress absent Zarr v2 metadata 404 probes in `zarro`; auto-switch `frap-kinetics` movies to `Movie & ROIs` with active ROI placement, stack narrow-viewport movie headers, and preview CSV/TSV recovery tables immediately on load; disable radiological MRI orientation text and 3D orientation cubes across microscopy NiiVue viewers, hide 3D plane tabs for 2D stacks, hide image-only toolbar controls on report/table tabs (`calcium-imaging`, `microscope-qc`, `stitching`), keep the `microscope-qc` field report legend inside its `<figure>`, suppress ONNX Runtime opset-13 deprecation warning spam in `stardist`, and render an offline tutorial manifest preview in `cryo-em` when no compute server is connected.
- Open a selected result directly in another app on the same site. The result picker lists apps that accept the file format, leaves original inputs out and keeps individual downloads available. Table transfers preserve the original cell text while downloaded CSV files keep their spreadsheet protection.
- Updated dependencies [b97dab6]
- Updated dependencies [267d72f]
  - @neurodesk/denoise@0.2.20261224

## 0.1.20261124

### Minor Changes

- 3fa5323: Add the purely in-browser self-supervised Denoise webapp to the Microscopy catalogue (and Preclinical via `also_in`), supporting Aydin-style FGR (Noise2Self boosted trees and Ridge), Zero-Shot Noise2Noise (ZS-N2N), and Generalized Anscombe VST Non-Local Means on 2D images, 3D Z-stacks and 2D+T stacks.

### Patch Changes

- Updated dependencies [dce0e7f]
- Updated dependencies [94d6e09]
  - @neurodesk/webapp-components@0.29.0
