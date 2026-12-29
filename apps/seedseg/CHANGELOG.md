# seedseg

## 0.8.20261230

### Patch Changes

- e91d7b8: Disclose in the Privacy dialog that Google Analytics sets cookies to recognise returning browsers, and drop inaccurate "anonymous page views" wording.
- dad41e6: Fix edge-case handling across segmentation and image quality-control apps:

  - **SynthSeg**: require Hounsfield air and soft-tissue bands (including zero-padded full and clipped CTs) before auto-enabling CT mode so MRI scans with negative interpolation undershoot are not clipped to 0–80 HU, and report in the status bar when CT mode is enabled automatically.
  - **Spinal Cord Toolbox**: validate morphometry slice indices against the cord mask's superior-inferior slice count before running (locking controls during header validation so superseded runs cannot publish), fail clearly when a morphometry CSV has no numeric metrics, and prefix downloaded masks with the input file stem.
  - **BrainQCNet**: replace non-finite (NaN/Inf) voxels with zero during foreground cropping with an analysis-log warning instead of turning affected slices black, and validate areas-per-axis limits immediately after cropping before model download or slice classification.
  - **BrowserQC**: reject 4D multi-volume and non-scalar images at load with a clear message, replace non-finite (NaN/Inf) float voxels with 0 in calculation data with a status and log warning (refusing all-non-finite or zero-contrast images immediately), forward the last line of MindGrab's error log on worker failure, and explain that tissue-composition CSF is the brain-mask remainder outside GM and WM while `csf.nii` exports ventricles only.
  - **Brain2Print**: reject 4D multi-volume and RGB/complex NIfTI-1 and NIfTI-2 images at load and before segmentation with a clear message.
  - **LimbStack**: warn in the status bar, analysis log, seam notes, and metrics table when stitched stations leave a slice gap, and refuse 4D series missing `.bval`/`.bvec` files instead of finishing with zero outputs.
  - **MuscleMap**: catch per-scan segmentation errors so completed segmentations stay listed and downloadable, name the failing file, and continue processing remaining scans.
  - **SeedSeg**: reorient nnU-Net v2 inputs to canonical axial LAS order from the NIfTI affine before inference and map probabilities back to the input voxel grid so marker detection does not depend on stored axis order.
  - **Brainchomp**: detect rodent scans whose physical field of view looks ×10 human-scaled, warn with a one-click option to divide voxel sizes by 10 (preserving and scaling qform/sform transforms), and allow explicit large-FOV overrides in the UI, CLI, and automation contract.

- d37c324: Fix shared file reading, page-drop routing, and progress-bar edge cases across webapps:

  - Decode big-endian 16/32-bit horizontal-predictor (predictor 2) and float floating-point-predictor (predictor 3) TIFFs accurately instead of corrupting pixels.
  - Convert 8-bit YCbCr and 4-ink CMYK (`InkSet` 1) TIFF pages (including JPEG-compressed H&E slides) to RGB planes in `openTiffPlanes`, keep CIELab and custom/multi-ink separated TIFFs as raw sample planes, and refuse non-JPEG chroma-subsampled YCbCr cleanly.
  - Scale `writeTiffStack` X/YResolution denominators by powers of ten so sub-nanometre electron microscopy pixel sizes round-trip without uint32 overflow while keeping normal TIFF output byte-identical.
  - Report unsupported 1-bit bilevel TIFF masks as 1-bit rather than 0-bit.
  - Read JPEG EXIF orientation so portrait/rotated phone photos load upright instead of failing with a header dimension mismatch.
  - Treat unspecified NIfTI spatial units (`xyzt_units = 0`, nibabel/MATLAB default) as millimetres with a report warning, accept single-slice 3D/2D NIfTI volumes and NaN background voxels in quantitative apps, and report truncated `.nii.gz` files clearly instead of "Failed to fetch" or "Invalid image size".
  - Show truncated NIfTI load errors in MuscleMap and SeedSeg and keep Run disabled until a valid image loads.
  - Route multi-contrast page drops by BIDS/clinical contrast filename (`data-contrast`) in BISON and LST-AI, and accept two dropped files together in Interval Tools and Expression Map.
  - Stop indeterminate footer progress animations when a load fails or ends without `end()`.
  - Accept transposed `N × 3` bvec tables, comma-separated gradient files, and `NaN` directions on `b0` volumes in the shared diffusion gradient parsers and DWI2TRX.

- 55faf20: Download the original base image even when a segmentation is overlaid. This preserves all signed 64-bit voxel values, including the last voxel.
- e983503: Merge upstream astewartau/prostate 8d4a612..4cbc1f9:

  - Name real scratch paths instead of the ~/data link (#16)
  - SeedSeg v2: name the new scratch path (#17)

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
- Updated dependencies [dad41e6]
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
  - @neurodesk/seedseg@0.8.20261230

## 0.8.20261219

### Patch Changes

- 33b176e: Merge upstream astewartau/prostate c60b3e4..8d4a612:

  - Figures 2 and 3: label the 10 mm scale bars
  - Merge pull request #15 from astewartau/fig-scalebar-label

- 4789696: Merge upstream astewartau/prostate 5629326..c60b3e4:

  - Self-contained uv environments pinned to the October versions (#11)
  - Switch v2 scripts to the uv envs in $SCR/projects/prostate/env (#12)
  - Paper figures: T1-to-refinement arrow, no flag box, legible overlays
  - Figure 3: one heading over the grid instead of six panel titles
  - Merge pull request #13 from astewartau/paper-figures-legibility
  - Figure 1: two training inputs (labels and images)
  - Merge pull request #14 from astewartau/figure1-training-arrows

- Updated dependencies [18cbb2c]
  - @neurodesk/seedseg@0.8.20261219

## 0.7.20261213

### Patch Changes

- Offer the public PROSTATEx T1 acquisition for inference and mask download. Its marker status is unknown.
  - @neurodesk/seedseg@0.7.20261213

## 0.7.20261124

### Patch Changes

- 94d6e09: In a browser that offers WebMCP, every app registers tools with the browser's built-in AI agent. The agent can read what the app does, load any of its examples, use the files you already opened or ask you to choose others, run any operation and wait for its report, run it again with other settings without asking for the files again, move and restyle the viewer, and save an output of the run it names. When it needs a decision, it asks you in a dialog that says an AI agent is asking, and closing the dialog declines. It uses files you opened in the app only after you confirm them in a dialog that lists them. It loads data from a web address only after you allow that address, the viewer gets that one file and not a redirect, and for a ZARRo store the dialog names the store's address, under which ZARRo then reads without following a redirect. It changes only how the viewer shows images, never their data or position, it never removes what the viewer shows unless the dialog says so, and it cannot capture the viewer or save images from it. When you use the page yourself, a request the agent already started does nothing more, and before it uses its files or the results of its latest run again it asks you in one dialog that names them and what that run was given, its files and the address it read; declining releases them. A dialog names what it asks about as it is when it opens, and if that changes before you allow it, it shows the change in place and asks again; loading the same example again is no change, and on the third change the dialog closes as declined. Escape, the close button and a click beside the dialog all decline, also after it showed a change. After you allow it, the agent gets that run's report and outputs exactly as the run ended, even if the page shows other results by then. Opening other files, picking an example or a handoff releases them at once, so it never runs on or reports an earlier examination by mistake. It can read what the viewer shows at any time, as you see it. Each app's Privacy dialog says what such an agent can read and do. Browsers without WebMCP load none of this. No browser enables WebMCP by default yet: Chrome offers it behind a testing flag, and each catalogue can hold an origin trial token for its host.

  Automation contracts can mark a parameter `required: true`. Easy MP2RAGE's acquisition values, QSMbly's echo times and field strength and micro-sam's prompts are now required, and the desktop contract schema and NeuroFlow tools accept and publish the mark.

- Updated dependencies [dce0e7f]
- Updated dependencies [94d6e09]
  - @neurodesk/webapp-components@0.29.0
  - @neurodesk/seedseg@0.7.20261124

## 0.7.20261119

### Patch Changes

- Updated dependencies [3db69e4]
  - @neurodesk/webapp-components@0.28.1
  - @neurodesk/seedseg@0.7.20261119

## 0.7.20261113

### Patch Changes

- Updated dependencies [3ae3eb4]
- Updated dependencies [3f0eab6]
  - @neurodesk/webapp-components@0.28.0
  - @neurodesk/seedseg@0.7.20261113
- f525ce6: Merge upstream astewartau/prostate 2968f64..5629326:

  - web: load dicompare from its current host (astewartau.github.io/dicompare-web), worker URL included
  - demo: DICOM protocol tags checked by the SeedSeg dicompare schema; BodyPartExamined PELVIS
  - Merge pull request #7 from astewartau/dicompare-host
  - Merge pull request #8 from astewartau/demo-dicom-tags
  - chore: bump version to 0.4.0
  - demo: document how the example images are produced (methods, parameters, reproduction, provenance of the published set)
  - Merge pull request #9 from astewartau/demo-docs
  - seedseg_onnx: reject invalid voxel spacing with a clear error
  - Merge pull request #10 from astewartau/onnx-spacing-guard

- Updated dependencies [39acd6c]
  - @neurodesk/seedseg@0.7.20261113

## 0.7.20261112

### Patch Changes

- 56aad6c: Serve NiiVue from SeedSeg's own origin. The page loaded NiiVue from unpkg with a classic script tag, so one failed request to that host left the app without its viewer and startup stopped with `niivue is not defined`. The build now fetches the same pinned NiiVue 0.68.2 file, checks its SHA-256 and ships it with the app.
  - @neurodesk/seedseg@0.7.20261112

## 0.7.20261111

### Patch Changes

- Updated dependencies [d643e8d]
- Updated dependencies [3beb743]
- Updated dependencies [a2675b9]
- Updated dependencies [8fca61b]
- Updated dependencies [83f5bb1]
- Updated dependencies [65a2e2b]
  - @neurodesk/webapp-components@0.27.0
  - @neurodesk/seedseg@0.7.20261111

## 0.7.20261110

### Patch Changes

- 3877250: The musculoskeletal and microscopy catalogues are now titled "MSK Webapps" and "Microscopy Webapps", without "SciGet". The page title and the app bar's "More … web apps" link follow; the SciGet logo and hub link stay.
  - @neurodesk/seedseg@0.7.20261110

## 0.7.20261109

### Patch Changes

- Updated dependencies [6ca6f49]
  - @neurodesk/webapp-components@0.26.0
  - @neurodesk/seedseg@0.7.20261109

## 0.7.20261108

### Patch Changes

- 22c7b3c: MuscleMap, SeedSeg and Carotid Flow move to the SciGet MSK catalogue at https://mskapps.sciget.org/. Links to their old addresses on webapps.neurodesk.org redirect there with the rest of the path, the query and the fragment. Their app bar, page title and privacy text name SciGet.

  DICOM View on webapps.neurodesk.org no longer offers MuscleMap, SeedSeg or Carotid Flow under "Open in another webapp", because a handoff only works within one site. These apps still open DICOM and NIfTI files directly, and the desktop suite keeps every handoff.

- Updated dependencies [fbe693d]
- Updated dependencies [af1bc1e]
- Updated dependencies [7539ad5]
- Updated dependencies [aa722fe]
- Updated dependencies [8327887]
- Updated dependencies [6102c59]
  - @neurodesk/webapp-components@0.25.0
  - @neurodesk/seedseg@0.7.20261108

## 0.7.20261104

### Patch Changes

- Updated dependencies
  - @neurodesk/webapp-components@0.24.0
  - @neurodesk/seedseg@0.7.20261104

## 0.7.20261103

### Patch Changes

- Updated dependencies [491c3ce]
  - @neurodesk/webapp-components@0.23.0
  - @neurodesk/seedseg@0.7.20261103
- Updated dependencies [8e9346d]
- Updated dependencies [239dedd]
  - @neurodesk/webapp-components@0.22.4
  - @neurodesk/seedseg@0.7.20261103

## 0.7.20261102

### Patch Changes

- 2a5eef8: Record upstream astewartau/prostate at 2968f64. Preserve the shared scientific pipeline and locally staged, lazy Dicompare reporting. Exclude the upstream synthetic example under the interface standard's SeedSeg exception, and record that constraint for future syncs.
  - @neurodesk/seedseg@0.7.20261102

## 0.7.20261031

### Patch Changes

- Updated dependencies [d8ac48c]
- Updated dependencies [b84a269]
  - @neurodesk/webapp-components@0.22.3
  - @neurodesk/seedseg@0.7.20261031

## 0.7.20261027

### Minor Changes

- 7019541: Integrate upstream nnU-Net v2 through the shared browser and command-line pipeline.
  Use pinned fold models, nonzero cropping, normalization, Gaussian sliding windows,
  optional mirroring, per-fold probability averaging and ranked marker detections.
  Default to network 1 without mirroring, with WebGPU first and WebAssembly fallback.
  Retain the legacy v1 consensus under Advanced and through explicit CLI options.
  Update ONNX Runtime to 1.30.0 and keep its loaders within the app service-worker scope.
  Keep the shared shell, model downloader, NIfTI helpers, progress and mask editing.
  Load the optional acquisition report on demand so an unavailable report host does
  not block segmentation. Add detection reports and browser/CLI parity coverage.

### Patch Changes

- Record the ONNX WebGPU device limits, uncaptured errors and unexpected device-loss reason in the technical log without blocking inference or changing backend fallback.
  - @neurodesk/seedseg@0.7.20261027
- Preserve WebAssembly fallback when a failed WebGPU session also rejects cleanup. Validate the five-fold ensemble and mirroring against WebAssembly on a verified hardware adapter in full Chromium.
- Updated dependencies
  - @neurodesk/seedseg@0.7.20261027
- Use the registered report worker so optional DICOM reporting resolves from the SeedSeg offline inventory.
  - @neurodesk/seedseg@0.7.20261027
- Updated dependencies [7019541]
  - @neurodesk/seedseg@0.7.20261027

## 0.6.20261027

### Patch Changes

- fd54995: Load the dicompare protocol checker, its worker and schemas from webapps.neurodesk.org/dicompare instead of the unavailable dicompare.neurodesk.org deployment. Keep QSMbly's worker in single-app offline bundles and preserve the URL adaptations during upstream sync. SeedSeg continues to use its locally staged report assets.
  - @neurodesk/seedseg@0.6.20261027
- Stage the canonical Dicompare controller, worker and SeedSeg schema locally. Keep optional reporting lazy while removing the remote report host from its code and schema loading path. Bound browser-test startup waits independently of scientific processing.
  - @neurodesk/seedseg@0.6.20261027
- Load optional DICOM reporting only when requested so an unavailable or stalled report host cannot block startup or scan conversion.
  - @neurodesk/seedseg@0.6.20261027
- Wait until the Report button is pressed before loading optional DICOM reporting, so a stalled report host cannot delay scan conversion.
  - @neurodesk/seedseg@0.6.20261027
- Updated dependencies
  - @neurodesk/webapp-components@0.22.2
  - @neurodesk/seedseg@0.6.20261027
- Load optional DICOM reporting on demand so an unavailable report host cannot prevent NIfTI input or segmentation.
  - @neurodesk/seedseg@0.6.20261027
- Updated dependencies
  - @neurodesk/webapp-components@0.22.1
  - @neurodesk/seedseg@0.6.20261027

## 0.6.20261024

### Patch Changes

- Updated dependencies [bd5f3a8, 0066f60]
  - @neurodesk/webapp-components@0.22.0
  - @neurodesk/seedseg@0.6.20261024
- Updated dependencies [941884c]
- Updated dependencies [a028e96]
- Updated dependencies [650ce5f]
- Updated dependencies [343c256]
- Updated dependencies [941884c]
  - @neurodesk/webapp-components@0.21.0
  - @neurodesk/seedseg@0.6.20261024
- Updated dependencies [3a7e5bb]
- Updated dependencies [72cbb8d]
  - @neurodesk/webapp-components@0.20.0
  - @neurodesk/seedseg@0.6.20261024
- Updated dependencies [3fc9cf2]
  - @neurodesk/webapp-components@0.19.1
  - @neurodesk/seedseg@0.6.20261024
- Updated dependencies
  - @neurodesk/webapp-components@0.21.1
  - @neurodesk/seedseg@0.6.20261024
- Updated dependencies [328cb77]
  - @neurodesk/webapp-components@0.20.1
  - @neurodesk/seedseg@0.6.20261024
- Updated dependencies [14a8b29]
- Updated dependencies [941884c]
  - @neurodesk/webapp-components@0.20.0
  - @neurodesk/seedseg@0.6.20261024
- Updated dependencies
  - @neurodesk/webapp-components@0.19.3
  - @neurodesk/seedseg@0.6.20261024
- Updated dependencies
  - @neurodesk/webapp-components@0.19.2
  - @neurodesk/seedseg@0.6.20261024

## 0.6.20261022

### Patch Changes

- Updated dependencies [d32b485]
  - @neurodesk/webapp-components@0.19.0
  - @neurodesk/seedseg@0.6.20261022

## 0.6.20261020

### Patch Changes

- Updated dependencies [c865c0c]
  - @neurodesk/webapp-components@0.17.1
  - @neurodesk/seedseg@0.6.20261020
- Updated dependencies [a36fde4]

  - @neurodesk/webapp-components@0.18.0
  - @neurodesk/seedseg@0.6.20261020

- Updated dependencies [14db080]

- Updated dependencies [03261d0]

- Updated dependencies [c865c0c]

  - @neurodesk/webapp-components@0.17.0
  - @neurodesk/seedseg@0.6.20261020

- Updated dependencies [ea2a6d2]

- Updated dependencies [3f1d770]

- Updated dependencies [d9718cd]

- Updated dependencies [c1a4dda]

- Updated dependencies [3329c39]

- Updated dependencies [46935f7]

  - @neurodesk/webapp-components@0.16.0
  - @neurodesk/seedseg@0.6.20261020

- Updated dependencies [d9718cd]

  - @neurodesk/webapp-components@0.16.3
  - @neurodesk/seedseg@0.6.20261020

- Updated dependencies [4b40da1]

  - @neurodesk/webapp-components@0.17.0
  - @neurodesk/seedseg@0.6.20261020

  - @neurodesk/webapp-components@0.16.3
  - @neurodesk/seedseg@0.6.20261020

- Updated dependencies [a36fde4]

- Updated dependencies

- Updated dependencies

  - @neurodesk/webapp-components@0.17.0
  - @neurodesk/seedseg@0.6.20261020

- Updated dependencies

  - @neurodesk/webapp-components@0.18.0
  - @neurodesk/seedseg@0.6.20261020

- Updated dependencies
  - @neurodesk/webapp-components@0.17.1
  - @neurodesk/seedseg@0.6.20261020
- Updated dependencies [4b40da1]

- NiiVue moves to 1.0.0-rc.26 in Brain Extraction, Carotid Flow, SYNcro, SynthSeg, White Matter Lesions, and, through the shared FreeBrowse viewer, Spinal Cord Toolbox, DICOM View and TopoFit. From rc.25, NiiVue places a loaded drawing on the right voxels of a sagittal or otherwise permuted image (niivue/mono#251), so the mask editor no longer probes and reverses NiiVue's load on opening a mask. Opening a mask for editing now takes one load instead of up to five on such images. MuscleMap, SeedSeg and VesselBoost run NiiVue 0.68, which already loaded drawings correctly; they pick up the simpler editor.

  From rc.22 NiiVue renders with WebGL2 by default, so the five apps that pinned rc.11 or rc.14 draw their viewer with WebGL2 even where WebGPU is available; segmentation and other processing keep their own WebGPU backends.

- Updated dependencies
  - @neurodesk/webapp-components@0.17.2
  - @neurodesk/seedseg@0.6.20261020
- Updated dependencies [14db080]

## 0.6.20261019

### Patch Changes

- Updated dependencies [af2e8db]

- Updated dependencies [b3404ec]
  - @neurodesk/webapp-components@0.16.3
  - @neurodesk/seedseg@0.6.20261019

## 0.6.20261018

### Patch Changes

- Updated dependencies [7c0d201]

  - @neurodesk/webapp-components@0.16.2
  - @neurodesk/seedseg@0.6.20261018

- Updated dependencies [46935f7]

  - @neurodesk/webapp-components@0.16.1
  - @neurodesk/seedseg@0.6.20261018

- Updated dependencies [ea2a6d2]

- Updated dependencies [0511cd7]

- Updated dependencies [3329c39]

  - @neurodesk/webapp-components@0.16.0

- Updated dependencies [b67e4e9]

  - @neurodesk/webapp-components@0.15.1
  - @neurodesk/seedseg@0.6.20261018

- Updated dependencies [b68209b]

  - @neurodesk/webapp-components@0.15.0
  - @neurodesk/seedseg@0.6.20261018

- Updated dependencies [2ae93ae]

- Updated dependencies [ccb2970]

- Updated dependencies [67a5a8f]

  - @neurodesk/webapp-components@0.14.4
  - @neurodesk/seedseg@0.6.20261018

- Updated dependencies [b67e4e9]
  - @neurodesk/webapp-components@0.15.1
  - @neurodesk/seedseg@0.6.20261018

## 0.6.20261017

### Patch Changes

- Updated dependencies [b547d52]
  - @neurodesk/webapp-components@0.14.3
  - @neurodesk/seedseg@0.6.20261017

## 0.6.20261016

### Patch Changes

- Persist checksum-verified model and example caches across browser restarts. Bind runtime caches to each document’s checksum manifest to avoid reusing bytes from a different deployment.

- Updated dependencies

  - @neurodesk/webapp-components@0.14.2
  - @neurodesk/seedseg@0.6.20261016

- Updated dependencies [7443048]

  - @neurodesk/webapp-components@0.14.1
  - @neurodesk/seedseg@0.6.20261016

- Updated dependencies [7443048]
  - @neurodesk/webapp-components@0.14.1
  - @neurodesk/seedseg@0.6.20261016

## 0.6.20261015

### Patch Changes

- dd65e6a: Visual refresh: Inter, neutral greys with the Neurodesk logo green for action,
  focus and selection only, a compact 48px app bar, sentence-case section titles
  and a quieter status bar. The example menu is now the input control: examples,
  then Choose files… and Choose folder…. The whole window, the viewer included,
  accepts dropped files; a drop mid-session replaces the inputs with Undo in the
  status bar. Before any input the status reads "Drag and drop files". MuscleMap
  drops its separate drop box and Add File(s) button.

  Page drops fill empty image slots in order while keeping DICOM series together.
  New selections supersede unfinished drop traversal, and registration apps load
  each dropped image in order. The shared drop handler also respects the different
  native input and file-field event contracts.
  Failed imports leave only successfully loaded slots occupied, and Undo can
  restore loaded examples.

- Updated dependencies [dd65e6a]

- Updated dependencies [dcc74e7]
  - @neurodesk/webapp-components@0.14.0
  - @neurodesk/seedseg@0.6.20261015

## 0.6.20261014

### Patch Changes

- 498263f: Cite always opens the shared citation list, which ends with the Neurodesk
  paper; the app's own Citations dialog is removed.

- Updated dependencies [27c9549]

- Updated dependencies [850e642]

- Updated dependencies [ad92e2f]
  - @neurodesk/webapp-components@0.13.0
  - @neurodesk/seedseg@0.6.20261014

## 0.6.20261012

### Patch Changes

- Updated dependencies
  - @neurodesk/webapp-components@0.12.3
  - @neurodesk/seedseg@0.6.20261012

## 0.6.20261010

### Minor Changes

- Share SeedSeg preprocessing, ensemble inference and marker selection between the browser and a portable CPU command line. Verify every checkpoint on download and cache load, include the four models and QSM runtime in offline archives, and validate native/browser masks against the existing positive synthetic localization fixture. Clinical-reference validation remains pending.

### Patch Changes

- Updated dependencies

  - @neurodesk/webapp-components@0.12.2
  - @neurodesk/seedseg@0.6.20261010

  - @neurodesk/seedseg@0.6.20261010

- Updated dependencies

  - @neurodesk/webapp-components@0.12.2
  - @neurodesk/seedseg@0.6.20261010

- Updated dependencies
  - @neurodesk/seedseg@0.6.20261010

## 0.5.20261010

### Patch Changes

- Updated dependencies
  - @neurodesk/webapp-components@0.12.1

## 0.5.20261009

### Patch Changes

- Updated dependencies [66bf9e9]

- Updated dependencies [501ea0c]
  - @neurodesk/webapp-components@0.12.0

## 0.5.20261007

### Patch Changes

- Updated dependencies [22aa4bf]

  - @neurodesk/webapp-components@0.11.1

- Updated dependencies

  - @neurodesk/webapp-components@0.11.0

- 70f2770: Space the technical log's Copy and Clear buttons apart by grouping them in the shared `nd-console-actions` row; they had run together as "CopyClear". Remove the unused legacy `.console-clear` styles.

- Updated dependencies [70f2770]

  - @neurodesk/webapp-components@0.10.2

- Updated dependencies [70f2770]
  - @neurodesk/webapp-components@0.10.2

## 0.5.20261004

### Patch Changes

- Updated dependencies

  - @neurodesk/webapp-components@0.10.1

- 2e9d4ea: Correct the consensus marker mask in the viewer before downloading it. The Consensus result has an Edit button that opens the shared mask editor with Draw, Erase and Fill tools, Undo, Apply and Cancel. Apply replaces the result, which is then labelled `Consensus (edited)`, and Download returns the edited mask as a uint8 NIfTI with the same name. The automation report keeps the masks the pipeline computed. SeedSeg now loads NiiVue 0.68.2, whose drawing API has the brush size the editor needs.

- Updated dependencies [0204fe1]

- Updated dependencies [ec85a09]

  - @neurodesk/webapp-components@0.10.0

  - @neurodesk/webapp-components@0.9.0

- Updated dependencies [ec85a09]

  - @neurodesk/webapp-components@0.10.0

- Updated dependencies
  - @neurodesk/webapp-components@0.9.0

## 0.5.20261003

### Patch Changes

- Updated dependencies
  - @neurodesk/webapp-components@0.8.0

## 0.5.20260930

### Patch Changes

- Updated dependencies

  - @neurodesk/webapp-components@0.6.2

- Updated dependencies

  - @neurodesk/webapp-components@0.7.0

- Updated dependencies

  - @neurodesk/webapp-components@0.6.2

  - @neurodesk/webapp-components@0.7.0

## 0.5.20260928

### Patch Changes

- 93381e8: Remove the static bottom bar (version, privacy sentence, duplicate More Apps and GitHub links) from the six inference-workspace apps. The shared app bar already shows the version and links, and Privacy has its own dialog. The unused `.app-footer` and `.nd-app-footer` rules leave the shared stylesheets and the hosted theme.

- 93381e8: Every app now opens on its workspace and shows live status only in the bottom bar: a short message, a progress bar, elapsed time and a cancel × that appears while a run can be cancelled. Start pages, landing overlays and welcome modals are gone, and their copy moved to About. Every app has a technical log below the viewer that starts collapsed. Sidebar help longer than 90 characters moved into info tooltips or About, and each sidebar has one primary action. `ProgressManager` now drives the design-system footer, including the elapsed counter and the cancel button.

  The shared example selector shows one short line once an example loads; the description and expected result moved to a tooltip beside the Example label. NiiMath gained the shared layout tabs and About dialog and no longer ships app CSS.

- Updated dependencies

- Updated dependencies [93381e8]

  - @neurodesk/webapp-components@0.6.0

- Updated dependencies

  - @neurodesk/webapp-components@0.6.1

- Updated dependencies [93381e8]

  - @neurodesk/webapp-components@0.6.0

  - @neurodesk/webapp-components@0.6.1

### Minor Changes

- Expose typed operations across the application catalog, including multiple inputs, DICOM series selection, variable artifacts and viewer workflows. Share awaited processing and cancellation between each app and its agent adapter. Publish verified result reports and scientific provenance.

  Add bounded desktop viewer sessions and MCP controls using public viewer APIs. Native SynthSeg now reports per-label counts and physical volumes. Include real-model CPU checks and a Mac runner for Metal, WebGPU and buffer-planning evidence without raising the validated SynthSeg limit.

## 0.4.20260928

### Patch Changes

- Updated dependencies
  - @neurodesk/webapp-components@0.5.0

## 0.4.20260924

### Patch Changes

- Updated dependencies [39a9ea5]
  - @neurodesk/webapp-components@0.4.5

## 0.4.20260923

### Patch Changes

- 3e6b9a7: Add a Support action to the shared application bar, so every webapp offers one
  route to the maintainers. It opens a GitHub issue on the monorepo that is
  already filled in: the app and its build, the browser, the window size, whether
  WebGPU and cross-origin isolation are available, and headings that ask for
  reproduction steps or, for a feature suggestion, what the app should do instead.
  The prefilled page address keeps only origin and path, because app state in a
  query or fragment can name a user's own files.

## 0.4.20260920

### Patch Changes

- Updated dependencies

  - @neurodesk/webapp-components@0.4.2

- Updated dependencies [4959500]

  - @neurodesk/webapp-components@0.4.4

- Updated dependencies

  - @neurodesk/webapp-components@0.4.3

- Updated dependencies

  - @neurodesk/webapp-components@0.4.2

  - @neurodesk/webapp-components@0.4.3

## 0.4.20260918

### Minor Changes

- Keep ONNX thread workers inside each application's service-worker scope so model loading completes on static hosting. Test threaded model loading across the composite site before deployment.

## 0.3.20260918

### Patch Changes

- Replace shared UI builders with light-DOM custom elements for consoles, file fields, result lists, viewer toolbars and example selectors. Migrate app callers, isolate control IDs and upload scopes, and preserve state while cleaning up listeners and cancelled downloads across component removal.

- Updated dependencies

  - @neurodesk/webapp-components@0.4.0

  - @neurodesk/webapp-components@0.3.1

- Remove the unsuitable synthetic example and its selector from SeedSeg. Load scans through the file picker or drag and drop.

- Updated dependencies

  - @neurodesk/webapp-components@0.4.1

- Updated dependencies

  - @neurodesk/webapp-components@0.3.1

  - @neurodesk/webapp-components@0.4.1

## 0.3.20260916

### Patch Changes

- Standardize example selection across the app catalog with complete scientific input bundles, shared cancellation and retry, and explicit processing. Add missing examples, curate existing datasets, fix QSMbly retry and TopoFit cancellation, and require example manifests and browser coverage for every app and the generator.

- Stage the ONNX JSEP runtime required by the inference worker so the hosted synthetic example can run all four models and download results.

- Updated dependencies
  - @neurodesk/webapp-components@0.3.0

## 0.3.20260915

### Patch Changes

- Updated dependencies

  - @neurodesk/webapp-components@0.2.0

  - @neurodesk/webapp-components@0.2.2

- Updated dependencies

  - @neurodesk/webapp-components@0.2.1

- Updated dependencies

  - @neurodesk/webapp-components@0.2.2

- Updated dependencies

  - @neurodesk/webapp-components@0.2.0

  - @neurodesk/webapp-components@0.2.1

### Minor Changes

- Add a shared Standalone action and offline desktop packaging with included, checksum-verified models and runtime dependencies. Remove the lightNIIng topbar link while retaining its About statement.

## 0.2.20260914

### Patch Changes

- Updated dependencies

  - @neurodesk/webapp-components@0.1.4

- Updated dependencies [3cd773f]

- Updated dependencies [4add8da]

  - @neurodesk/webapp-components@0.1.5

- Updated dependencies [4add8da]

  - @neurodesk/webapp-components@0.1.5

## 0.2.20260910

### Minor Changes

- Release the complete application catalog after integrating BrowserQC, dwi2trx and SynthSeg. Preserve shared interface behavior and publish bundles with synchronized date versions.

## 0.1.20260910

### Changes

- Adopt MAJOR.MINOR.YYYYMMDD versioning, link every app to the lightNIIng ecosystem (lightniing.org) from the app bar and About dialog, and keep build scratch files off the shared /tmp volume.

## 0.1.9

### Patch Changes

- Apply the shared design system and the registry-driven About and Cite dialogs. Every app now states that it is developed and hosted by the Neurodesk team, lists the packages under the hood, names the lightning.org ecosystem, and cites one paper per implemented method plus the Neurodesk platform paper. SynthSR, SYNcro, Deface, BrowserQC and NiiMath use the shared workspace vocabulary (compact sections, one scan picker, shared toolbar, status bar and dialogs).

- Updated dependencies
  - @neurodesk/webapp-components@0.1.3

## 0.1.8

### Patch Changes

- cd790d5: Finish shared imaging convergence by centralizing worker sessions, input handling, app-specific controllers, workspace styles, and runtime clients. Strengthen shell contracts and regression coverage.

## 0.1.7

### Patch Changes

- 5560336: Consolidate imaging workers, pipeline execution, viewer behavior, NIfTI serialization, runtime wrappers, shared styling, and hosted shell controls. Fix CALMaR analysis startup and layout, and remove horizontal overflow from Deface controls.

## 0.1.6

### Patch Changes

- 90762b0: Fix ONNX Runtime WASM URLs in composite-site builds so inference loads the shared runtime without duplicating the `/_runtime/` path.

## 0.1.5

### Patch Changes

- 46be48e: Add a persistent light and dark theme switch to the webapp catalog and every hosted or standalone webapp bundle.

## 0.1.4

### Patch Changes

- Standardize the Neurodesk app shell and add DNT/GPC-respecting page-view analytics with aggregate per-app usage statistics.

## 0.1.3

### Patch Changes

- Align the application interfaces with the Neurodesk design system and point app source links at the webapps monorepo.

## 0.1.2

### Patch Changes

- 4a4dd72: Apply the Neurodesk designer-guide theme to hosted and standalone webapp bundles.
