# syncro

## 1.0.20270101

### Patch Changes

- @neurodesk/brain-extraction@0.7.20270101
- @neurodesk/synthsr@0.7.20270101
- @neurodesk/syncro@1.0.20270101

## 1.0.20261230

### Patch Changes

- f228c74: - **NiiMath:** Always run commands on the loaded source volume with overlay off, and fail with a missing-operand message instead of reusing the input image.
  - **Degibbs:** Replace non-finite voxels with 0 during 2D FFT ringing removal (warning on non-finite voxels and any entirely non-finite frames in the status, log, and sidecar) and refuse images with no finite voxels.
  - **SYNcro:** Clear the previous patient's lesion map, pathological scan, and CT flag when replacing or clearing the primary scan.
  - **HMC:** Rotate FSL b-vectors with unit direction cosines, x-flip for `det(affine) > 0`, and unit renormalisation for RAS and anisotropic series.
  - **NODDI:** Cluster b-values within 50 s/mm² so single-shell acquisitions jittered around multiples of 50 (e.g. 745/750/755) disable NODDI.
  - **ME-ICA:** Clear the previous brain mask on new echoes, show active masks in the summary, and warn on millisecond or mixed-unit sidecar `EchoTime`.
  - **DWI Correct:** Report ignored extra images with their grid-offset reason and warn on post-correction within-shell volume misalignment.
  - **SDC:** Report orientation offset and corner displacement when reverse-PE images share matrix size but have different affines.
  - **fastprep:** Allow BIDS anatomical images without a JSON sidecar while still requiring sidecars for `bold`, `phasediff`, and `epi`.
- 74e1bfa: Upgrade example data across 42 webapps using already-pinned Hugging Face assets (Wave 1): replace BrowserQC's undefaced `t1_crop.nii.gz` (and its sidecar) with defaced CC0 MR-ART T1w scans (`brain2print` and `brainchop` remain for a separate follow-up); promote faster/domain-appropriate primary examples for T1 Mapping, T2 Mapping, N4, and LCModel and add multi-contrast/CT examples for SynthSeg and Radiomics; replace non-commercial FSL templates across EdgeReg, Greedy, ANTs, FireANTs, and Elastix (and SYNcro's non-commercial CT) with permissive MNI152NLin2009cAsym and CC-BY-4.0 UCLH CT (with bundled attribution notices); exclude survey `year` from default PCA Explorer and K-Means features, declare `GPL-2.0-or-later` on all Orthodont examples, and reassign 8 Data Science apps onto richer CC0/CC-BY tables; upgrade OMOP Survival (competing deaths), OMOP Disclosure Audit (RREF cell suppression), and OMOP Oncology (unmasked synthetic KPIs); fix Dixon Fat's off-resonance alias bound (`<= 250 Hz`); and synchronize offline asset inventories and lockfiles.
- 0252eb4: Fix 9 UI and example-workflow bugs surfaced by catalog-wide browser testing: preserve `.nd-btn-primary` hover contrast outside `.nd-section-content` (`zarro`), cap `.nd-viewer-legend` height with vertical scrolling (`limbstack`), return `depth` from `extractOrthoSlice()` (`dental-segmentator`), theme standalone `mri2vid` builds, add interactive WebGPU-to-WASM startup fallback in `syncro`, adopt `ProgressManager` + cancellation and remove legacy step numbers in `brain2print`, remove inert viewer tabs and blank-canvas flash on dataset load in `fastprep`, remove the internal `crestMmJson` leak from interactive `implant-planner` errors, and replace undefined `nd-checkbox`/`nd-checkbox-label` classes with `nd-check` across 11 apps.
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
- Updated dependencies [95a7309]
- Updated dependencies [d37c324]
- Updated dependencies [143efd0]
- Updated dependencies [a48f3eb]
- Updated dependencies [b08a944]
- Updated dependencies [f086c1c]
- Updated dependencies [ba3de9b]
- Updated dependencies [72f6ae1]
- Updated dependencies [ee5d6b6]
- Updated dependencies [da995a7]
- Updated dependencies [3771a99]
- Updated dependencies [7889509]
- Updated dependencies [e5bb8a1]
- Updated dependencies [57d7cd4]
- Updated dependencies [17a5895]
- Updated dependencies [20602fb]
- Updated dependencies [6aa9c25]
- Updated dependencies [149b107]
- Updated dependencies [c35b57d]
- Updated dependencies [7bb26bb]
- Updated dependencies [dd6faf3]
- Updated dependencies [85025fb]
- Updated dependencies [b1a3f1f]
- Updated dependencies [781ac80]
- Updated dependencies [1ba1091]
- Updated dependencies [0f1fb3e]
- Updated dependencies [c3fccea]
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
- Updated dependencies [b665dca]
- Updated dependencies [7e6a226]
- Updated dependencies [2561cf8]
- Updated dependencies [12a05b1]
- Updated dependencies [26af0f2]
- Updated dependencies [3f5657b]
- Updated dependencies [6c35f9c]
- Updated dependencies [4b8670f]
- Updated dependencies [83597e6]
- Updated dependencies [f086c1c]
- Updated dependencies [0252eb4]
- Updated dependencies [f65d3fe]
- Updated dependencies [2911aaa]
- Updated dependencies [340dd99]
- Updated dependencies [c3f08e0]
- Updated dependencies [33d2ee0]
  - @neurodesk/webapp-components@0.30.0
  - @neurodesk/runtime-support@0.11.0
  - @neurodesk/registration@0.2.0
  - @neurodesk/greedy@0.11.20261230
  - @neurodesk/pipeline-drivers@0.1.1
  - @neurodesk/synthsr@0.7.20261230
  - @neurodesk/syncro@1.0.20261230
  - @neurodesk/brain-extraction@0.7.20261230

## 1.0.20261219

### Major Changes

- SYNcro's pipeline is one Rust core (`exes/syncro`) for the web app and the standalone command. The standalone `syncro` runs native SynthSR, MindGrab (the public BrainChop Core 1.0.0 release binaries, the version the web app uses), greedy-rs and niimath (ANTs SyN from an installed ANTs with `--normalization ants`), with no Node runtime and no model download; `--threads` caps every tool and `--device` chooses where SynthSR and MindGrab run. On a 1 mm T1 with a TRACE scan and lesion it takes 17 s (ANTs 22 s), against 91 s (108 s) for the Node command. The web app runs the same core as WebAssembly and gives the same commands; its outputs agree with the native command's within the release-check tolerances. SynthStrip is no longer part of SYNcro: MindGrab is its brain extractor, with a new MindGrab device setting (automatic or CPU). `--brain-extractor`, `--cache-dir`, `--offline` and `download-models` are removed. fastprep's browser drivers move to the shared `@neurodesk/pipeline-drivers`; the registration kernel exposes its raw argv entry for them.

  The standalone release builds Greedy from the same checkout as the browser and retains the notarized macOS
  installer and Windows signing support. The browser keeps the verified MNI template separate from uploads
  and accepts qform-only NIfTI-2 scans, including 180-degree rotations.

  The Linux archive targets Ubuntu 24.04 and compatible distributions. The CLI reports a tool's launch error
  during self-check, including missing system libraries.

### Minor Changes

- Enable the shared responsive inline viewer contrast controls (Min/Max, W/L, Auto, Reset, and time-sliced background refinement) across 53 NiiVue webapps.

### Patch Changes

- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies [d9f0974]
  - @neurodesk/synthsr@0.7.20261219
  - @neurodesk/brain-extraction@0.7.20261219
  - @neurodesk/syncro@1.0.20261219

## 0.9.20261124

### Minor Changes

- f316dac: Migrate every MindGrab/MindMap/MindSnap app, package and Node driver from the preview `@brainchop/mindgrab` releases (`0.1.20260813`, `0.1.20260925`, `0.1.20261008`) to `@brainchop/core@1.0.0`.

  - Replaces `-gpu.wasm` binaries with `@brainchop/core`'s pure-JS WebGPU V4 runtime (`models/*.bin`, optional `shader-f16` with `f32` fallback, automatic `LowMem128` + paced Z-chunking), alongside updated WebGL2 (`glGetError` / `isContextLost()` checks) and threaded CPU WASM fallbacks.
  - Picks up explicit `inference-failed` errors on empty masks or degenerate segmentations, MindMap-18 v4.0 Gold, MindSnap-104 v4.0 Gold, MindMap-Fast v3.5 (`16chan18cls` alias), and coil-flare-safe conform (`f_high = 0.98`).
  - Unifies all shared MindGrab WASM binaries under `_runtime/mindgrab/1.0.0/` (`mindgrab-wasm-1-0-0`), strips duplicate bundled MindGrab weights/WASM from `ants`, `fireants`, `greedy`, `brain2print`, and `fastprep`, updates `brainchop-mindgrab` CLI options (`-v`/`--version`, `--no-turbo`), updates package/repository links to `neuroneural/brainchop-core`, and re-records all Chromium CPU validation baselines (MindGrab FreeSurfer SynthSeg Dice 0.9799).

### Patch Changes

- 01e85d7: The Node MindGrab driver takes a `threads` option that caps its thread pool, and the `syncro` command passes `--threads` (default `SLURM_CPUS_PER_TASK`) to it, so MindGrab stays within a Slurm allocation instead of starting a thread per core. Outputs are byte-identical across thread counts.
- 01e85d7: SYNcro resamples sheared images such as gantry-tilted CT onto an orthogonal grid that covers the source voxels. Areas outside the scan take its darkest intensity. Lesion masks use nearest-neighbor sampling on the corresponding scan grid. Provenance records which inputs were resampled. Greedy now reports an error for a sheared sform without a qform, matching ITK.
- 01e85d7: The standalone `syncro` command now matches the web app: it extracts the brain with MindGrab by default (CPU WebAssembly through `@neurodesk/node-drivers`, the web app's pinned 0.1.20260813; `--brain-extractor synthstrip` keeps the previous default) and accepts a pathological-modality scan (`--pathological FILE`), registered to the primary scan with Greedy's affine before normalization, with a `--lesion` map on its grid. On the release check's scan, MindGrab raised Greedy's brain Dice from 0.967 to 0.977.

  When resuming a run, SYNcro verifies the names and contents of all input files against the checkpoint.

- 94d6e09: In a browser that offers WebMCP, every app registers tools with the browser's built-in AI agent. The agent can read what the app does, load any of its examples, use the files you already opened or ask you to choose others, run any operation and wait for its report, run it again with other settings without asking for the files again, move and restyle the viewer, and save an output of the run it names. When it needs a decision, it asks you in a dialog that says an AI agent is asking, and closing the dialog declines. It uses files you opened in the app only after you confirm them in a dialog that lists them. It loads data from a web address only after you allow that address, the viewer gets that one file and not a redirect, and for a ZARRo store the dialog names the store's address, under which ZARRo then reads without following a redirect. It changes only how the viewer shows images, never their data or position, it never removes what the viewer shows unless the dialog says so, and it cannot capture the viewer or save images from it. When you use the page yourself, a request the agent already started does nothing more, and before it uses its files or the results of its latest run again it asks you in one dialog that names them and what that run was given, its files and the address it read; declining releases them. A dialog names what it asks about as it is when it opens, and if that changes before you allow it, it shows the change in place and asks again; loading the same example again is no change, and on the third change the dialog closes as declined. Escape, the close button and a click beside the dialog all decline, also after it showed a change. After you allow it, the agent gets that run's report and outputs exactly as the run ended, even if the page shows other results by then. Opening other files, picking an example or a handoff releases them at once, so it never runs on or reports an earlier examination by mistake. It can read what the viewer shows at any time, as you see it. Each app's Privacy dialog says what such an agent can read and do. Browsers without WebMCP load none of this. No browser enables WebMCP by default yet: Chrome offers it behind a testing flag, and each catalogue can hold an origin trial token for its host.

  Automation contracts can mark a parameter `required: true`. Easy MP2RAGE's acquisition values, QSMbly's echo times and field strength and micro-sam's prompts are now required, and the desktop contract schema and NeuroFlow tools accept and publish the mark.

- Updated dependencies [f316dac]
- Updated dependencies [01e85d7]
- Updated dependencies [dce0e7f]
- Updated dependencies [01e85d7]
- Updated dependencies [01e85d7]
- Updated dependencies [94d6e09]
  - @neurodesk/runtime-support@0.10.0
  - @neurodesk/brain-extraction@0.6.20261124
  - @neurodesk/syncro@0.9.20261124
  - @neurodesk/webapp-components@0.29.0
  - @neurodesk/greedy@0.10.20261124
  - @neurodesk/synthsr@0.6.20261124
  - @neurodesk/synthstrip@0.2.0

## 0.8.20261119

### Patch Changes

- Updated dependencies [3db69e4]
  - @neurodesk/webapp-components@0.28.1
  - @neurodesk/runtime-support@0.9.27
  - @neurodesk/synthsr@0.6.20261119
  - @neurodesk/synthstrip@0.2.0
  - @neurodesk/brain-extraction@0.5.20261119
  - @neurodesk/greedy@0.9.20261119
  - @neurodesk/syncro@0.8.20261119

## 0.8.20261113

### Patch Changes

- Updated dependencies [3ae3eb4]
- Updated dependencies [3f0eab6]
- Updated dependencies [9312d3a]
  - @neurodesk/webapp-components@0.28.0
  - @neurodesk/runtime-support@0.9.26
  - @neurodesk/synthsr@0.6.20261113
  - @neurodesk/synthstrip@0.2.0
  - @neurodesk/brain-extraction@0.5.20261113
  - @neurodesk/syncro@0.8.20261113
  - @neurodesk/greedy@0.9.20261113
- b8b62ae: Leave out MindGrab model files SYNcro never loads, which makes its download about 11 MB smaller.
  - @neurodesk/syncro@0.8.20261113

## 0.8.20261112

### Patch Changes

- @neurodesk/brain-extraction@0.5.20261112
- @neurodesk/syncro@0.8.20261112

## 0.8.20261111

### Patch Changes

- Updated dependencies [d643e8d]
- Updated dependencies [3beb743]
- Updated dependencies [a2675b9]
- Updated dependencies [8fca61b]
- Updated dependencies [83f5bb1]
- Updated dependencies [65a2e2b]
  - @neurodesk/webapp-components@0.27.0
  - @neurodesk/greedy@0.9.20261111
  - @neurodesk/runtime-support@0.9.25
  - @neurodesk/syncro@0.8.20261111
  - @neurodesk/synthsr@0.6.20261111
  - @neurodesk/synthstrip@0.2.0
  - @neurodesk/brain-extraction@0.5.20261111

## 0.8.20261109

### Patch Changes

- Updated dependencies [6ca6f49]
  - @neurodesk/webapp-components@0.26.0
  - @neurodesk/runtime-support@0.9.24
  - @neurodesk/synthsr@0.6.20261109
  - @neurodesk/synthstrip@0.2.0
  - @neurodesk/brain-extraction@0.5.20261109
  - @neurodesk/greedy@0.8.20261109
  - @neurodesk/syncro@0.8.20261109

## 0.8.20261108

### Patch Changes

- Updated dependencies [fbe693d]
- Updated dependencies [af1bc1e]
- Updated dependencies [7539ad5]
- Updated dependencies [aa722fe]
- Updated dependencies [8327887]
- Updated dependencies [6102c59]
  - @neurodesk/webapp-components@0.25.0
  - @neurodesk/runtime-support@0.9.23
  - @neurodesk/synthsr@0.6.20261108
  - @neurodesk/synthstrip@0.2.0
  - @neurodesk/brain-extraction@0.5.20261108
  - @neurodesk/greedy@0.8.20261108
  - @neurodesk/syncro@0.8.20261108

## 0.8.20261104

### Patch Changes

- Updated dependencies
  - @neurodesk/webapp-components@0.24.0
  - @neurodesk/runtime-support@0.9.22
  - @neurodesk/synthsr@0.6.20261104
  - @neurodesk/synthstrip@0.2.0
  - @neurodesk/brain-extraction@0.5.20261104
  - @neurodesk/greedy@0.8.20261104
  - @neurodesk/syncro@0.8.20261104

## 0.8.20261103

### Patch Changes

- Updated dependencies [491c3ce]
  - @neurodesk/webapp-components@0.23.0
  - @neurodesk/runtime-support@0.9.21
  - @neurodesk/synthsr@0.6.20261103
  - @neurodesk/synthstrip@0.2.0
  - @neurodesk/brain-extraction@0.5.20261103
  - @neurodesk/greedy@0.8.20261103
  - @neurodesk/syncro@0.8.20261103
- Updated dependencies [8e9346d]
- Updated dependencies [239dedd]
  - @neurodesk/webapp-components@0.22.4
  - @neurodesk/runtime-support@0.9.20
  - @neurodesk/brain-extraction@0.5.20261103
  - @neurodesk/synthsr@0.6.20261103
  - @neurodesk/synthstrip@0.2.0
  - @neurodesk/greedy@0.8.20261103
  - @neurodesk/syncro@0.8.20261103

## 0.8.20261031

### Patch Changes

- Updated dependencies [d8ac48c]
- Updated dependencies [1a4882c]
- Updated dependencies [b84a269]
- Updated dependencies [cc094b4]
  - @neurodesk/runtime-support@0.9.19
  - @neurodesk/webapp-components@0.22.3
  - @neurodesk/greedy@0.8.20261031
  - @neurodesk/syncro@0.8.20261031
  - @neurodesk/synthsr@0.6.20261031
  - @neurodesk/synthstrip@0.2.0
  - @neurodesk/brain-extraction@0.5.20261031

## 0.7.20261029

### Patch Changes

- Updated dependencies [4761b2c]
  - @neurodesk/greedy@0.7.20261029
  - @neurodesk/syncro@0.7.20261029

## 0.7.20261027

### Patch Changes

- Updated dependencies
  - @neurodesk/webapp-components@0.22.2
  - @neurodesk/runtime-support@0.9.18
  - @neurodesk/synthsr@0.6.20261027
  - @neurodesk/synthstrip@0.2.0
  - @neurodesk/brain-extraction@0.5.20261027
  - @neurodesk/greedy@0.6.20261027
  - @neurodesk/syncro@0.7.20261027
- Updated dependencies
  - @neurodesk/webapp-components@0.22.1
  - @neurodesk/runtime-support@0.9.17
  - @neurodesk/synthsr@0.6.20261027
  - @neurodesk/synthstrip@0.2.0
  - @neurodesk/brain-extraction@0.5.20261027
  - @neurodesk/greedy@0.6.20261027
  - @neurodesk/syncro@0.7.20261027

## 0.7.20261025

### Patch Changes

- Updated dependencies [74b9c63]
  - @neurodesk/runtime-support@0.9.16
  - @neurodesk/synthsr@0.6.20261025
  - @neurodesk/synthstrip@0.2.0
  - @neurodesk/brain-extraction@0.5.20261025
  - @neurodesk/greedy@0.6.20261025
  - @neurodesk/syncro@0.7.20261025
- Updated dependencies [99037b6]
  - @neurodesk/runtime-support@0.9.15
  - @neurodesk/synthsr@0.6.20261025
  - @neurodesk/synthstrip@0.2.0
  - @neurodesk/brain-extraction@0.5.20261025
  - @neurodesk/syncro@0.7.20261025
  - @neurodesk/greedy@0.6.20261025

## 0.7.20261024

### Patch Changes

- Updated dependencies [bd5f3a8, 0066f60]
  - @neurodesk/webapp-components@0.22.0
  - @neurodesk/runtime-support@0.9.12
  - @neurodesk/synthsr@0.6.20261024
  - @neurodesk/synthstrip@0.2.0
  - @neurodesk/brain-extraction@0.5.20261024
  - @neurodesk/greedy@0.6.20261024
  - @neurodesk/syncro@0.7.20261024
- Updated dependencies [941884c]
- Updated dependencies [a028e96]
- Updated dependencies [650ce5f]
- Updated dependencies [343c256]
- Updated dependencies [941884c]
  - @neurodesk/webapp-components@0.21.0
  - @neurodesk/runtime-support@0.9.11
  - @neurodesk/brain-extraction@0.5.20261024
  - @neurodesk/synthsr@0.6.20261024
  - @neurodesk/synthstrip@0.2.0
  - @neurodesk/greedy@0.6.20261024
  - @neurodesk/syncro@0.7.20261024
- Updated dependencies [3a7e5bb]
- Updated dependencies [72cbb8d]
  - @neurodesk/webapp-components@0.20.0
  - @neurodesk/runtime-support@0.9.10
  - @neurodesk/synthsr@0.6.20261024
  - @neurodesk/synthstrip@0.2.0
  - @neurodesk/brain-extraction@0.5.20261024
  - @neurodesk/greedy@0.6.20261024
  - @neurodesk/syncro@0.7.20261024
- Updated dependencies [3fc9cf2]
  - @neurodesk/webapp-components@0.19.1
  - @neurodesk/runtime-support@0.9.9
  - @neurodesk/synthsr@0.6.20261024
  - @neurodesk/synthstrip@0.2.0
  - @neurodesk/brain-extraction@0.5.20261024
  - @neurodesk/greedy@0.6.20261024
  - @neurodesk/syncro@0.7.20261024
- Updated dependencies
  - @neurodesk/webapp-components@0.21.1
  - @neurodesk/runtime-support@0.9.14
  - @neurodesk/synthsr@0.6.20261024
  - @neurodesk/synthstrip@0.2.0
  - @neurodesk/brain-extraction@0.5.20261024
  - @neurodesk/greedy@0.6.20261024
  - @neurodesk/syncro@0.7.20261024
- Updated dependencies [328cb77]
  - @neurodesk/webapp-components@0.20.1
  - @neurodesk/runtime-support@0.9.13
  - @neurodesk/synthsr@0.6.20261024
  - @neurodesk/synthstrip@0.2.0
  - @neurodesk/brain-extraction@0.5.20261024
  - @neurodesk/greedy@0.6.20261024
  - @neurodesk/syncro@0.7.20261024
- Updated dependencies [14a8b29]
- Updated dependencies [941884c]
  - @neurodesk/webapp-components@0.20.0
  - @neurodesk/runtime-support@0.9.12
  - @neurodesk/synthsr@0.6.20261024
  - @neurodesk/synthstrip@0.2.0
  - @neurodesk/brain-extraction@0.5.20261024
  - @neurodesk/greedy@0.6.20261024
  - @neurodesk/syncro@0.7.20261024
- Updated dependencies
  - @neurodesk/webapp-components@0.19.3
  - @neurodesk/runtime-support@0.9.11
  - @neurodesk/synthsr@0.6.20261024
  - @neurodesk/synthstrip@0.2.0
  - @neurodesk/brain-extraction@0.5.20261024
  - @neurodesk/greedy@0.6.20261024
  - @neurodesk/syncro@0.7.20261024
- Updated dependencies
- Updated dependencies
  - @neurodesk/webapp-components@0.19.2
  - @neurodesk/synthsr@0.6.20261024
  - @neurodesk/registration@0.1.2
  - @neurodesk/runtime-support@0.9.10
  - @neurodesk/brain-extraction@0.5.20261024
  - @neurodesk/syncro@0.7.20261024
  - @neurodesk/synthstrip@0.2.0
  - @neurodesk/greedy@0.6.20261024

## 0.7.20261022

### Patch Changes

- Updated dependencies [8e4e37d]
  - @neurodesk/syncro@0.7.20261022
- Updated dependencies [d32b485]
  - @neurodesk/webapp-components@0.19.0
  - @neurodesk/runtime-support@0.9.8
  - @neurodesk/synthsr@0.6.20261022
  - @neurodesk/synthstrip@0.2.0
  - @neurodesk/brain-extraction@0.5.20261022
  - @neurodesk/greedy@0.6.20261022
  - @neurodesk/syncro@0.7.20261022

## 0.7.20261020

### Minor Changes

- 3329c39: The registration apps load their images through one shared fixed/moving pair
  (`nd-image-pair`, `createImagePair`). Each app now says fixed and moving, never
  stationary. The fixed card comes first. Each card has explicit "Load fixed
  image…" / "Load moving image…" and "Folder…" pickers, a drop zone, a summary
  of size and spacing, a series select and a clear ×, and Swap exchanges the two.
  Examples fill the slots by role through the same path as a user's file, and a
  failed load keeps the previous image. The fixed card offers built-in templates from
  the new `registry/templates.json`: FSL MNI152 1 mm brain and head and the ICBM152
  avg152 2 mm head, downloaded and checked with `fetchModel`, and cited in each app.
  elastix offers them for 3D images only. SYNcro shows its MNI152 template as a
  locked fixed image, its scan is the moving image, and it fetches the template from
  the catalogue address. Brain extraction in ANTs, Greedy and FireANTs has its own
  Fixed and Moving buttons below the pair.

  Cancelling an example preserves the previous image even when the app supplies
  its own cancellation signal. Image summaries convert NIfTI spatial units to
  millimetres before showing voxel spacing.

### Patch Changes

- Updated dependencies
  - @neurodesk/runtime-support@0.9.7
  - @neurodesk/synthsr@0.6.20261020
  - @neurodesk/synthstrip@0.2.0
  - @neurodesk/brain-extraction@0.5.20261020
  - @neurodesk/greedy@0.6.20261020
  - @neurodesk/syncro@0.7.20261020
- Updated dependencies [c865c0c]
  - @neurodesk/webapp-components@0.17.1
  - @neurodesk/runtime-support@0.8.2
  - @neurodesk/synthsr@0.6.20261020
  - @neurodesk/synthstrip@0.1.5
  - @neurodesk/brain-extraction@0.4.20261020
  - @neurodesk/greedy@0.6.20261020
  - @neurodesk/syncro@0.7.20261020
- Record the injected MindGrab runtime's actual version in brain extraction provenance, including SYNcro's separately pinned build.
- Updated dependencies [a36fde4]
- Updated dependencies
- Updated dependencies
  - @neurodesk/webapp-components@0.17.0
  - @neurodesk/brain-extraction@0.4.20261020
  - @neurodesk/runtime-support@0.8.1
  - @neurodesk/synthsr@0.6.20261020
  - @neurodesk/synthstrip@0.1.5
  - @neurodesk/greedy@0.6.20261020
  - @neurodesk/syncro@0.7.20261020
- 14b8248: MindGrab's automatic backend no longer runs WebGL2 on a software renderer (SwiftShader, llvmpipe), which returned a blank brain mask without WebGPU; the threaded CPU module runs instead. The choice and MindGrab's own output appear in the technical log.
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
  - @neurodesk/syncro@0.7.20261020
  - @neurodesk/synthsr@0.6.20261020
  - @neurodesk/synthstrip@0.1.5
  - @neurodesk/brain-extraction@0.4.20261020
  - @neurodesk/greedy@0.6.20261020

- @neurodesk/synthsr@0.6.20261020

- @neurodesk/brain-extraction@0.4.20261020

- @neurodesk/syncro@0.7.20261020

- 657c330: Record the injected MindGrab runtime's actual version in brain extraction provenance, including SYNcro's separately pinned build.

- Updated dependencies [a36fde4]

- Updated dependencies [657c330]

  - @neurodesk/webapp-components@0.18.0
  - @neurodesk/brain-extraction@0.4.20261020
  - @neurodesk/runtime-support@0.9.5
  - @neurodesk/synthsr@0.6.20261020
  - @neurodesk/synthstrip@0.1.5
  - @neurodesk/greedy@0.6.20261020
  - @neurodesk/syncro@0.7.20261020

- Updated dependencies [14db080]

- Updated dependencies [03261d0]

- Updated dependencies [c865c0c]

  - @neurodesk/webapp-components@0.17.0
  - @neurodesk/runtime-support@0.9.4
  - @neurodesk/synthsr@0.6.20261020
  - @neurodesk/synthstrip@0.1.5
  - @neurodesk/brain-extraction@0.4.20261020
  - @neurodesk/greedy@0.6.20261020
  - @neurodesk/syncro@0.7.20261020

- 14b8248: MindGrab's automatic backend no longer runs WebGL2 on a software renderer (SwiftShader, llvmpipe), which returned a blank brain mask without WebGPU; the threaded CPU module runs instead. The choice and MindGrab's own output appear in the technical log.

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
  - @neurodesk/brain-extraction@0.4.20261020
  - @neurodesk/syncro@0.7.20261020
  - @neurodesk/greedy@0.6.20261020

- Updated dependencies [657c330]

  - @neurodesk/brain-extraction@0.4.20261020
  - @neurodesk/syncro@0.7.20261020

- Updated dependencies [4b40da1]

  - @neurodesk/webapp-components@0.17.0
  - @neurodesk/runtime-support@0.9.4
  - @neurodesk/synthsr@0.6.20261020
  - @neurodesk/synthstrip@0.1.5
  - @neurodesk/brain-extraction@0.4.20261020
  - @neurodesk/greedy@0.6.20261020
  - @neurodesk/syncro@0.7.20261020

- Updated dependencies [657c330]

  - @neurodesk/brain-extraction@0.4.20261020
  - @neurodesk/syncro@0.7.20261020

  - @neurodesk/webapp-components@0.16.3
  - @neurodesk/runtime-support@0.9.3
  - @neurodesk/synthsr@0.6.20261020
  - @neurodesk/synthstrip@0.1.5
  - @neurodesk/brain-extraction@0.4.20261020
  - @neurodesk/syncro@0.7.20261020
  - @neurodesk/greedy@0.6.20261020

- Updated dependencies

- Updated dependencies

  - @neurodesk/webapp-components@0.17.0
  - @neurodesk/brain-extraction@0.4.20261020
  - @neurodesk/runtime-support@0.8.1
  - @neurodesk/synthsr@0.6.20261020
  - @neurodesk/synthstrip@0.1.5
  - @neurodesk/greedy@0.6.20261020
  - @neurodesk/syncro@0.7.20261020

- Updated dependencies

  - @neurodesk/webapp-components@0.17.0
  - @neurodesk/runtime-support@0.8.1
  - @neurodesk/synthsr@0.6.20261020
  - @neurodesk/synthstrip@0.1.5
  - @neurodesk/brain-extraction@0.4.20261020
  - @neurodesk/greedy@0.6.20261020
  - @neurodesk/syncro@0.7.20261020

- Updated dependencies

  - @neurodesk/brain-extraction@0.4.20261020
  - @neurodesk/syncro@0.7.20261020

- Updated dependencies

  - @neurodesk/webapp-components@0.18.0
  - @neurodesk/runtime-support@0.8.2
  - @neurodesk/synthsr@0.6.20261020
  - @neurodesk/synthstrip@0.1.5
  - @neurodesk/brain-extraction@0.4.20261020
  - @neurodesk/greedy@0.6.20261020
  - @neurodesk/syncro@0.7.20261020

- Updated dependencies

  - @neurodesk/brain-extraction@0.4.20261020
  - @neurodesk/webapp-components@0.17.0
  - @neurodesk/runtime-support@0.8.1
  - @neurodesk/synthsr@0.6.20261020
  - @neurodesk/synthstrip@0.1.5
  - @neurodesk/greedy@0.6.20261020
  - @neurodesk/syncro@0.7.20261020

- Updated dependencies
  - @neurodesk/runtime-support@0.9.5
  - @neurodesk/webapp-components@0.17.1
  - @neurodesk/synthsr@0.6.20261020
  - @neurodesk/synthstrip@0.1.5
  - @neurodesk/brain-extraction@0.4.20261020
  - @neurodesk/greedy@0.6.20261020
  - @neurodesk/syncro@0.7.20261020
- Updated dependencies [4b40da1]

- NiiVue moves to 1.0.0-rc.26 in Brain Extraction, Carotid Flow, SYNcro, SynthSeg, White Matter Lesions, and, through the shared FreeBrowse viewer, Spinal Cord Toolbox, DICOM View and TopoFit. From rc.25, NiiVue places a loaded drawing on the right voxels of a sagittal or otherwise permuted image (niivue/mono#251), so the mask editor no longer probes and reverses NiiVue's load on opening a mask. Opening a mask for editing now takes one load instead of up to five on such images. MuscleMap, SeedSeg and VesselBoost run NiiVue 0.68, which already loaded drawings correctly; they pick up the simpler editor.

  From rc.22 NiiVue renders with WebGL2 by default, so the five apps that pinned rc.11 or rc.14 draw their viewer with WebGL2 even where WebGPU is available; segmentation and other processing keep their own WebGPU backends.

- Updated dependencies
  - @neurodesk/webapp-components@0.17.2
  - @neurodesk/runtime-support@0.9.6
  - @neurodesk/synthsr@0.6.20261020
  - @neurodesk/synthstrip@0.1.5
  - @neurodesk/brain-extraction@0.4.20261020
  - @neurodesk/greedy@0.6.20261020
  - @neurodesk/syncro@0.7.20261020
- Updated dependencies
  - @neurodesk/runtime-support@0.9.5
  - @neurodesk/webapp-components@0.17.1
  - @neurodesk/synthsr@0.6.20261020
  - @neurodesk/synthstrip@0.2.0
  - @neurodesk/brain-extraction@0.5.20261020
  - @neurodesk/greedy@0.6.20261020
  - @neurodesk/syncro@0.7.20261020
- Updated dependencies [14db080]

## 0.7.20261019

### Patch Changes

- Updated dependencies [af2e8db]

- Updated dependencies [b3404ec]

  - @neurodesk/webapp-components@0.16.3
  - @neurodesk/runtime-support@0.9.3
  - @neurodesk/synthsr@0.6.20261019
  - @neurodesk/synthstrip@0.1.5
  - @neurodesk/brain-extraction@0.4.20261019
  - @neurodesk/greedy@0.6.20261019
  - @neurodesk/syncro@0.7.20261019

- Updated dependencies [5ad652c]

  - @neurodesk/brain-extraction@0.4.20261019
  - @neurodesk/syncro@0.7.20261019

- Updated dependencies [da2584b]
  - @neurodesk/synthsr@0.6.20261019
  - @neurodesk/runtime-support@0.9.2
  - @neurodesk/brain-extraction@0.4.20261019
  - @neurodesk/syncro@0.7.20261019
  - @neurodesk/synthstrip@0.1.5
  - @neurodesk/greedy@0.6.20261019

## 0.7.20261018

### Minor Changes

- 3329c39: The registration apps load their images through one shared fixed/moving pair
  (`nd-image-pair`, `createImagePair`). Each app now says fixed and moving, never
  stationary. The fixed card comes first. Each card has explicit "Load fixed
  image…" / "Load moving image…" and "Folder…" pickers, a drop zone, a summary
  of size and spacing, a series select and a clear ×, and Swap exchanges the two.
  Examples fill the slots by role through the same path as a user's file, and a
  failed load keeps the previous image. The fixed card offers built-in templates from
  the new `registry/templates.json`: FSL MNI152 1 mm brain and head and the ICBM152
  avg152 2 mm head, downloaded and checked with `fetchModel`, and cited in each app.
  elastix offers them for 3D images only. SYNcro shows its MNI152 template as a
  locked fixed image, its scan is the moving image, and it fetches the template from
  the catalogue address. Brain extraction in ANTs, Greedy and FireANTs has its own
  Fixed and Moving buttons below the pair.

  Cancelling an example preserves the previous image even when the app supplies
  its own cancellation signal. Image summaries convert NIfTI spatial units to
  millimetres before showing voxel spacing.

### Patch Changes

- Updated dependencies [7c0d201]

  - @neurodesk/webapp-components@0.16.2
  - @neurodesk/runtime-support@0.9.1
  - @neurodesk/synthsr@0.6.20261018
  - @neurodesk/synthstrip@0.1.5
  - @neurodesk/brain-extraction@0.4.20261018
  - @neurodesk/greedy@0.6.20261018
  - @neurodesk/syncro@0.7.20261018

- @neurodesk/greedy@0.6.20261018

- @neurodesk/syncro@0.7.20261018

- Updated dependencies

- Updated dependencies [46935f7]

  - @neurodesk/runtime-support@0.9.0
  - @neurodesk/webapp-components@0.16.1
  - @neurodesk/synthsr@0.6.20261018
  - @neurodesk/synthstrip@0.1.5
  - @neurodesk/brain-extraction@0.4.20261018
  - @neurodesk/greedy@0.6.20261018
  - @neurodesk/syncro@0.7.20261018

- Updated dependencies [ea2a6d2]

- Updated dependencies [0511cd7]

- Updated dependencies [a07f659]

- Updated dependencies [3329c39]

  - @neurodesk/webapp-components@0.16.0
  - @neurodesk/runtime-support@0.8.0
  - @neurodesk/syncro@0.7.20261018
  - @neurodesk/synthsr@0.6.20261018
  - @neurodesk/synthstrip@0.1.5
  - @neurodesk/brain-extraction@0.4.20261018
  - @neurodesk/greedy@0.6.20261018

- Updated dependencies [3329c39]

  - @neurodesk/webapp-components@0.16.0
  - @neurodesk/runtime-support@0.8.0
  - @neurodesk/syncro@0.7.20261018
  - @neurodesk/synthsr@0.6.20261018
  - @neurodesk/synthstrip@0.1.5
  - @neurodesk/brain-extraction@0.4.20261018
  - @neurodesk/greedy@0.6.20261018

## 0.6.20261018

### Patch Changes

- Updated dependencies [b68209b]
  - @neurodesk/webapp-components@0.15.0
  - @neurodesk/runtime-support@0.7.1
  - @neurodesk/synthsr@0.6.20261018
  - @neurodesk/synthstrip@0.1.5
  - @neurodesk/brain-extraction@0.4.20261018
  - @neurodesk/greedy@0.5.20261018
  - @neurodesk/syncro@0.6.20261018
- Updated dependencies [67a5a8f]
- Updated dependencies [b8b37d6]
- Updated dependencies [2ae93ae]
- Updated dependencies [ccb2970]
- Updated dependencies [67a5a8f]

  - @neurodesk/runtime-support@0.7.0
  - @neurodesk/webapp-components@0.14.4
  - @neurodesk/synthsr@0.6.20261018
  - @neurodesk/synthstrip@0.1.5
  - @neurodesk/brain-extraction@0.4.20261018
  - @neurodesk/greedy@0.5.20261018
  - @neurodesk/syncro@0.6.20261018

- Updated dependencies [b67e4e9]

  - @neurodesk/runtime-support@0.7.2
  - @neurodesk/webapp-components@0.15.1
  - @neurodesk/synthsr@0.6.20261018
  - @neurodesk/synthstrip@0.1.5
  - @neurodesk/brain-extraction@0.4.20261018
  - @neurodesk/greedy@0.5.20261018
  - @neurodesk/syncro@0.6.20261018

- Updated dependencies [b68209b]

  - @neurodesk/webapp-components@0.15.0
  - @neurodesk/runtime-support@0.7.1
  - @neurodesk/synthsr@0.6.20261018
  - @neurodesk/synthstrip@0.1.5
  - @neurodesk/brain-extraction@0.4.20261018
  - @neurodesk/greedy@0.5.20261018
  - @neurodesk/syncro@0.6.20261018

- Updated dependencies [67a5a8f]

- Updated dependencies [b8b37d6]

- Updated dependencies [2ae93ae]

- Updated dependencies [ccb2970]

  - @neurodesk/runtime-support@0.7.0
  - @neurodesk/webapp-components@0.14.4
  - @neurodesk/synthsr@0.6.20261018
  - @neurodesk/synthstrip@0.1.5
  - @neurodesk/brain-extraction@0.4.20261018
  - @neurodesk/greedy@0.5.20261018
  - @neurodesk/syncro@0.6.20261018

- Updated dependencies [b67e4e9]
  - @neurodesk/runtime-support@0.7.2
  - @neurodesk/webapp-components@0.15.1
  - @neurodesk/synthsr@0.6.20261018
  - @neurodesk/synthstrip@0.1.5
  - @neurodesk/brain-extraction@0.4.20261018
  - @neurodesk/greedy@0.5.20261018
  - @neurodesk/syncro@0.6.20261018

## 0.6.20261017

### Patch Changes

- Updated dependencies [b547d52]
  - @neurodesk/webapp-components@0.14.3
  - @neurodesk/runtime-support@0.6.4
  - @neurodesk/synthsr@0.6.20261017
  - @neurodesk/synthstrip@0.1.5
  - @neurodesk/brain-extraction@0.4.20261017
  - @neurodesk/greedy@0.5.20261017
  - @neurodesk/syncro@0.6.20261017

## 0.6.20261016

### Patch Changes

- Persist checksum-verified model and example caches across browser restarts. Bind runtime caches to each document’s checksum manifest to avoid reusing bytes from a different deployment.
- Updated dependencies
  - @neurodesk/webapp-components@0.14.2
  - @neurodesk/runtime-support@0.6.3
  - @neurodesk/synthsr@0.6.20261016
  - @neurodesk/synthstrip@0.1.5
  - @neurodesk/brain-extraction@0.4.20261016
  - @neurodesk/greedy@0.5.20261016
  - @neurodesk/syncro@0.6.20261016
- Updated dependencies [7443048]

  - @neurodesk/webapp-components@0.14.1
  - @neurodesk/runtime-support@0.6.2
  - @neurodesk/synthsr@0.6.20261016
  - @neurodesk/synthstrip@0.1.5
  - @neurodesk/brain-extraction@0.4.20261016
  - @neurodesk/greedy@0.5.20261016
  - @neurodesk/syncro@0.6.20261016

- Persist checksum-verified model and example caches across browser restarts. Bind runtime caches to each document’s checksum manifest to avoid reusing bytes from a different deployment.

- Updated dependencies

  - @neurodesk/webapp-components@0.14.2
  - @neurodesk/runtime-support@0.6.3
  - @neurodesk/synthsr@0.6.20261016
  - @neurodesk/synthstrip@0.1.5
  - @neurodesk/brain-extraction@0.4.20261016
  - @neurodesk/greedy@0.5.20261016
  - @neurodesk/syncro@0.6.20261016

- Updated dependencies [7443048]
  - @neurodesk/webapp-components@0.14.1
  - @neurodesk/runtime-support@0.6.2
  - @neurodesk/synthsr@0.6.20261016
  - @neurodesk/synthstrip@0.1.5
  - @neurodesk/brain-extraction@0.4.20261016
  - @neurodesk/greedy@0.5.20261016
  - @neurodesk/syncro@0.6.20261016

## 0.6.20261015

### Patch Changes

- Updated dependencies [c74b26f]
  - @neurodesk/runtime-support@0.6.1
  - @neurodesk/synthsr@0.6.20261015
  - @neurodesk/synthstrip@0.1.5
  - @neurodesk/brain-extraction@0.4.20261015
  - @neurodesk/greedy@0.5.20261015
  - @neurodesk/syncro@0.6.20261015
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
  - @neurodesk/brain-extraction@0.4.20261015
  - @neurodesk/greedy@0.5.20261015
  - @neurodesk/syncro@0.6.20261015
- Updated dependencies [84d192a]

  - @neurodesk/synthsr@0.6.20261015
  - @neurodesk/brain-extraction@0.4.20261015
  - @neurodesk/syncro@0.6.20261015

- Updated dependencies [c74b26f]

  - @neurodesk/runtime-support@0.6.1
  - @neurodesk/synthsr@0.6.20261015
  - @neurodesk/synthstrip@0.1.5
  - @neurodesk/brain-extraction@0.4.20261015
  - @neurodesk/greedy@0.5.20261015
  - @neurodesk/syncro@0.6.20261015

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
  - @neurodesk/brain-extraction@0.4.20261015
  - @neurodesk/greedy@0.5.20261015
  - @neurodesk/syncro@0.6.20261015

- Updated dependencies [84d192a]
  - @neurodesk/synthsr@0.6.20261015
  - @neurodesk/brain-extraction@0.4.20261015
  - @neurodesk/syncro@0.6.20261015

## 0.6.20261014

### Patch Changes

- Updated dependencies [27c9549]
- Updated dependencies [850e642]
- Updated dependencies [ad92e2f]

  - @neurodesk/runtime-support@0.5.0
  - @neurodesk/webapp-components@0.13.0
  - @neurodesk/synthsr@0.6.20261014
  - @neurodesk/synthstrip@0.1.5
  - @neurodesk/brain-extraction@0.4.20261014
  - @neurodesk/syncro@0.6.20261014
  - @neurodesk/greedy@0.5.20261014

- Updated dependencies [27c9549]

- Updated dependencies [850e642]

- Updated dependencies [ad92e2f]
  - @neurodesk/runtime-support@0.5.0
  - @neurodesk/webapp-components@0.13.0
  - @neurodesk/synthsr@0.6.20261014
  - @neurodesk/synthstrip@0.1.5
  - @neurodesk/brain-extraction@0.4.20261014
  - @neurodesk/syncro@0.6.20261014
  - @neurodesk/greedy@0.5.20261014

## 0.6.20261012

### Patch Changes

- Updated dependencies
  - @neurodesk/webapp-components@0.12.3
  - @neurodesk/runtime-support@0.4.3
  - @neurodesk/synthsr@0.6.20261012
  - @neurodesk/synthstrip@0.1.5
  - @neurodesk/brain-extraction@0.4.20261012
  - @neurodesk/greedy@0.5.20261012
  - @neurodesk/syncro@0.6.20261012
- @neurodesk/greedy@0.5.20261012
- @neurodesk/syncro@0.6.20261012

- Updated dependencies

  - @neurodesk/webapp-components@0.12.3
  - @neurodesk/runtime-support@0.4.3
  - @neurodesk/synthsr@0.6.20261012
  - @neurodesk/synthstrip@0.1.5
  - @neurodesk/brain-extraction@0.4.20261012
  - @neurodesk/greedy@0.5.20261012
  - @neurodesk/syncro@0.6.20261012

- @neurodesk/greedy@0.5.20261012

## 0.6.20261010

### Patch Changes

- Preserve original operation failures while draining GPU error scopes and reject failed DICOM field fallback tasks without hanging. Resolve correctness findings with switch scopes, safe own-property checks, equivalent regular expressions and documented optional cleanup/cache behavior. Surface actionable release, filesystem and schema preload failures; retain scientific literals and arithmetic.
- Updated dependencies
  - @neurodesk/webapp-components@0.12.2
  - @neurodesk/registration@0.1.1
  - @neurodesk/runtime-support@0.4.2
  - @neurodesk/synthsr@0.6.20261010
  - @neurodesk/synthstrip@0.1.5
  - @neurodesk/brain-extraction@0.4.20261010
  - @neurodesk/greedy@0.4.20261010
- Declare workspace dependencies without expanding SYNcro portable runtime installations. Mark dicompare type imports explicitly and separate the unchanged NeSVoR reference validator from worker orchestration to remove dependency cycles.
- Updated dependencies
  - @neurodesk/syncro@0.6.20261010
- Updated dependencies

  - @neurodesk/runtime-support@0.4.1
  - @neurodesk/webapp-components@0.12.1
  - @neurodesk/brain-extraction@0.4.20261010
  - @neurodesk/synthsr@0.6.20261010
  - @neurodesk/synthstrip@0.1.5
  - @neurodesk/greedy@0.4.20261010

- Preserve original operation failures while draining GPU error scopes and reject failed DICOM field fallback tasks without hanging. Resolve correctness findings with switch scopes, safe own-property checks, equivalent regular expressions and documented optional cleanup/cache behavior. Surface actionable release, filesystem and schema preload failures; retain scientific literals and arithmetic.

- Updated dependencies

  - @neurodesk/webapp-components@0.12.2
  - @neurodesk/registration@0.1.1
  - @neurodesk/runtime-support@0.4.2
  - @neurodesk/synthsr@0.6.20261010
  - @neurodesk/synthstrip@0.1.5
  - @neurodesk/brain-extraction@0.4.20261010
  - @neurodesk/greedy@0.4.20261010

- Declare workspace dependencies without expanding SYNcro portable runtime installations. Mark dicompare type imports explicitly and separate the unchanged NeSVoR reference validator from worker orchestration to remove dependency cycles.

  - @neurodesk/syncro@0.6.20261010

  - @neurodesk/runtime-support@0.4.1
  - @neurodesk/webapp-components@0.12.1
  - @neurodesk/brain-extraction@0.4.20261010
  - @neurodesk/synthsr@0.6.20261010
  - @neurodesk/synthstrip@0.1.5
  - @neurodesk/greedy@0.4.20261010

- Updated dependencies

  - @neurodesk/syncro@0.6.20261010

- Updated dependencies
  - @neurodesk/runtime-support@0.4.1
  - @neurodesk/webapp-components@0.12.1
  - @neurodesk/brain-extraction@0.4.20261010
  - @neurodesk/synthsr@0.6.20261010
  - @neurodesk/synthstrip@0.1.5
  - @neurodesk/greedy@0.4.20261010

## 0.6.20261009

### Patch Changes

- Updated dependencies [bb10737]
- Updated dependencies [07f3a14]
- Updated dependencies [66bf9e9]
- Updated dependencies [501ea0c]
- Updated dependencies [64ffefa]

  - @neurodesk/brain-extraction@0.4.20261009
  - @neurodesk/synthstrip@0.1.4
  - @neurodesk/webapp-components@0.12.0
  - @neurodesk/runtime-support@0.3.0
  - @neurodesk/synthsr@0.6.20261009
  - @neurodesk/greedy@0.4.20261009

- Updated dependencies [bb10737]

- Updated dependencies [07f3a14]

- Updated dependencies [66bf9e9]

- Updated dependencies [501ea0c]

- Updated dependencies [64ffefa]
  - @neurodesk/brain-extraction@0.4.20261009
  - @neurodesk/synthstrip@0.1.4
  - @neurodesk/webapp-components@0.12.0
  - @neurodesk/runtime-support@0.3.0
  - @neurodesk/synthsr@0.6.20261009
  - @neurodesk/greedy@0.4.20261009

## 0.6.20261007

### Minor Changes

- d627aca: Add a macOS arm64 installer package for the `syncro` command line. It installs SYNcro in `/usr/local/lib/neurodesk/syncro` and the `syncro` command in `/usr/local/bin`, bundles Node and the models, and is signed with a Developer ID and notarized for release. The app no longer ships its own download dialog, which the shared bar's Standalone action had replaced, or the npm tarball that only that dialog linked.

### Patch Changes

- Updated dependencies [22aa4bf]
  - @neurodesk/webapp-components@0.11.1
  - @neurodesk/runtime-support@0.2.1
  - @neurodesk/synthsr@0.6.20261007
  - @neurodesk/synthstrip@0.1.3
  - @neurodesk/brain-extraction@0.1.23
  - @neurodesk/greedy@0.4.20261007
- Updated dependencies
  - @neurodesk/webapp-components@0.11.0
  - @neurodesk/runtime-support@0.2.0
  - @neurodesk/synthsr@0.6.20261007
  - @neurodesk/synthstrip@0.1.2
  - @neurodesk/brain-extraction@0.1.22
  - @neurodesk/greedy@0.4.20261007
- 6be20aa: Add the `topofit` command line: CPU reconstruction with ONNX Runtime Node, offline model installation with SHA-256 checks on every load, portable Linux x64 and Windows x64 archives, and a Developer ID signed, notarized macOS arm64 installer package that installs `/usr/local/bin/topofit`. Each bundles Node and the T1-weighted models, and each must match the OpenRecon end-to-end reference before release. SYNcro's portable archives are now built by the shared `exes/node-cli` packager; their contents and behaviour are unchanged apart from the launcher binary.
- Updated dependencies [70f2770]

  - @neurodesk/webapp-components@0.10.2
  - @neurodesk/greedy@0.4.20261007
  - @neurodesk/synthsr@0.6.20261007
  - @neurodesk/brain-extraction@0.1.21

- Updated dependencies [22aa4bf]

  - @neurodesk/webapp-components@0.11.1
  - @neurodesk/runtime-support@0.2.1
  - @neurodesk/synthsr@0.6.20261007
  - @neurodesk/synthstrip@0.1.3
  - @neurodesk/brain-extraction@0.1.23
  - @neurodesk/greedy@0.4.20261007

- Updated dependencies

  - @neurodesk/webapp-components@0.11.0
  - @neurodesk/runtime-support@0.2.0
  - @neurodesk/synthsr@0.6.20261007
  - @neurodesk/synthstrip@0.1.2
  - @neurodesk/brain-extraction@0.1.22
  - @neurodesk/greedy@0.4.20261007

- 6be20aa: Add the `topofit` command line: CPU reconstruction with ONNX Runtime Node, offline model installation with SHA-256 checks on every load, portable Linux x64 and Windows x64 archives, and a Developer ID signed, notarized macOS arm64 installer package that installs `/usr/local/bin/topofit`. Each bundles Node and the T1-weighted models, and each must match the OpenRecon end-to-end reference before release. SYNcro's portable archives are now built by the shared `exes/node-cli` packager; their contents and behaviour are unchanged apart from the launcher binary.

- Updated dependencies [70f2770]
  - @neurodesk/webapp-components@0.10.2
  - @neurodesk/greedy@0.4.20261007
  - @neurodesk/synthsr@0.6.20261007
  - @neurodesk/brain-extraction@0.1.21

## 0.5.20261005

### Patch Changes

- Updated dependencies
  - @neurodesk/synthsr@0.6.20261005
  - @neurodesk/brain-extraction@0.1.20

## 0.5.20261004

### Minor Changes

- 257192b: Stream SynthSR and SynthStrip CPU inference by operator to avoid oversized browser allocations while preserving the pinned models. Reject normalization with less than one percent positive brain support in the MNI template before exposing downloads. Add numerical parity, allocation, failure recovery, and cropped-head regressions.

### Patch Changes

- Updated dependencies
  - @neurodesk/synthsr@0.6.20261004
  - @neurodesk/brain-extraction@0.1.19
- Updated dependencies
  - @neurodesk/webapp-components@0.10.1
  - @neurodesk/greedy@0.4.20261004
  - @neurodesk/synthsr@0.6.20261004
  - @neurodesk/brain-extraction@0.1.18
- 979d2e9: Correct the normalized lesion in the viewer before downloading it. When a run includes a lesion map, Results offers Edit lesion, which opens the shared mask editor on the normalized primary scan with the normalized lesion as the drawing. Apply replaces the lesion in the result archive with the edited uint8 NIfTI under the same name and labels the viewer `(edited)`; Cancel discards the strokes. A new run, new input or removed input closes an open edit. Automation results stay as the pipeline computed them.
- Updated dependencies [0204fe1]
- Updated dependencies [ec85a09]
  - @neurodesk/webapp-components@0.10.0
  - @neurodesk/greedy@0.4.20261004
  - @neurodesk/synthsr@0.6.20261004
  - @neurodesk/brain-extraction@0.1.17
- Updated dependencies [257192b]

  - @neurodesk/synthsr@0.6.20261004
  - @neurodesk/synthstrip@0.1.1
  - @neurodesk/runtime-support@0.1.3
  - @neurodesk/brain-extraction@0.1.16
  - @neurodesk/greedy@0.4.20261004

- Updated dependencies

  - @neurodesk/synthsr@0.6.20261004
  - @neurodesk/brain-extraction@0.1.19

  - @neurodesk/webapp-components@0.10.1
  - @neurodesk/greedy@0.4.20261004
  - @neurodesk/synthsr@0.6.20261004
  - @neurodesk/brain-extraction@0.1.18

- 979d2e9: Correct the normalized lesion in the viewer before downloading it. When a run includes a lesion map, Results offers Edit lesion, which opens the shared mask editor on the normalized primary scan with the normalized lesion as the drawing. Apply replaces the lesion in the result archive with the edited uint8 NIfTI under the same name and labels the viewer `(edited)`; Cancel discards the strokes. A new run, new input or removed input closes an open edit. Automation results stay as the pipeline computed them.

- Updated dependencies [0204fe1]

- Updated dependencies [ec85a09]

  - @neurodesk/webapp-components@0.10.0
  - @neurodesk/greedy@0.4.20261004
  - @neurodesk/synthsr@0.6.20261004
  - @neurodesk/brain-extraction@0.1.17

- Updated dependencies

  - @neurodesk/synthsr@0.6.20261004
  - @neurodesk/brain-extraction@0.1.19

- Updated dependencies

  - @neurodesk/webapp-components@0.10.1
  - @neurodesk/greedy@0.4.20261004
  - @neurodesk/synthsr@0.6.20261004
  - @neurodesk/brain-extraction@0.1.18

- Updated dependencies [257192b]
  - @neurodesk/synthsr@0.6.20261004
  - @neurodesk/synthstrip@0.1.1
  - @neurodesk/runtime-support@0.1.3
  - @neurodesk/brain-extraction@0.1.16
  - @neurodesk/greedy@0.4.20261004

## 0.4.20261004

### Patch Changes

- Updated dependencies
  - @neurodesk/webapp-components@0.9.0
  - @neurodesk/greedy@0.4.20261004
  - @neurodesk/synthsr@0.5.20261004
  - @neurodesk/brain-extraction@0.1.15

## 0.4.20261003

### Patch Changes

- Updated dependencies
  - @neurodesk/webapp-components@0.8.0
  - @neurodesk/greedy@0.4.20261003
  - @neurodesk/synthsr@0.5.20261003
  - @neurodesk/brain-extraction@0.1.14

## 0.4.20260930

### Patch Changes

- Updated dependencies
- Updated dependencies

  - @neurodesk/webapp-components@0.7.0
  - @neurodesk/greedy@0.4.20260930
  - @neurodesk/synthsr@0.5.20260930
  - @neurodesk/brain-extraction@0.1.13

- Updated dependencies

  - @neurodesk/webapp-components@0.6.2
  - @neurodesk/greedy@0.4.20260930
  - @neurodesk/synthsr@0.5.20260930
  - @neurodesk/brain-extraction@0.1.12

- Updated dependencies

  - @neurodesk/webapp-components@0.7.0
  - @neurodesk/greedy@0.4.20260930
  - @neurodesk/synthsr@0.5.20260930
  - @neurodesk/brain-extraction@0.1.13

  - @neurodesk/webapp-components@0.7.0
  - @neurodesk/greedy@0.4.20260930
  - @neurodesk/synthsr@0.5.20260930
  - @neurodesk/brain-extraction@0.1.13

## 0.4.20260928

### Patch Changes

- Updated dependencies

  - @neurodesk/webapp-components@0.6.1
  - @neurodesk/greedy@0.4.20260928
  - @neurodesk/synthsr@0.5.20260928
  - @neurodesk/brain-extraction@0.1.11

- 93381e8: Every app now opens on its workspace and shows live status only in the bottom bar: a short message, a progress bar, elapsed time and a cancel × that appears while a run can be cancelled. Start pages, landing overlays and welcome modals are gone, and their copy moved to About. Every app has a technical log below the viewer that starts collapsed. Sidebar help longer than 90 characters moved into info tooltips or About, and each sidebar has one primary action. `ProgressManager` now drives the design-system footer, including the elapsed counter and the cancel button.

  The shared example selector shows one short line once an example loads; the description and expected result moved to a tooltip beside the Example label. NiiMath gained the shared layout tabs and About dialog and no longer ships app CSS.

- Updated dependencies
- Updated dependencies [93381e8]
- Updated dependencies [93381e8]

  - @neurodesk/webapp-components@0.6.0
  - @neurodesk/greedy@0.4.20260928
  - @neurodesk/synthsr@0.5.20260928
  - @neurodesk/brain-extraction@0.1.10

- Updated dependencies

- Updated dependencies [93381e8]

  - @neurodesk/webapp-components@0.6.0
  - @neurodesk/greedy@0.4.20260928
  - @neurodesk/synthsr@0.5.20260928
  - @neurodesk/brain-extraction@0.1.10

  - @neurodesk/webapp-components@0.6.1
  - @neurodesk/greedy@0.4.20260928
  - @neurodesk/synthsr@0.5.20260928
  - @neurodesk/brain-extraction@0.1.11

### Minor Changes

- Expose typed operations across the application catalog, including multiple inputs, DICOM series selection, variable artifacts and viewer workflows. Share awaited processing and cancellation between each app and its agent adapter. Publish verified result reports and scientific provenance.

  Add bounded desktop viewer sessions and MCP controls using public viewer APIs. Native SynthSeg now reports per-label counts and physical volumes. Include real-model CPU checks and a Mac runner for Metal, WebGPU and buffer-planning evidence without raising the validated SynthSeg limit.

## 0.3.20260928

### Patch Changes

- Updated dependencies
  - @neurodesk/webapp-components@0.5.0
  - @neurodesk/greedy@0.3.20260928
  - @neurodesk/synthsr@0.4.20260928
  - @neurodesk/brain-extraction@0.1.9

## 0.3.20260924

### Patch Changes

- Updated dependencies [39a9ea5]
  - @neurodesk/webapp-components@0.4.5
  - @neurodesk/greedy@0.3.20260924
  - @neurodesk/synthsr@0.4.20260924
  - @neurodesk/brain-extraction@0.1.8

## 0.3.20260923

### Patch Changes

- 3e6b9a7: Add a Support action to the shared application bar, so every webapp offers one
  route to the maintainers. It opens a GitHub issue on the monorepo that is
  already filled in: the app and its build, the browser, the window size, whether
  WebGPU and cross-origin isolation are available, and headings that ask for
  reproduction steps or, for a feature suggestion, what the app should do instead.
  The prefilled page address keeps only origin and path, because app state in a
  query or fragment can name a user's own files.
  - @neurodesk/greedy@0.3.20260923
  - @neurodesk/synthsr@0.4.20260923
  - @neurodesk/brain-extraction@0.1.7

## 0.3.20260920

### Patch Changes

- Updated dependencies [4959500]

  - @neurodesk/webapp-components@0.4.4
  - @neurodesk/greedy@0.3.20260920
  - @neurodesk/synthsr@0.4.20260920
  - @neurodesk/brain-extraction@0.1.6

- Updated dependencies

  - @neurodesk/webapp-components@0.4.3
  - @neurodesk/greedy@0.3.20260920
  - @neurodesk/synthsr@0.4.20260920
  - @neurodesk/brain-extraction@0.1.5

- Updated dependencies

  - @neurodesk/webapp-components@0.4.2
  - @neurodesk/greedy@0.3.20260920
  - @neurodesk/synthsr@0.4.20260920
  - @neurodesk/brain-extraction@0.1.4

- @neurodesk/greedy@0.3.20260920

- Updated dependencies

  - @neurodesk/webapp-components@0.4.3
  - @neurodesk/greedy@0.3.20260920
  - @neurodesk/synthsr@0.4.20260920
  - @neurodesk/brain-extraction@0.1.5

  - @neurodesk/webapp-components@0.4.2
  - @neurodesk/greedy@0.3.20260920
  - @neurodesk/synthsr@0.4.20260920
  - @neurodesk/brain-extraction@0.1.4

## 0.3.20260918

### Patch Changes

- Updated dependencies

  - @neurodesk/webapp-components@0.3.1
  - @neurodesk/webapp-components@0.4.1
  - @neurodesk/greedy@0.3.20260918
  - @neurodesk/synthsr@0.4.20260918
  - @neurodesk/brain-extraction@0.1.3

- Replace shared UI builders with light-DOM custom elements for consoles, file fields, result lists, viewer toolbars and example selectors. Migrate app callers, isolate control IDs and upload scopes, and preserve state while cleaning up listeners and cancelled downloads across component removal.
- Updated dependencies

  - @neurodesk/webapp-components@0.4.0
  - @neurodesk/greedy@0.3.20260918
  - @neurodesk/synthsr@0.4.20260918
  - @neurodesk/brain-extraction@0.1.2

- Replace shared UI builders with light-DOM custom elements for consoles, file fields, result lists, viewer toolbars and example selectors. Migrate app callers, isolate control IDs and upload scopes, and preserve state while cleaning up listeners and cancelled downloads across component removal.

- Updated dependencies
  - @neurodesk/webapp-components@0.4.0
  - @neurodesk/greedy@0.3.20260918
  - @neurodesk/synthsr@0.4.20260918
  - @neurodesk/brain-extraction@0.1.2

## 0.3.20260916

### Patch Changes

- Standardize example selection across the app catalog with complete scientific input bundles, shared cancellation and retry, and explicit processing. Add missing examples, curate existing datasets, fix QSMbly retry and TopoFit cancellation, and require example manifests and browser coverage for every app and the generator.
- Updated dependencies

  - @neurodesk/webapp-components@0.3.0
  - @neurodesk/greedy@0.3.20260916
  - @neurodesk/synthsr@0.4.20260916
  - @neurodesk/brain-extraction@0.1.1

- Standardize example selection across the app catalog with complete scientific input bundles, shared cancellation and retry, and explicit processing. Add missing examples, curate existing datasets, fix QSMbly retry and TopoFit cancellation, and require example manifests and browser coverage for every app and the generator.

- Updated dependencies
  - @neurodesk/webapp-components@0.3.0
  - @neurodesk/greedy@0.3.20260916
  - @neurodesk/synthsr@0.4.20260916
  - @neurodesk/brain-extraction@0.1.1

## 0.3.20260915

### Patch Changes

- Include Brain extraction in the offline desktop suite with its SynthStrip model and a real BET extraction and download check. Reuse the shared MindGrab adapter in SYNcro.

- Updated dependencies

  - @neurodesk/webapp-components@0.2.2
  - @neurodesk/greedy@0.3.20260915
  - @neurodesk/synthsr@0.4.20260915

- Updated dependencies

  - @neurodesk/webapp-components@0.2.1
  - @neurodesk/greedy@0.3.20260915
  - @neurodesk/synthsr@0.4.20260915

- Reject out-of-field registration trial coordinates before integer conversion, preventing a threaded WebAssembly crash during SYNcro normalization. Include complete desktop and HPC release packaging with offline workflow gates.

  - @neurodesk/greedy@0.3.20260915

- Updated dependencies

  - @neurodesk/webapp-components@0.2.0
  - @neurodesk/greedy@0.3.20260915
  - @neurodesk/synthsr@0.4.20260915

- Updated dependencies

  - @neurodesk/webapp-components@0.2.0
  - @neurodesk/greedy@0.3.20260915
  - @neurodesk/synthsr@0.4.20260915

  - @neurodesk/webapp-components@0.2.2
  - @neurodesk/greedy@0.3.20260915
  - @neurodesk/synthsr@0.4.20260915

  - @neurodesk/webapp-components@0.2.1
  - @neurodesk/greedy@0.3.20260915
  - @neurodesk/synthsr@0.4.20260915

- Reject out-of-field registration trial coordinates before integer conversion, preventing a threaded WebAssembly crash during SYNcro normalization. Include complete desktop and HPC release packaging with offline workflow gates.

  - @neurodesk/greedy@0.3.20260915

### Minor Changes

- Add a shared Standalone action and offline desktop packaging with included, checksum-verified models and runtime dependencies. Remove the lightNIIng topbar link while retaining its About statement.

## 0.2.20260914

### Patch Changes

- Updated dependencies

  - @neurodesk/greedy@0.2.20260914

- 3cd773f: Greedy and EdgeReg show all three viewer panels on phones. TopoFit conforms axis-aligned and oblique scans through the pinned npm niimath WebAssembly worker. SYNcro now matches the native three-input workflow, offers four checksum-pinned tutorials, defaults to MindGrab and Greedy with SynthStrip and ANTs alternatives, uses niimath for lesion and masking operations, and switches one NiiVue viewer between images with automatic lesion overlays. SynthSR lets adapter limits govern its largest activation buffer, so validated 256×256×192 scans and larger volumes on capable GPUs are attempted while other shared U-Net callers retain their existing limit. Add the standalone ANTS registration demo.
- Updated dependencies [3cd773f]
- Updated dependencies [4add8da]

  - @neurodesk/greedy@0.1.20260914
  - @neurodesk/webapp-components@0.1.5
  - @neurodesk/runtime-support@0.1.2
  - @neurodesk/synthsr@0.3.20260914

- Updated dependencies

  - @neurodesk/webapp-components@0.1.4
  - @neurodesk/synthsr@0.3.20260914

- Updated dependencies

  - @neurodesk/webapp-components@0.1.4
  - @neurodesk/synthsr@0.3.20260914

  - @neurodesk/greedy@0.2.20260914

- 3cd773f: Greedy and EdgeReg show all three viewer panels on phones. TopoFit conforms axis-aligned and oblique scans through the pinned npm niimath WebAssembly worker. SYNcro now matches the native three-input workflow, offers four checksum-pinned tutorials, defaults to MindGrab and Greedy with SynthStrip and ANTs alternatives, uses niimath for lesion and masking operations, and switches one NiiVue viewer between images with automatic lesion overlays. SynthSR lets adapter limits govern its largest activation buffer, so validated 256×256×192 scans and larger volumes on capable GPUs are attempted while other shared U-Net callers retain their existing limit. Add the standalone ANTS registration demo.

- Updated dependencies [3cd773f]

- Updated dependencies [4add8da]

  - @neurodesk/greedy@0.1.20260914
  - @neurodesk/webapp-components@0.1.5
  - @neurodesk/runtime-support@0.1.2
  - @neurodesk/synthsr@0.3.20260914

## 0.2.20260910

### Minor Changes

- Release the complete application catalog after integrating BrowserQC, dwi2trx and SynthSeg. Preserve shared interface behavior and publish bundles with synchronized date versions.

### Patch Changes

- Updated dependencies [3fe15c3]
  - @neurodesk/runtime-support@0.1.1
  - @neurodesk/synthsr@0.3.20260910

## 0.1.20260910

### Changes

- Adopt MAJOR.MINOR.YYYYMMDD versioning, link every app to the lightNIIng ecosystem (lightniing.org) from the app bar and About dialog, and keep build scratch files off the shared /tmp volume.

## 0.1.5

### Patch Changes

- Apply the shared design system and the registry-driven About and Cite dialogs. Every app now states that it is developed and hosted by the Neurodesk team, lists the packages under the hood, names the lightning.org ecosystem, and cites one paper per implemented method plus the Neurodesk platform paper. SynthSR, SYNcro, Deface, BrowserQC and NiiMath use the shared workspace vocabulary (compact sections, one scan picker, shared toolbar, status bar and dialogs).
- Updated dependencies

  - @neurodesk/webapp-components@0.1.3

- Apply the shared design system and the registry-driven About and Cite dialogs. Every app now states that it is developed and hosted by the Neurodesk team, lists the packages under the hood, names the lightning.org ecosystem, and cites one paper per implemented method plus the Neurodesk platform paper. SynthSR, SYNcro, Deface, BrowserQC and NiiMath use the shared workspace vocabulary (compact sections, one scan picker, shared toolbar, status bar and dialogs).

- Updated dependencies
  - @neurodesk/webapp-components@0.1.3
