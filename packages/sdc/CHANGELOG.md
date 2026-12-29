# @neurodesk/sdc

## 0.9.20261230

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
- c35b57d: Explain damaged or oversized gzip inputs and handle rotated PNG images. BISON and CALMaR load the shared reader in their denoising and report workers. Page drops in registration workflows now replace scans without filling optional fields. Region statistics skip missing intensities, and saved warnings omit filenames even when the message was cut short.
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
- Updated dependencies [f228c74]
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
- Updated dependencies [11013bd]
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
- Updated dependencies [ff34997]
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
  - @neurodesk/hmc@0.7.20261230
  - @neurodesk/ants-denoise@0.5.20261230
  - @neurodesk/greedy@0.11.20261230
  - @neurodesk/hmc-registration@0.6.0
  - @neurodesk/n4@0.8.20261230
  - @neurodesk/pepolar@0.2.0

## 0.9.20261225

### Minor Changes

- 4b9b3de: Add Synb0-DisCo: from one DWI series and a T1w, a synthetic undistorted b0 (the Synb0-DisCo v3.1 network's five folds in ONNX Runtime Web, with N4, MindGrab and greedy-rs in place of FreeSurfer, FSL and ANTs), then the field against it with B-spline PE-polar and the corrected DWI series. It warns when the T1w-to-MNI registration looks wrong.

### Patch Changes

- The `--report` file of `sdc pyhysco` names its schema version, app and operation, as the other scanner-ready command lines do.
- eddfa77: Two `sdc` runs started together on an empty cache no longer fail with `ENOENT` while downloading the prior. The Node API's Synb0-DisCo files are cached the same way.
- Updated dependencies
  - @neurodesk/ants-denoise@0.5.20261225

## 0.8.20261220

### Patch Changes

- Updated dependencies [31cb98c]
  - @neurodesk/ants-denoise@0.3.20261220
  - @neurodesk/hmc@0.7.20261220

## 0.7.20261219

### Minor Changes

- Add a greedy registration option to SyN-SDC: `registration: 'greedy'` in `correctSusceptibility`, `--registration greedy` on the command line and a Registration selector in the web app. greedy-rs runs the affines, the SyN step (deformation restricted to the phase-encoding axis as in ANTs) and the resampling, and a JavaScript Laplacian replaces ImageMath. It is roughly 10-15 times faster than ANTs; its metrics differ and it does not use the prior. ANTs stays the default and unchanged. `@neurodesk/hmc-registration` exports its `.mat` reader as `./mat`, and `@neurodesk/greedy` its module worker as `./worker`.

### Patch Changes

- Updated dependencies
  - @neurodesk/hmc@0.7.20261219
- Updated dependencies [5f9182d]
  - @neurodesk/hmc@0.6.20261219
- Updated dependencies
- Updated dependencies
  - @neurodesk/n4@0.8.20261219

## 0.6.20261212

### Patch Changes

- @neurodesk/hmc@0.5.20261212
- @neurodesk/n4@0.7.20261124

## 0.6.20261124

### Minor Changes

- f316dac: Migrate every MindGrab/MindMap/MindSnap app, package and Node driver from the preview `@brainchop/mindgrab` releases (`0.1.20260813`, `0.1.20260925`, `0.1.20261008`) to `@brainchop/core@1.0.0`.

  - Replaces `-gpu.wasm` binaries with `@brainchop/core`'s pure-JS WebGPU V4 runtime (`models/*.bin`, optional `shader-f16` with `f32` fallback, automatic `LowMem128` + paced Z-chunking), alongside updated WebGL2 (`glGetError` / `isContextLost()` checks) and threaded CPU WASM fallbacks.
  - Picks up explicit `inference-failed` errors on empty masks or degenerate segmentations, MindMap-18 v4.0 Gold, MindSnap-104 v4.0 Gold, MindMap-Fast v3.5 (`16chan18cls` alias), and coil-flare-safe conform (`f_high = 0.98`).
  - Unifies all shared MindGrab WASM binaries under `_runtime/mindgrab/1.0.0/` (`mindgrab-wasm-1-0-0`), strips duplicate bundled MindGrab weights/WASM from `ants`, `fireants`, `greedy`, `brain2print`, and `fastprep`, updates `brainchop-mindgrab` CLI options (`-v`/`--version`, `--no-turbo`), updates package/repository links to `neuroneural/brainchop-core`, and re-records all Chromium CPU validation baselines (MindGrab FreeSurfer SynthSeg Dice 0.9799).

### Patch Changes

- Updated dependencies [f316dac]
- Updated dependencies [01e85d7]
- Updated dependencies [dce0e7f]
- Updated dependencies [94d6e09]
  - @neurodesk/runtime-support@0.10.0
  - @neurodesk/node-drivers@0.4.0
  - @neurodesk/hmc@0.5.20261124
  - @neurodesk/n4@0.7.20261124
  - @neurodesk/webapp-components@0.29.0

## 0.5.20261119

### Patch Changes

- Updated dependencies [3db69e4]
  - @neurodesk/webapp-components@0.28.1
  - @neurodesk/hmc@0.4.20261119
  - @neurodesk/n4@0.6.20261119
  - @neurodesk/runtime-support@0.9.27

## 0.5.20261113

### Patch Changes

- Updated dependencies [3ae3eb4]
- Updated dependencies [3f0eab6]
- Updated dependencies [9312d3a]
  - @neurodesk/webapp-components@0.28.0
  - @neurodesk/runtime-support@0.9.26
  - @neurodesk/hmc@0.4.20261113
  - @neurodesk/n4@0.6.20261113
- @neurodesk/hmc@0.4.20261113
- @neurodesk/n4@0.6.20261111

## 0.5.20261112

### Patch Changes

- @neurodesk/hmc@0.4.20261112
- @neurodesk/n4@0.6.20261111

## 0.5.20261111

### Patch Changes

- Updated dependencies [d643e8d]
- Updated dependencies [3beb743]
- Updated dependencies [a2675b9]
- Updated dependencies [8fca61b]
- Updated dependencies [83f5bb1]
- Updated dependencies [65a2e2b]
  - @neurodesk/webapp-components@0.27.0
  - @neurodesk/hmc@0.4.20261111
  - @neurodesk/n4@0.6.20261111
  - @neurodesk/runtime-support@0.9.25

## 0.5.20261109

### Patch Changes

- Updated dependencies [6ca6f49]
  - @neurodesk/webapp-components@0.26.0
  - @neurodesk/hmc@0.4.20261109
  - @neurodesk/n4@0.6.20261109
  - @neurodesk/runtime-support@0.9.24

## 0.5.20261108

### Patch Changes

- Updated dependencies [fbe693d]
- Updated dependencies [af1bc1e]
- Updated dependencies [7539ad5]
- Updated dependencies [aa722fe]
- Updated dependencies [8327887]
- Updated dependencies [6102c59]
  - @neurodesk/webapp-components@0.25.0
  - @neurodesk/hmc@0.4.20261108
  - @neurodesk/n4@0.6.20261108
  - @neurodesk/runtime-support@0.9.23

## 0.5.20261104

### Patch Changes

- Updated dependencies
  - @neurodesk/webapp-components@0.24.0
  - @neurodesk/hmc@0.4.20261104
  - @neurodesk/n4@0.6.20261104
  - @neurodesk/runtime-support@0.9.22

## 0.5.20261103

### Patch Changes

- 491c3ce: SDC adds SyN-SDC to its method selector: sdcflows 2.17.1's fieldmap-less correction from one DWI series and a T1w (`@neurodesk/sdc/syn`), run in a worker in the browser. MindGrab masks the mean b0 and the T1w on its CPU modules unless masks are uploaded. The sidebar asks for the phase-encoding direction and the total readout time only when no sidecar has them, and a run without them is refused. The app writes the corrected DWI series with its bval, bvec and sidecar, the field map in Hz, its B-spline coefficients, the displacement field and the brain mask, shows the field over the corrected mean b0, and logs per-stage times and field QC in the console. The new example is the ds005134 slab with the full T1w; its outputs equal the Node pipeline's byte for byte. `createNiivueVolumePreview` draws an optional signed overlay on its image and clears the viewer when given `null`. The SyN-SDC N4 worker (`@neurodesk/sdc/syn/n4-worker`) takes the kernel's `wasm` URL as optional: without it the module loads the `n4-bias.wasm` beside it, so the composite site serves one N4 binary to N4 and SDC (runtime family `n4-wasm`). SDC stages only MindGrab's CPU modules, the only ones it runs. A new file-input kind, `mask`, marks an optional mask beside a scan input: the shell's page drop never fills it and never makes it the primary input. SDC's two mask fields use it, carry visible labels and are disabled while PyHySCO is selected, so a dropped DWI series stays with its T1w and a dropped AP/PA pair stays together. A flat BIDS-named DWI with a T1w that has no BIDS name (or a DICOM T1w) is read as loose files.
- Updated dependencies [491c3ce]
  - @neurodesk/webapp-components@0.23.0
  - @neurodesk/hmc@0.4.20261103
  - @neurodesk/n4@0.6.20261103
  - @neurodesk/runtime-support@0.9.21

## 0.4.20261103

### Minor Changes

- 9868d87: Add a portable `sdc` command line for Linux, Windows and macOS. It runs the SyN-SDC pipeline of `@neurodesk/sdc/syn` (the sdcflows 2.17.1 fieldmap-less port) on one DWI series with a T1w of the same session: MindGrab brain masks through `@neurodesk/node-drivers/mindgrab` (or `--epi-mask` and `--t1w-mask`), the registration, DenoiseImage and N4 WebAssembly kernels in worker threads, the field fit and the unwarp, and writes the BIDS derivatives. The gradients and sidecar beside the series are found by name; `--pe-dir` and `--readout` override the sidecar. `download-models` fetches the pinned distortion prior and its notices, which the archives bundle; `--no-prior` uses the T1w mask in its place. Its release check runs the pipeline's synthetic subject with both MindGrab masks and holds every output to the files the same pipeline wrote in Chromium on the web app's browser runtimes (`validation/browser-reference.json`): each image by its decompressed bytes, the other files byte for byte. The sdc app is now released, so its archives have a release to attach to.
- 71881c8: Add the SyN-SDC pipeline (`@neurodesk/sdc/syn`, `/syn/node`, `/syn/browser`): sdcflows 2.17.1's fieldmap-less susceptibility distortion correction for one DWI series and a T1w, in the browser and in Node. The EPI reference is the mean b0 (clipped, N4, clipped), the masks are MindGrab's or uploaded, the T1w is clipped and denoised with `@neurodesk/ants-denoise`, the epi2anat and T1w-to-MNI affines and the restricted SyN on the 1.2 mm grid run `--float 1` in the hmc-registration kernel with a fixed seed, the prior (`models/sdc.manifest.json`) is warped through the MNI affine or left out, and the field-fit module turns the warp into a field in Hz. The whole series is unwarped once with the Jacobian factor, keeping the b0 volumes. The phase-encoding direction and readout time come from options or the sidecar (or EffectiveEchoSpacing); without them the run is refused. Outputs are BIDS derivatives: `desc-sdc_dwi` with its bval, bvec and sidecar, `desc-preproc_fieldmap` (Hz), `desc-coeff_fieldmap`, the `from-orig_to-sdc` displacement field and the brain mask. An `AbortSignal` terminates every worker. MindGrab's Node driver now takes a `signal` too.

### Patch Changes

- Updated dependencies [8e9346d]
- Updated dependencies [1def103]
- Updated dependencies [239dedd]
- Updated dependencies [71881c8]
  - @neurodesk/webapp-components@0.22.4
  - @neurodesk/hmc-registration@0.5.0
  - @neurodesk/node-drivers@0.3.2
  - @neurodesk/hmc@0.4.20261103
  - @neurodesk/n4@0.6.20261103
  - @neurodesk/runtime-support@0.9.20

## 0.3.20261031

### Patch Changes

- Updated dependencies [d8ac48c]
  - @neurodesk/runtime-support@0.9.19

## 0.3.20261029

## 0.3.20261027

### Patch Changes

- @neurodesk/runtime-support@0.9.18
- @neurodesk/runtime-support@0.9.17

## 0.3.20261025

### Minor Changes

- 4bc35f7: Run the PyHySCO Gauss-Newton evaluations and the preconditioned CG solves on WebGPU when the browser has a hardware adapter and JSPI. The CPU path stays the fallback. On ds005134 sub-01 the WebGPU field agrees with the native PyHySCO field to a median of 1.9e-5 Hz in the brain (#506).

  Keep the hardware-adapter fallback check consistent with the WebGPU API, record the actual backend and any GPU failure in saved provenance, and run the native-field browser gate on hardware CI.

### Patch Changes

- Updated dependencies [74b9c63]
  - @neurodesk/runtime-support@0.9.16

## 0.2.20261025

## 0.2.20261024

### Patch Changes

- Add a separately licensed SyN-SDC field-fitting entry point shared by native Rust and WebAssembly. Convert PE displacements to Hz and fit the sdcflows cubic B-spline grid with deterministic reference arithmetic. Require full-brain native coefficient and field parity in CI and verify committed WASM rebuilds byte for byte.

## 0.2.20261022

## 0.2.20261020

### Minor Changes

- b7612b4: SDC is a new app that estimates the susceptibility field of an EPI acquisition from two b = 0 images with opposite phase-encoding directions, such as AP and PA, in the browser. Drop the pair with its JSON sidecars (and a DWI series' bval), as NIfTI or DICOM; the app pairs them by `PhaseEncodingDirection`, averages each input's volumes with b ≤ 50 and runs PyHySCO with its command-line defaults in a Web Worker with a cancel. It writes the field in Hz with FSL topup's sign as `<stem>_fieldmap.nii.gz` with a sidecar (`Units: Hz`), and the two corrected b = 0 means for quality control. The method was chosen in the reverse-PE options document: it was the closest fast method to topup on six subjects.

  `@neurodesk/sdc` holds the WebAssembly build of `exes/sdc`, a GPL-3.0-or-later Rust port of PyHySCO 0.0.4 that also builds the `sdc` command line. On ds005134 sub-01 the port equals a float64 PyHySCO run to 1e-14 from the same start, and the browser's field equals the command line's.

### Patch Changes

- 311cd3f: Reject nonfinite and constant-range images before field estimation. Restore the last committed image when a preview is cancelled, keep inactive output controls inert during work, and pin the published, checksummed example and native reference data.
- 8681691: SDC validates phase encoding and a finite positive TotalReadoutTime for both images, refusing unequal readouts because the current PyHySCO model assumes equal and opposite displacements. The command line keeps its explicit phase-direction flags and common --trt override. BIDS input uses the shared reader's IntendedFor associations to select one AP/PA fieldmap pair or a DWI with its reverse fieldmap, and refuses ambiguous pairs and unrelated subjects. Remove the unused app-config version placeholder so release metadata has one source. Keep the app and pipeline package on the same UTC release version.
