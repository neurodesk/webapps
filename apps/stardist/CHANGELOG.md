# stardist

## 0.3.20261230

### Minor Changes

- c3f08e0: Add shared collapsible image contrast (window/level) controls to `nd-viewer-toolbar` via `<nd-contrast-control>` and `createNiivueContrastAdapter` (supporting NiiVue 1.0, NiiVue 0.x, and multi-panel grids), with `Min/Max` and `W/L` modes, an outlier-safe dual-thumb slider with middle-bar Level panning, `Auto` (calibrated per-frame 2nd–98th percentile order statistics), and `Reset` (preserving initial header/app and asymmetric or partial negative-overlay bounds). Harden `computeAutoWindow` (also used by VesselBoost) to skip non-finite values and use deterministic reservoir-sampled sorted order statistics immune to extreme outliers and 3D/4D grid-stride aliasing, and enable the shared contrast controls in N4, ANTs, StarDist, and NiiMath.

### Patch Changes

- 4e0011e: Fix microscopy analysis edge cases across seven apps:

  - **FRAP Kinetics**: detect unbracketed time units in table headers (such as `Time ms`, `Time, ms`, `t/ms`, and `Time in minutes`) while keeping bracketed units and `_unit` qualifiers (such as `Time_ms (relative)`), warn when seconds are assumed or units conflict, and read semicolon- or tab-delimited tables that use decimal commas; tables whose commas could be thousands separators (such as `1,020`) are refused with a message.
  - **Spot detection**: keep floating-point candidate thresholds when the LoG response of a 0–1 scaled float stack is below 1 instead of collapsing the automatic elbow threshold to 0.
  - **StarDist**: refuse float images containing `NaN` or infinite pixels before normalization and inference.
  - **Tile stitching**: show a visible warning in the status bar, output panel, pairs report, and provenance when unlinked tile groups keep their approximate layout positions.
  - **Light-sheet atlas**: refuse registration when a small voxel size collapses any axis below 10 atlas voxels, and warn when physical stack dimensions are below 3 mm.
  - **micro-sam**: read 2D TIFF pixel sizes (ImageJ and OME-TIFF) and preserve them in exported 2D label TIFFs, using `nm` units for sub-nanometre electron-microscopy pixel sizes so the 32-bit TIFF resolution tag does not overflow.
  - **Microscope QC**: clear voxel-size and optics fields that came from the previous file's metadata when loading a file that does not record them, while preserving user-entered values and explicitly supplied automation parameters.

- 57d7cd4: Integrate `<nd-contrast-control>` inline directly into the default `<nd-viewer-toolbar>` row on desktop when fine-pointer single-row space allows (compact `W/L` toggle, 60px numeric fields, dual-thumb slider with middle-bar Level pan, `Auto`, and `Reset` disabled until modified; hidden until a scalar volume loads), while automatically falling back to the `Contrast` button and collapsible second row on coarse touch pointers or narrow/crowded toolbars via `ResizeObserver`. Add `sampleOrderStatsAsync` and `adapter.ensureTargetStats` to refine outlier-safe 2nd–98th percentile statistics for the active target in ~8 ms time-sliced background chunks without blocking volume load, sharing the in-flight scan with `Auto`.
- 18c0a35: Fix microscopy webapp audit defects across 14 apps: render an immediate strided stack preview on load and use `*_display-grid.nii.gz` for non-registered crops in `lightsheet-atlas`; replace prior stain layers when switching examples and suppress absent Zarr v2 metadata 404 probes in `zarro`; auto-switch `frap-kinetics` movies to `Movie & ROIs` with active ROI placement, stack narrow-viewport movie headers, and preview CSV/TSV recovery tables immediately on load; disable radiological MRI orientation text and 3D orientation cubes across microscopy NiiVue viewers, hide 3D plane tabs for 2D stacks, hide image-only toolbar controls on report/table tabs (`calcium-imaging`, `microscope-qc`, `stitching`), keep the `microscope-qc` field report legend inside its `<figure>`, suppress ONNX Runtime opset-13 deprecation warning spam in `stardist`, and render an offline tutorial manifest preview in `cryo-em` when no compute server is connected.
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
- Updated dependencies [4e0011e]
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
  - @neurodesk/stardist@0.3.20261230

## 0.2.20261216

### Patch Changes

- Keep only public, measured inputs in the example menu and offline inventory.
  - @neurodesk/stardist@0.2.20261216

## 0.2.20261213

### Patch Changes

- Collect successive 2D label frames for Cell Tracker in acquisition order.
  - @neurodesk/stardist@0.2.20261213

## 0.2.20261124

### Minor Changes

- bdc9700: Add StarDist 3D (`3D_demo`) and the remaining official 2D pretrained models (`2D_versatile_he` for RGB H&E brightfield histology and `2D_paper_dsb2018`) alongside `2D_versatile_fluo`. Port StarDist 0.9.1's 3D tiling, continuous kernel/convex-hull and voxel-overlap 3D NMS, and polyhedron rasterization (`src/stardist3d.js`), add full-colour RGBA NIfTI display for H&E and 3-plane multiplanar NIfTI display for 3D stacks, add public-domain H&E skin histology and synthetic 3D examples, and validate every model's browser label TIFF and CSV table voxel/pixel-for-voxel against Python StarDist 0.9.1.

### Patch Changes

- 94d6e09: In a browser that offers WebMCP, every app registers tools with the browser's built-in AI agent. The agent can read what the app does, load any of its examples, use the files you already opened or ask you to choose others, run any operation and wait for its report, run it again with other settings without asking for the files again, move and restyle the viewer, and save an output of the run it names. When it needs a decision, it asks you in a dialog that says an AI agent is asking, and closing the dialog declines. It uses files you opened in the app only after you confirm them in a dialog that lists them. It loads data from a web address only after you allow that address, the viewer gets that one file and not a redirect, and for a ZARRo store the dialog names the store's address, under which ZARRo then reads without following a redirect. It changes only how the viewer shows images, never their data or position, it never removes what the viewer shows unless the dialog says so, and it cannot capture the viewer or save images from it. When you use the page yourself, a request the agent already started does nothing more, and before it uses its files or the results of its latest run again it asks you in one dialog that names them and what that run was given, its files and the address it read; declining releases them. A dialog names what it asks about as it is when it opens, and if that changes before you allow it, it shows the change in place and asks again; loading the same example again is no change, and on the third change the dialog closes as declined. Escape, the close button and a click beside the dialog all decline, also after it showed a change. After you allow it, the agent gets that run's report and outputs exactly as the run ended, even if the page shows other results by then. Opening other files, picking an example or a handoff releases them at once, so it never runs on or reports an earlier examination by mistake. It can read what the viewer shows at any time, as you see it. Each app's Privacy dialog says what such an agent can read and do. Browsers without WebMCP load none of this. No browser enables WebMCP by default yet: Chrome offers it behind a testing flag, and each catalogue can hold an origin trial token for its host.

  Automation contracts can mark a parameter `required: true`. Easy MP2RAGE's acquisition values, QSMbly's echo times and field strength and micro-sam's prompts are now required, and the desktop contract schema and NeuroFlow tools accept and publish the mark.

- Updated dependencies [dce0e7f]
- Updated dependencies [94d6e09]
  - @neurodesk/webapp-components@0.29.0

## 0.1.20261119

### Patch Changes

- Updated dependencies [3db69e4]
  - @neurodesk/webapp-components@0.28.1

## 0.1.20261113

### Patch Changes

- Updated dependencies [3ae3eb4]
- Updated dependencies [3f0eab6]
  - @neurodesk/webapp-components@0.28.0

## 0.1.20261111

### Patch Changes

- 8fca61b: `@neurodesk/webapp-components/file-io/tiff` reads the planes of a 2D image TIFF (`openTiffPlanes`: RGB, palette as colour or as indices, multi-sample and one-page-per-channel images, pyramid levels and alpha left out), names OME pages by their channels through TiffData (`omePageChannels`), and writes label TIFFs (`writeLabelTiff`). StarDist and micro-sam read and write TIFF through it instead of their own copies. StarDist now names OME channels by their TiffData mapping and refuses the TiffData layouts micro-sam refuses.
- Updated dependencies [d643e8d]
- Updated dependencies [3beb743]
- Updated dependencies [a2675b9]
- Updated dependencies [8fca61b]
- Updated dependencies [83f5bb1]
- Updated dependencies [65a2e2b]
  - @neurodesk/webapp-components@0.27.0

## 0.1.20261110

### Patch Changes

- 3877250: The musculoskeletal and microscopy catalogues are now titled "MSK Webapps" and "Microscopy Webapps", without "SciGet". The page title and the app bar's "More … web apps" link follow; the SciGet logo and hub link stay.

## 0.1.20261109

### Patch Changes

- Updated dependencies [6ca6f49]
  - @neurodesk/webapp-components@0.26.0

## 0.1.20261108

### Minor Changes

- b239d4a: Add StarDist, a new app that segments cell nuclei in 2D fluorescence microscopy with StarDist's pretrained `2D_versatile_fluo` model. It reads TIFF, OME-TIFF and PNG images (one chosen channel), runs the model with ONNX Runtime Web on the CPU in overlapping tiles, and ports StarDist's non-maximum suppression and label drawing. It downloads a label TIFF and a per-nucleus CSV table (centroid, area, mean intensity, probability) and shows the labels filled or as outlines. On the DSB 2018 example its 118 nuclei equal Python StarDist 0.9.1's pixel for pixel.

### Patch Changes

- d02feb7: StarDist and ZARRo move to the SciGet Microscopy catalogue at https://microscopyapps.sciget.org/. Links to their old addresses on webapps.neurodesk.org redirect there with the rest of the path, the query and the fragment. Their app bar, page title and privacy text name SciGet.

  elastix is now also served at https://microscopyapps.sciget.org/elastix/, under the SciGet brand. It stays at https://webapps.neurodesk.org/elastix/ as well.

- Updated dependencies [fbe693d]
- Updated dependencies [af1bc1e]
- Updated dependencies [7539ad5]
- Updated dependencies [aa722fe]
- Updated dependencies [8327887]
- Updated dependencies [6102c59]
  - @neurodesk/webapp-components@0.25.0
