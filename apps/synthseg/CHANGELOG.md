# synthseg

## 0.12.20261230

### Patch Changes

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

- 74e1bfa: Upgrade example data across 42 webapps using already-pinned Hugging Face assets (Wave 1): replace BrowserQC's undefaced `t1_crop.nii.gz` (and its sidecar) with defaced CC0 MR-ART T1w scans (`brain2print` and `brainchop` remain for a separate follow-up); promote faster/domain-appropriate primary examples for T1 Mapping, T2 Mapping, N4, and LCModel and add multi-contrast/CT examples for SynthSeg and Radiomics; replace non-commercial FSL templates across EdgeReg, Greedy, ANTs, FireANTs, and Elastix (and SYNcro's non-commercial CT) with permissive MNI152NLin2009cAsym and CC-BY-4.0 UCLH CT (with bundled attribution notices); exclude survey `year` from default PCA Explorer and K-Means features, declare `GPL-2.0-or-later` on all Orthodont examples, and reassign 8 Data Science apps onto richer CC0/CC-BY tables; upgrade OMOP Survival (competing deaths), OMOP Disclosure Audit (RREF cell suppression), and OMOP Oncology (unmasked synthetic KPIs); fix Dixon Fat's off-resonance alias bound (`<= 250 Hz`); and synchronize offline asset inventories and lockfiles.
- fc506bf: Fix 2 critical and 6 high-severity bugs across 8 Neuro webapps identified by the catalog-wide QA audit:

  - **phantomkit**: Migrate viewer layout tabs (`3-Plane`, `Axial`, `Coronal`, `Sagittal`, `3D`), `Report` round-trips, overlay opacity slider, location change listener, and session clearing from removed NiiVue 0.x methods (`setSliceType`, `setMultiplanarLayout`, `setOpacity`) to the NiiVue 1.0 API.
  - **videpe**: Virtualize and memoize unstacked EEG channel plots (reducing mounted canvases from 259 to ~25), batch NiiVue multi-volume `updateGLVolume()` uploads and skip redundant colormap rescans, parallelize example loading, move FieldTrip `.mat` inverse-solution parsing into a Web Worker with `AbortSignal` cancellation, and replace the O(N²) `insideMask` spread-reduce with linear `.push()` (cutting 257-channel scalp EEG load from 96–109 s to ~6.7 s on SwiftShader and ESI toggle from >30 s timeout to ~85 ms).
  - **vesselboost**: Make Step 3 (`#runSegmentation`) immediately runnable on load once WASM preprocessing is ready (explicitly skipping untouched optional steps when running Step 3 directly), await worker `'load'` completion before announcing ready, decompress `.nii.gz` once instead of 3×, probe hardware WebGPU adapters in the inference worker with WASM fallback, remove stray closing tags in `index.html`, and replace deprecated NiiVue `textHeight`.
  - **synthseg**: Await NiiVue `show()` before firing ready status so the viewer is never blank at `t=0`, replace synchronous `Boolean(navigator.gpu)` with an async `navigator.gpu.requestAdapter()` probe, and log startup/load WebGPU-unavailable capability notices at `'warn'` level so the Technical log starts collapsed.
  - **niimath**: Track and download the actual processed artifact (`.mz3` meshes, `.png` bitmaps, or `.nii.gz` volumes) from `Save processed image`, clear previous overlay volumes/meshes on repeated runs instead of stacking stale layers, and align initial `#command` with `#moreCommands` option 0.
  - **easy-mp2rage**: Auto-preview `UNI` (or the first loaded image) immediately on example load and file ingest, pass `{ module_or_path }` to `wasm-bindgen` init to eliminate deprecation warnings, and wrap filenames cleanly in `#filetable` without breaking extensions.
  - **lcmodel**: Render an immediate unfitted raw spectrum SVG preview on load for single-voxel, group, MEGA-PRESS, and `.RAW` inputs without mutating WASM dataset state, while preserving T1 voxel localization and MRSI views.
  - **tumor-kinetics**: Center the `Longitudinal change map` preview on the peak-lesion axial slice and overlay it on the p2–p98 normalized reference T1c volume when provided, keeping exported NIfTI bytes and numerical metrics unchanged.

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
- Updated dependencies [dad41e6]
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
- Updated dependencies [d408a43]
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
  - @neurodesk/synthseg@0.12.20261230

## 0.12.20261219

### Minor Changes

- Enable the shared responsive inline viewer contrast controls (Min/Max, W/L, Auto, Reset, and time-sliced background refinement) across 53 NiiVue webapps.

### Patch Changes

- Fuse single-consumer `Concat` operations directly into their following blocked WebGPU `Conv3D` pass in `@neurodesk/runtime-support/gpu-unet` by binding the second tensor at `@binding(4)` and splitting channel reads inside `gather()`. On the full-volume SynthSeg graph (`192×224×160`), this eliminates all four decoder `Concat` passes and the 1,890 MiB `unet_merge_8` activation—cutting peak transient GPU activation allocations from 3,780 MiB to 2,520 MiB to reduce the risk of Metal command-buffer timeouts under memory pressure—while preserving channel and FMA order (and matching materialized GPU outputs bit-for-bit on the tested WebGPU adapters).
- Allocate WebGPU U-Net activation buffers per tensor at their exact size and destroy each buffer as soon as its last consumer finishes, rather than keeping all max-sized slots and the output readback buffer resident across passes. Destroy the readback buffer on output disposal and release the input and ONNX model buffers once setup completes in SynthSeg. On the 192×224×160 full-volume SynthSeg graph this cuts GPU activation and readback memory from 4.74 GiB resident across the whole run to 0 GiB between passes, < 0.9 GiB during early steps (avoiding Metal's watchdog stall when faulting back a swapped 1.85 GiB slot on a 7 GB Apple runner), and 3.69 GiB at the single Concat peak, with every shader, dispatch and output byte unchanged.
- d9f0974: Share NIfTI-1 header/affine helpers (`exes/nifti`), 3D volume resampling/Gaussian/RAS math, gzip framing, and native CLI shell helpers (`exes/synth-common`) across `exes/synthseg` and `exes/synthsr`, rebuild `packages/synthseg/src/synthseg.wasm`, drop the unused `metal-f16` feature and `exes/synthseg/scripts/{compare_seg,check_onnx}.py`, and fold SynthSeg's per-run posterior `is_finite` validation into `post::blur`'s parallel first axis pass.
- ce7823b: Fuse single-consumer `Concat` skip connections into the following blocked FP32 `Conv3D` in the native Metal SynthSeg executor, allocate activation buffers per tensor lifetime instead of retaining resident slots across passes, and submit each layer in its own command buffer. This lowers peak full-volume Metal activation memory from 3.89 GiB to 2.46 GiB (largest single buffer 1.23 GiB, 0 bytes resident between passes) and enables full-volume `cpu,metal` parity verification in hosted macOS CI.
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies [d9f0974]
- Updated dependencies [7ebdb11]
  - @neurodesk/synthseg@0.12.20261219

## 0.11.20261213

### Patch Changes

- Open matching native-grid intensities and labels together in ROI Statistics.
  - @neurodesk/synthseg@0.11.20261213

## 0.11.20261124

### Patch Changes

- dce0e7f: Show clear, phone-sized status-bar and technical-log guidance when a webapp hits browser or graphics memory limits, when a processing worker terminates unexpectedly mid-run, or when a mobile browser kills and reloads an active tab without firing `pagehide`. Route updates through the shared `ProgressManager`, `ConsoleOutput`, and React status owners without disturbing active cancellation controls, discard failed worker sessions so retries start fresh, preserve `GPUOutOfMemoryError` identity across empty-message WebGPU error scopes, and include `navigator.deviceMemory` in Support issue templates.
- 94d6e09: In a browser that offers WebMCP, every app registers tools with the browser's built-in AI agent. The agent can read what the app does, load any of its examples, use the files you already opened or ask you to choose others, run any operation and wait for its report, run it again with other settings without asking for the files again, move and restyle the viewer, and save an output of the run it names. When it needs a decision, it asks you in a dialog that says an AI agent is asking, and closing the dialog declines. It uses files you opened in the app only after you confirm them in a dialog that lists them. It loads data from a web address only after you allow that address, the viewer gets that one file and not a redirect, and for a ZARRo store the dialog names the store's address, under which ZARRo then reads without following a redirect. It changes only how the viewer shows images, never their data or position, it never removes what the viewer shows unless the dialog says so, and it cannot capture the viewer or save images from it. When you use the page yourself, a request the agent already started does nothing more, and before it uses its files or the results of its latest run again it asks you in one dialog that names them and what that run was given, its files and the address it read; declining releases them. A dialog names what it asks about as it is when it opens, and if that changes before you allow it, it shows the change in place and asks again; loading the same example again is no change, and on the third change the dialog closes as declined. Escape, the close button and a click beside the dialog all decline, also after it showed a change. After you allow it, the agent gets that run's report and outputs exactly as the run ended, even if the page shows other results by then. Opening other files, picking an example or a handoff releases them at once, so it never runs on or reports an earlier examination by mistake. It can read what the viewer shows at any time, as you see it. Each app's Privacy dialog says what such an agent can read and do. Browsers without WebMCP load none of this. No browser enables WebMCP by default yet: Chrome offers it behind a testing flag, and each catalogue can hold an origin trial token for its host.

  Automation contracts can mark a parameter `required: true`. Easy MP2RAGE's acquisition values, QSMbly's echo times and field strength and micro-sam's prompts are now required, and the desktop contract schema and NeuroFlow tools accept and publish the mark.

- Updated dependencies [f316dac]
- Updated dependencies [dce0e7f]
- Updated dependencies [94d6e09]
  - @neurodesk/runtime-support@0.10.0
  - @neurodesk/webapp-components@0.29.0
  - @neurodesk/synthseg@0.11.20261124

## 0.11.20261119

### Patch Changes

- Updated dependencies [3db69e4]
  - @neurodesk/webapp-components@0.28.1
  - @neurodesk/runtime-support@0.9.27
  - @neurodesk/synthseg@0.11.20261119

## 0.11.20261113

### Patch Changes

- 9312d3a: Cut the WebGPU U-Net's memory footprint to reduce the risk of a full-volume SynthSeg run stalling into Metal's command-buffer watchdog on a 7 GB Apple runner: the planner grows a free activation slot instead of adding one (the 192×224×160 plan drops from 5.16 GiB to 3.89 GiB of buffers, every shader and byte unchanged), and the output is handed out over the mapped readback instead of a 0.9 GB copy.

  Keep the native Metal activation planners in sync, and bind mapped-output disposal to its own run so a stale result cannot invalidate newer output. Released outputs reject reads; error scopes and session release unmap retained data.

- 1a6838c: The Windows command-line archive now carries the Microsoft Visual C++ runtime next to ONNX Runtime. Without it, `synthseg.exe` failed on Windows machines that lack the Visual C++ Redistributable ("The specified module could not be found") or have a copy older than 14.40 ("A dynamic link library (DLL) initialization routine failed"), such as MRI scanner hosts. Every Windows portable archive is now also checked in clean Windows Server Core containers before release.

  Release signing preserves valid vendor signatures and verifies every native binary. Clean Windows checks use digest-pinned images and a checksummed Microsoft installer.

  Runtime discovery supports the VS 2022 and VS 2026 release CRT layouts on GitHub-hosted Windows runners. Missing installations and CRT files report the query or paths searched and the `VC_RUNTIME_DIR` override.

  Native SynthSR builds pin Rust 1.99.1, including local builds and browser-reference provisioning, until their ONNX Runtime build dependency supports Cargo 1.100's directory layout. SynthSeg's static native runtime is unaffected and continues to use stable Rust.

- Updated dependencies [3ae3eb4]
- Updated dependencies [3f0eab6]
- Updated dependencies [9312d3a]
- Updated dependencies [1a6838c]
  - @neurodesk/webapp-components@0.28.0
  - @neurodesk/runtime-support@0.9.26
  - @neurodesk/synthseg@0.11.20261113

## 0.11.20261111

### Patch Changes

- Updated dependencies [d643e8d]
- Updated dependencies [3beb743]
- Updated dependencies [a2675b9]
- Updated dependencies [8fca61b]
- Updated dependencies [83f5bb1]
- Updated dependencies [65a2e2b]
  - @neurodesk/webapp-components@0.27.0
  - @neurodesk/runtime-support@0.9.25
  - @neurodesk/synthseg@0.11.20261111

## 0.11.20261109

### Patch Changes

- Updated dependencies [6ca6f49]
  - @neurodesk/webapp-components@0.26.0
  - @neurodesk/runtime-support@0.9.24
  - @neurodesk/synthseg@0.11.20261109

## 0.11.20261108

### Patch Changes

- Updated dependencies [fbe693d]
- Updated dependencies [af1bc1e]
- Updated dependencies [7539ad5]
- Updated dependencies [aa722fe]
- Updated dependencies [8327887]
- Updated dependencies [6102c59]
  - @neurodesk/webapp-components@0.25.0
  - @neurodesk/runtime-support@0.9.23
  - @neurodesk/synthseg@0.11.20261108

## 0.11.20261104

### Patch Changes

- Updated dependencies
  - @neurodesk/webapp-components@0.24.0
  - @neurodesk/runtime-support@0.9.22
  - @neurodesk/synthseg@0.11.20261104

## 0.11.20261103

### Patch Changes

- Updated dependencies [491c3ce]
  - @neurodesk/webapp-components@0.23.0
  - @neurodesk/runtime-support@0.9.21
  - @neurodesk/synthseg@0.11.20261103
- Updated dependencies [8e9346d]
- Updated dependencies [239dedd]
  - @neurodesk/webapp-components@0.22.4
  - @neurodesk/runtime-support@0.9.20
  - @neurodesk/synthseg@0.11.20261103

## 0.11.20261031

### Patch Changes

- d8ac48c: Convert DICOM with @niivue/dcm2niix 1.4.20261029 in every app and command line. The shared client is a thin layer over its `convert`, which pairs sidecars and gradients, times out and terminates its worker; bundler-less apps stage the same JPEG build (JPEG-LS and JPEG 2000) from npm instead of a committed 1.3 copy, and all apps share one WASM. A conversion that yields some images now keeps them; dcm2niix's last log line is reported when none are produced. Output names drop the `input_` prefix and never include the input folder, whose name can identify a patient.
- Updated dependencies [d8ac48c]
- Updated dependencies [b84a269]
  - @neurodesk/runtime-support@0.9.19
  - @neurodesk/webapp-components@0.22.3
  - @neurodesk/synthseg@0.11.20261031

## 0.11.20261027

### Patch Changes

- Updated dependencies
  - @neurodesk/webapp-components@0.22.2
  - @neurodesk/runtime-support@0.9.18
  - @neurodesk/synthseg@0.11.20261027
- Updated dependencies
  - @neurodesk/webapp-components@0.22.1
  - @neurodesk/runtime-support@0.9.17
  - @neurodesk/synthseg@0.11.20261027

## 0.11.20261025

### Patch Changes

- Updated dependencies [74b9c63]
  - @neurodesk/runtime-support@0.9.16
  - @neurodesk/synthseg@0.11.20261025
- 99037b6: Submit and await each WebGPU U-Net layer separately so a full-volume inference does not occupy one long command buffer. Preserve shader arithmetic and graph order, report the recorded device-loss reason instead of a generic readback failure, and check actual submission boundaries in SynthSeg's unchanged native-parity tests.
- Updated dependencies [99037b6]
  - @neurodesk/runtime-support@0.9.15
  - @neurodesk/synthseg@0.11.20261025

## 0.11.20261024

### Patch Changes

- Updated dependencies [bd5f3a8, 0066f60]
  - @neurodesk/webapp-components@0.22.0
  - @neurodesk/runtime-support@0.9.12
  - @neurodesk/synthseg@0.11.20261024
- Updated dependencies [941884c]
- Updated dependencies [a028e96]
- Updated dependencies [650ce5f]
- Updated dependencies [343c256]
- Updated dependencies [941884c]
  - @neurodesk/webapp-components@0.21.0
  - @neurodesk/runtime-support@0.9.11
  - @neurodesk/synthseg@0.11.20261024
- Updated dependencies [3a7e5bb]
- Updated dependencies [72cbb8d]
  - @neurodesk/webapp-components@0.20.0
  - @neurodesk/runtime-support@0.9.10
  - @neurodesk/synthseg@0.11.20261024
- Updated dependencies [3fc9cf2]
  - @neurodesk/webapp-components@0.19.1
  - @neurodesk/runtime-support@0.9.9
  - @neurodesk/synthseg@0.11.20261024
- Updated dependencies
  - @neurodesk/webapp-components@0.21.1
  - @neurodesk/runtime-support@0.9.14
  - @neurodesk/synthseg@0.11.20261024
- Updated dependencies [328cb77]
  - @neurodesk/webapp-components@0.20.1
  - @neurodesk/runtime-support@0.9.13
  - @neurodesk/synthseg@0.11.20261024
- Updated dependencies [14a8b29]
- Updated dependencies [941884c]
  - @neurodesk/webapp-components@0.20.0
  - @neurodesk/runtime-support@0.9.12
  - @neurodesk/synthseg@0.11.20261024
- Updated dependencies
  - @neurodesk/webapp-components@0.19.3
  - @neurodesk/runtime-support@0.9.11
  - @neurodesk/synthseg@0.11.20261024
- Updated dependencies
  - @neurodesk/webapp-components@0.19.2
  - @neurodesk/runtime-support@0.9.10
  - @neurodesk/synthseg@0.11.20261024

## 0.11.20261022

### Patch Changes

- Updated dependencies [d32b485]
  - @neurodesk/webapp-components@0.19.0
  - @neurodesk/runtime-support@0.9.8
  - @neurodesk/synthseg@0.11.20261022

## 0.11.20261020

### Patch Changes

- Updated dependencies
  - @neurodesk/runtime-support@0.9.7
  - @neurodesk/synthseg@0.11.20261020
- Updated dependencies [c865c0c]
  - @neurodesk/webapp-components@0.17.1
  - @neurodesk/runtime-support@0.8.2
  - @neurodesk/synthseg@0.11.20261020
- Updated dependencies [a36fde4]

  - @neurodesk/webapp-components@0.18.0
  - @neurodesk/runtime-support@0.9.5
  - @neurodesk/synthseg@0.11.20261020

- Updated dependencies [14db080]

- Updated dependencies [03261d0]

- Updated dependencies [c865c0c]

  - @neurodesk/webapp-components@0.17.0
  - @neurodesk/runtime-support@0.9.4
  - @neurodesk/synthseg@0.11.20261020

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
  - @neurodesk/synthseg@0.11.20261020

- Updated dependencies [d1fa022]

  - @neurodesk/webapp-components@0.16.3
  - @neurodesk/runtime-support@0.9.3
  - @neurodesk/synthseg@0.11.20261020

- Updated dependencies [4b40da1]

  - @neurodesk/webapp-components@0.17.0
  - @neurodesk/runtime-support@0.9.4
  - @neurodesk/synthseg@0.11.20261020

  - @neurodesk/webapp-components@0.16.3
  - @neurodesk/runtime-support@0.9.3
  - @neurodesk/synthseg@0.11.20261020

- Updated dependencies [a36fde4]

- Updated dependencies

- Updated dependencies

  - @neurodesk/webapp-components@0.17.0
  - @neurodesk/runtime-support@0.8.1
  - @neurodesk/synthseg@0.11.20261020

- Updated dependencies

  - @neurodesk/webapp-components@0.18.0
  - @neurodesk/runtime-support@0.8.2
  - @neurodesk/synthseg@0.11.20261020

- Updated dependencies
  - @neurodesk/runtime-support@0.9.5
  - @neurodesk/webapp-components@0.17.1
  - @neurodesk/synthseg@0.11.20261020
- Updated dependencies [4b40da1]

- NiiVue moves to 1.0.0-rc.26 in Brain Extraction, Carotid Flow, SYNcro, SynthSeg, White Matter Lesions, and, through the shared FreeBrowse viewer, Spinal Cord Toolbox, DICOM View and TopoFit. From rc.25, NiiVue places a loaded drawing on the right voxels of a sagittal or otherwise permuted image (niivue/mono#251), so the mask editor no longer probes and reverses NiiVue's load on opening a mask. Opening a mask for editing now takes one load instead of up to five on such images. MuscleMap, SeedSeg and VesselBoost run NiiVue 0.68, which already loaded drawings correctly; they pick up the simpler editor.

  From rc.22 NiiVue renders with WebGL2 by default, so the five apps that pinned rc.11 or rc.14 draw their viewer with WebGL2 even where WebGPU is available; segmentation and other processing keep their own WebGPU backends.

- Updated dependencies
  - @neurodesk/webapp-components@0.17.2
  - @neurodesk/runtime-support@0.9.6
  - @neurodesk/synthseg@0.11.20261020
- Updated dependencies [14db080]

## 0.11.20261019

### Patch Changes

- Updated dependencies [af2e8db]

- Updated dependencies [b3404ec]

  - @neurodesk/webapp-components@0.16.3
  - @neurodesk/runtime-support@0.9.3
  - @neurodesk/synthseg@0.11.20261019

- Updated dependencies [da2584b]
  - @neurodesk/runtime-support@0.9.2
  - @neurodesk/synthseg@0.11.20261019

## 0.11.20261018

### Patch Changes

- Updated dependencies [7c0d201]

  - @neurodesk/webapp-components@0.16.2
  - @neurodesk/runtime-support@0.9.1
  - @neurodesk/synthseg@0.11.20261018

- Updated dependencies

- Updated dependencies [46935f7]

  - @neurodesk/runtime-support@0.9.0
  - @neurodesk/webapp-components@0.16.1
  - @neurodesk/synthseg@0.11.20261018

- Updated dependencies [ea2a6d2]

- Updated dependencies [0511cd7]

- Updated dependencies [a07f659]

- Updated dependencies [3329c39]

  - @neurodesk/webapp-components@0.16.0
  - @neurodesk/runtime-support@0.8.0

- Updated dependencies [b67e4e9]

  - @neurodesk/runtime-support@0.7.2
  - @neurodesk/webapp-components@0.15.1
  - @neurodesk/synthseg@0.11.20261018

- Updated dependencies [b68209b]

  - @neurodesk/webapp-components@0.15.0
  - @neurodesk/runtime-support@0.7.1
  - @neurodesk/synthseg@0.11.20261018

- Updated dependencies [67a5a8f]

- Updated dependencies [b8b37d6]

- Updated dependencies [2ae93ae]

- Updated dependencies [ccb2970]

  - @neurodesk/runtime-support@0.7.0
  - @neurodesk/webapp-components@0.14.4
  - @neurodesk/synthseg@0.11.20261018

- Updated dependencies [67a5a8f]

  - @neurodesk/runtime-support@0.7.0
  - @neurodesk/webapp-components@0.14.4
  - @neurodesk/synthseg@0.11.20261018

- Updated dependencies [b67e4e9]
  - @neurodesk/runtime-support@0.7.2
  - @neurodesk/webapp-components@0.15.1
  - @neurodesk/synthseg@0.11.20261018

## 0.11.20261017

### Minor Changes

- ad1a2ac: The Volumes view compares a default-mode run with IXI and AHEAD norms fitted on default-mode SynthSeg volumes, and a fast-mode run with the fast-mode norms. The report footnote names the mode. Before, default-mode runs were compared with fast-mode norms, which put healthy cortical grey matter about 2 standard deviations low.

### Patch Changes

- 38b2b4b: Keep the raw volume table visible and explain why when the population volume report cannot be computed or its reference cannot be loaded.

- Updated dependencies [b547d52]

- Updated dependencies [ad1a2ac]
  - @neurodesk/webapp-components@0.14.3
  - @neurodesk/synthseg@0.11.20261017
  - @neurodesk/runtime-support@0.6.4

## 0.10.20261016

### Patch Changes

- Persist checksum-verified model and example caches across browser restarts. Bind runtime caches to each document’s checksum manifest to avoid reusing bytes from a different deployment.

- Updated dependencies

  - @neurodesk/webapp-components@0.14.2
  - @neurodesk/runtime-support@0.6.3
  - @neurodesk/synthseg@0.10.20261016

- 6ec972a: Pin the IXI and AHEAD volume norms to neurocontainers commit 347cf6fb, the merge of the 7 T reference into main. The files are byte-identical to the previous pin, so every report is unchanged; only the population data version shown in the report and About changes.

- Updated dependencies [7443048]

- Updated dependencies [6ec972a]

  - @neurodesk/webapp-components@0.14.1
  - @neurodesk/synthseg@0.10.20261016
  - @neurodesk/runtime-support@0.6.2

- Updated dependencies [6ec972a]
  - @neurodesk/webapp-components@0.14.1
  - @neurodesk/synthseg@0.10.20261016
  - @neurodesk/runtime-support@0.6.2

## 0.10.20261015

### Minor Changes

- 03beb9e: The brain volume report can compare against a 7 T reference. A new Reference field next to Age and Sex offers Auto (the default), IXI (1.5 T / 3 T) and AHEAD (7 T). Auto reads the scanner field strength from the DICOM header and uses AHEAD from 5 T upward, matching the neurocontainers SynthSeg container. Below 5 T, and for NIfTI input, which records no field strength, it uses IXI. Healthy 7 T scans score about +3.5 SD for cortical grey matter against IXI, so the reference matters.

  The report names the reference with its field strength, says why it was chosen, and the saved run report records the reference id, choice and reason. Automation accepts a `reference` parameter (`auto`, `ixi` or `ahead`). Both norms files are pinned to neurocontainers commit c3e75dbe830b and checked against their SHA-256; the IXI models are unchanged.

  Automated DICOM runs preserve the selected image's sidecar so Auto uses the same scanner field strength as a manual import. Explicit age, sex and reference choices override the header independently; a later NIfTI input returns to the unknown-field-strength IXI default. The command line's segmentation outputs are unchanged; population reference selection belongs to the browser's volume report.

### Patch Changes

- Clarify that the volume report records the DICOM-derived scanner field strength and reference choice alongside age and sex. The Privacy dialog and README now describe these fields accurately; the original sidecar is not included in the downloaded report.

  - @neurodesk/synthseg@0.10.20261015

- Updated dependencies [c74b26f]

- Updated dependencies [03beb9e]

  - @neurodesk/runtime-support@0.6.1
  - @neurodesk/synthseg@0.10.20261015

- Updated dependencies [03beb9e]
  - @neurodesk/runtime-support@0.6.1
  - @neurodesk/synthseg@0.10.20261015

## 0.9.20261015

### Minor Changes

- db746d4: SynthSeg exports GM, WM and CSF probability maps. Each map is the sum of the
  normalized SynthSeg posteriors of a group of structures, on the label grid, as
  float32 NIfTI. GM is cerebral and cerebellar cortex and the structures that
  FreeSurfer's subcortical grey volume counts, ventral DC included. WM is cerebral
  and cerebellar white matter and the brainstem. CSF is the ventricles and the CSF
  label. The labels and the soft volumes do not change.

  - The app's Output section adds GM, WM and CSF probability rows with View and
    Download. The run report and the automation `segment` operation list them as
    `gm`, `wm` and `csf` artifacts.
  - The `synthseg` command line writes `INPUT_synthseg_gm.nii.gz`,
    `INPUT_synthseg_wm.nii.gz` and `INPUT_synthseg_csf.nii.gz` beside its other
    outputs, and its release check holds each map to its label map and volume
    table.
  - The native executable gains `--tissues`, which writes `OUTPUT_gm`, `OUTPUT_wm`
    and `OUTPUT_csf` beside the label map.
  - `runSynthseg` returns `tissues: { gm, wm, csf }`, and `@neurodesk/synthseg/results`
    adds `TISSUE_GROUPS` and `tissueVolumes`.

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

- e1643c5: The Windows command-line build keeps the population norms fixture byte for byte, so its checksum test passes and the Windows archive is published again.

- Updated dependencies [0569da8]

- Updated dependencies [dd65e6a]

- Updated dependencies [dcc74e7]

- Updated dependencies [db746d4]
  - @neurodesk/runtime-support@0.6.0
  - @neurodesk/webapp-components@0.14.0
  - @neurodesk/synthseg@0.9.20261015

## 0.8.20261014

### Minor Changes

- 27c9549: SynthSeg reports brain volumes against age. Segmentation now also returns the
  soft-posterior volumes of FreeSurfer's `mri_synthseg --vol`, within 0.03 % of
  FreeSurfer 8.2.0 on the T1 example in fast mode. A new Volumes view charts each
  structure's head-size-adjusted volume against the IXI reference cohort's 5th–95th
  and 25th–75th percentiles and median, with a table of volume, adjusted volume,
  z, percentile and a flag below the 5th or above the 95th percentile. Age and sex
  come from new Input fields, filled from the DICOM header when there is one. The
  reference norms are fetched from the neurocontainers SynthSeg recipe at a pinned
  commit and checked against their checksum. Research use only. Not for diagnostic
  use.

  - Fast mode is now the default processing mode in the app and the command line,
    because the norms were fitted on fast-mode volumes.
  - The Output section adds Download volumes (.csv). The run report and automation
    measurements carry the volumes and the volume report, and `segment` accepts
    optional `age` and `sex` parameters.
  - The `synthseg` command line writes `INPUT_synthseg_vol.csv` beside its other
    outputs. The native executable gains `--vol FILE.csv`.
  - `@neurodesk/runtime-support` adds `readImageSeries`, which pairs each converted
    or supplied NIfTI with its BIDS sidecar.
  - `@neurodesk/webapp-components` adds the `.nd-viewer-report` panel and the
    `.nd-chart` vocabulary for small-multiple SVG charts.

### Patch Changes

- Updated dependencies [27c9549]

- Updated dependencies [850e642]

- Updated dependencies [ad92e2f]
  - @neurodesk/synthseg@0.8.20261014
  - @neurodesk/runtime-support@0.5.0
  - @neurodesk/webapp-components@0.13.0

## 0.7.20261014

### Minor Changes

- Automatically crop excess neck with niimath robust FOV when a scan exceeds the browser's GPU buffer limit. If the cropped scan still does not fit, offer the smallest fitting processing voxel size before retrying. Preserve the original upload, record the crop and resolution in the run report, and warn that coarser outputs are not validated against the 1 mm volume norms. Keep the normal 1 mm pipeline unchanged for scans that fit.

### Patch Changes

- Give the IXI population norms an explicit data version tied to their immutable
  source commit. Show the version above the volume charts and in About, and include
  it with the source URL and checksum in saved reports.

- Updated dependencies
  - @neurodesk/synthseg@0.7.20261014

## 0.6.20261012

### Patch Changes

- Updated dependencies
  - @neurodesk/webapp-components@0.12.3
  - @neurodesk/runtime-support@0.4.3
  - @neurodesk/synthseg@0.6.20261012

## 0.6.20261010

### Patch Changes

- Updated dependencies

  - @neurodesk/webapp-components@0.12.2
  - @neurodesk/runtime-support@0.4.2
  - @neurodesk/synthseg@0.6.20261010

  - @neurodesk/runtime-support@0.4.1
  - @neurodesk/webapp-components@0.12.1
  - @neurodesk/synthseg@0.6.20261010

- Updated dependencies

  - @neurodesk/webapp-components@0.12.2
  - @neurodesk/runtime-support@0.4.2
  - @neurodesk/synthseg@0.6.20261010

- Updated dependencies
  - @neurodesk/runtime-support@0.4.1
  - @neurodesk/webapp-components@0.12.1
  - @neurodesk/synthseg@0.6.20261010

## 0.6.20261009

### Minor Changes

- c86d242: Add a portable `synthseg` command line for Linux x64 and Windows x64. It runs the web app's pipeline with ONNX Runtime on the CPU, takes the app's `segment` options (`--mode default|fast`, `--ct`/`--no-ct`), and writes the app's two downloads: the label map and its run report. The model is bundled and SHA-256 checked on every load, so a release runs offline. A 1 mm head peaks at about 6 GB of memory. The release check holds every output to the FreeSurfer 8.1.0 goldens with the native parity gates. macOS keeps the native Metal installer, and the Standalone dialog lists all three platforms.

### Patch Changes

- Updated dependencies [66bf9e9]

- Updated dependencies [501ea0c]

- Updated dependencies [64ffefa]

- Updated dependencies [c86d242]
  - @neurodesk/webapp-components@0.12.0
  - @neurodesk/runtime-support@0.3.0
  - @neurodesk/synthseg@0.6.20261009

## 0.5.20261007

### Patch Changes

- Updated dependencies [16041b5]

- Updated dependencies [22aa4bf]

  - @neurodesk/synthseg@0.5.20261007
  - @neurodesk/webapp-components@0.11.1
  - @neurodesk/runtime-support@0.2.1

- Updated dependencies

  - @neurodesk/webapp-components@0.11.0
  - @neurodesk/runtime-support@0.2.0
  - @neurodesk/synthseg@0.5.20261007

- Updated dependencies [70f2770]

  - @neurodesk/webapp-components@0.10.2
  - @neurodesk/synthseg@0.5.20261007

- Updated dependencies [70f2770]
  - @neurodesk/webapp-components@0.10.2
  - @neurodesk/synthseg@0.5.20261007

## 0.5.20261005

### Patch Changes

- Share native result publication between SynthSR and SynthSeg. Clean up newly created temporary files after failed writes while preserving each caller’s publication order and overwrite policy. Keep native path bytes when naming sibling temporaries.

- Updated dependencies
  - @neurodesk/synthseg@0.5.20261005

## 0.5.20261004

### Patch Changes

- Share native affine inversion and RAS axis selection between SynthSR and SynthSeg,
  including SynthSeg WASM, while preserving each method's preprocessing and outputs.

- Updated dependencies

  - @neurodesk/synthseg@0.5.20261004

  - @neurodesk/webapp-components@0.10.1
  - @neurodesk/synthseg@0.5.20261004

- c164941: Correct the FreeSurfer labels in the viewer before downloading them. Edit on the result row opens the shared mask editor with a Label select that names each FreeSurfer structure, such as `17 — Left-Hippocampus`. Apply marks the row as edited, and Download then saves the edited labels as a uint8 NIfTI on SynthSeg's grid. The JSON report keeps the pipeline's labels and volumes. When the input image is not on SynthSeg's 1 mm grid, the editor shows the input resampled to that grid and the status bar says so. The overlay opacity slider no longer throws. It called `setOpacity`, which NiiVue 1.0 does not have, and now uses `setVolume`.

- Updated dependencies [0204fe1]

- Updated dependencies [ec85a09]

  - @neurodesk/webapp-components@0.10.0
  - @neurodesk/synthseg@0.5.20261004

- Share raw NIfTI-1 header and scalar decoding between native SynthSR, native
  SynthSeg and SynthSeg WASM while preserving each reader's validation, precision,
  scaling and geometry rules.

- Updated dependencies [257192b]

  - @neurodesk/runtime-support@0.1.3
  - @neurodesk/synthseg@0.5.20261004

- Share SynthSR and SynthSeg worker model acquisition through fetchModel. Verify cached and downloaded weights before use, reject oversized streams early, and replace corrupt cached weights within the same run. Preserve SynthSR local model files, pinned hashes, progress allocation and worker cancellation. Restore app-specific connection and recovery guidance when model requests fail.

  - @neurodesk/webapp-components@0.9.0
  - @neurodesk/synthseg@0.5.20261004

- Updated dependencies

  - @neurodesk/synthseg@0.5.20261004

- Updated dependencies

  - @neurodesk/webapp-components@0.10.1
  - @neurodesk/synthseg@0.5.20261004

- Updated dependencies
  - @neurodesk/webapp-components@0.9.0
  - @neurodesk/synthseg@0.5.20261004

## 0.5.20261003

### Patch Changes

- Updated dependencies
  - @neurodesk/webapp-components@0.8.0
  - @neurodesk/synthseg@0.5.20261003

## 0.5.20260930

### Patch Changes

- 3fb0b87: One click on the labels Download button saved the file twice: the result list's download callback and a second `saveBtn.onclick` handler both fired. The button now downloads once, and batch jobs no longer fail with "Duplicate output".

- Updated dependencies

  - @neurodesk/webapp-components@0.6.2
  - @neurodesk/synthseg@0.5.20260930

- Updated dependencies

  - @neurodesk/webapp-components@0.7.0
  - @neurodesk/synthseg@0.5.20260930

- Updated dependencies

  - @neurodesk/webapp-components@0.6.2
  - @neurodesk/synthseg@0.5.20260930

  - @neurodesk/webapp-components@0.7.0
  - @neurodesk/synthseg@0.5.20260930

## 0.5.20260928

### Patch Changes

- Updated dependencies

- Updated dependencies [93381e8]

  - @neurodesk/webapp-components@0.6.0
  - @neurodesk/synthseg@0.5.20260928

- Use portable underscore MCP tool names, explicit input cardinality, and declared SynthSeg browser geometry limits for preflight validation. Preserve duplicate DICOM filenames during conversion, release viewer sessions when their windows close, and prevent cancellation/retry races.

  Resolve QSM voxel-dependent defaults for supplied masks before reconstruction, so generated-mask and supplied-mask runs produce the same output. Add complete Mac scientific validation commands and evidence checks. The SynthSeg GPU buffer ceiling remains unchanged.

- 3fb0b87: One click on the labels Download button saved the file twice: the result list's download callback and a second `saveBtn.onclick` handler both fired. The button now downloads once, and batch jobs no longer fail with "Duplicate output".

- Updated dependencies

  - @neurodesk/webapp-components@0.6.1
  - @neurodesk/synthseg@0.5.20260928

- Updated dependencies [93381e8]

  - @neurodesk/webapp-components@0.6.0
  - @neurodesk/synthseg@0.5.20260928

  - @neurodesk/webapp-components@0.6.1
  - @neurodesk/synthseg@0.5.20260928

### Minor Changes

- Expose typed operations across the application catalog, including multiple inputs, DICOM series selection, variable artifacts and viewer workflows. Share awaited processing and cancellation between each app and its agent adapter. Publish verified result reports and scientific provenance.

  Add bounded desktop viewer sessions and MCP controls using public viewer APIs. Native SynthSeg now reports per-label counts and physical volumes. Include real-model CPU checks and a Mac runner for Metal, WebGPU and buffer-planning evidence without raising the validated SynthSeg limit.

## 0.4.20260928

### Minor Changes

- Publish versioned app automation contracts and checksummed run reports for brain extraction and SynthSeg. Add shared run identities, explicit completion and cancellation, and SynthSeg label-volume summaries. Generate browser jobs from the contracts and expose discovery, validation, asynchronous execution, cancellation and artifact resources through the desktop's local MCP server, with an optional native SynthSeg engine.

### Patch Changes

- Updated dependencies
  - @neurodesk/webapp-components@0.5.0
  - @neurodesk/synthseg@0.4.20260928

## 0.3.20260924

### Patch Changes

- Updated dependencies [39a9ea5]
  - @neurodesk/webapp-components@0.4.5
  - @neurodesk/synthseg@0.3.20260924

## 0.3.20260923

### Patch Changes

- 3e6b9a7: Add a Support action to the shared application bar, so every webapp offers one
  route to the maintainers. It opens a GitHub issue on the monorepo that is
  already filled in: the app and its build, the browser, the window size, whether
  WebGPU and cross-origin isolation are available, and headings that ask for
  reproduction steps or, for a feature suggestion, what the app should do instead.
  The prefilled page address keeps only origin and path, because app state in a
  query or fragment can name a user's own files.
  - @neurodesk/synthseg@0.3.20260923

## 0.3.20260920

### Patch Changes

- efd8af3: Show the Example control before the file picker in every app, replace the registration apps' stale "Loading the default images" empty state, give FireANTs a CPU time budget and progress messages, ship BrowserQC's CPU MindGrab bundle with a longer segmentation budget, select CPU processing in SynthSR and brain extraction when no WebGPU adapter exists, start MuscleMap at 50 % overlap without WebGPU, and run VesselBoost's hosted example workflow in its browser tests.

- Updated dependencies

  - @neurodesk/webapp-components@0.4.2
  - @neurodesk/synthseg@0.3.20260920

- Updated dependencies [4959500]

  - @neurodesk/webapp-components@0.4.4
  - @neurodesk/synthseg@0.3.20260920

- Updated dependencies

  - @neurodesk/webapp-components@0.4.3
  - @neurodesk/synthseg@0.3.20260920

- Updated dependencies

  - @neurodesk/webapp-components@0.4.2
  - @neurodesk/synthseg@0.3.20260920

  - @neurodesk/webapp-components@0.4.3
  - @neurodesk/synthseg@0.3.20260920

## 0.3.20260918

### Patch Changes

- Updated dependencies

  - @neurodesk/webapp-components@0.3.1
  - @neurodesk/webapp-components@0.4.1
  - @neurodesk/synthseg@0.3.20260918

- Replace shared UI builders with light-DOM custom elements for consoles, file fields, result lists, viewer toolbars and example selectors. Migrate app callers, isolate control IDs and upload scopes, and preserve state while cleaning up listeners and cancelled downloads across component removal.

- Updated dependencies
  - @neurodesk/webapp-components@0.4.0
  - @neurodesk/synthseg@0.3.20260918

## 0.3.20260916

### Patch Changes

- Standardize example selection across the app catalog with complete scientific input bundles, shared cancellation and retry, and explicit processing. Add missing examples, curate existing datasets, fix QSMbly retry and TopoFit cancellation, and require example manifests and browser coverage for every app and the generator.

- Updated dependencies
  - @neurodesk/webapp-components@0.3.0
  - @neurodesk/synthseg@0.3.20260916

## 0.3.20260915

### Patch Changes

- Updated dependencies

  - @neurodesk/webapp-components@0.2.0
  - @neurodesk/synthseg@0.3.20260915

  - @neurodesk/webapp-components@0.2.2
  - @neurodesk/synthseg@0.3.20260915

- Updated dependencies

  - @neurodesk/webapp-components@0.2.1
  - @neurodesk/synthseg@0.3.20260915

- Updated dependencies

  - @neurodesk/webapp-components@0.2.2
  - @neurodesk/synthseg@0.3.20260915

- Updated dependencies

  - @neurodesk/webapp-components@0.2.0
  - @neurodesk/synthseg@0.3.20260915

  - @neurodesk/webapp-components@0.2.1
  - @neurodesk/synthseg@0.3.20260915

### Minor Changes

- Add a shared Standalone action and offline desktop packaging with included, checksum-verified models and runtime dependencies. Remove the lightNIIng topbar link while retaining its About statement.

## 0.2.20260914

### Patch Changes

- Updated dependencies

  - @neurodesk/webapp-components@0.1.4
  - @neurodesk/synthseg@0.2.20260914

- Updated dependencies [3cd773f]

- Updated dependencies [4add8da]

  - @neurodesk/webapp-components@0.1.5
  - @neurodesk/runtime-support@0.1.2
  - @neurodesk/synthseg@0.2.20260914

- Updated dependencies [4add8da]

  - @neurodesk/webapp-components@0.1.5
  - @neurodesk/runtime-support@0.1.2
  - @neurodesk/synthseg@0.2.20260914

## 0.2.20260910

### Minor Changes

- Release the complete application catalog after integrating BrowserQC, dwi2trx and SynthSeg. Preserve shared interface behavior and publish bundles with synchronized date versions.

- 3fe15c3: Add SynthSeg brain segmentation in the browser and native executable. Pin model assets, preserve oblique NIfTI geometry, and protect cancelled processing from stale results. Share GPU inference and the standard imaging workspace.

### Patch Changes

- Validate full volumes on CPU and retain small Metal fixture coverage on memory-limited hosted macOS runners. Record validation device scope and partial failures, and include GPU memory context in native errors. Full-volume Metal validation still requires a suitable separate host.

- Updated dependencies [3fe15c3]
  - @neurodesk/runtime-support@0.1.1
  - @neurodesk/synthseg@0.2.20260910
