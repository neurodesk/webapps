# @neurodesk/noddi

## 0.10.20261230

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
- 149b107: NODDI and tensor fitting now keep small variations in a diffusion shell together. Head motion correction rotates FSL directions independently of voxel size and keeps them at unit length.

  Easy MP2RAGE now recognizes floating-point UNI scans in the native tool and rejects unclear intensity ranges or invalid acquisition times before writing T1 maps.

  Greedy warns when it uses the qform instead of a conflicting sform. The native Disconnectome mask reader accepts more NIfTI types and both byte orders, ignores non-finite background and thresholds probability maps above 0.5.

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
  - @neurodesk/dwi2trx@0.11.20261230

## 0.10.20261220

### Patch Changes

- @neurodesk/dwi2trx@0.11.20261220

## 0.10.20261219

### Minor Changes

- Add Wave-4 MRI scanner console bindings (`scanner.json` + CLI `--report`) for `calmar`, `niimath`, `topofit`, and `vesselcharter`, and fix single-series `input.4d-dwi` scanner descriptors for `dwi2trx`, `hmc`, and `noddi` so all 32 scanner apps install cleanly in Philips PRIDE v0.3.1 and GE SIGNAWorks v0.2.1.

### Patch Changes

- Updated dependencies
  - @neurodesk/dwi2trx@0.11.20261219

## 0.9.20261219

### Minor Changes

- Add a BSD-3-Clause dipy OLS fibre-direction option (`directionFit: "ols"`) to `@neurodesk/noddi` (matching dipy `TensorModel(fit_method="OLS")`, while keeping `"wls"` as the default for AMICO 1.5.4 compatibility).

  Fix `dwi-shoreline` post-estimation shell alignment (PEAS) to evaluate mutual information on the interior brain mask (`domain.mask`) instead of the 3-voxel dilated domain (eliminating a boundary `NaN → 0` cliff), and add an opt-in `--peas_pe` flag (`Options::peas_pe_only`) that restricts PEAS to PE-axis translation when interspersed `b0` volumes already anchor 6-DOF head motion across a uniform-polarity shell.

- 5f9182d: Add `scanner.json` bindings and `--report <file>` support to six more MRI portable CLIs (Wave 3: `brain2print`, `browserqc`, `dwi2trx`, `easy-mp2rage`, `hmc`, `noddi`) for zero-rebuild deployment on Philips PRIDE and GE SIGNAWorks scanner consoles.

### Patch Changes

- Updated dependencies [5f9182d]
  - @neurodesk/dwi2trx@0.10.20261219

## 0.8.20261212

### Patch Changes

- @neurodesk/dwi2trx@0.9.20261212

## 0.8.20261124

### Minor Changes

- f316dac: Migrate every MindGrab/MindMap/MindSnap app, package and Node driver from the preview `@brainchop/mindgrab` releases (`0.1.20260813`, `0.1.20260925`, `0.1.20261008`) to `@brainchop/core@1.0.0`.

  - Replaces `-gpu.wasm` binaries with `@brainchop/core`'s pure-JS WebGPU V4 runtime (`models/*.bin`, optional `shader-f16` with `f32` fallback, automatic `LowMem128` + paced Z-chunking), alongside updated WebGL2 (`glGetError` / `isContextLost()` checks) and threaded CPU WASM fallbacks.
  - Picks up explicit `inference-failed` errors on empty masks or degenerate segmentations, MindMap-18 v4.0 Gold, MindSnap-104 v4.0 Gold, MindMap-Fast v3.5 (`16chan18cls` alias), and coil-flare-safe conform (`f_high = 0.98`).
  - Unifies all shared MindGrab WASM binaries under `_runtime/mindgrab/1.0.0/` (`mindgrab-wasm-1-0-0`), strips duplicate bundled MindGrab weights/WASM from `ants`, `fireants`, `greedy`, `brain2print`, and `fastprep`, updates `brainchop-mindgrab` CLI options (`-v`/`--version`, `--no-turbo`), updates package/repository links to `neuroneural/brainchop-core`, and re-records all Chromium CPU validation baselines (MindGrab FreeSurfer SynthSeg Dice 0.9799).

### Patch Changes

- 3364bea: Replace the vendored `@niivue/niimath` (`1.2.0-dtifit.1`) build with the published `@niivue/niimath@1.4.20261114` release across DWI2TRX and NODDI. Upstream `1.4.20261114` includes the repeated-eigenvalue eigenvector fix (`rordenlab/niimath#83`), preservation of small positive eigenvalues below `1e-4` (`rordenlab/niimath#84`), and the `./package.json` export (`rordenlab/niimath#82`). Provenance in both apps and command lines now reports `1.4.20261114`, and the `dwi2trx` browser reference is rerecorded for the updated release.
- Updated dependencies [f316dac]
- Updated dependencies [01e85d7]
- Updated dependencies [dce0e7f]
- Updated dependencies [3364bea]
- Updated dependencies [94d6e09]
  - @neurodesk/node-drivers@0.4.0
  - @neurodesk/dwi2trx@0.9.20261124
  - @neurodesk/webapp-components@0.29.0

## 0.7.20261119

### Patch Changes

- Updated dependencies [3db69e4]
  - @neurodesk/webapp-components@0.28.1
  - @neurodesk/dwi2trx@0.8.20261119

## 0.7.20261113

### Patch Changes

- Updated dependencies [3ae3eb4]
- Updated dependencies [3f0eab6]
  - @neurodesk/webapp-components@0.28.0
  - @neurodesk/dwi2trx@0.8.20261113
- @neurodesk/dwi2trx@0.8.20261113

## 0.7.20261112

### Patch Changes

- @neurodesk/dwi2trx@0.8.20261112

## 0.7.20261111

### Patch Changes

- Updated dependencies [d643e8d]
- Updated dependencies [3beb743]
- Updated dependencies [a2675b9]
- Updated dependencies [8fca61b]
- Updated dependencies [83f5bb1]
- Updated dependencies [65a2e2b]
  - @neurodesk/webapp-components@0.27.0
  - @neurodesk/dwi2trx@0.8.20261111

## 0.7.20261110

### Minor Changes

- 72c8666: Offer the NODDI toolbox 1.05 fit as a third NODDI method beside the default AMICO and the nonlinear dmipy fit: a Rust and WebAssembly port (`exes/dwi/noddi-toolbox`, Artistic License 2.0) of the toolbox's in-vivo Watson model, its grid search and its two-stage Rician maximum-likelihood fit, with its own erfi-independent special functions. Select it in the app's NODDI fit menu, with automation `method: "toolbox"` or with `noddi --method toolbox`; provenance records the toolbox source and voxel diagnostics. On the pinned white-matter gate (13,327 voxels) its maps are within a median absolute difference of 3.3e-6 (ICVF), 3.4e-6 (ISOVF) and 3.9e-7 (ODI) of the toolbox's. About, Cite and the package notices name the toolbox and its paper.

## 0.6.20261109

### Patch Changes

- Updated dependencies [6ca6f49]
  - @neurodesk/webapp-components@0.26.0
  - @neurodesk/dwi2trx@0.8.20261109

## 0.6.20261108

### Patch Changes

- Updated dependencies [fbe693d]
- Updated dependencies [af1bc1e]
- Updated dependencies [7539ad5]
- Updated dependencies [aa722fe]
- Updated dependencies [8327887]
- Updated dependencies [6102c59]
  - @neurodesk/webapp-components@0.25.0
  - @neurodesk/dwi2trx@0.8.20261108

## 0.6.20261104

### Patch Changes

- Updated dependencies
  - @neurodesk/webapp-components@0.24.0
  - @neurodesk/dwi2trx@0.8.20261104

## 0.6.20261103

### Patch Changes

- Updated dependencies [491c3ce]
  - @neurodesk/webapp-components@0.23.0
  - @neurodesk/dwi2trx@0.8.20261103
- Updated dependencies [8e9346d]
- Updated dependencies [239dedd]
- Updated dependencies [71881c8]
  - @neurodesk/webapp-components@0.22.4
  - @neurodesk/node-drivers@0.3.2
  - @neurodesk/dwi2trx@0.8.20261103

## 0.6.20261031

### Patch Changes

- Updated dependencies [d8ac48c]
- Updated dependencies [b84a269]
  - @neurodesk/webapp-components@0.22.3
  - @neurodesk/node-drivers@0.3.1
  - @neurodesk/dwi2trx@0.8.20261031

## 0.6.20261029

### Patch Changes

- @neurodesk/dwi2trx@0.8.20261029

## 0.6.20261027

### Patch Changes

- Updated dependencies
  - @neurodesk/webapp-components@0.22.2
  - @neurodesk/dwi2trx@0.8.20261027
- Retry bounded transient CI download failures without weakening checksums, handle Windows lockfile line endings, and improve NODDI input mismatch diagnostics. Add early catalog integration checks and register generated app offline workflows and standalone exceptions.
- Updated dependencies
  - @neurodesk/webapp-components@0.22.1
  - @neurodesk/dwi2trx@0.8.20261027

## 0.6.20261025

### Patch Changes

- @neurodesk/dwi2trx@0.8.20261025
- @neurodesk/dwi2trx@0.8.20261025
- aab06fb: Set WLS and OLS fractional anisotropy to zero for tensors with a negative eigenvalue, preserving the remaining fitted maps and shell selection. Apply the same rule in the browser and command line.
  - @neurodesk/dwi2trx@0.8.20261025

## 0.6.20261024

### Minor Changes

- Offer the pinned dmipy nonlinear Watson NODDI fit alongside the unchanged AMICO default in the shared WASM pipeline and command line. Record method and optimizer diagnostics, include source licences, and require independent native/WASM WM-reference gates in CI.

### Patch Changes

- @neurodesk/dwi2trx@0.8.20261024
- @neurodesk/dwi2trx@0.8.20261024
- Updated dependencies
  - @neurodesk/webapp-components@0.21.1
  - @neurodesk/dwi2trx@0.8.20261024
- 25f296e: NODDI names the niimath build in its provenance when it fits the tensor with niimath dtifit, in the app and in the `noddi` command line. `@neurodesk/dwi2trx/niimath-version` gives the version of the pinned niimath build; DWI2TRX and the `dwi2trx` command line now read it from there.
- fa60404: Ignore queued worker messages after fitting is cancelled, and reject nonfinite selected dmipy samples before entering WASM. Preserve masked-out and finite nonpositive reference skipping, AMICO defaults and caller ownership of returned maps.
- Updated dependencies [328cb77]
- Updated dependencies [25f296e]
  - @neurodesk/webapp-components@0.20.1
  - @neurodesk/dwi2trx@0.8.20261024

## 0.5.20261024

### Patch Changes

- Updated dependencies [bd5f3a8, 0066f60]
  - @neurodesk/webapp-components@0.22.0
  - @neurodesk/dwi2trx@0.7.20261024
- a028e96: Add `@neurodesk/webapp-components/file-io/bids-derivatives`: one module for the BIDS-derivative names (`splitName`, `sourceStem`, `outputNames(fileName, desc)`, `maskName`), the derivative sidecar (`derivativeSidecar(sidecar, description)`, `sidecarText`) and `gzipFile` of the DWI apps. degibbs, dwidenoise, n4, noddi and hmc use it in place of their own copies. Every output name and every file byte stays the same.
- 650ce5f: Share the DWI apps' input helpers. `@neurodesk/webapp-components/file-io/brain-mask` reads a user's brain mask (`readBrainMask`: decode, same grid as the image, one 3D volume, binarised) for noddi, n4 and the noddi command line, and `@neurodesk/webapp-components/volume/mean` holds `meanVolumes`. `@neurodesk/dwi2trx/gradients` adds `parseBval` (the bval half of `parseBvalBvec`, with an optional volume-count check), `B0_THRESHOLD`, `isB0` and `b0Volumes` (b < 50 s/mm², the rule of the `exes/dwi/gradients` crate, which a shared test case file now checks on both sides). dwidenoise and n4 parse their b-values with it, and dwidenoise's own `parseBvals` is removed. Outputs are unchanged; some bval error messages now use the shared wording.
- 25f296e: NODDI names the niimath build in its provenance when it fits the tensor with niimath dtifit, in the app and in the `noddi` command line. `@neurodesk/dwi2trx/niimath-version` gives the version of the pinned niimath build; DWI2TRX and the `dwi2trx` command line now read it from there.
- Updated dependencies [941884c]
- Updated dependencies [a028e96]
- Updated dependencies [650ce5f]
- Updated dependencies [343c256]
- Updated dependencies [25f296e]
- Updated dependencies [5b5ff35]
- Updated dependencies [941884c]
  - @neurodesk/webapp-components@0.21.0
  - @neurodesk/dwi2trx@0.7.20261024
  - @neurodesk/node-drivers@0.3.0
- Updated dependencies [14a8b29]
- Updated dependencies [941884c]
  - @neurodesk/webapp-components@0.20.0
  - @neurodesk/dwi2trx@0.7.20261024

## 0.4.20261024

### Patch Changes

- Updated dependencies [3a7e5bb]
- Updated dependencies [72cbb8d]
  - @neurodesk/webapp-components@0.20.0
  - @neurodesk/dwi2trx@0.6.20261024
- Updated dependencies [3fc9cf2]
  - @neurodesk/webapp-components@0.19.1
  - @neurodesk/dwi2trx@0.6.20261024
- Updated dependencies
  - @neurodesk/webapp-components@0.19.3
  - @neurodesk/dwi2trx@0.6.20261024
- Updated dependencies
- Updated dependencies [5b5ff35]
  - @neurodesk/webapp-components@0.19.2
  - @neurodesk/node-drivers@0.3.0
  - @neurodesk/dwi2trx@0.6.20261024

## 0.4.20261022

### Patch Changes

- Updated dependencies [d32b485]
  - @neurodesk/webapp-components@0.19.0
  - @neurodesk/dwi2trx@0.6.20261022
- Add the ds005134 sub-01 multi-shell slab (CC0; 13 b0, b = 500, 1000 and 2000) as the first example, so the example runs the tensor fit and NODDI and writes every map. The single-shell DWI stays as the second example and shows the NODDI refusal. The command line's release check now uses the slab: the browser reference is recorded again on it.

## 0.4.20261020

### Minor Changes

- 5312f0e: NODDI has a portable command line. `noddi DWI BVAL BVEC OUTPUT_DIR` runs the web app's fit in Node: a MindGrab brain mask of the mean b0 on the CPU (`--mask FILE` or `--no-mask` instead), the tensor fit and, with two or more shells, NODDI (AMICO), on worker threads (`--threads N`). The fit, its chunking and its output names move into `@neurodesk/noddi`, which the app imports, so both write the same files. Release archives for Linux x64, Windows x64 and macOS arm64 are checked against the web app's own downloads of the example and a two-shell phantom.

- Keep tensor backend selection in NODDI's shared fitting pipeline. The command line accepts
  `--tensor-fit niimath-dtifit` and uses the same corrected vendored runtime, volume selection,
  map conversion and optional NODDI fit as the browser. Weighted least squares remains the default.

### Patch Changes

- @neurodesk/dwi2trx@0.6.20261020
- @neurodesk/dwi2trx@0.6.20261020

- Updated dependencies [a36fde4]

- Updated dependencies [ccea86e]

- Updated dependencies [d0df450]

- Updated dependencies

  - @neurodesk/webapp-components@0.18.0
  - @neurodesk/dwi2trx@0.6.20261020

- Updated dependencies

- Updated dependencies

  - @neurodesk/webapp-components@0.17.0
  - @neurodesk/dwi2trx@0.6.20261020

- Updated dependencies
  - @neurodesk/dwi2trx@0.6.20261020

## 0.3.20261020

### Minor Changes

- 5312f0e: NODDI has a portable command line. `noddi DWI BVAL BVEC OUTPUT_DIR` runs the web app's fit in Node: a MindGrab brain mask of the mean b0 on the CPU (`--mask FILE` or `--no-mask` instead), the tensor fit and, with two or more shells, NODDI (AMICO), on worker threads (`--threads N`). The fit, its chunking and its output names move into `@neurodesk/noddi`, which the app imports, so both write the same files. Release archives for Linux x64, Windows x64 and macOS arm64 are checked against the web app's own downloads of the example and a two-shell phantom.

### Patch Changes

- Updated dependencies
  - @neurodesk/webapp-components@0.17.2
  - @neurodesk/dwi2trx@0.5.20261020
- Updated dependencies
  - @neurodesk/webapp-components@0.17.1
  - @neurodesk/dwi2trx@0.5.20261020

## 0.3.20261019

## 0.3.20261018

## 0.2.20261018

### Minor Changes

- 0511cd7: NODDI is a new app that fits diffusion tensor and NODDI maps to a DWI in the browser. Load a DWI NIfTI with its bval and bvec, or a DICOM diffusion series, and choose Fit models. The tensor fit (weighted or ordinary least squares, on the b0 volumes and the shells up to b = 1200 s/mm², or the lowest shell when none is that low) gives FA, MD, AD, RD, S0 and the principal direction. With two or more shells, NODDI by AMICO gives ICVF, ISOVF, ODI and the fibre direction; with one shell the app says so and fits the tensor only. The fit uses an Otsu threshold of the mean b0 as the brain mask, or a mask you supply on the DWI grid, and runs in Web Workers with a cancel. Every map downloads with its BIDS diffusion derivative name, for example `sub-01_model-noddi_param-icvf_dwimap.nii.gz`.

  `@neurodesk/noddi` holds the WebAssembly fit, built from the Rust crates in `exes/dwi`. Its NODDI fit is a port of AMICO 1.5.4, the last BSD-licensed release, and agrees with AMICO 1.5.4 to a median of 1e-4 in white matter. It rotates each atom exactly instead of through AMICO's 1° lookup table.

  `readDiffusionSeries` in `@neurodesk/runtime-support/dcm2niix-client` returns each image with its bval, bvec and sidecar, from NIfTI files or a converted DICOM series. FSL's `bvals` and `bvecs` files count as gradients, with or without a stem: the image readers no longer pass them to dcm2niix as DICOM, and a page drop sends them to an app's gradients input.

  `createNiftiFromData` writes a 4D map when `dims` has a fourth entry greater than 1, so a direction map can be saved as three frames.

### Patch Changes

- a07f659: Cancelling NODDI input preparation, mask reading or map compression now prevents late results and permits retry. Mask reading blocks fitting and requires a single 3D mask. Model choices survive replacement imports and examples, including when single-shell data temporarily prevents NODDI. Its AMICO fit uses the shared strict b0 cutoff, so a volume with b = 50 s/mm² remains diffusion weighted rather than entering the mean b0. The committed WebAssembly module includes this correction.

  The shared diffusion reader pairs a single optional bval or bvec with a sole image independently. Supplying FSL `bvals` without `bvecs` now preserves the b-values for workflows that do not need gradient directions.

## 0.2.0

### Minor Changes

- c1a4dda: NODDI is a new app that fits diffusion tensor and NODDI maps to a DWI in the browser. Load a DWI NIfTI with its bval and bvec, or a DICOM diffusion series, and choose Fit models. The tensor fit (weighted or ordinary least squares, on the b0 volumes and the shells up to b = 1200 s/mm², or the lowest shell when none is that low) gives FA, MD, AD, RD, S0 and the principal direction. With two or more shells, NODDI by AMICO gives ICVF, ISOVF, ODI and the fibre direction; with one shell the app says so and fits the tensor only. The fit uses a MindGrab brain mask of the mean b0, or a mask you supply on the DWI grid, and runs in Web Workers with a cancel. Every map downloads with its BIDS diffusion derivative name, for example `sub-01_model-noddi_param-icvf_dwimap.nii.gz`.

  `@neurodesk/noddi` holds the WebAssembly fit, built from the Rust crates in `exes/dwi`. Its NODDI fit is a port of AMICO 1.5.4, the last BSD-licensed release, and agrees with AMICO 1.5.4 to a median of 1e-4 in white matter. It rotates each atom exactly instead of through AMICO's 1° lookup table.

  `readDiffusionSeries` in `@neurodesk/runtime-support/dcm2niix-client` returns each image with its bval, bvec and sidecar, from NIfTI files or a converted DICOM series. FSL's `bvals` and `bvecs` files count as gradients, with or without a stem: the image readers no longer pass them to dcm2niix as DICOM, and a page drop sends them to an app's gradients input.

  `createNiftiFromData` writes a 4D map when `dims` has a fourth entry greater than 1, so a direction map can be saved as three frames.

### Patch Changes

- 1f4aecd: Cancelling NODDI input preparation, mask reading or map compression now prevents late results and permits retry. Mask reading blocks fitting and requires a single 3D mask. Model choices survive replacement imports and examples, including when single-shell data temporarily prevents NODDI. Its AMICO fit uses the shared strict b0 cutoff, so a volume with b = 50 s/mm² remains diffusion weighted rather than entering the mean b0. The committed WebAssembly module includes this correction.

  The shared diffusion reader pairs a single optional bval or bvec with a sole image independently. Supplying FSL `bvals` without `bvecs` now preserves the b-values for workflows that do not need gradient directions.
