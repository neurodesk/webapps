# greedy

## 0.11.20261230

### Minor Changes

- ba3de9b: Add C++ Greedy's default deformable update (no `-sv`) to greedy-rs as an option of the browser API: `RegistrationChannels.register_compositive` composes each smoothed, normalized update into the displacement field (`u ← g + u∘(id + g)`) and solves the inverse warp per voxel, as Greedy's `-iw` does. `register_svf` and the CLI are unchanged: they still run the stationary-velocity registration.

  With the NCC metric, the moving mask (`-mm`) now follows C++ Greedy 1.3: a sample is outside the mask only when all 8 trilinear mask corners are zero, coarse mask levels are thresholded at 0.5, and under an initial transform the mask is resliced with nearest neighbour. NMI and SSD runs are unchanged.

- 72f6ae1: Add inverse warp output (`-iw`/`-oinv`, `-wp`, standalone `-iw IN OUT`, and `-r transform,-1`), multichannel weighted registration (`-w`/`-i` pairs and moving-image mask `-mm`), affine and rigid NCC (`-m NCC RxRxR` with `-gm`, including `register_affine_masked_wasm` and `register_rigid_masked_wasm`), and ITK-compatible B-spline (`-ri BSPLINE [ORDER]`) and Gaussian (`-ri GAUSSIAN SIGMA [ALPHA]`) reslicing to `greedy-rs`, `greedy-rs-wasm`, and `@neurodesk/greedy`.
- bef8686: Enable the shared responsive inline viewer contrast controls (Min/Max, W/L, Auto, Reset, and time-sliced background refinement) across 53 NiiVue webapps.

### Patch Changes

- 95a7309: Harden registration, denoising, transform resampling, and LST-AI lesion segmentation against common NIfTI edge cases:

  - Refuse 4D multi-volume inputs in ANTs and FireANTs with an actionable message instead of silently losing orientation or failing mid-run, accept scalar int64/uint64 (`1024`/`1280`) NIfTI volumes in ANTs and Greedy, and promote int64/uint64 (and uint32 in EdgeReg) to float32 before running EdgeReg and FireANTs.
  - Preserve the NIfTI-preferred sform geometry when an input has disagreeing sform and qform headers in ANTs, ANTs Denoise, and Greedy without mutating caller `Buffer` inputs, expose `harmonizeSform: false` on Greedy reslice APIs and worker messages for transforms computed in qform space by older versions or native Greedy, and report a notice whenever a header was rewritten (including that qform must be set to sform before applying exported ANTs transforms with native ANTs) or when a sheared sform falls back to an orthogonal qform.
  - Honor image-centre rigid initialization (`initMode: "centers"`) in Greedy so LST-AI registers off-origin scans accurately in both the browser and CLI.
  - Decode ITK C++ exception pointers into readable messages across ANTs and ANTs Denoise, detect plain-text (such as FSL FLIRT) `.mat` files and invalid non-warp NIfTI files in Transform Studio, and reject sheared sforms with accurate qform wording.
  - Replace non-finite voxels (NaN/Infinity) with the finite minimum when below -500 (CT air) or `0` otherwise and emit a notice naming the fill value across ANTs, Greedy, EdgeReg, and FireANTs, refusing only images with no remaining finite intensity variation; measure Greedy and EdgeReg registration overlap using a fixed `-500 HU` foreground threshold for CT volumes (`min < -500`) and a 5% range threshold otherwise over the smaller foreground volume so CT padding, air noise, metal artifacts, and small slabs behave accurately while empty or air-only outputs warn visibly.
  - When initial physical box overlap in EdgeReg is below 50%, run both the original header and centre-aligned start and compare them with contrast-invariant Normalized Mutual Information (NMI) (using full-volume NMI when the moving image has binary/constant foreground so binary masks score cleanly, and nonzero-overlap NMI otherwise, breaking invalid ties by larger overlap), keeping the original header unless the centred start improves NMI by at least 0.05 (preserving partial-overlap and opposite-contrast true-header pairs while fixing corner-origin headers), warn if both starts produce weak alignment (NMI < 1.05), support NIfTI-2 inputs via the shared volume header parser, and offload NIfTI validation and overlap checks to a worker so each input is validated once off the main thread.
  - In FireANTs, initialize with `--try-identity`, inspect the logged physical-space affine rotation against a 35° plausibility limit, retry once from scanner identity alone (`--no-moments`) when exceeded, keep the better plausible result, and warn visibly in status and output when the final affine remains turned beyond 35°.
  - Append 26-connected lesion counts (`Num_Lesions_26`) as the last column in LST-AI CSV exports so existing positional columns remain unchanged, derive regional 26-connected counts from the per-lesion table (excluding unclassified lesions) so edited multi-class lesions stay consistent across the TSV, CSV, and sidebar, and label connectivity on each output row.

- 74e1bfa: Upgrade example data across 42 webapps using already-pinned Hugging Face assets (Wave 1): replace BrowserQC's undefaced `t1_crop.nii.gz` (and its sidecar) with defaced CC0 MR-ART T1w scans (`brain2print` and `brainchop` remain for a separate follow-up); promote faster/domain-appropriate primary examples for T1 Mapping, T2 Mapping, N4, and LCModel and add multi-contrast/CT examples for SynthSeg and Radiomics; replace non-commercial FSL templates across EdgeReg, Greedy, ANTs, FireANTs, and Elastix (and SYNcro's non-commercial CT) with permissive MNI152NLin2009cAsym and CC-BY-4.0 UCLH CT (with bundled attribution notices); exclude survey `year` from default PCA Explorer and K-Means features, declare `GPL-2.0-or-later` on all Orthodont examples, and reassign 8 Data Science apps onto richer CC0/CC-BY tables; upgrade OMOP Survival (competing deaths), OMOP Disclosure Audit (RREF cell suppression), and OMOP Oncology (unmasked synthetic KPIs); fix Dixon Fat's off-resonance alias bound (`<= 250 Hz`); and synchronize offline asset inventories and lockfiles.
- f086c1c: The threaded browser build of Greedy may grow to 2 GiB instead of 1 GiB. Reslicing a full-resolution CT (512 × 507 × 356 voxels after de-shearing, about 370 MB) aborted at 1 GiB and completes at 2 GiB. Results are unchanged.

  Greedy now lets its line search reject an NMI trial with a single occupied joint histogram bin instead of
  aborting the registration.

- 149b107: NODDI and tensor fitting now keep small variations in a diffusion shell together. Head motion correction rotates FSL directions independently of voxel size and keeps them at unit length.

  Easy MP2RAGE now recognizes floating-point UNI scans in the native tool and rejects unclear intensity ranges or invalid acquisition times before writing T1 maps.

  Greedy warns when it uses the qform instead of a conflicting sform. The native Disconnectome mask reader accepts more NIfTI types and both byte orders, ignores non-finite background and thresholds probability maps above 0.5.

- 0f1fb3e: Open a selected result directly in another app on the same site. The result picker lists apps that accept the file format, leaves original inputs out and keeps individual downloads available. Table transfers preserve the original cell text while downloaded CSV files keep their spreadsheet protection.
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
- Updated dependencies [0252eb4]
- Updated dependencies [f65d3fe]
- Updated dependencies [2911aaa]
- Updated dependencies [340dd99]
- Updated dependencies [c3f08e0]
- Updated dependencies [33d2ee0]
  - @neurodesk/webapp-components@0.30.0
  - @neurodesk/runtime-support@0.11.0
  - @neurodesk/greedy@0.11.20261230

## 0.10.20261124

### Minor Changes

- f316dac: Migrate every MindGrab/MindMap/MindSnap app, package and Node driver from the preview `@brainchop/mindgrab` releases (`0.1.20260813`, `0.1.20260925`, `0.1.20261008`) to `@brainchop/core@1.0.0`.

  - Replaces `-gpu.wasm` binaries with `@brainchop/core`'s pure-JS WebGPU V4 runtime (`models/*.bin`, optional `shader-f16` with `f32` fallback, automatic `LowMem128` + paced Z-chunking), alongside updated WebGL2 (`glGetError` / `isContextLost()` checks) and threaded CPU WASM fallbacks.
  - Picks up explicit `inference-failed` errors on empty masks or degenerate segmentations, MindMap-18 v4.0 Gold, MindSnap-104 v4.0 Gold, MindMap-Fast v3.5 (`16chan18cls` alias), and coil-flare-safe conform (`f_high = 0.98`).
  - Unifies all shared MindGrab WASM binaries under `_runtime/mindgrab/1.0.0/` (`mindgrab-wasm-1-0-0`), strips duplicate bundled MindGrab weights/WASM from `ants`, `fireants`, `greedy`, `brain2print`, and `fastprep`, updates `brainchop-mindgrab` CLI options (`-v`/`--version`, `--no-turbo`), updates package/repository links to `neuroneural/brainchop-core`, and re-records all Chromium CPU validation baselines (MindGrab FreeSurfer SynthSeg Dice 0.9799).

### Patch Changes

- 59409cc: Affine + nonlinear NMI is now the default method, in the interface and the automation contract. On the T1-to-MNI example it raises the brain-mask Dice from 0.950 (affine) to 0.981, above ANTs SyN's 0.973.
- 01e85d7: SYNcro resamples sheared images such as gantry-tilted CT onto an orthogonal grid that covers the source voxels. Areas outside the scan take its darkest intensity. Lesion masks use nearest-neighbor sampling on the corresponding scan grid. Provenance records which inputs were resampled. Greedy now reports an error for a sheared sform without a qform, matching ITK.
- 94d6e09: In a browser that offers WebMCP, every app registers tools with the browser's built-in AI agent. The agent can read what the app does, load any of its examples, use the files you already opened or ask you to choose others, run any operation and wait for its report, run it again with other settings without asking for the files again, move and restyle the viewer, and save an output of the run it names. When it needs a decision, it asks you in a dialog that says an AI agent is asking, and closing the dialog declines. It uses files you opened in the app only after you confirm them in a dialog that lists them. It loads data from a web address only after you allow that address, the viewer gets that one file and not a redirect, and for a ZARRo store the dialog names the store's address, under which ZARRo then reads without following a redirect. It changes only how the viewer shows images, never their data or position, it never removes what the viewer shows unless the dialog says so, and it cannot capture the viewer or save images from it. When you use the page yourself, a request the agent already started does nothing more, and before it uses its files or the results of its latest run again it asks you in one dialog that names them and what that run was given, its files and the address it read; declining releases them. A dialog names what it asks about as it is when it opens, and if that changes before you allow it, it shows the change in place and asks again; loading the same example again is no change, and on the third change the dialog closes as declined. Escape, the close button and a click beside the dialog all decline, also after it showed a change. After you allow it, the agent gets that run's report and outputs exactly as the run ended, even if the page shows other results by then. Opening other files, picking an example or a handoff releases them at once, so it never runs on or reports an earlier examination by mistake. It can read what the viewer shows at any time, as you see it. Each app's Privacy dialog says what such an agent can read and do. Browsers without WebMCP load none of this. No browser enables WebMCP by default yet: Chrome offers it behind a testing flag, and each catalogue can hold an origin trial token for its host.

  Automation contracts can mark a parameter `required: true`. Easy MP2RAGE's acquisition values, QSMbly's echo times and field strength and micro-sam's prompts are now required, and the desktop contract schema and NeuroFlow tools accept and publish the mark.

- Updated dependencies [f316dac]
- Updated dependencies [dce0e7f]
- Updated dependencies [01e85d7]
- Updated dependencies [94d6e09]
  - @neurodesk/runtime-support@0.10.0
  - @neurodesk/webapp-components@0.29.0
  - @neurodesk/greedy@0.10.20261124

## 0.9.20261119

### Patch Changes

- Updated dependencies [3db69e4]
  - @neurodesk/webapp-components@0.28.1
  - @neurodesk/runtime-support@0.9.27
  - @neurodesk/greedy@0.9.20261119

## 0.9.20261113

### Patch Changes

- Updated dependencies [3ae3eb4]
- Updated dependencies [3f0eab6]
- Updated dependencies [9312d3a]
  - @neurodesk/webapp-components@0.28.0
  - @neurodesk/runtime-support@0.9.26
  - @neurodesk/greedy@0.9.20261113

## 0.9.20261111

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

## 0.8.20261109

### Patch Changes

- Updated dependencies [6ca6f49]
  - @neurodesk/webapp-components@0.26.0
  - @neurodesk/runtime-support@0.9.24
  - @neurodesk/greedy@0.8.20261109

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
  - @neurodesk/greedy@0.8.20261108

## 0.8.20261104

### Patch Changes

- Updated dependencies
  - @neurodesk/webapp-components@0.24.0
  - @neurodesk/runtime-support@0.9.22
  - @neurodesk/greedy@0.8.20261104

## 0.8.20261103

### Patch Changes

- Updated dependencies [491c3ce]
  - @neurodesk/webapp-components@0.23.0
  - @neurodesk/runtime-support@0.9.21
  - @neurodesk/greedy@0.8.20261103
- Updated dependencies [8e9346d]
- Updated dependencies [239dedd]
  - @neurodesk/webapp-components@0.22.4
  - @neurodesk/runtime-support@0.9.20
  - @neurodesk/greedy@0.8.20261103

## 0.8.20261031

### Minor Changes

- f860d91: BISON registers the T1 to the ICBM 2009c template (affine) and the FLAIR to the T1 (rigid) with Greedy instead of ANTs. On the five native validation subjects every label gate still holds and these two steps take about 30 s each instead of 94 and 130 s. The nonlinear registration stays on ANTs SyN. Greedy's WebAssembly gains a rigid (6 DOF) export and a browser worker for its single-threaded build, which BISON runs in the browser and in Node so that both give the same files. hmc-registration can write ITK `.mat` transforms (`writeMatTransform`).
- 1a4882c: greedy-rs registers with Greedy's neighbourhood cross-correlation for stationary-velocity warps: `-m NCC 2x2x2` (any radius) on the command line, `register_svf_masked_wasm` with metric `NCC 2x2x2` in WebAssembly and `registerSvfGreedy` in JavaScript. Its gradient is the exact one of Greedy's unweighted NCC. On five T1-to-ICBM 2009c registrations it matched Greedy 1.4's correlation to within 0.004. Unlike Greedy, it adds no random noise to the images, so its results stay deterministic.
- cc094b4: Add a committed single-threaded WebAssembly build for Node (`@neurodesk/greedy/single`), which gives the threaded browser build's results byte for byte.

### Patch Changes

- Updated dependencies [d8ac48c]
- Updated dependencies [1a4882c]
- Updated dependencies [b84a269]
  - @neurodesk/runtime-support@0.9.19
  - @neurodesk/webapp-components@0.22.3
  - @neurodesk/greedy@0.8.20261031

## 0.7.20261029

### Minor Changes

- 207df76: `greedy-rs -a` accepts Greedy's `-ia FILE` (start from an affine matrix) and `-ia-identity`; `register_affine_masked_wasm` takes the matrix text as an optional last argument. Starting a masked (`-gm`) NMI affine from the unmasked affine converges on BISON T1s where the identity start still collapses (#623).

### Patch Changes

- 4761b2c: Fix the masked (`-gm`) NMI affine diverging on a whole-head T1 to template pair (#623). The fixed pyramid now applies Greedy's masked downsampling, so the masked objective matches Greedy's, and the command line starts from the physical identity unless `-ia-image-centers` is given, as Greedy does; the WebAssembly affine functions take that choice as an argument and the app wrappers keep starting from image centres.
- Updated dependencies [4761b2c]
  - @neurodesk/greedy@0.7.20261029

## 0.6.20261027

### Patch Changes

- Updated dependencies
  - @neurodesk/webapp-components@0.22.2
  - @neurodesk/runtime-support@0.9.18
  - @neurodesk/greedy@0.6.20261027
- Updated dependencies
  - @neurodesk/webapp-components@0.22.1
  - @neurodesk/runtime-support@0.9.17
  - @neurodesk/greedy@0.6.20261027

## 0.6.20261025

### Patch Changes

- Updated dependencies [74b9c63]
  - @neurodesk/runtime-support@0.9.16
  - @neurodesk/greedy@0.6.20261025
- Updated dependencies [99037b6]
  - @neurodesk/runtime-support@0.9.15
  - @neurodesk/greedy@0.6.20261025

## 0.6.20261024

### Patch Changes

- Updated dependencies [bd5f3a8, 0066f60]
  - @neurodesk/webapp-components@0.22.0
  - @neurodesk/runtime-support@0.9.12
  - @neurodesk/greedy@0.6.20261024
- Updated dependencies [941884c]
- Updated dependencies [a028e96]
- Updated dependencies [650ce5f]
- Updated dependencies [343c256]
- Updated dependencies [941884c]
  - @neurodesk/webapp-components@0.21.0
  - @neurodesk/runtime-support@0.9.11
  - @neurodesk/greedy@0.6.20261024
- Updated dependencies [3a7e5bb]
- Updated dependencies [72cbb8d]
  - @neurodesk/webapp-components@0.20.0
  - @neurodesk/runtime-support@0.9.10
  - @neurodesk/greedy@0.6.20261024
- Updated dependencies [3fc9cf2]
  - @neurodesk/webapp-components@0.19.1
  - @neurodesk/runtime-support@0.9.9
  - @neurodesk/greedy@0.6.20261024
- Updated dependencies
  - @neurodesk/webapp-components@0.21.1
  - @neurodesk/runtime-support@0.9.14
  - @neurodesk/greedy@0.6.20261024
- Updated dependencies [328cb77]
  - @neurodesk/webapp-components@0.20.1
  - @neurodesk/runtime-support@0.9.13
  - @neurodesk/greedy@0.6.20261024
- Updated dependencies [14a8b29]
- Updated dependencies [941884c]
  - @neurodesk/webapp-components@0.20.0
  - @neurodesk/runtime-support@0.9.12
  - @neurodesk/greedy@0.6.20261024
- Updated dependencies
  - @neurodesk/webapp-components@0.19.3
  - @neurodesk/runtime-support@0.9.11
  - @neurodesk/greedy@0.6.20261024
- Updated dependencies
  - @neurodesk/webapp-components@0.19.2
  - @neurodesk/runtime-support@0.9.10
  - @neurodesk/greedy@0.6.20261024

## 0.6.20261022

### Patch Changes

- Updated dependencies [d32b485]
  - @neurodesk/webapp-components@0.19.0
  - @neurodesk/runtime-support@0.9.8
  - @neurodesk/greedy@0.6.20261022

## 0.6.20261020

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
  - @neurodesk/greedy@0.6.20261020
- Updated dependencies [c865c0c]
  - @neurodesk/webapp-components@0.17.1
  - @neurodesk/runtime-support@0.8.2
  - @neurodesk/greedy@0.6.20261020
- Updated dependencies [a36fde4]

  - @neurodesk/webapp-components@0.18.0
  - @neurodesk/runtime-support@0.9.5
  - @neurodesk/greedy@0.6.20261020

- Updated dependencies [14db080]

- Updated dependencies [03261d0]

- Updated dependencies [c865c0c]

  - @neurodesk/webapp-components@0.17.0
  - @neurodesk/runtime-support@0.9.4
  - @neurodesk/greedy@0.6.20261020

- ac01831: These apps no longer refuse to start in a browser without WebGPU. NiiVue falls back to WebGL2 when WebGPU is absent, and MindGrab falls back to WebGL2 or the threaded CPU, so the viewers, defacing, registration, brain extraction, quality control and meshing now run in browsers such as Firefox on Linux. When the browser offers neither WebGPU nor WebGL2, the app says that the image viewer cannot start.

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
  - @neurodesk/greedy@0.6.20261020

- Updated dependencies [d1fa022]

  - @neurodesk/webapp-components@0.16.3
  - @neurodesk/runtime-support@0.9.3
  - @neurodesk/greedy@0.6.20261020

- Updated dependencies [4b40da1]

  - @neurodesk/webapp-components@0.17.0
  - @neurodesk/runtime-support@0.9.4
  - @neurodesk/greedy@0.6.20261020

  - @neurodesk/webapp-components@0.16.3
  - @neurodesk/runtime-support@0.9.3
  - @neurodesk/greedy@0.6.20261020

- Updated dependencies [a36fde4]

- Updated dependencies

- Updated dependencies

  - @neurodesk/webapp-components@0.17.0
  - @neurodesk/runtime-support@0.8.1
  - @neurodesk/greedy@0.6.20261020

- Updated dependencies

  - @neurodesk/webapp-components@0.18.0
  - @neurodesk/runtime-support@0.8.2
  - @neurodesk/greedy@0.6.20261020

- Updated dependencies
  - @neurodesk/runtime-support@0.9.5
  - @neurodesk/webapp-components@0.17.1
  - @neurodesk/greedy@0.6.20261020
- Updated dependencies [4b40da1]

- Updated dependencies
  - @neurodesk/webapp-components@0.17.2
  - @neurodesk/runtime-support@0.9.6
  - @neurodesk/greedy@0.6.20261020
- Updated dependencies [14db080]

## 0.6.20261019

### Patch Changes

- Updated dependencies [af2e8db]

- Updated dependencies [b3404ec]

  - @neurodesk/webapp-components@0.16.3
  - @neurodesk/runtime-support@0.9.3
  - @neurodesk/greedy@0.6.20261019

- Updated dependencies [da2584b]
  - @neurodesk/runtime-support@0.9.2
  - @neurodesk/greedy@0.6.20261019

## 0.6.20261018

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
  - @neurodesk/greedy@0.6.20261018

- ac01831: These apps no longer refuse to start in a browser without WebGPU. NiiVue falls back to WebGL2 when WebGPU is absent, and MindGrab falls back to WebGL2 or the threaded CPU, so the viewers, defacing, registration, brain extraction, quality control and meshing now run in browsers such as Firefox on Linux. When the browser offers neither WebGPU nor WebGL2, the app says that the image viewer cannot start.

  - @neurodesk/greedy@0.6.20261018

- Updated dependencies

- Updated dependencies [46935f7]

  - @neurodesk/runtime-support@0.9.0
  - @neurodesk/webapp-components@0.16.1
  - @neurodesk/greedy@0.6.20261018

- Updated dependencies [ea2a6d2]

- Updated dependencies [0511cd7]

- Updated dependencies [a07f659]

- Updated dependencies [3329c39]

  - @neurodesk/webapp-components@0.16.0
  - @neurodesk/runtime-support@0.8.0
  - @neurodesk/greedy@0.6.20261018

- Updated dependencies [3329c39]

  - @neurodesk/webapp-components@0.16.0
  - @neurodesk/runtime-support@0.8.0
  - @neurodesk/greedy@0.6.20261018

## 0.5.20261018

### Patch Changes

- Updated dependencies [b67e4e9]

  - @neurodesk/runtime-support@0.7.2
  - @neurodesk/webapp-components@0.15.1
  - @neurodesk/greedy@0.5.20261018

- Updated dependencies [b68209b]

  - @neurodesk/webapp-components@0.15.0
  - @neurodesk/runtime-support@0.7.1
  - @neurodesk/greedy@0.5.20261018

- Updated dependencies [67a5a8f]

- Updated dependencies [b8b37d6]

- Updated dependencies [2ae93ae]

- Updated dependencies [ccb2970]

  - @neurodesk/runtime-support@0.7.0
  - @neurodesk/webapp-components@0.14.4
  - @neurodesk/greedy@0.5.20261018

- Updated dependencies [67a5a8f]

  - @neurodesk/runtime-support@0.7.0
  - @neurodesk/webapp-components@0.14.4
  - @neurodesk/greedy@0.5.20261018

- Updated dependencies [b67e4e9]
  - @neurodesk/runtime-support@0.7.2
  - @neurodesk/webapp-components@0.15.1
  - @neurodesk/greedy@0.5.20261018

## 0.5.20261017

### Patch Changes

- Updated dependencies [b547d52]
  - @neurodesk/webapp-components@0.14.3
  - @neurodesk/runtime-support@0.6.4
  - @neurodesk/greedy@0.5.20261017

## 0.5.20261016

### Patch Changes

- Updated dependencies

  - @neurodesk/webapp-components@0.14.2
  - @neurodesk/runtime-support@0.6.3
  - @neurodesk/greedy@0.5.20261016

- Updated dependencies [7443048]

  - @neurodesk/webapp-components@0.14.1
  - @neurodesk/runtime-support@0.6.2
  - @neurodesk/greedy@0.5.20261016

- Updated dependencies [7443048]
  - @neurodesk/webapp-components@0.14.1
  - @neurodesk/runtime-support@0.6.2
  - @neurodesk/greedy@0.5.20261016

## 0.5.20261015

### Patch Changes

- Updated dependencies [c74b26f]

  - @neurodesk/runtime-support@0.6.1
  - @neurodesk/greedy@0.5.20261015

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
  - @neurodesk/greedy@0.5.20261015

- Updated dependencies [dcc74e7]
  - @neurodesk/runtime-support@0.6.0
  - @neurodesk/webapp-components@0.14.0
  - @neurodesk/greedy@0.5.20261015

## 0.5.20261014

### Patch Changes

- 850e642: Remove code that nothing calls, found by the unused-code report and checked by
  repository-wide reference searches. The shared preview module no longer carries
  a second NIfTI parser and writer; NiftiUtils remains the only one. Outputs and
  behaviour are unchanged.

- Updated dependencies [27c9549]

- Updated dependencies [850e642]

- Updated dependencies [ad92e2f]
  - @neurodesk/runtime-support@0.5.0
  - @neurodesk/webapp-components@0.13.0
  - @neurodesk/greedy@0.5.20261014

## 0.5.20261012

### Minor Changes

- 8aa9f2f: `greedy-rs` accepts Greedy's `-gm` fixed-image mask for NMI affine, rigid and `-sv` registration.

  Reject unsupported metrics and masks on a different fixed grid even when registration requests zero iterations.

### Patch Changes

- Updated dependencies

  - @neurodesk/webapp-components@0.12.3
  - @neurodesk/runtime-support@0.4.3
  - @neurodesk/greedy@0.5.20261012

- @neurodesk/greedy@0.5.20261012

- Updated dependencies
  - @neurodesk/webapp-components@0.12.3
  - @neurodesk/runtime-support@0.4.3
  - @neurodesk/greedy@0.5.20261012

## 0.4.20261010

### Patch Changes

- Updated dependencies

  - @neurodesk/webapp-components@0.12.2
  - @neurodesk/runtime-support@0.4.2
  - @neurodesk/greedy@0.4.20261010

  - @neurodesk/runtime-support@0.4.1
  - @neurodesk/webapp-components@0.12.1
  - @neurodesk/greedy@0.4.20261010

- Updated dependencies

  - @neurodesk/webapp-components@0.12.2
  - @neurodesk/runtime-support@0.4.2
  - @neurodesk/greedy@0.4.20261010

- Updated dependencies
  - @neurodesk/runtime-support@0.4.1
  - @neurodesk/webapp-components@0.12.1
  - @neurodesk/greedy@0.4.20261010

## 0.4.20261009

### Patch Changes

- 4c12e24: Recover affine registrations that start on a shared grid. Greedy's default sample jitter (`-jitter 0.5`) was missing, so when the fixed and moving images shared a voxel grid the affine stayed at the identity while reporting success: a copy of the template turned 8° and shifted 9 mm came back 21 mm from the truth, and is now recovered to 0.4 mm. `greedy-rs -jitter SIGMA` sets the jitter; `-jitter 0` keeps the previous exact sampling.

- Updated dependencies [66bf9e9]

- Updated dependencies [501ea0c]

- Updated dependencies [64ffefa]
  - @neurodesk/webapp-components@0.12.0
  - @neurodesk/runtime-support@0.3.0
  - @neurodesk/greedy@0.4.20261009

## 0.4.20261007

### Patch Changes

- Updated dependencies [22aa4bf]

  - @neurodesk/webapp-components@0.11.1
  - @neurodesk/runtime-support@0.2.1
  - @neurodesk/greedy@0.4.20261007

- Updated dependencies

  - @neurodesk/webapp-components@0.11.0
  - @neurodesk/runtime-support@0.2.0
  - @neurodesk/greedy@0.4.20261007

- Updated dependencies [70f2770]

  - @neurodesk/webapp-components@0.10.2
  - @neurodesk/greedy@0.4.20261007

- Updated dependencies [70f2770]
  - @neurodesk/webapp-components@0.10.2
  - @neurodesk/greedy@0.4.20261007

## 0.4.20261004

### Patch Changes

- Updated dependencies

  - @neurodesk/webapp-components@0.10.1
  - @neurodesk/greedy@0.4.20261004

- Updated dependencies [0204fe1]

- Updated dependencies [ec85a09]

  - @neurodesk/webapp-components@0.10.0
  - @neurodesk/greedy@0.4.20261004

- Updated dependencies [257192b]

  - @neurodesk/runtime-support@0.1.3
  - @neurodesk/greedy@0.4.20261004

  - @neurodesk/webapp-components@0.9.0
  - @neurodesk/greedy@0.4.20261004

- Updated dependencies [257192b]

  - @neurodesk/runtime-support@0.1.3
  - @neurodesk/greedy@0.4.20261004

- Updated dependencies
  - @neurodesk/webapp-components@0.9.0
  - @neurodesk/greedy@0.4.20261004

## 0.4.20261003

### Patch Changes

- Updated dependencies
  - @neurodesk/webapp-components@0.8.0
  - @neurodesk/greedy@0.4.20261003

## 0.4.20260930

### Patch Changes

- Updated dependencies

  - @neurodesk/webapp-components@0.6.2
  - @neurodesk/greedy@0.4.20260930

- Updated dependencies

  - @neurodesk/webapp-components@0.7.0
  - @neurodesk/greedy@0.4.20260930

- Updated dependencies

  - @neurodesk/webapp-components@0.6.2
  - @neurodesk/greedy@0.4.20260930

  - @neurodesk/webapp-components@0.7.0
  - @neurodesk/greedy@0.4.20260930

## 0.4.20260928

### Patch Changes

- 93381e8: Every app now opens on its workspace and shows live status only in the bottom bar: a short message, a progress bar, elapsed time and a cancel × that appears while a run can be cancelled. Start pages, landing overlays and welcome modals are gone, and their copy moved to About. Every app has a technical log below the viewer that starts collapsed. Sidebar help longer than 90 characters moved into info tooltips or About, and each sidebar has one primary action. `ProgressManager` now drives the design-system footer, including the elapsed counter and the cancel button.

  The shared example selector shows one short line once an example loads; the description and expected result moved to a tooltip beside the Example label. NiiMath gained the shared layout tabs and About dialog and no longer ships app CSS.

- Updated dependencies

- Updated dependencies [93381e8]

  - @neurodesk/webapp-components@0.6.0
  - @neurodesk/greedy@0.4.20260928

- Updated dependencies

  - @neurodesk/webapp-components@0.6.1
  - @neurodesk/greedy@0.4.20260928

- Updated dependencies [93381e8]

  - @neurodesk/webapp-components@0.6.0
  - @neurodesk/greedy@0.4.20260928

  - @neurodesk/webapp-components@0.6.1
  - @neurodesk/greedy@0.4.20260928

### Minor Changes

- Expose typed operations across the application catalog, including multiple inputs, DICOM series selection, variable artifacts and viewer workflows. Share awaited processing and cancellation between each app and its agent adapter. Publish verified result reports and scientific provenance.

  Add bounded desktop viewer sessions and MCP controls using public viewer APIs. Native SynthSeg now reports per-label counts and physical volumes. Include real-model CPU checks and a Mac runner for Metal, WebGPU and buffer-planning evidence without raising the validated SynthSeg limit.

## 0.3.20260928

### Patch Changes

- Updated dependencies
  - @neurodesk/webapp-components@0.5.0
  - @neurodesk/greedy@0.3.20260928

## 0.3.20260924

### Patch Changes

- Updated dependencies [39a9ea5]
  - @neurodesk/webapp-components@0.4.5
  - @neurodesk/greedy@0.3.20260924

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

## 0.3.20260920

### Patch Changes

- e1adeb4: Add rigid-body affine registration with `-dof 6` and stream scalar 4-D series when reslicing, preserving temporal metadata.

  - @neurodesk/greedy@0.3.20260920

- Updated dependencies [4959500]

  - @neurodesk/webapp-components@0.4.4
  - @neurodesk/greedy@0.3.20260920

- Updated dependencies

  - @neurodesk/webapp-components@0.4.3
  - @neurodesk/greedy@0.3.20260920

- efd8af3: Show the Example control before the file picker in every app, replace the registration apps' stale "Loading the default images" empty state, give FireANTs a CPU time budget and progress messages, ship BrowserQC's CPU MindGrab bundle with a longer segmentation budget, select CPU processing in SynthSR and brain extraction when no WebGPU adapter exists, start MuscleMap at 50 % overlap without WebGPU, and run VesselBoost's hosted example workflow in its browser tests.

- Updated dependencies

  - @neurodesk/webapp-components@0.4.2
  - @neurodesk/greedy@0.3.20260920

- e1adeb4: Add rigid-body affine registration with `-dof 6` and stream scalar 4-D series when reslicing, preserving temporal metadata.

  - @neurodesk/greedy@0.3.20260920

  - @neurodesk/webapp-components@0.4.2
  - @neurodesk/greedy@0.3.20260920

## 0.3.20260918

### Patch Changes

- Updated dependencies

  - @neurodesk/webapp-components@0.3.1
  - @neurodesk/webapp-components@0.4.1
  - @neurodesk/greedy@0.3.20260918

- Replace shared UI builders with light-DOM custom elements for consoles, file fields, result lists, viewer toolbars and example selectors. Migrate app callers, isolate control IDs and upload scopes, and preserve state while cleaning up listeners and cancelled downloads across component removal.

- Updated dependencies
  - @neurodesk/webapp-components@0.4.0
  - @neurodesk/greedy@0.3.20260918

## 0.3.20260916

### Patch Changes

- Standardize example selection across the app catalog with complete scientific input bundles, shared cancellation and retry, and explicit processing. Add missing examples, curate existing datasets, fix QSMbly retry and TopoFit cancellation, and require example manifests and browser coverage for every app and the generator.

- Updated dependencies
  - @neurodesk/webapp-components@0.3.0
  - @neurodesk/greedy@0.3.20260916

## 0.3.20260915

### Patch Changes

- Updated dependencies

  - @neurodesk/webapp-components@0.2.0
  - @neurodesk/greedy@0.3.20260915

  - @neurodesk/webapp-components@0.2.2
  - @neurodesk/greedy@0.3.20260915

  - @neurodesk/webapp-components@0.2.1
  - @neurodesk/greedy@0.3.20260915

- Reject out-of-field registration trial coordinates before integer conversion, preventing a threaded WebAssembly crash during SYNcro normalization. Include complete desktop and HPC release packaging with offline workflow gates.

  - @neurodesk/greedy@0.3.20260915

- Updated dependencies

  - @neurodesk/webapp-components@0.2.2
  - @neurodesk/greedy@0.3.20260915

- Updated dependencies

  - @neurodesk/webapp-components@0.2.1
  - @neurodesk/greedy@0.3.20260915

- Updated dependencies

  - @neurodesk/webapp-components@0.2.0
  - @neurodesk/greedy@0.3.20260915

- Reject out-of-field registration trial coordinates before integer conversion, preventing a threaded WebAssembly crash during SYNcro normalization. Include complete desktop and HPC release packaging with offline workflow gates.

  - @neurodesk/greedy@0.3.20260915

### Minor Changes

- Add a shared Standalone action and offline desktop packaging with included, checksum-verified models and runtime dependencies. Remove the lightNIIng topbar link while retaining its About statement.

## 0.2.20260914

### Patch Changes

- Updated dependencies

  - @neurodesk/greedy@0.2.20260914

- Write native release checksums with LF line endings on every platform so Linux and macOS uploaders can verify Windows archives.

- Allow the isolated Apple signing job to look up draft releases before notarization.

  - @neurodesk/greedy@0.2.20260914

- Write native release checksums with LF line endings on every platform so Linux and macOS uploaders can verify Windows archives.

  - @neurodesk/greedy@0.2.20260914

- Allow the isolated Apple signing job to look up draft releases before notarization.

### Minor Changes

- Add offline Greedy native packaging for Linux x64, Windows x64 and Apple ARM, with an isolated signed and notarized macOS installer release. Add an npm-installable CLI that bundles native binaries and validates installed packages on each target. Document the catalog-wide CLI rollout and remaining pipeline ports.

## 0.1.20260914

### Patch Changes

- Updated dependencies

  - @neurodesk/webapp-components@0.1.4
  - @neurodesk/greedy@0.1.20260914

- 7bda502: Restore cross-origin isolation for Greedy on GitHub Pages with the scoped COI service-worker fallback. Build the browser runtime from source and ship it only in the versioned standalone web release. Add `-rb VALUE|AUTO` to set the reslice background, including CT air-background detection.

- 3cd773f: Greedy and EdgeReg show all three viewer panels on phones. TopoFit conforms axis-aligned and oblique scans through the pinned npm niimath WebAssembly worker. SYNcro now matches the native three-input workflow, offers four checksum-pinned tutorials, defaults to MindGrab and Greedy with SynthStrip and ANTs alternatives, uses niimath for lesion and masking operations, and switches one NiiVue viewer between images with automatic lesion overlays. SynthSR lets adapter limits govern its largest activation buffer, so validated 256×256×192 scans and larger volumes on capable GPUs are attempted while other shared U-Net callers retain their existing limit. Add the standalone ANTS registration demo.

- Updated dependencies [3cd773f]

- Updated dependencies [4add8da]

  - @neurodesk/greedy@0.1.20260914
  - @neurodesk/webapp-components@0.1.5
  - @neurodesk/runtime-support@0.1.2

- Updated dependencies [4add8da]

  - @neurodesk/greedy@0.1.20260914
  - @neurodesk/webapp-components@0.1.5
  - @neurodesk/runtime-support@0.1.2

## 0.1.20260911

### Patch Changes

- Updated dependencies

  - @neurodesk/greedy@0.1.20260911

- dc50e56: Normalize NIfTI spatial units to millimetres and preserve scaled integer intensities when writing registered images. Isolate registration workers so cancelled input reads cannot affect a subsequent run.

  Use the shared download helper in both registration apps and expose Greedy command-line instructions through the application bar.

- Updated dependencies [dc50e56]

  - @neurodesk/greedy@0.1.20260911

- Updated dependencies [dc50e56]

### Minor Changes

- Add the reusable Greedy Rust/WebAssembly registration package and the Greedy browser app with affine and deformable modes, brain-only defaults, and MindGrab extraction for custom images.

- Validate NIfTI spatial geometry, exercise both registration modes in the routine browser suite, and document the pinned MindGrab retry limitation.
