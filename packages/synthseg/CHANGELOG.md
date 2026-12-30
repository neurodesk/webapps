# @neurodesk/synthseg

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

- d408a43: Histology to MRI keeps the page responsive while reading tissue masks and explains what to check when few points match.

  MR-spectroscopy retries interrupted basis downloads on the command line and reports damaged or oversized basis sets in the browser. Spinal Cord Toolbox retries temporary download failures during validation. SynthSeg is less likely to mistake masked phase images or padded MRI scans for CT.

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

## 0.12.20261219

### Minor Changes

- Add machine-readable `scanner.json` run contracts stamped into portable CLI archives, Ed25519-signed `scanner-catalog.json` generation/verification, static Linux ELF glibc/GLIBCXX baseline verification, structured `--report <file>` JSON output across all 12 scanner CLIs, `--classical-only` offline mode + `--report` for QSMbly, and the consolidated pure-Rust `exes/qiba-msk` CLI.

### Patch Changes

- Fuse single-consumer `Concat` operations directly into their following blocked WebGPU `Conv3D` pass in `@neurodesk/runtime-support/gpu-unet` by binding the second tensor at `@binding(4)` and splitting channel reads inside `gather()`. On the full-volume SynthSeg graph (`192×224×160`), this eliminates all four decoder `Concat` passes and the 1,890 MiB `unet_merge_8` activation—cutting peak transient GPU activation allocations from 3,780 MiB to 2,520 MiB to reduce the risk of Metal command-buffer timeouts under memory pressure—while preserving channel and FMA order (and matching materialized GPU outputs bit-for-bit on the tested WebGPU adapters).
- Allocate WebGPU U-Net activation buffers per tensor at their exact size and destroy each buffer as soon as its last consumer finishes, rather than keeping all max-sized slots and the output readback buffer resident across passes. Destroy the readback buffer on output disposal and release the input and ONNX model buffers once setup completes in SynthSeg. On the 192×224×160 full-volume SynthSeg graph this cuts GPU activation and readback memory from 4.74 GiB resident across the whole run to 0 GiB between passes, < 0.9 GiB during early steps (avoiding Metal's watchdog stall when faulting back a swapped 1.85 GiB slot on a 7 GB Apple runner), and 3.69 GiB at the single Concat peak, with every shader, dispatch and output byte unchanged.
- d9f0974: Share NIfTI-1 header/affine helpers (`exes/nifti`), 3D volume resampling/Gaussian/RAS math, gzip framing, and native CLI shell helpers (`exes/synth-common`) across `exes/synthseg` and `exes/synthsr`, rebuild `packages/synthseg/src/synthseg.wasm`, drop the unused `metal-f16` feature and `exes/synthseg/scripts/{compare_seg,check_onnx}.py`, and fold SynthSeg's per-run posterior `is_finite` validation into `post::blur`'s parallel first axis pass.
- 7ebdb11: Default mode no longer fails on full-size heads with "Start offset … is outside the bounds of the buffer". Holding two posterior sets for flip averaging takes the WebAssembly heap past 2 GiB, and the JavaScript glue read the module's pointers as signed 32-bit numbers. It now reads them unsigned.

## 0.11.20261213

## 0.11.20261124

### Patch Changes

- Updated dependencies [dce0e7f]
- Updated dependencies [94d6e09]
  - @neurodesk/webapp-components@0.29.0

## 0.11.20261119

### Patch Changes

- Updated dependencies [3db69e4]
  - @neurodesk/webapp-components@0.28.1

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
  - @neurodesk/webapp-components@0.28.0

## 0.11.20261111

### Patch Changes

- Updated dependencies [d643e8d]
- Updated dependencies [3beb743]
- Updated dependencies [a2675b9]
- Updated dependencies [8fca61b]
- Updated dependencies [83f5bb1]
- Updated dependencies [65a2e2b]
  - @neurodesk/webapp-components@0.27.0

## 0.11.20261109

### Patch Changes

- Updated dependencies [6ca6f49]
  - @neurodesk/webapp-components@0.26.0

## 0.11.20261108

### Patch Changes

- Updated dependencies [fbe693d]
- Updated dependencies [af1bc1e]
- Updated dependencies [7539ad5]
- Updated dependencies [aa722fe]
- Updated dependencies [8327887]
- Updated dependencies [6102c59]
  - @neurodesk/webapp-components@0.25.0

## 0.11.20261104

### Patch Changes

- Updated dependencies
  - @neurodesk/webapp-components@0.24.0

## 0.11.20261103

### Patch Changes

- Updated dependencies [491c3ce]
  - @neurodesk/webapp-components@0.23.0
- Updated dependencies [8e9346d]
- Updated dependencies [239dedd]
  - @neurodesk/webapp-components@0.22.4

## 0.11.20261031

### Patch Changes

- Updated dependencies [d8ac48c]
- Updated dependencies [b84a269]
  - @neurodesk/webapp-components@0.22.3

## 0.11.20261027

### Patch Changes

- Updated dependencies
  - @neurodesk/webapp-components@0.22.2
- Updated dependencies
  - @neurodesk/webapp-components@0.22.1

## 0.11.20261025

### Patch Changes

- 99037b6: Submit and await each WebGPU U-Net layer separately so a full-volume inference does not occupy one long command buffer. Preserve shader arithmetic and graph order, report the recorded device-loss reason instead of a generic readback failure, and check actual submission boundaries in SynthSeg's unchanged native-parity tests.

## 0.11.20261024

### Patch Changes

- Updated dependencies [bd5f3a8, 0066f60]
  - @neurodesk/webapp-components@0.22.0
- Updated dependencies [941884c]
- Updated dependencies [a028e96]
- Updated dependencies [650ce5f]
- Updated dependencies [343c256]
- Updated dependencies [941884c]
  - @neurodesk/webapp-components@0.21.0
- Updated dependencies [3a7e5bb]
- Updated dependencies [72cbb8d]
  - @neurodesk/webapp-components@0.20.0
- Updated dependencies [3fc9cf2]
  - @neurodesk/webapp-components@0.19.1
- Updated dependencies
  - @neurodesk/webapp-components@0.21.1
- Updated dependencies [328cb77]
  - @neurodesk/webapp-components@0.20.1
- Updated dependencies [14a8b29]
- Updated dependencies [941884c]
  - @neurodesk/webapp-components@0.20.0
- Updated dependencies
  - @neurodesk/webapp-components@0.19.3
- Updated dependencies
  - @neurodesk/webapp-components@0.19.2

## 0.11.20261022

### Patch Changes

- Updated dependencies [d32b485]
  - @neurodesk/webapp-components@0.19.0

## 0.11.20261020

### Patch Changes

- Updated dependencies [c865c0c]
  - @neurodesk/webapp-components@0.17.1
- Updated dependencies [a36fde4]

  - @neurodesk/webapp-components@0.18.0

- Updated dependencies [14db080]

- Updated dependencies [03261d0]

- Updated dependencies [c865c0c]

  - @neurodesk/webapp-components@0.17.0

- Updated dependencies [ea2a6d2]

- Updated dependencies [3f1d770]

- Updated dependencies [d9718cd]

- Updated dependencies [c1a4dda]

- Updated dependencies [3329c39]

- Updated dependencies [46935f7]

  - @neurodesk/webapp-components@0.16.0

- Updated dependencies [d9718cd]

  - @neurodesk/webapp-components@0.16.3

- Updated dependencies [4b40da1]

  - @neurodesk/webapp-components@0.17.0

  - @neurodesk/webapp-components@0.16.3

- Updated dependencies [a36fde4]

- Updated dependencies

- Updated dependencies

  - @neurodesk/webapp-components@0.17.0

- Updated dependencies

  - @neurodesk/webapp-components@0.18.0

- Updated dependencies
  - @neurodesk/webapp-components@0.17.1
- Updated dependencies [4b40da1]

- Updated dependencies
  - @neurodesk/webapp-components@0.17.2
- Updated dependencies [14db080]

## 0.11.20261019

### Patch Changes

- Updated dependencies [af2e8db]

- Updated dependencies [b3404ec]
  - @neurodesk/webapp-components@0.16.3

## 0.11.20261018

### Patch Changes

- Updated dependencies [7c0d201]

  - @neurodesk/webapp-components@0.16.2

- Updated dependencies [46935f7]

  - @neurodesk/webapp-components@0.16.1

- Updated dependencies [ea2a6d2]

- Updated dependencies [0511cd7]

- Updated dependencies [3329c39]

  - @neurodesk/webapp-components@0.16.0

- Updated dependencies [b67e4e9]

  - @neurodesk/webapp-components@0.15.1

- Updated dependencies [b68209b]

  - @neurodesk/webapp-components@0.15.0

- Updated dependencies [2ae93ae]

- Updated dependencies [ccb2970]

- Updated dependencies [67a5a8f]

  - @neurodesk/webapp-components@0.14.4

- Updated dependencies [b67e4e9]
  - @neurodesk/webapp-components@0.15.1

## 0.11.20261017

### Minor Changes

- ad1a2ac: The Volumes view compares a default-mode run with IXI and AHEAD norms fitted on default-mode SynthSeg volumes, and a fast-mode run with the fast-mode norms. The report footnote names the mode. Before, default-mode runs were compared with fast-mode norms, which put healthy cortical grey matter about 2 standard deviations low.

### Patch Changes

- Updated dependencies [b547d52]
  - @neurodesk/webapp-components@0.14.3

## 0.10.20261016

### Patch Changes

- Updated dependencies

  - @neurodesk/webapp-components@0.14.2

- 6ec972a: Pin the IXI and AHEAD volume norms to neurocontainers commit 347cf6fb, the merge of the 7 T reference into main. The files are byte-identical to the previous pin, so every report is unchanged; only the population data version shown in the report and About changes.

- Updated dependencies [7443048]

  - @neurodesk/webapp-components@0.14.1

- Updated dependencies [7443048]
  - @neurodesk/webapp-components@0.14.1

## 0.10.20261015

### Minor Changes

- 03beb9e: The brain volume report can compare against a 7 T reference. A new Reference field next to Age and Sex offers Auto (the default), IXI (1.5 T / 3 T) and AHEAD (7 T). Auto reads the scanner field strength from the DICOM header and uses AHEAD from 5 T upward, matching the neurocontainers SynthSeg container. Below 5 T, and for NIfTI input, which records no field strength, it uses IXI. Healthy 7 T scans score about +3.5 SD for cortical grey matter against IXI, so the reference matters.

  The report names the reference with its field strength, says why it was chosen, and the saved run report records the reference id, choice and reason. Automation accepts a `reference` parameter (`auto`, `ixi` or `ahead`). Both norms files are pinned to neurocontainers commit c3e75dbe830b and checked against their SHA-256; the IXI models are unchanged.

  Automated DICOM runs preserve the selected image's sidecar so Auto uses the same scanner field strength as a manual import. Explicit age, sex and reference choices override the header independently; a later NIfTI input returns to the unknown-field-strength IXI default. The command line's segmentation outputs are unchanged; population reference selection belongs to the browser's volume report.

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

- Updated dependencies [dd65e6a]

- Updated dependencies [dcc74e7]
  - @neurodesk/webapp-components@0.14.0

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
  - @neurodesk/webapp-components@0.13.0

## 0.7.20261014

### Minor Changes

- Automatically crop excess neck with niimath robust FOV when a scan exceeds the browser's GPU buffer limit. If the cropped scan still does not fit, offer the smallest fitting processing voxel size before retrying. Preserve the original upload, record the crop and resolution in the run report, and warn that coarser outputs are not validated against the 1 mm volume norms. Keep the normal 1 mm pipeline unchanged for scans that fit.

### Patch Changes

- Give the IXI population norms an explicit data version tied to their immutable
  source commit. Show the version above the volume charts and in About, and include
  it with the source URL and checksum in saved reports.

## 0.6.20261012

### Patch Changes

- Updated dependencies
  - @neurodesk/webapp-components@0.12.3

## 0.6.20261010

### Patch Changes

- Updated dependencies

  - @neurodesk/webapp-components@0.12.2

  - @neurodesk/webapp-components@0.12.1

- Updated dependencies

  - @neurodesk/webapp-components@0.12.2

- Updated dependencies
  - @neurodesk/webapp-components@0.12.1

## 0.6.20261009

### Minor Changes

- c86d242: Add a portable `synthseg` command line for Linux x64 and Windows x64. It runs the web app's pipeline with ONNX Runtime on the CPU, takes the app's `segment` options (`--mode default|fast`, `--ct`/`--no-ct`), and writes the app's two downloads: the label map and its run report. The model is bundled and SHA-256 checked on every load, so a release runs offline. A 1 mm head peaks at about 6 GB of memory. The release check holds every output to the FreeSurfer 8.1.0 goldens with the native parity gates. macOS keeps the native Metal installer, and the Standalone dialog lists all three platforms.

### Patch Changes

- Updated dependencies [66bf9e9]

- Updated dependencies [501ea0c]
  - @neurodesk/webapp-components@0.12.0

## 0.5.20261007

### Patch Changes

- 16041b5: Pin the SHA-256 of every validation input and FreeSurfer golden in `model.manifest.json` (`validation.sha256`). `make -C exes/synthseg fetch-validation` now verifies cached and freshly downloaded copies against them, so the native and browser parity checks never compare against an unchecked file.

- Updated dependencies [22aa4bf]

  - @neurodesk/runtime-support@0.2.1

- Updated dependencies

  - @neurodesk/runtime-support@0.2.0

- Updated dependencies
  - @neurodesk/runtime-support@0.2.0

## 0.5.20261005

### Patch Changes

- Share native result publication between SynthSR and SynthSeg. Clean up newly created temporary files after failed writes while preserving each caller’s publication order and overwrite policy. Keep native path bytes when naming sibling temporaries.

## 0.5.20261004

### Patch Changes

- Share native affine inversion and RAS axis selection between SynthSR and SynthSeg,
  including SynthSeg WASM, while preserving each method's preprocessing and outputs.

- Share raw NIfTI-1 header and scalar decoding between native SynthSR, native
  SynthSeg and SynthSeg WASM while preserving each reader's validation, precision,
  scaling and geometry rules.

- Updated dependencies [257192b]
  - @neurodesk/runtime-support@0.1.3

## 0.5.20261003

## 0.5.20260930

## 0.5.20260928

## 0.4.20260928

## 0.3.20260924

## 0.3.20260923

## 0.3.20260920

## 0.3.20260918

## 0.3.20260916

## 0.3.20260915

## 0.2.20260914

### Patch Changes

- Updated dependencies [3cd773f]
  - @neurodesk/runtime-support@0.1.2

## 0.2.20260910

### Patch Changes

- Updated dependencies [3fe15c3]
  - @neurodesk/runtime-support@0.1.1
