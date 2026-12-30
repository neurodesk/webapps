# cellpose

## 0.3.20261230

### Minor Changes

- bef8686: Enable the shared responsive inline viewer contrast controls (Min/Max, W/L, Auto, Reset, and time-sliced background refinement) across 53 NiiVue webapps.

### Patch Changes

- 18c0a35: Fix microscopy webapp audit defects across 14 apps: render an immediate strided stack preview on load and use `*_display-grid.nii.gz` for non-registered crops in `lightsheet-atlas`; replace prior stain layers when switching examples and suppress absent Zarr v2 metadata 404 probes in `zarro`; auto-switch `frap-kinetics` movies to `Movie & ROIs` with active ROI placement, stack narrow-viewport movie headers, and preview CSV/TSV recovery tables immediately on load; disable radiological MRI orientation text and 3D orientation cubes across microscopy NiiVue viewers, hide 3D plane tabs for 2D stacks, hide image-only toolbar controls on report/table tabs (`calcium-imaging`, `microscope-qc`, `stitching`), keep the `microscope-qc` field report legend inside its `<figure>`, suppress ONNX Runtime opset-13 deprecation warning spam in `stardist`, and render an offline tutorial manifest preview in `cryo-em` when no compute server is connected.
- 2561cf8: Keep application navigation compact on small screens, show file guidance beside the input picker, and keep progress and cancellation visible on phones. Add desktop sidebar resizing, a full-screen viewer, inline field feedback, clearer result formats and catalogue filters. N4, Cellpose and Dermoscope offer grouped result downloads. N4 also offers synchronized original and corrected views for 3D images.

  Calcium Imaging shows the registered movie’s TIFF format without encoding the movie until download.

- 0aae01b: Add portable standalone Node CLIs (`exes/node-cli`) and release workflows for the six Batch 3 microscopy applications (`omezarr-convert`, `deconvolution`, `stardist`, `cellpose`, `spot-detection`, and `structure-tensor`), sharing core algorithms between each web app and its corresponding `@neurodesk/*` package.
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
- Updated dependencies [0aae01b]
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
  - @neurodesk/cellpose@0.3.20261230

## 0.2.20261213

### Patch Changes

- Collect successive 2D label frames for Cell Tracker in acquisition order.
  - @neurodesk/cellpose@0.2.20261213

## 0.2.20261124

### Minor Changes

- bdc9700: Add the Cellpose microscopy webapp for 2D and 3D cell and nucleus segmentation using pretrained Cellpose 3 (`cyto3` and `nuclei`) models on ONNX Runtime WebAssembly.

### Patch Changes

- Updated dependencies [dce0e7f]
- Updated dependencies [94d6e09]
  - @neurodesk/webapp-components@0.29.0
