# omezarr-convert

## 0.2.20261230

### Minor Changes

- 7bb26bb: Add local folder mounts across the shared shell and imaging apps:

  - **Phase 1 (Shared read-only local folders):** Add `@neurodesk/webapp-components/local-mounts` with read-only File System Access API mounting (`showDirectoryPicker`) and `<input webkitdirectory>` snapshot fallback, opt-in IndexedDB handle persistence with `BroadcastChannel` synchronization, a shared **Folders** action in the app bar (with the Menu breakpoint raised to 1240 px so titles remain legible), a **Local folders…** entry in `nd-example-selector`, and `local_mounts: disabled` registry policy enforcement for Study De-identify.
  - **Phase 2 (Result save-back):** Add `Save to local folder` in `nd-result-list` using the downloadable `result.file` (never `handoffFile`), synchronous single-gesture `readwrite` elevation, origin-wide export locking, companion-stem collision pairing, and orphan-free cleanup on abort or error.
  - **Phase 3 (Direct handle integrations):** Add direct local OME-Zarr browsing and chunk streaming in ZARRo, mounted-folder export targets with origin export leases in OME-Zarr Converter and SamSrf, and Save-to-folder export in DICOM View.

- bef8686: Enable the shared responsive inline viewer contrast controls (Min/Max, W/L, Auto, Reset, and time-sliced background refinement) across 53 NiiVue webapps.

### Patch Changes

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
  - @neurodesk/omezarr-convert@0.2.20261230

## 0.1.20261124

### Patch Changes

- 94d6e09: In a browser that offers WebMCP, every app registers tools with the browser's built-in AI agent. The agent can read what the app does, load any of its examples, use the files you already opened or ask you to choose others, run any operation and wait for its report, run it again with other settings without asking for the files again, move and restyle the viewer, and save an output of the run it names. When it needs a decision, it asks you in a dialog that says an AI agent is asking, and closing the dialog declines. It uses files you opened in the app only after you confirm them in a dialog that lists them. It loads data from a web address only after you allow that address, the viewer gets that one file and not a redirect, and for a ZARRo store the dialog names the store's address, under which ZARRo then reads without following a redirect. It changes only how the viewer shows images, never their data or position, it never removes what the viewer shows unless the dialog says so, and it cannot capture the viewer or save images from it. When you use the page yourself, a request the agent already started does nothing more, and before it uses its files or the results of its latest run again it asks you in one dialog that names them and what that run was given, its files and the address it read; declining releases them. A dialog names what it asks about as it is when it opens, and if that changes before you allow it, it shows the change in place and asks again; loading the same example again is no change, and on the third change the dialog closes as declined. Escape, the close button and a click beside the dialog all decline, also after it showed a change. After you allow it, the agent gets that run's report and outputs exactly as the run ended, even if the page shows other results by then. Opening other files, picking an example or a handoff releases them at once, so it never runs on or reports an earlier examination by mistake. It can read what the viewer shows at any time, as you see it. Each app's Privacy dialog says what such an agent can read and do. Browsers without WebMCP load none of this. No browser enables WebMCP by default yet: Chrome offers it behind a testing flag, and each catalogue can hold an origin trial token for its host.

  Automation contracts can mark a parameter `required: true`. Easy MP2RAGE's acquisition values, QSMbly's echo times and field strength and micro-sam's prompts are now required, and the desktop contract schema and NeuroFlow tools accept and publish the mark.

- Updated dependencies [dce0e7f]
- Updated dependencies [94d6e09]
  - @neurodesk/webapp-components@0.29.0
  - @neurodesk/omezarr-convert@0.1.20261124

## 0.1.20261119

### Patch Changes

- Updated dependencies [3db69e4]
  - @neurodesk/webapp-components@0.28.1
  - @neurodesk/omezarr-convert@0.1.20261119

## 0.1.20261113

### Patch Changes

- Updated dependencies [3ae3eb4]
- Updated dependencies [3f0eab6]
  - @neurodesk/webapp-components@0.28.0
  - @neurodesk/omezarr-convert@0.1.20261113

## 0.1.20261111

### Minor Changes

- 83f5bb1: Add OME-Zarr Converter, which converts a microscopy TIFF, OME-TIFF, ImageJ hyperstack, TIFF/PNG/JPEG sequence or NIfTI image to a multiscale OME-Zarr in the browser: OME-NGFF 0.5 (Zarr v3, an RFC-9 .ozx archive) or 0.4 (Zarr v2), or straight into a folder. It keeps each axis's voxel size and unit, the channels and their names and colours, and builds a mean or nearest XY pyramid. On the OME retina example the nearest pyramid equals bioformats2raw 0.14.0's byte for byte with the same chunks, axes, scales and channel windows, the mean pyramid equals NumPy's, and both versions pass the OME-NGFF strict image schemas. `@neurodesk/webapp-components/file-io/tiff` gains `openTiffPages`, a page-at-a-time reader that keeps RGB samples apart, skips reduced-resolution pages and hands OME-TIFF to fiff, and its OME attribute parser reads single-quoted attributes and character references.

### Patch Changes

- Updated dependencies [d643e8d]
- Updated dependencies [3beb743]
- Updated dependencies [a2675b9]
- Updated dependencies [8fca61b]
- Updated dependencies [83f5bb1]
- Updated dependencies [65a2e2b]
  - @neurodesk/webapp-components@0.27.0
  - @neurodesk/omezarr-convert@0.1.20261111

## 0.0.20261109

### Patch Changes

- Updated dependencies
  - @neurodesk/omezarr-convert@0.0.20261109
