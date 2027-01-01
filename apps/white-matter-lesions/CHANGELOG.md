# white-matter-lesions

## 0.7.20270101

### Patch Changes

- @neurodesk/synthsr@0.7.20270101
- @neurodesk/white-matter-lesions@0.7.20270101

## 0.7.20261230

### Patch Changes

- 1638b6c: Fix immediate post-load visibility, workspace entry, and UX bugs across 20 neuro webapps from the catalog-wide audit:

  - **DICOM & BIDS:** open `dicompare` directly into `/workspace` (preserving handoff hashes and showing idle status notes); display discovered DICOM series immediately on load and auto-render the first converted NIfTI after conversion in `reproin`; render an immediate BIDS inventory and 3-plane slice preview on dataset load in `fastprep`; await first-series conversion and display before resolving example `onLoad` in `dicomview`; gate `Download BIDS ZIP` with a clear readiness hint and show an interactive 3-plane MRI preview alongside `Series review` in `dcm2niix`.
  - **Registration, preprocessing & DWI:** disable `#robustFov` until both images load and stop toggling it from auto-launching registration in `edgereg`; probe `navigator.gpu?.requestAdapter()` asynchronously before enabling `#useGpu` in `fireants`; compute robust percentile display windows after processing in `n4` and `degibbs`; use a transparent `clipPlaneColor` for the 3D brain cutaway in `disconnectome`; clarify the non-WebGPU MindGrab masking notice and match the `"Mask + fit tensor"` prompt in `dwi2trx`.
  - **Lesion & segmentation:** disable `#runLesionPreparationButton` and `#runFullPipelineButton` while a pipeline run is active and update `footer#status` on example/input load in `calmar`; switch back from the `Report` tab to the MRI viewer on new scan loads and hide the overlay opacity slider while viewing `Report` in `openads`; clear stale `#location` coordinates on series/slice/axis switches in `medsam2`; await `show()` before marking imports ready in `brain-extraction`; start `Advanced settings` collapsed in `white-matter-lesions`.
  - **QC, qMRI & privacy:** clear stale `#location` text, remove numbered sidebar headings/subtitle, and wire `ProgressManager` elapsed timer and cancel control in `deface`; clear stale `#location` text and add a live 10 s review countdown hint that requires both 10 s inspection and user interaction before unlocking `#rateSave` in `browserqc`; update `footer#status` on example load, make `Start QSM` the sole primary sidebar action, and surface single-echo `Start T2* & R2*` errors visibly in `#statusText` in `qsmbly`; tighten sidebar field grouping so `Fit pRF model` fits above the fold at 1440×900 in `samsrf`.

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
  - @neurodesk/white-matter-lesions@0.7.20261230
  - @neurodesk/synthsr@0.7.20261230
  - @neurodesk/synthstrip@0.2.0

## 0.7.20261219

### Patch Changes

- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies [d9f0974]
  - @neurodesk/synthsr@0.7.20261219
  - @neurodesk/white-matter-lesions@0.7.20261219

## 0.6.20261218

### Minor Changes

- Enable the shared responsive inline viewer contrast controls (Min/Max, W/L, Auto, Reset, and time-sliced background refinement).

### Patch Changes

- Open a selected result directly in another app on the same site. The result picker lists apps that accept the file format, leaves original inputs out and keeps individual downloads available. Table transfers preserve the original cell text while downloaded CSV files keep their spreadsheet protection.
- Avoid V8 JavaScript heap out-of-memory aborts on high-resolution 3D FLAIR scans by replacing `Uint8Array.from(typedArray, mapFn)` with direct typed-array loops in `nonzeroMask` and `threshold`.
- Updated dependencies
  - @neurodesk/white-matter-lesions@0.6.20261218

## 0.5.20261124

### Patch Changes

- 94d6e09: In a browser that offers WebMCP, every app registers tools with the browser's built-in AI agent. The agent can read what the app does, load any of its examples, use the files you already opened or ask you to choose others, run any operation and wait for its report, run it again with other settings without asking for the files again, move and restyle the viewer, and save an output of the run it names. When it needs a decision, it asks you in a dialog that says an AI agent is asking, and closing the dialog declines. It uses files you opened in the app only after you confirm them in a dialog that lists them. It loads data from a web address only after you allow that address, the viewer gets that one file and not a redirect, and for a ZARRo store the dialog names the store's address, under which ZARRo then reads without following a redirect. It changes only how the viewer shows images, never their data or position, it never removes what the viewer shows unless the dialog says so, and it cannot capture the viewer or save images from it. When you use the page yourself, a request the agent already started does nothing more, and before it uses its files or the results of its latest run again it asks you in one dialog that names them and what that run was given, its files and the address it read; declining releases them. A dialog names what it asks about as it is when it opens, and if that changes before you allow it, it shows the change in place and asks again; loading the same example again is no change, and on the third change the dialog closes as declined. Escape, the close button and a click beside the dialog all decline, also after it showed a change. After you allow it, the agent gets that run's report and outputs exactly as the run ended, even if the page shows other results by then. Opening other files, picking an example or a handoff releases them at once, so it never runs on or reports an earlier examination by mistake. It can read what the viewer shows at any time, as you see it. Each app's Privacy dialog says what such an agent can read and do. Browsers without WebMCP load none of this. No browser enables WebMCP by default yet: Chrome offers it behind a testing flag, and each catalogue can hold an origin trial token for its host.

  Automation contracts can mark a parameter `required: true`. Easy MP2RAGE's acquisition values, QSMbly's echo times and field strength and micro-sam's prompts are now required, and the desktop contract schema and NeuroFlow tools accept and publish the mark.

- Updated dependencies [f316dac]
- Updated dependencies [dce0e7f]
- Updated dependencies [94d6e09]
  - @neurodesk/runtime-support@0.10.0
  - @neurodesk/webapp-components@0.29.0
  - @neurodesk/synthsr@0.6.20261124
  - @neurodesk/synthstrip@0.2.0
  - @neurodesk/white-matter-lesions@0.5.20261124

## 0.5.20261119

### Patch Changes

- Updated dependencies [3db69e4]
  - @neurodesk/webapp-components@0.28.1
  - @neurodesk/runtime-support@0.9.27
  - @neurodesk/white-matter-lesions@0.5.20261119
  - @neurodesk/synthsr@0.6.20261119
  - @neurodesk/synthstrip@0.2.0

## 0.5.20261113

### Patch Changes

- Updated dependencies [3ae3eb4]
- Updated dependencies [3f0eab6]
- Updated dependencies [9312d3a]
  - @neurodesk/webapp-components@0.28.0
  - @neurodesk/runtime-support@0.9.26
  - @neurodesk/synthsr@0.6.20261113
  - @neurodesk/white-matter-lesions@0.5.20261113
  - @neurodesk/synthstrip@0.2.0

## 0.5.20261111

### Patch Changes

- Updated dependencies [d643e8d]
- Updated dependencies [3beb743]
- Updated dependencies [a2675b9]
- Updated dependencies [8fca61b]
- Updated dependencies [83f5bb1]
- Updated dependencies [65a2e2b]
  - @neurodesk/webapp-components@0.27.0
  - @neurodesk/runtime-support@0.9.25
  - @neurodesk/white-matter-lesions@0.5.20261111
  - @neurodesk/synthsr@0.6.20261111
  - @neurodesk/synthstrip@0.2.0

## 0.5.20261109

### Patch Changes

- Updated dependencies [6ca6f49]
  - @neurodesk/webapp-components@0.26.0
  - @neurodesk/runtime-support@0.9.24
  - @neurodesk/white-matter-lesions@0.5.20261109
  - @neurodesk/synthsr@0.6.20261109
  - @neurodesk/synthstrip@0.2.0

## 0.5.20261108

### Patch Changes

- Updated dependencies [fbe693d]
- Updated dependencies [af1bc1e]
- Updated dependencies [7539ad5]
- Updated dependencies [aa722fe]
- Updated dependencies [8327887]
- Updated dependencies [6102c59]
  - @neurodesk/webapp-components@0.25.0
  - @neurodesk/runtime-support@0.9.23
  - @neurodesk/white-matter-lesions@0.5.20261108
  - @neurodesk/synthsr@0.6.20261108
  - @neurodesk/synthstrip@0.2.0

## 0.5.20261104

### Patch Changes

- Updated dependencies
  - @neurodesk/webapp-components@0.24.0
  - @neurodesk/runtime-support@0.9.22
  - @neurodesk/white-matter-lesions@0.5.20261104
  - @neurodesk/synthsr@0.6.20261104
  - @neurodesk/synthstrip@0.2.0

## 0.5.20261103

### Patch Changes

- Updated dependencies [491c3ce]
  - @neurodesk/webapp-components@0.23.0
  - @neurodesk/runtime-support@0.9.21
  - @neurodesk/white-matter-lesions@0.5.20261103
  - @neurodesk/synthsr@0.6.20261103
  - @neurodesk/synthstrip@0.2.0
- Updated dependencies [8e9346d]
- Updated dependencies [239dedd]
  - @neurodesk/webapp-components@0.22.4
  - @neurodesk/runtime-support@0.9.20
  - @neurodesk/white-matter-lesions@0.5.20261103
  - @neurodesk/synthsr@0.6.20261103
  - @neurodesk/synthstrip@0.2.0

## 0.5.20261031

### Patch Changes

- Updated dependencies [d8ac48c]
- Updated dependencies [b84a269]
  - @neurodesk/runtime-support@0.9.19
  - @neurodesk/webapp-components@0.22.3
  - @neurodesk/synthsr@0.6.20261031
  - @neurodesk/synthstrip@0.2.0
  - @neurodesk/white-matter-lesions@0.5.20261031

## 0.5.20261027

### Patch Changes

- Updated dependencies
  - @neurodesk/white-matter-lesions@0.5.20261027
- Updated dependencies
  - @neurodesk/webapp-components@0.22.2
  - @neurodesk/runtime-support@0.9.18
  - @neurodesk/white-matter-lesions@0.5.20261027
  - @neurodesk/synthsr@0.6.20261027
  - @neurodesk/synthstrip@0.2.0
- Updated dependencies
  - @neurodesk/webapp-components@0.22.1
  - @neurodesk/white-matter-lesions@0.5.20261027
  - @neurodesk/runtime-support@0.9.17
  - @neurodesk/synthsr@0.6.20261027
  - @neurodesk/synthstrip@0.2.0

## 0.5.20261025

### Patch Changes

- Updated dependencies [74b9c63]
  - @neurodesk/runtime-support@0.9.16
  - @neurodesk/synthsr@0.6.20261025
  - @neurodesk/synthstrip@0.2.0
  - @neurodesk/white-matter-lesions@0.5.20261025
- Updated dependencies [99037b6]
  - @neurodesk/runtime-support@0.9.15
  - @neurodesk/synthsr@0.6.20261025
  - @neurodesk/synthstrip@0.2.0
  - @neurodesk/white-matter-lesions@0.5.20261025

## 0.5.20261024

### Patch Changes

- Updated dependencies [bd5f3a8, 0066f60]
  - @neurodesk/webapp-components@0.22.0
  - @neurodesk/runtime-support@0.9.12
  - @neurodesk/synthsr@0.6.20261024
  - @neurodesk/synthstrip@0.2.0
  - @neurodesk/white-matter-lesions@0.5.20261024
- Updated dependencies [941884c]
- Updated dependencies [a028e96]
- Updated dependencies [650ce5f]
- Updated dependencies [343c256]
- Updated dependencies [941884c]
  - @neurodesk/webapp-components@0.21.0
  - @neurodesk/runtime-support@0.9.11
  - @neurodesk/synthsr@0.6.20261024
  - @neurodesk/synthstrip@0.2.0
  - @neurodesk/white-matter-lesions@0.5.20261024
- Updated dependencies [3a7e5bb]
- Updated dependencies [72cbb8d]
  - @neurodesk/webapp-components@0.20.0
  - @neurodesk/runtime-support@0.9.10
  - @neurodesk/synthsr@0.6.20261024
  - @neurodesk/synthstrip@0.2.0
  - @neurodesk/white-matter-lesions@0.5.20261024
- Updated dependencies [3fc9cf2]
  - @neurodesk/webapp-components@0.19.1
  - @neurodesk/runtime-support@0.9.9
  - @neurodesk/synthsr@0.6.20261024
  - @neurodesk/synthstrip@0.2.0
  - @neurodesk/white-matter-lesions@0.5.20261024
- Updated dependencies
  - @neurodesk/webapp-components@0.21.1
  - @neurodesk/runtime-support@0.9.14
  - @neurodesk/synthsr@0.6.20261024
  - @neurodesk/synthstrip@0.2.0
  - @neurodesk/white-matter-lesions@0.5.20261024
- Updated dependencies [328cb77]
  - @neurodesk/webapp-components@0.20.1
  - @neurodesk/runtime-support@0.9.13
  - @neurodesk/synthsr@0.6.20261024
  - @neurodesk/synthstrip@0.2.0
  - @neurodesk/white-matter-lesions@0.5.20261024
- Updated dependencies [14a8b29]
- Updated dependencies [941884c]
  - @neurodesk/webapp-components@0.20.0
  - @neurodesk/runtime-support@0.9.12
  - @neurodesk/synthsr@0.6.20261024
  - @neurodesk/synthstrip@0.2.0
  - @neurodesk/white-matter-lesions@0.5.20261024
- Updated dependencies
  - @neurodesk/webapp-components@0.19.3
  - @neurodesk/runtime-support@0.9.11
  - @neurodesk/synthsr@0.6.20261024
  - @neurodesk/synthstrip@0.2.0
  - @neurodesk/white-matter-lesions@0.5.20261024
- Updated dependencies
  - @neurodesk/webapp-components@0.19.2
  - @neurodesk/synthsr@0.6.20261024
  - @neurodesk/runtime-support@0.9.10
  - @neurodesk/white-matter-lesions@0.5.20261024
  - @neurodesk/synthstrip@0.2.0

## 0.5.20261022

### Patch Changes

- 330f5b3: Keep the exact NiiVue rc.33 release-age exception effective by removing its obsolete rc.14 exception. Frozen installs can use the reviewed rc.33 build immediately without relaxing the age policy for other versions.

  Reject duplicate exact package names in the release-age exclusions, which pnpm evaluates using the first match. Keep exact version unions and distinct package patterns valid, and remove the obsolete shadowing niimath exception.

- Updated dependencies [330f5b3]
  - @neurodesk/white-matter-lesions@0.5.20261022
- Update NiiVue to 1.0.0-rc.33. On an oblique FLAIR, the parts of the crosshair arms that the tilted slice hides are now drawn faintly instead of disappearing. The viewer draws in world space only: rc.33 drops the unused image-space option `isPositionInMM`.
- Updated dependencies [d32b485]
  - @neurodesk/webapp-components@0.19.0
  - @neurodesk/runtime-support@0.9.8
  - @neurodesk/synthsr@0.6.20261022
  - @neurodesk/synthstrip@0.2.0
  - @neurodesk/white-matter-lesions@0.5.20261022

## 0.5.20261020

### Patch Changes

- Updated dependencies
  - @neurodesk/runtime-support@0.9.7
  - @neurodesk/synthsr@0.6.20261020
  - @neurodesk/synthstrip@0.2.0
  - @neurodesk/white-matter-lesions@0.5.20261020
- Updated dependencies [c865c0c]
  - @neurodesk/webapp-components@0.17.1
  - @neurodesk/runtime-support@0.8.2
  - @neurodesk/synthsr@0.6.20261020
  - @neurodesk/synthstrip@0.1.5
  - @neurodesk/white-matter-lesions@0.5.20261020
- DICOM View's "Open in White matter lesions" button is now an "Open in another webapp"
  menu that lists every app of the site from the registry. Most apps receive the converted
  NIfTI image; apps the registry marks `handoff: dicom` (dicompare, QSMbly, dwi2trx, NODDI,
  Carotid Flow) receive the series' DICOM files, and `handoff: none` keeps an app that cannot
  use a single series (Zarro, FastPrep, SurfAnnotate, LCModel) out of the menu. The shared shell
  receives a handoff for every app the way a page drop opens files, through the app's own
  inputs; dicompare opens the files as reference acquisitions, and White matter lesions
  keeps its own receiver.

  A multiframe DICOM whose frames lie in different planes, such as a scanner's MPR head
  scout, which dcm2niix refuses, now shows each frame as its own correctly placed slice
  instead of failing with exit code 2. `readDicomFrames` in `@neurodesk/dicom2vid` reads a
  file's frames with their own position, orientation and pixel spacing.

  Dropping files or a folder on the image now opens them. FreeBrowse draws NiiVue inside a
  shadow root, so the page drop never saw the canvas and NiiVue swallowed the drop; the page
  drop now reads the event's composed path. It also no longer routes files to the
  automation contract's hidden input.

  DICOM View opens series in the ACS layout, without the 3D render, with FreeBrowse's
  panel closed.

- Updated dependencies [a36fde4]
- Updated dependencies
- Updated dependencies
  - @neurodesk/webapp-components@0.17.0
  - @neurodesk/runtime-support@0.8.1
  - @neurodesk/synthsr@0.6.20261020
  - @neurodesk/synthstrip@0.1.5
  - @neurodesk/white-matter-lesions@0.5.20261020
- 3f1d770: `takeHandoff` takes a `signal`: an abort stops the copy out of storage instead of
  letting it run on in the background, and rejects with the signal's reason. White
  matter lesions passes its load job's signal, so the footer × ends the copy of an
  image sent from another app. `copiesInPieces` is exported and pinned to the user
  agents Playwright's engines report.
- d9718cd: White matter lesions reads only the NIfTI header when an image is chosen. It used to copy the whole image into memory to read its dimensions, which added a second copy of a 1 GB FLAIR to the load. The shared `readNiftiHeader(file)` reads the first bytes of a plain or gzipped file, and `describeNiftiFile` is built on it.
- Updated dependencies [ea2a6d2]
- Updated dependencies [3f1d770]
- Updated dependencies [14b8248]
- Updated dependencies [d9718cd]
- Updated dependencies [c1a4dda]
- Updated dependencies [1f4aecd]
- Updated dependencies [3329c39]
- Updated dependencies [46935f7]
- Updated dependencies [d1fa022]

  - @neurodesk/webapp-components@0.16.0
  - @neurodesk/runtime-support@0.8.0
  - @neurodesk/synthsr@0.6.20261020
  - @neurodesk/synthstrip@0.1.5
  - @neurodesk/white-matter-lesions@0.5.20261020

- @neurodesk/synthsr@0.6.20261020

- @neurodesk/white-matter-lesions@0.5.20261020

- Keep NeSVoR's exported application version synchronized with its dated package release instead of reporting 0.0.0.

  Remove the unused duplicate version field from White matter lesions.

  - @neurodesk/white-matter-lesions@0.5.20261020

- Updated dependencies [a36fde4]

  - @neurodesk/webapp-components@0.18.0
  - @neurodesk/runtime-support@0.9.5
  - @neurodesk/synthsr@0.6.20261020
  - @neurodesk/synthstrip@0.1.5
  - @neurodesk/white-matter-lesions@0.5.20261020

- 14db080: DICOM View's "Open in White matter lesions" button is now an "Open in another webapp"
  menu that lists every app of the site from the registry. Most apps receive the converted
  NIfTI image; apps the registry marks `handoff: dicom` (dicompare, QSMbly, dwi2trx, NODDI,
  Carotid Flow) receive the series' DICOM files, and `handoff: none` keeps an app that cannot
  use a single series (Zarro, FastPrep, SurfAnnotate, LCModel) out of the menu. The shared shell
  receives a handoff for every app the way a page drop opens files, through the app's own
  inputs; dicompare opens the files as reference acquisitions, and White matter lesions
  keeps its own receiver.

- Updated dependencies [14db080]

- Updated dependencies [03261d0]

- Updated dependencies [c865c0c]

  - @neurodesk/webapp-components@0.17.0
  - @neurodesk/runtime-support@0.9.4
  - @neurodesk/synthsr@0.6.20261020
  - @neurodesk/synthstrip@0.1.5
  - @neurodesk/white-matter-lesions@0.5.20261020

- 3f1d770: `takeHandoff` takes a `signal`: an abort stops the copy out of storage instead of
  letting it run on in the background, and rejects with the signal's reason. White
  matter lesions passes its load job's signal, so the footer × ends the copy of an
  image sent from another app. `copiesInPieces` is exported and pinned to the user
  agents Playwright's engines report.

- d9718cd: White matter lesions reads only the NIfTI header when an image is chosen. It used to copy the whole image into memory to read its dimensions, which added a second copy of a 1 GB FLAIR to the load. The shared `readNiftiHeader(file)` reads the first bytes of a plain or gzipped file, and `describeNiftiFile` is built on it.

- Updated dependencies [ea2a6d2]

- Updated dependencies [3f1d770]

- Updated dependencies [14b8248]

- Updated dependencies [d9718cd]

- Updated dependencies [c1a4dda]

- Updated dependencies [1f4aecd]

- Updated dependencies [3329c39]

- Updated dependencies [46935f7]

- Updated dependencies [d1fa022]

  - @neurodesk/webapp-components@0.16.3
  - @neurodesk/runtime-support@0.9.3
  - @neurodesk/synthsr@0.6.20261020
  - @neurodesk/synthstrip@0.1.5
  - @neurodesk/white-matter-lesions@0.5.20261020

- Updated dependencies [4b40da1]

  - @neurodesk/webapp-components@0.17.0
  - @neurodesk/runtime-support@0.9.4
  - @neurodesk/synthsr@0.6.20261020
  - @neurodesk/synthstrip@0.1.5
  - @neurodesk/white-matter-lesions@0.5.20261020

  - @neurodesk/webapp-components@0.16.3
  - @neurodesk/runtime-support@0.9.3
  - @neurodesk/synthsr@0.6.20261020
  - @neurodesk/synthstrip@0.1.5
  - @neurodesk/white-matter-lesions@0.5.20261020

- Updated dependencies [a36fde4]

- Updated dependencies

- Updated dependencies

  - @neurodesk/webapp-components@0.17.0
  - @neurodesk/runtime-support@0.8.1
  - @neurodesk/synthsr@0.6.20261020
  - @neurodesk/synthstrip@0.1.5
  - @neurodesk/white-matter-lesions@0.5.20261020

- Updated dependencies

  - @neurodesk/webapp-components@0.18.0
  - @neurodesk/runtime-support@0.8.2
  - @neurodesk/synthsr@0.6.20261020
  - @neurodesk/synthstrip@0.1.5
  - @neurodesk/white-matter-lesions@0.5.20261020

- Updated dependencies
  - @neurodesk/runtime-support@0.9.5
  - @neurodesk/webapp-components@0.17.1
  - @neurodesk/synthsr@0.6.20261020
  - @neurodesk/synthstrip@0.1.5
  - @neurodesk/white-matter-lesions@0.5.20261020
- Updated dependencies [4b40da1]

- NiiVue moves to 1.0.0-rc.26 in Brain Extraction, Carotid Flow, SYNcro, SynthSeg, White Matter Lesions, and, through the shared FreeBrowse viewer, Spinal Cord Toolbox, DICOM View and TopoFit. From rc.25, NiiVue places a loaded drawing on the right voxels of a sagittal or otherwise permuted image (niivue/mono#251), so the mask editor no longer probes and reverses NiiVue's load on opening a mask. Opening a mask for editing now takes one load instead of up to five on such images. MuscleMap, SeedSeg and VesselBoost run NiiVue 0.68, which already loaded drawings correctly; they pick up the simpler editor.

  From rc.22 NiiVue renders with WebGL2 by default, so the five apps that pinned rc.11 or rc.14 draw their viewer with WebGL2 even where WebGPU is available; segmentation and other processing keep their own WebGPU backends.

- Updated dependencies
  - @neurodesk/webapp-components@0.17.2
  - @neurodesk/runtime-support@0.9.6
  - @neurodesk/synthsr@0.6.20261020
  - @neurodesk/synthstrip@0.1.5
  - @neurodesk/white-matter-lesions@0.5.20261020
- Updated dependencies
  - @neurodesk/runtime-support@0.9.5
  - @neurodesk/webapp-components@0.17.1
  - @neurodesk/synthsr@0.6.20261020
  - @neurodesk/synthstrip@0.2.0
  - @neurodesk/white-matter-lesions@0.5.20261020
- 14db080: DICOM View's "Open in White matter lesions" button is now an "Open in another webapp"
  menu that lists every app of the site from the registry. Most apps receive the converted
  NIfTI image; apps the registry marks `handoff: dicom` (dicompare, QSMbly, dwi2trx, NODDI,
  Carotid Flow) receive the series' DICOM files, and `handoff: none` keeps an app that cannot
  use a single series (Zarro, FastPrep, SurfAnnotate, LCModel) out of the menu. The shared shell
  receives a handoff for every app the way a page drop opens files, through the app's own
  inputs; dicompare opens the files as reference acquisitions, and White matter lesions
  keeps its own receiver.

## 0.5.20261019

### Patch Changes

- af2e8db: `takeHandoff` takes a `signal`: an abort stops the copy out of storage instead of
  letting it run on in the background, and rejects with the signal's reason. White
  matter lesions passes its load job's signal, so the footer × ends the copy of an
  image sent from another app. `copiesInPieces` is exported and pinned to the user
  agents Playwright's engines report.

- b3404ec: Read only the NIfTI header when loading a White matter lesions image, avoiding a full-image allocation just to display and check its dimensions.

- Updated dependencies [af2e8db]

- Updated dependencies [b3404ec]

  - @neurodesk/webapp-components@0.16.3
  - @neurodesk/runtime-support@0.9.3
  - @neurodesk/synthsr@0.6.20261019
  - @neurodesk/synthstrip@0.1.5
  - @neurodesk/white-matter-lesions@0.5.20261019

- Updated dependencies [da2584b]
  - @neurodesk/synthsr@0.6.20261019
  - @neurodesk/runtime-support@0.9.2
  - @neurodesk/white-matter-lesions@0.5.20261019
  - @neurodesk/synthstrip@0.1.5

## 0.5.20261018

### Minor Changes

- b68209b: DICOM View can open the selected image in White matter lesions. Open in White matter lesions, under the series, sends the converted 3D image, named as its download is, and the same tab opens White matter lesions with the image loaded and ready to segment. A time series or a single slice keeps the button disabled and says why. Choosing another series while a send is in progress cancels it. DICOM View's automation contract now gives its image artifact the `application/x-nifti` media type.

  White matter lesions loads an image sent from DICOM View on opening and reports "Loaded <name> from DICOM View" in the status bar. It never starts segmentation itself.

  `@neurodesk/webapp-components/handoff` passes files between apps on one site: `sendHandoff` stores them in IndexedDB and opens the target app; `takeHandoff` claims them once and returns copies. An entry can be opened for 2 minutes, only by the tab that sent it, and is deleted when it is opened. The app shell deletes expired entries whenever an app opens.

  The cross-origin isolation service worker bootstrap publishes `coiWillReload`, which resolves once a page knows whether it is about to reload, and `coiHoldReloads`, which stops later automatic reloads. Pages that use neither behave as before.

### Patch Changes

- Updated dependencies [b68209b]

  - @neurodesk/webapp-components@0.15.0
  - @neurodesk/runtime-support@0.7.1
  - @neurodesk/synthsr@0.6.20261018
  - @neurodesk/synthstrip@0.1.5
  - @neurodesk/white-matter-lesions@0.5.20261018

- Updated dependencies [7c0d201]

  - @neurodesk/webapp-components@0.16.2
  - @neurodesk/runtime-support@0.9.1
  - @neurodesk/synthsr@0.6.20261018
  - @neurodesk/synthstrip@0.1.5
  - @neurodesk/white-matter-lesions@0.5.20261018

- Updated dependencies

- Updated dependencies [46935f7]

  - @neurodesk/runtime-support@0.9.0
  - @neurodesk/webapp-components@0.16.1
  - @neurodesk/synthsr@0.6.20261018
  - @neurodesk/synthstrip@0.1.5
  - @neurodesk/white-matter-lesions@0.5.20261018

- Updated dependencies [ea2a6d2]

- Updated dependencies [0511cd7]

- Updated dependencies [a07f659]

- Updated dependencies [3329c39]

  - @neurodesk/webapp-components@0.16.0
  - @neurodesk/runtime-support@0.8.0

- Updated dependencies [b67e4e9]

  - @neurodesk/runtime-support@0.7.2
  - @neurodesk/webapp-components@0.15.1
  - @neurodesk/synthsr@0.6.20261018
  - @neurodesk/synthstrip@0.1.5
  - @neurodesk/white-matter-lesions@0.5.20261018

- Updated dependencies [3329c39]
  - @neurodesk/webapp-components@0.16.0
  - @neurodesk/runtime-support@0.8.0

## 0.4.20261018

### Patch Changes

- Updated dependencies [67a5a8f]
- Updated dependencies [b8b37d6]
- Updated dependencies [2ae93ae]
- Updated dependencies [ccb2970]
- Updated dependencies [67a5a8f]

  - @neurodesk/runtime-support@0.7.0
  - @neurodesk/webapp-components@0.14.4
  - @neurodesk/synthsr@0.6.20261018
  - @neurodesk/synthstrip@0.1.5
  - @neurodesk/white-matter-lesions@0.4.20261018

- Updated dependencies [67a5a8f]

- Updated dependencies [b8b37d6]

- Updated dependencies [2ae93ae]

- Updated dependencies [ccb2970]

- Updated dependencies [67a5a8f]
  - @neurodesk/runtime-support@0.7.0
  - @neurodesk/webapp-components@0.14.4
  - @neurodesk/synthsr@0.6.20261018
  - @neurodesk/synthstrip@0.1.5
  - @neurodesk/white-matter-lesions@0.4.20261018

## 0.4.20261017

### Minor Changes

- 202fd16: Step through segmented lesions in the viewer. ‹ and › centre the crosshair on each lesion in turn, largest first, and the Overlay toggle hides the mask or probability map to check the FLAIR beneath. The Output section shows the lesion count and the total, largest, median and smallest lesion volume. `lesionResults` now also returns the ranked lesions (`lesions`: volume and centroid in mm).

### Patch Changes

- Updated dependencies [b547d52]
- Updated dependencies [202fd16]

  - @neurodesk/webapp-components@0.14.3
  - @neurodesk/white-matter-lesions@0.4.20261017
  - @neurodesk/runtime-support@0.6.4
  - @neurodesk/synthsr@0.6.20261017
  - @neurodesk/synthstrip@0.1.5

- Updated dependencies [b547d52]

- Updated dependencies [202fd16]
  - @neurodesk/webapp-components@0.14.3
  - @neurodesk/white-matter-lesions@0.4.20261017
  - @neurodesk/runtime-support@0.6.4
  - @neurodesk/synthsr@0.6.20261017
  - @neurodesk/synthstrip@0.1.5

## 0.3.20261016

### Patch Changes

- Persist checksum-verified model and example caches across browser restarts. Bind runtime caches to each document’s checksum manifest to avoid reusing bytes from a different deployment.
- Updated dependencies
  - @neurodesk/webapp-components@0.14.2
  - @neurodesk/runtime-support@0.6.3
  - @neurodesk/synthsr@0.6.20261016
  - @neurodesk/synthstrip@0.1.5
  - @neurodesk/white-matter-lesions@0.3.20261016
- 245a946: Run SynthStrip brain extraction through the streamed browser session, layer by layer in slabs,
  as SYNcro does. An image covering a whole head at 1 mm conforms to SynthStrip's 256³ grid, where
  one whole-graph ONNX Runtime session ran out of WebAssembly memory with "std::bad_alloc".
  The streamed session reproduces the recorded browser SynthStrip mask bit for bit.
- Updated dependencies [7443048]

  - @neurodesk/webapp-components@0.14.1
  - @neurodesk/runtime-support@0.6.2
  - @neurodesk/synthsr@0.6.20261016
  - @neurodesk/synthstrip@0.1.5
  - @neurodesk/white-matter-lesions@0.3.20261016

- Persist checksum-verified model and example caches across browser restarts. Bind runtime caches to each document’s checksum manifest to avoid reusing bytes from a different deployment.

- Updated dependencies

  - @neurodesk/webapp-components@0.14.2
  - @neurodesk/runtime-support@0.6.3
  - @neurodesk/synthsr@0.6.20261016
  - @neurodesk/synthstrip@0.1.5
  - @neurodesk/white-matter-lesions@0.3.20261016

- 245a946: Run SynthStrip brain extraction through the streamed browser session, layer by layer in slabs,
  as SYNcro does. An image covering a whole head at 1 mm conforms to SynthStrip's 256³ grid, where
  one whole-graph ONNX Runtime session ran out of WebAssembly memory with "std::bad_alloc".
  The streamed session reproduces the recorded browser SynthStrip mask bit for bit.

- Updated dependencies [7443048]
  - @neurodesk/webapp-components@0.14.1
  - @neurodesk/runtime-support@0.6.2
  - @neurodesk/synthsr@0.6.20261016
  - @neurodesk/synthstrip@0.1.5
  - @neurodesk/white-matter-lesions@0.3.20261016

## 0.3.20261015

### Patch Changes

- Updated dependencies [c74b26f]
  - @neurodesk/runtime-support@0.6.1
  - @neurodesk/synthsr@0.6.20261015
  - @neurodesk/synthstrip@0.1.5
  - @neurodesk/white-matter-lesions@0.3.20261015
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

- Updated dependencies [0569da8]
- Updated dependencies [dd65e6a]
- Updated dependencies [dcc74e7]
  - @neurodesk/runtime-support@0.6.0
  - @neurodesk/webapp-components@0.14.0
  - @neurodesk/synthsr@0.6.20261015
  - @neurodesk/synthstrip@0.1.5
  - @neurodesk/white-matter-lesions@0.3.20261015
- 84d192a: FLAMeS no longer rejects high-resolution FLAIR. A 0.4 mm 3D FLAIR of
  544 × 544 × 480 voxels exceeded SynthSR's 128 Mi voxel reader cap and failed
  with "Unsupported image dimensions". An input finer than FLAMeS's
  1 × 0.9 × 0.9 mm grid is now downsampled to that grid with nnU-Net's cubic
  resampling before brain extraction. Inputs up to 512 Mi voxels are accepted.
  The mask, probability map and table then use the resampled grid; the web app
  shows them over the resampled FLAIR and offers it for download, and the
  `flames` command writes it as `INPUT_flair_resampled.nii`. Inputs at or
  coarser than 1 × 0.9 × 0.9 mm are unchanged. `readVolume` in
  `@neurodesk/synthsr` takes an optional `maxVoxels` cap.
- Updated dependencies [84d192a]

  - @neurodesk/white-matter-lesions@0.3.20261015
  - @neurodesk/synthsr@0.6.20261015

- Updated dependencies [c74b26f]

  - @neurodesk/runtime-support@0.6.1
  - @neurodesk/synthsr@0.6.20261015
  - @neurodesk/synthstrip@0.1.5
  - @neurodesk/white-matter-lesions@0.3.20261015

- dd65e6a: Visual refresh: Inter, neutral greys with the Neurodesk logo green for action,
  focus and selection only, a compact 48px app bar, sentence-case section titles
  and a quieter status bar. The example menu is now the input control: examples,
  then Choose files… and Choose folder…. The whole window, the viewer included,
  accepts dropped files; a drop mid-session replaces the inputs with Undo in the
  status bar. Before any input the status reads "Drag and drop files". MuscleMap
  drops its separate drop box and Add File(s) button.

- Updated dependencies [0569da8]

- Updated dependencies [dd65e6a]

- Updated dependencies [dcc74e7]

  - @neurodesk/runtime-support@0.6.0
  - @neurodesk/webapp-components@0.14.0
  - @neurodesk/synthsr@0.6.20261015
  - @neurodesk/synthstrip@0.1.5
  - @neurodesk/white-matter-lesions@0.3.20261015

- 84d192a: FLAMeS no longer rejects high-resolution FLAIR. A 0.4 mm 3D FLAIR of
  544 × 544 × 480 voxels exceeded SynthSR's 128 Mi voxel reader cap and failed
  with "Unsupported image dimensions". An input finer than FLAMeS's
  1 × 0.9 × 0.9 mm grid is now downsampled to that grid with nnU-Net's cubic
  resampling before brain extraction. Inputs up to 512 Mi voxels are accepted.
  The mask, probability map and table then use the resampled grid; the web app
  shows them over the resampled FLAIR and offers it for download, and the
  `flames` command writes it as `INPUT_flair_resampled.nii`. Inputs at or
  coarser than 1 × 0.9 × 0.9 mm are unchanged. `readVolume` in
  `@neurodesk/synthsr` takes an optional `maxVoxels` cap.

- Updated dependencies [84d192a]
  - @neurodesk/white-matter-lesions@0.3.20261015
  - @neurodesk/synthsr@0.6.20261015

## 0.3.20261014

### Patch Changes

- Updated dependencies [27c9549]
- Updated dependencies [850e642]
- Updated dependencies [ad92e2f]

  - @neurodesk/runtime-support@0.5.0
  - @neurodesk/webapp-components@0.13.0
  - @neurodesk/synthsr@0.6.20261014
  - @neurodesk/synthstrip@0.1.5
  - @neurodesk/white-matter-lesions@0.3.20261014

- Updated dependencies [27c9549]

- Updated dependencies [850e642]

- Updated dependencies [ad92e2f]
  - @neurodesk/runtime-support@0.5.0
  - @neurodesk/webapp-components@0.13.0
  - @neurodesk/synthsr@0.6.20261014
  - @neurodesk/synthstrip@0.1.5
  - @neurodesk/white-matter-lesions@0.3.20261014

## 0.3.20261012

### Patch Changes

- Updated dependencies
  - @neurodesk/webapp-components@0.12.3
  - @neurodesk/runtime-support@0.4.3
  - @neurodesk/synthsr@0.6.20261012
  - @neurodesk/synthstrip@0.1.5
  - @neurodesk/white-matter-lesions@0.3.20261012

## 0.3.20261010

### Minor Changes

- Load each verified FLAMeS fold after the previous inference session is released, rather than retaining all five model graphs. Stream the command line's model preflight checks while preserving early missing or corrupt file refusal. Keep the model pins, inference parameters and output reference gates unchanged, and measure the complete five-fold browser workflow in Chrome and native Safari.

### Patch Changes

- Updated dependencies
  - @neurodesk/webapp-components@0.12.2
  - @neurodesk/runtime-support@0.4.2
  - @neurodesk/synthsr@0.6.20261010
  - @neurodesk/synthstrip@0.1.5
  - @neurodesk/white-matter-lesions@0.3.20261010
- Updated dependencies

  - @neurodesk/white-matter-lesions@0.3.20261010
  - @neurodesk/runtime-support@0.4.1
  - @neurodesk/webapp-components@0.12.1
  - @neurodesk/synthsr@0.6.20261010
  - @neurodesk/synthstrip@0.1.5

- Updated dependencies

  - @neurodesk/webapp-components@0.12.2
  - @neurodesk/runtime-support@0.4.2
  - @neurodesk/synthsr@0.6.20261010
  - @neurodesk/synthstrip@0.1.5
  - @neurodesk/white-matter-lesions@0.3.20261010

  - @neurodesk/white-matter-lesions@0.3.20261010
  - @neurodesk/runtime-support@0.4.1
  - @neurodesk/webapp-components@0.12.1
  - @neurodesk/synthsr@0.6.20261010
  - @neurodesk/synthstrip@0.1.5

- Updated dependencies

  - @neurodesk/webapp-components@0.12.2
  - @neurodesk/runtime-support@0.4.2
  - @neurodesk/synthsr@0.6.20261010
  - @neurodesk/synthstrip@0.1.5
  - @neurodesk/white-matter-lesions@0.3.20261010

- Updated dependencies
  - @neurodesk/white-matter-lesions@0.3.20261010
  - @neurodesk/runtime-support@0.4.1
  - @neurodesk/webapp-components@0.12.1
  - @neurodesk/synthsr@0.6.20261010
  - @neurodesk/synthstrip@0.1.5

## 0.2.20261009

### Patch Changes

- Updated dependencies [bb10737]
- Updated dependencies [66bf9e9]
- Updated dependencies [501ea0c]
- Updated dependencies [64ffefa]

  - @neurodesk/synthstrip@0.1.4
  - @neurodesk/webapp-components@0.12.0
  - @neurodesk/runtime-support@0.3.0
  - @neurodesk/white-matter-lesions@0.2.20261009
  - @neurodesk/synthsr@0.6.20261009

- Updated dependencies [bb10737]

- Updated dependencies [66bf9e9]

- Updated dependencies [501ea0c]

- Updated dependencies [64ffefa]
  - @neurodesk/synthstrip@0.1.4
  - @neurodesk/webapp-components@0.12.0
  - @neurodesk/runtime-support@0.3.0
  - @neurodesk/white-matter-lesions@0.2.20261009
  - @neurodesk/synthsr@0.6.20261009

## 0.2.20261007

### Minor Changes

- 5ec8fe3: Add the `flames` command line: FLAMeS lesion segmentation on the CPU with ONNX Runtime Node, writing the web app's lesion mask, probability map and lesion table under the same names. It takes the app's `--folds 1|5` and `--skull-stripped` settings, installs SynthStrip and all five folds with SHA-256 checks on every load, and ships as portable Linux x64 and Windows x64 archives and a signed macOS arm64 installer that each bundle Node and the models. Each release must reproduce the web app's lesion count, mask volume and summed probability, as recorded in a browser, on the pinned example with one fold and with the ensemble. With one fold it must also match the web app's WebAssembly pipeline at mask Dice 0.998 or better, with no probability more than 0.1 apart. The pipeline moves into the new `@neurodesk/white-matter-lesions` package, which the web app now uses.

### Patch Changes

- Updated dependencies [22aa4bf]
  - @neurodesk/webapp-components@0.11.1
  - @neurodesk/runtime-support@0.2.1
  - @neurodesk/synthsr@0.6.20261007
  - @neurodesk/synthstrip@0.1.3
  - @neurodesk/white-matter-lesions@0.2.20261007
- Updated dependencies
  - @neurodesk/webapp-components@0.11.0
  - @neurodesk/runtime-support@0.2.0
  - @neurodesk/synthsr@0.6.20261007
  - @neurodesk/synthstrip@0.1.2
  - @neurodesk/white-matter-lesions@0.2.20261007
- Updated dependencies [70f2770]
- Updated dependencies [5ec8fe3]

  - @neurodesk/webapp-components@0.10.2
  - @neurodesk/white-matter-lesions@0.2.20261007
  - @neurodesk/synthsr@0.6.20261007

- Updated dependencies [22aa4bf]

  - @neurodesk/webapp-components@0.11.1
  - @neurodesk/runtime-support@0.2.1
  - @neurodesk/synthsr@0.6.20261007
  - @neurodesk/synthstrip@0.1.3
  - @neurodesk/white-matter-lesions@0.2.20261007

- Updated dependencies

  - @neurodesk/webapp-components@0.11.0
  - @neurodesk/runtime-support@0.2.0
  - @neurodesk/synthsr@0.6.20261007
  - @neurodesk/synthstrip@0.1.2
  - @neurodesk/white-matter-lesions@0.2.20261007

- Updated dependencies [70f2770]

- Updated dependencies [5ec8fe3]
  - @neurodesk/webapp-components@0.10.2
  - @neurodesk/white-matter-lesions@0.2.20261007
  - @neurodesk/synthsr@0.6.20261007

## 0.1.20261005

### Patch Changes

- Updated dependencies
  - @neurodesk/synthsr@0.6.20261005

## 0.1.20261004

### Patch Changes

- f12d686: Fall back to the CPU when WebGPU returns blank lesion scores. Some virtual GPUs, including GitHub's macOS runners, complete a WebGPU run but return all zeros, which reported no lesions. Non-finite or constant network output now counts as a WebGPU failure, so the segmentation restarts on WebAssembly.
- Updated dependencies
  - @neurodesk/synthsr@0.6.20261004
- Updated dependencies
  - @neurodesk/webapp-components@0.10.1
  - @neurodesk/synthsr@0.6.20261004
- df84067: Correct the lesion mask in the viewer before downloading it. Edit on the lesion mask row opens the shared editor over the FLAIR with Draw, Erase and Fill tools. Apply replaces the mask in the Output list and recomputes the lesion count, volume and lesion table from the edited mask, marking both rows `(edited)`. Download returns the edited mask under the same name as a uint8 NIfTI. Cancel discards the strokes. Loading a new image or segmenting again closes an open edit. The probability map and the run report remain as the model produced them.
- Updated dependencies [0204fe1]
- Updated dependencies [ec85a09]
  - @neurodesk/webapp-components@0.10.0
  - @neurodesk/synthsr@0.6.20261004
- Updated dependencies [257192b]
  - @neurodesk/synthsr@0.6.20261004
  - @neurodesk/synthstrip@0.1.1
  - @neurodesk/runtime-support@0.1.3
- Updated dependencies

  - @neurodesk/webapp-components@0.9.0
  - @neurodesk/synthsr@0.5.20261004

- f12d686: Fall back to the CPU when WebGPU returns blank lesion scores. Some virtual GPUs, including GitHub's macOS runners, complete a WebGPU run but return all zeros, which reported no lesions. Non-finite or constant network output now counts as a WebGPU failure, so the segmentation restarts on WebAssembly.

- Updated dependencies

  - @neurodesk/synthsr@0.6.20261004

  - @neurodesk/webapp-components@0.10.1
  - @neurodesk/synthsr@0.6.20261004

- df84067: Correct the lesion mask in the viewer before downloading it. Edit on the lesion mask row opens the shared editor over the FLAIR with Draw, Erase and Fill tools. Apply replaces the mask in the Output list and recomputes the lesion count, volume and lesion table from the edited mask, marking both rows `(edited)`. Download returns the edited mask under the same name as a uint8 NIfTI. Cancel discards the strokes. Loading a new image or segmenting again closes an open edit. The probability map and the run report remain as the model produced them.

- Updated dependencies [0204fe1]

- Updated dependencies [ec85a09]

  - @neurodesk/webapp-components@0.10.0
  - @neurodesk/synthsr@0.6.20261004

- Updated dependencies [257192b]

  - @neurodesk/synthsr@0.6.20261004
  - @neurodesk/synthstrip@0.1.1
  - @neurodesk/runtime-support@0.1.3

  - @neurodesk/webapp-components@0.9.0
  - @neurodesk/synthsr@0.5.20261004

- Updated dependencies [257192b]

  - @neurodesk/synthsr@0.6.20261004
  - @neurodesk/synthstrip@0.1.1
  - @neurodesk/runtime-support@0.1.3

- Updated dependencies

  - @neurodesk/synthsr@0.6.20261004

- Updated dependencies

  - @neurodesk/webapp-components@0.10.1
  - @neurodesk/synthsr@0.6.20261004

- Updated dependencies
  - @neurodesk/webapp-components@0.9.0
  - @neurodesk/synthsr@0.5.20261004

## 0.1.20261003

### Patch Changes

- Updated dependencies
  - @neurodesk/webapp-components@0.8.0
  - @neurodesk/synthsr@0.5.20261003

## 0.1.20260930

### Patch Changes

- 5909f26: Fix the lesion probability overlay by using NiiVue's supported display-range options. Probabilities below 0.1 stay transparent instead of tinting the entire FLAIR image orange; downloaded probabilities are unchanged. Open Advanced settings by default so skull stripping, model and processing options are immediately visible.

- Updated dependencies
- Updated dependencies

  - @neurodesk/webapp-components@0.7.0
  - @neurodesk/synthsr@0.5.20260930

- Updated dependencies

  - @neurodesk/webapp-components@0.6.2
  - @neurodesk/synthsr@0.5.20260930

- Updated dependencies

  - @neurodesk/webapp-components@0.7.0
  - @neurodesk/synthsr@0.5.20260930

  - @neurodesk/webapp-components@0.7.0
  - @neurodesk/synthsr@0.5.20260930

### Minor Changes

- Add White matter lesions: FLAMeS lesion segmentation of a single FLAIR image in the browser, after SynthStrip brain extraction, with a lesion mask, probability map and lesion table. Result lists can mark a result as not viewable, which keeps its row and disables View.
- Expose FLAIR lesion segmentation through the shared automation contract, with awaited completion, cancellation, artifacts and model provenance.

- Add White matter lesions: FLAMeS lesion segmentation of a single FLAIR image in the browser, after SynthStrip brain extraction, with a lesion mask, probability map and lesion table. Result lists can mark a result as not viewable, which keeps its row and disables View.

- Expose FLAIR lesion segmentation through the shared automation contract, with awaited completion, cancellation, artifacts and model provenance.
