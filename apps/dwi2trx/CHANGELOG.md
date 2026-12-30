# dwi2trx

## 0.11.20261230

### Patch Changes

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
  - @neurodesk/dwi2trx@0.11.20261230

## 0.11.20261220

### Patch Changes

- Wave 5 MRI scanner console release: upgrade `vesselcharter`, `dwi2trx`, and `noddi` outputs to `quantitative-map` with verified UCUM units, onboard `sdc` (PyHySCO reverse phase-encoding), `ants-denoise`, and `ivim-dki` portable scanner CLIs, and ship the standalone `petpvc` CLI.
  - @neurodesk/dwi2trx@0.11.20261220

## 0.11.20261219

### Minor Changes

- Add Wave-4 MRI scanner console bindings (`scanner.json` + CLI `--report`) for `calmar`, `niimath`, `topofit`, and `vesselcharter`, and fix single-series `input.4d-dwi` scanner descriptors for `dwi2trx`, `hmc`, and `noddi` so all 32 scanner apps install cleanly in Philips PRIDE v0.3.1 and GE SIGNAWorks v0.2.1.

### Patch Changes

- Updated dependencies
  - @neurodesk/dwi2trx@0.11.20261219

## 0.10.20261219

### Minor Changes

- Enable the shared responsive inline viewer contrast controls (Min/Max, W/L, Auto, Reset, and time-sliced background refinement) across 53 NiiVue webapps.

### Patch Changes

- Imaging workspace pages are laid out from their first paint. The hosted page now carries the classes of its controls, viewer and status regions, and the shared stylesheets place them on the body until `mountImagingWorkspace` wraps them, so the sidebar no longer shows across the full width while the app bundle loads. The row of the app bar keeps its height before the bar arrives. BrowserQC, dwi2trx, SurfAnnotate and ZARRo, whose regions have other ids or their own column sizes, get the same first paint.
- Updated dependencies [5f9182d]
  - @neurodesk/dwi2trx@0.10.20261219

## 0.9.20261213

### Patch Changes

- Verify tract transfers with the handoff receiver shipped at the standalone app path.
  - @neurodesk/dwi2trx@0.9.20261213

## 0.9.20261212

### Patch Changes

- Open generated TRX streamlines and the FA map together in TractStudio.
  - @neurodesk/dwi2trx@0.9.20261212

## 0.9.20261124

### Minor Changes

- f316dac: Migrate every MindGrab/MindMap/MindSnap app, package and Node driver from the preview `@brainchop/mindgrab` releases (`0.1.20260813`, `0.1.20260925`, `0.1.20261008`) to `@brainchop/core@1.0.0`.

  - Replaces `-gpu.wasm` binaries with `@brainchop/core`'s pure-JS WebGPU V4 runtime (`models/*.bin`, optional `shader-f16` with `f32` fallback, automatic `LowMem128` + paced Z-chunking), alongside updated WebGL2 (`glGetError` / `isContextLost()` checks) and threaded CPU WASM fallbacks.
  - Picks up explicit `inference-failed` errors on empty masks or degenerate segmentations, MindMap-18 v4.0 Gold, MindSnap-104 v4.0 Gold, MindMap-Fast v3.5 (`16chan18cls` alias), and coil-flare-safe conform (`f_high = 0.98`).
  - Unifies all shared MindGrab WASM binaries under `_runtime/mindgrab/1.0.0/` (`mindgrab-wasm-1-0-0`), strips duplicate bundled MindGrab weights/WASM from `ants`, `fireants`, `greedy`, `brain2print`, and `fastprep`, updates `brainchop-mindgrab` CLI options (`-v`/`--version`, `--no-turbo`), updates package/repository links to `neuroneural/brainchop-core`, and re-records all Chromium CPU validation baselines (MindGrab FreeSurfer SynthSeg Dice 0.9799).

### Patch Changes

- 3364bea: Replace the vendored `@niivue/niimath` (`1.2.0-dtifit.1`) build with the published `@niivue/niimath@1.4.20261114` release across DWI2TRX and NODDI. Upstream `1.4.20261114` includes the repeated-eigenvalue eigenvector fix (`rordenlab/niimath#83`), preservation of small positive eigenvalues below `1e-4` (`rordenlab/niimath#84`), and the `./package.json` export (`rordenlab/niimath#82`). Provenance in both apps and command lines now reports `1.4.20261114`, and the `dwi2trx` browser reference is rerecorded for the updated release.
- 94d6e09: In a browser that offers WebMCP, every app registers tools with the browser's built-in AI agent. The agent can read what the app does, load any of its examples, use the files you already opened or ask you to choose others, run any operation and wait for its report, run it again with other settings without asking for the files again, move and restyle the viewer, and save an output of the run it names. When it needs a decision, it asks you in a dialog that says an AI agent is asking, and closing the dialog declines. It uses files you opened in the app only after you confirm them in a dialog that lists them. It loads data from a web address only after you allow that address, the viewer gets that one file and not a redirect, and for a ZARRo store the dialog names the store's address, under which ZARRo then reads without following a redirect. It changes only how the viewer shows images, never their data or position, it never removes what the viewer shows unless the dialog says so, and it cannot capture the viewer or save images from it. When you use the page yourself, a request the agent already started does nothing more, and before it uses its files or the results of its latest run again it asks you in one dialog that names them and what that run was given, its files and the address it read; declining releases them. A dialog names what it asks about as it is when it opens, and if that changes before you allow it, it shows the change in place and asks again; loading the same example again is no change, and on the third change the dialog closes as declined. Escape, the close button and a click beside the dialog all decline, also after it showed a change. After you allow it, the agent gets that run's report and outputs exactly as the run ended, even if the page shows other results by then. Opening other files, picking an example or a handoff releases them at once, so it never runs on or reports an earlier examination by mistake. It can read what the viewer shows at any time, as you see it. Each app's Privacy dialog says what such an agent can read and do. Browsers without WebMCP load none of this. No browser enables WebMCP by default yet: Chrome offers it behind a testing flag, and each catalogue can hold an origin trial token for its host.

  Automation contracts can mark a parameter `required: true`. Easy MP2RAGE's acquisition values, QSMbly's echo times and field strength and micro-sam's prompts are now required, and the desktop contract schema and NeuroFlow tools accept and publish the mark.

- Updated dependencies [f316dac]
- Updated dependencies [dce0e7f]
- Updated dependencies [3364bea]
- Updated dependencies [94d6e09]
  - @neurodesk/runtime-support@0.10.0
  - @neurodesk/dwi2trx@0.9.20261124
  - @neurodesk/webapp-components@0.29.0

## 0.8.20261119

### Patch Changes

- Updated dependencies [3db69e4]
  - @neurodesk/webapp-components@0.28.1
  - @neurodesk/dwi2trx@0.8.20261119
  - @neurodesk/runtime-support@0.9.27

## 0.8.20261113

### Patch Changes

- 83907ed: Streamline tracking now synchronises lanes with real workgroup barriers. Each GPU workgroup tracks one seed with one 32-lane subgroup, so the barriers the original kernels need are guaranteed on every GPU, including NVIDIA GPUs whose lanes are not in lockstep. Results are unchanged.
- Updated dependencies [3ae3eb4]
- Updated dependencies [3f0eab6]
- Updated dependencies [9312d3a]
  - @neurodesk/webapp-components@0.28.0
  - @neurodesk/runtime-support@0.9.26
  - @neurodesk/dwi2trx@0.8.20261113
- 62d0d16: Streamline tracking now recovers from a lost GPU device: it requests a new device and reruns the interrupted seed batch, up to twice per run, and on the same GPU the output is the same as an uninterrupted run's. On GPUs that let WebGPU choose the subgroup size, such as Intel's 16- to 32-lane GPUs, the tracking kernels are compiled for exactly 32 lanes. The report records every GPU that tracked, whether its subgroup size was pinned, and how many devices were replaced.
  - @neurodesk/dwi2trx@0.8.20261113

## 0.8.20261112

### Patch Changes

- a67ccec: Remove streamlines longer than a maximum length, 250 mm by default. Without a limit, bootstrap tracking with a 60° turn limit kept streamlines that loop back on themselves: on a full-size Philips series 1,059 were longer than 400 mm and the longest was 689 mm, in a head about 250 mm across (#598). The new "Max length" setting (automation parameter `maxLength`, 20 to 1000 mm) measures each streamline in mm through the image affine. The status bar says how many were removed, and the report records the limit (`provenance.tracking.maxLengthMm`) and the count (`measurements.removedTooLong`).
- 34303f0: The 3D view of a large tractogram no longer runs out of memory. Above one million points it shows an evenly spaced subset of the streamlines, and the status bar says which fraction. The saved TRX still holds every streamline.
  - @neurodesk/dwi2trx@0.8.20261112

## 0.8.20261111

### Patch Changes

- d13edc6: Track streamlines in short GPU commands that pause and resume. Each seed now advances at most 32 tracking steps per command and saves where it stopped, so no workgroup runs long enough for a driver to reset the GPU: on Intel Arc with Mesa, one workgroup tracking all of a seed's streamlines ran past the 640 ms preemption timeout and lost the device (#598). The steps and random draws are unchanged, so the tractogram is byte for byte the same.
- Updated dependencies [d643e8d]
- Updated dependencies [3beb743]
- Updated dependencies [a2675b9]
- Updated dependencies [8fca61b]
- Updated dependencies [83f5bb1]
- Updated dependencies [65a2e2b]
  - @neurodesk/webapp-components@0.27.0
  - @neurodesk/dwi2trx@0.8.20261111
  - @neurodesk/runtime-support@0.9.25

## 0.8.20261109

### Patch Changes

- Updated dependencies [6ca6f49]
  - @neurodesk/webapp-components@0.26.0
  - @neurodesk/dwi2trx@0.8.20261109
  - @neurodesk/runtime-support@0.9.24

## 0.8.20261108

### Patch Changes

- Updated dependencies [fbe693d]
- Updated dependencies [af1bc1e]
- Updated dependencies [7539ad5]
- Updated dependencies [aa722fe]
- Updated dependencies [8327887]
- Updated dependencies [6102c59]
  - @neurodesk/webapp-components@0.25.0
  - @neurodesk/dwi2trx@0.8.20261108
  - @neurodesk/runtime-support@0.9.23

## 0.8.20261104

### Patch Changes

- Updated dependencies
  - @neurodesk/webapp-components@0.24.0
  - @neurodesk/dwi2trx@0.8.20261104
  - @neurodesk/runtime-support@0.9.22

## 0.8.20261103

### Patch Changes

- Updated dependencies [491c3ce]
  - @neurodesk/webapp-components@0.23.0
  - @neurodesk/dwi2trx@0.8.20261103
  - @neurodesk/runtime-support@0.9.21
- Updated dependencies [8e9346d]
- Updated dependencies [239dedd]
  - @neurodesk/webapp-components@0.22.4
  - @neurodesk/dwi2trx@0.8.20261103
  - @neurodesk/runtime-support@0.9.20

## 0.8.20261031

### Patch Changes

- d8ac48c: Convert DICOM with @niivue/dcm2niix 1.4.20261029 in every app and command line. The shared client is a thin layer over its `convert`, which pairs sidecars and gradients, times out and terminates its worker; bundler-less apps stage the same JPEG build (JPEG-LS and JPEG 2000) from npm instead of a committed 1.3 copy, and all apps share one WASM. A conversion that yields some images now keeps them; dcm2niix's last log line is reported when none are produced. Output names drop the `input_` prefix and never include the input folder, whose name can identify a patient.
- 61bb705: Give every seed its own random stream across the whole run. Each 10,000-seed batch used to reuse the first batch's bootstrap random streams, and a retry after running out of GPU memory, which uses smaller batches, changed which stream each seed got. Streams now follow a seed's position in the run, so the batch size no longer changes the streamlines. Runs of up to 10,000 seeds give the same output as before; larger runs change from the 10,001st seed on.
- f99682c: Refuse streamline tracking on a GPU whose subgroups are not 32 lanes. The tracker's shader assumes 32-lane subgroups; on other sizes (some Intel and AMD GPUs) it computed wrong streamlines or lost the GPU device. The tracker now checks the adapter's subgroup range and the layout each kernel actually runs with, and stops with "tracking needs 32-lane GPU subgroups" instead. Output on 32-lane GPUs is unchanged.
- Updated dependencies [d8ac48c]
- Updated dependencies [b84a269]
  - @neurodesk/runtime-support@0.9.19
  - @neurodesk/webapp-components@0.22.3
  - @neurodesk/dwi2trx@0.8.20261031

## 0.8.20261029

### Patch Changes

- 3f7b882: Report a lost GPU device during tracking as such instead of as out of memory, and record the physical GPU command size (`maxWorkgroupsPerDispatch`) in the tracking provenance. A hardware test now runs the example with one GPU command per pass and with the bounded 16-workgroup commands and requires the same TRX bytes.
  - @neurodesk/dwi2trx@0.8.20261029

## 0.8.20261027

### Patch Changes

- Updated dependencies
  - @neurodesk/webapp-components@0.22.2
  - @neurodesk/dwi2trx@0.8.20261027
  - @neurodesk/runtime-support@0.9.18
- Updated dependencies
  - @neurodesk/webapp-components@0.22.1
  - @neurodesk/dwi2trx@0.8.20261027
  - @neurodesk/runtime-support@0.9.17

## 0.8.20261025

### Patch Changes

- Updated dependencies [74b9c63]
  - @neurodesk/runtime-support@0.9.16
  - @neurodesk/dwi2trx@0.8.20261025
- Declare the vendored tractography writer's exact fflate 0.8.3 runtime dependency in the app so tracked vendor sources resolve it from their owning workspace during dependency validation.
  - @neurodesk/dwi2trx@0.8.20261025
- Updated dependencies [99037b6]
  - @neurodesk/runtime-support@0.9.15
  - @neurodesk/dwi2trx@0.8.20261025

## 0.8.20261024

### Patch Changes

- 0b30f24: Split GPU tracking into completed commands of at most 16 workgroups to avoid long generation commands triggering the GPU watchdog. Preserve logical seed batches, seed/lane indexing and Philox initialization; yield for cancellation between commands. Pin the patched GPUStreamlines source with its license and upstream hashes, and add hardware RNG equivalence and full real-data tracking regressions.
- 2b6bd39: Fix TRX ZIP entry timestamps so identical scientific members produce identical archives across runs and time zones. Keep strict exported-workflow archive equality and save member hashes, headers and ZIP metadata when it fails.
  - @neurodesk/dwi2trx@0.8.20261024
- 1f9c868: Record the unlimited tractography point count as "unbounded" in JSON provenance so downloaded reports match live operation reports. Reject unexpected nonfinite tracking parameters without changing the tracker's unlimited runtime option.
  - @neurodesk/dwi2trx@0.8.20261024
- Updated dependencies
  - @neurodesk/webapp-components@0.21.1
  - @neurodesk/dwi2trx@0.8.20261024
  - @neurodesk/runtime-support@0.9.14
- 25f296e: NODDI names the niimath build in its provenance when it fits the tensor with niimath dtifit, in the app and in the `noddi` command line. `@neurodesk/dwi2trx/niimath-version` gives the version of the pinned niimath build; DWI2TRX and the `dwi2trx` command line now read it from there.
- Updated dependencies [328cb77]
- Updated dependencies [25f296e]
  - @neurodesk/webapp-components@0.20.1
  - @neurodesk/dwi2trx@0.8.20261024
  - @neurodesk/runtime-support@0.9.13

## 0.7.20261024

### Patch Changes

- Updated dependencies [bd5f3a8, 0066f60]
  - @neurodesk/webapp-components@0.22.0
  - @neurodesk/dwi2trx@0.7.20261024
  - @neurodesk/runtime-support@0.9.12
- 25f296e: NODDI names the niimath build in its provenance when it fits the tensor with niimath dtifit, in the app and in the `noddi` command line. `@neurodesk/dwi2trx/niimath-version` gives the version of the pinned niimath build; DWI2TRX and the `dwi2trx` command line now read it from there.
- Updated dependencies [941884c]
- Updated dependencies [a028e96]
- Updated dependencies [650ce5f]
- Updated dependencies [343c256]
- Updated dependencies [25f296e]
- Updated dependencies [941884c]
  - @neurodesk/webapp-components@0.21.0
  - @neurodesk/dwi2trx@0.7.20261024
  - @neurodesk/runtime-support@0.9.11
- Updated dependencies [14a8b29]
- Updated dependencies [941884c]
  - @neurodesk/webapp-components@0.20.0
  - @neurodesk/dwi2trx@0.7.20261024
  - @neurodesk/runtime-support@0.9.12

## 0.6.20261024

### Patch Changes

- Updated dependencies [3a7e5bb]
- Updated dependencies [72cbb8d]
  - @neurodesk/webapp-components@0.20.0
  - @neurodesk/dwi2trx@0.6.20261024
  - @neurodesk/runtime-support@0.9.10
- Updated dependencies [3fc9cf2]
  - @neurodesk/webapp-components@0.19.1
  - @neurodesk/dwi2trx@0.6.20261024
  - @neurodesk/runtime-support@0.9.9
- Updated dependencies
  - @neurodesk/webapp-components@0.19.3
  - @neurodesk/dwi2trx@0.6.20261024
  - @neurodesk/runtime-support@0.9.11
- Generate artifact format qualifiers from MIME types and gradient roles, and preserve explicit artifact encodings. Keep gradient input formats in contract metadata until NeuroFlow gains inspectors. Type DWI brain masks as masks so pipeline bindings reject scalar images.
- Updated dependencies
  - @neurodesk/webapp-components@0.19.2
  - @neurodesk/dwi2trx@0.6.20261024
  - @neurodesk/runtime-support@0.9.10

## 0.6.20261022

### Patch Changes

- Updated dependencies [d32b485]
  - @neurodesk/webapp-components@0.19.0
  - @neurodesk/dwi2trx@0.6.20261022
  - @neurodesk/runtime-support@0.9.8

## 0.6.20261020

### Patch Changes

- Updated dependencies
  - @neurodesk/runtime-support@0.9.7
  - @neurodesk/dwi2trx@0.6.20261020
- Keep Brain2Print's exported application version synchronized with its dated package release. Remove DWI2TRX's unused app-local version placeholder.

  - @neurodesk/dwi2trx@0.6.20261020

- ccea86e: NODDI has a third tensor fit, niimath dtifit, in Advanced settings beside weighted least squares (the default) and ordinary least squares. It is FSL dtifit's default linear fit in the dtifit-enabled niimath build that DWI2TRX uses, and it runs in a Web Worker on the same volumes as the other fits: the b0 volumes and the shells up to b = 1200 s/mm². Its FA and MD are equal to DWI2TRX's fit of the same volumes, unit gradients and mask. niimath dtifit writes no AD or RD map, so AD is its first eigenvalue and RD is the mean of the second and third; where niimath sets MD to zero for a negative eigenvalue, AD and RD are zero too. The app gives niimath unit bvecs and runs it with `-xflip 0`, and the direction map gets the sign rule of the other fits, so FA, MD, AD, RD, S0 and the direction agree with the ordinary least squares fit on the same data. The maps keep their BIDS names, the provenance records `tensorFit: "niimath-dtifit"`, and the automation `tensorFit` parameter accepts `niimath-dtifit`. With NODDI selected, the NODDI fit runs after it.

  `@neurodesk/dwi2trx/runner` exports `runNiimath`, the browser's niimath runner on one cached module of the vendored dtifit build. The DWI2TRX tensor worker now imports it from the package instead of an app copy. `fitTensor` takes an optional `xflip` (`'0'`, `'1'` or `'auto'`), which goes to dtifit as `-xflip`; without it the argv does not change.

- d0df450: Rebuild the shared, file-pinned dtifit runtime from niimath cc26582a250c411b5c3c3c05c91dfd58f66be089 with Emscripten 6.0.13 so equal or nearly equal tensor eigenvalues retain unit, orthogonal directions. Record the source, toolchain, flags and licenses and cover the actual runtime with degenerate-tensor regressions. Re-record the production browser reference for V1–V3 because the repaired eigensolver changes the vectors and may reverse their arbitrary signs; scalar maps, tensor coefficients, the mask and every header remain byte identical.

- Updated dependencies [a36fde4]

- Updated dependencies [ccea86e]

- Updated dependencies [d0df450]

- Updated dependencies

  - @neurodesk/webapp-components@0.18.0
  - @neurodesk/dwi2trx@0.6.20261020
  - @neurodesk/runtime-support@0.9.5

- The input size limit moves from dwi2trx to `@neurodesk/webapp-components/file-io/input-limits` (`MAX_INPUT_BYTES`, `InputTooLargeError`, `formatBytes`, `assertInputSize`). It adds `decodedFloat32Bytes`, the size of the Float32 array an image decodes to (voxels × frames × 4), and `assertNiftiDecodedSize`, which refuses a NIfTI above the 2 GB limit from its header alone; `readNiftiHeader` stops gzip streaming after the header when supported. dwi2trx imports the shared module. NODDI and Degibbs refuse a DWI whose decoded image is above the limit before reading it, and the status bar names the size and the limit.

- Updated dependencies

- Updated dependencies

  - @neurodesk/webapp-components@0.17.0
  - @neurodesk/dwi2trx@0.6.20261020
  - @neurodesk/runtime-support@0.8.1

- Updated dependencies
  - @neurodesk/dwi2trx@0.6.20261020

## 0.5.20261020

### Patch Changes

- Updated dependencies [c865c0c]
  - @neurodesk/webapp-components@0.17.1
  - @neurodesk/dwi2trx@0.5.20261020
  - @neurodesk/runtime-support@0.8.2
- The input size limit moves from dwi2trx to `@neurodesk/webapp-components/file-io/input-limits` (`MAX_INPUT_BYTES`, `InputTooLargeError`, `formatBytes`, `assertInputSize`). It adds `decodedFloat32Bytes`, the size of the Float32 array an image decodes to (voxels × frames × 4), and `assertNiftiDecodedSize`, which refuses a NIfTI above the 2 GB limit from its header alone; `readNiftiHeader` stops gzip streaming after the header when supported. dwi2trx imports the shared module. NODDI and Degibbs refuse a DWI whose decoded image is above the limit before reading it, and the status bar names the size and the limit.
- Updated dependencies [a36fde4]
- Updated dependencies
- Updated dependencies
  - @neurodesk/webapp-components@0.17.0
  - @neurodesk/dwi2trx@0.5.20261020
  - @neurodesk/runtime-support@0.8.1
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
  - @neurodesk/dwi2trx@0.5.20261020

- Updated dependencies [14db080]

- Updated dependencies [03261d0]

- Updated dependencies [c865c0c]

  - @neurodesk/webapp-components@0.17.0
  - @neurodesk/dwi2trx@0.5.20261020
  - @neurodesk/runtime-support@0.9.4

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
  - @neurodesk/dwi2trx@0.5.20261020

- 4b40da1: The input size limit moves from dwi2trx to `@neurodesk/webapp-components/file-io/input-limits` (`MAX_INPUT_BYTES`, `InputTooLargeError`, `formatBytes`, `assertInputSize`). It adds `decodedFloat32Bytes`, the size of the Float32 array an image decodes to (voxels × frames × 4), and `assertNiftiDecodedSize`, which refuses a NIfTI above the 2 GB limit from its header alone; `readNiftiHeader` stops gzip streaming after the header when supported. dwi2trx imports the shared module. NODDI and Degibbs refuse a DWI whose decoded image is above the limit before reading it, and the status bar names the size and the limit.

- Updated dependencies [4b40da1]

  - @neurodesk/webapp-components@0.17.0
  - @neurodesk/dwi2trx@0.5.20261020
  - @neurodesk/runtime-support@0.9.4

  - @neurodesk/webapp-components@0.16.3
  - @neurodesk/runtime-support@0.9.3
  - @neurodesk/dwi2trx@0.5.20261020

- Updated dependencies [a36fde4]

- Updated dependencies

- Updated dependencies

  - @neurodesk/webapp-components@0.17.0
  - @neurodesk/dwi2trx@0.5.20261020
  - @neurodesk/runtime-support@0.8.1

- Updated dependencies

  - @neurodesk/webapp-components@0.18.0
  - @neurodesk/dwi2trx@0.5.20261020
  - @neurodesk/runtime-support@0.8.2

- Updated dependencies
  - @neurodesk/runtime-support@0.9.5
  - @neurodesk/webapp-components@0.17.1
  - @neurodesk/dwi2trx@0.5.20261020
- Updated dependencies [4b40da1]

- Updated dependencies
  - @neurodesk/webapp-components@0.17.2
  - @neurodesk/runtime-support@0.9.6
  - @neurodesk/dwi2trx@0.5.20261020

## 0.5.20261019

### Patch Changes

- Updated dependencies [af2e8db]

- Updated dependencies [b3404ec]

  - @neurodesk/webapp-components@0.16.3
  - @neurodesk/dwi2trx@0.5.20261019
  - @neurodesk/runtime-support@0.9.3

- Updated dependencies [da2584b]
  - @neurodesk/runtime-support@0.9.2
  - @neurodesk/dwi2trx@0.5.20261019

## 0.5.20261018

### Patch Changes

- Updated dependencies [b68209b]
  - @neurodesk/webapp-components@0.15.0
  - @neurodesk/runtime-support@0.7.1
  - @neurodesk/dwi2trx@0.5.20261018
- Updated dependencies [67a5a8f]
- Updated dependencies [b8b37d6]
- Updated dependencies [2ae93ae]
- Updated dependencies [ccb2970]
- Updated dependencies [67a5a8f]

  - @neurodesk/runtime-support@0.7.0
  - @neurodesk/webapp-components@0.14.4
  - @neurodesk/dwi2trx@0.5.20261018

- Updated dependencies [7c0d201]

  - @neurodesk/webapp-components@0.16.2
  - @neurodesk/dwi2trx@0.5.20261018
  - @neurodesk/runtime-support@0.9.1

- Updated dependencies

- Updated dependencies [46935f7]

  - @neurodesk/runtime-support@0.9.0
  - @neurodesk/webapp-components@0.16.1
  - @neurodesk/dwi2trx@0.5.20261018

- Updated dependencies [ea2a6d2]

- Updated dependencies [0511cd7]

- Updated dependencies [a07f659]

- Updated dependencies [3329c39]

  - @neurodesk/webapp-components@0.16.0
  - @neurodesk/runtime-support@0.8.0

- Updated dependencies [b67e4e9]

  - @neurodesk/runtime-support@0.7.2
  - @neurodesk/webapp-components@0.15.1
  - @neurodesk/dwi2trx@0.5.20261018

- Updated dependencies [b68209b]

  - @neurodesk/webapp-components@0.15.0
  - @neurodesk/runtime-support@0.7.1
  - @neurodesk/dwi2trx@0.5.20261018

- Updated dependencies [67a5a8f]

- Updated dependencies [b8b37d6]

- Updated dependencies [2ae93ae]

- Updated dependencies [ccb2970]

  - @neurodesk/runtime-support@0.7.0
  - @neurodesk/webapp-components@0.14.4
  - @neurodesk/dwi2trx@0.5.20261018

- Updated dependencies [b67e4e9]
  - @neurodesk/runtime-support@0.7.2
  - @neurodesk/webapp-components@0.15.1
  - @neurodesk/dwi2trx@0.5.20261018

## 0.5.20261017

### Patch Changes

- Updated dependencies [b547d52]
  - @neurodesk/webapp-components@0.14.3
  - @neurodesk/dwi2trx@0.5.20261017
  - @neurodesk/runtime-support@0.6.4

## 0.5.20261016

### Patch Changes

- Updated dependencies
  - @neurodesk/webapp-components@0.14.2
  - @neurodesk/runtime-support@0.6.3
  - @neurodesk/dwi2trx@0.5.20261016
- 7443048: Failures of actions started from the interface (fiber colour, display mode, FA floor,
  the vector previews and generator, loading files) now appear in the status bar and the
  technical log instead of being lost as unhandled rejections. A tensor fit or tracking
  run whose input was replaced is logged without overwriting the newer input's status.
  Files chosen while the viewer is still starting no longer fail with
  "Cannot access … before initialization". Tensor maps and streamlines are unchanged.

  `@neurodesk/webapp-components` declares types for its `./file-io/nifti` export and adds a
  typed `./file-io/download` export, so TypeScript apps can import them without `allowJs`.

- Updated dependencies [7443048]

  - @neurodesk/webapp-components@0.14.1
  - @neurodesk/dwi2trx@0.5.20261016
  - @neurodesk/runtime-support@0.6.2

- Updated dependencies

  - @neurodesk/webapp-components@0.14.2
  - @neurodesk/runtime-support@0.6.3
  - @neurodesk/dwi2trx@0.5.20261016

- 7443048: Failures of actions started from the interface (fiber colour, display mode, FA floor,
  the vector previews and generator, loading files) now appear in the status bar and the
  technical log instead of being lost as unhandled rejections. A tensor fit or tracking
  run whose input was replaced is logged without overwriting the newer input's status.
  Files chosen while the viewer is still starting no longer fail with
  "Cannot access … before initialization". Tensor maps and streamlines are unchanged.

## 0.5.20261015

### Patch Changes

- Updated dependencies [c74b26f]
  - @neurodesk/runtime-support@0.6.1
  - @neurodesk/dwi2trx@0.5.20261015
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
  - @neurodesk/dwi2trx@0.5.20261015

- Updated dependencies [c74b26f]

  - @neurodesk/runtime-support@0.6.1
  - @neurodesk/dwi2trx@0.5.20261015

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
  - @neurodesk/dwi2trx@0.5.20261015

## 0.5.20261014

### Patch Changes

- Updated dependencies [27c9549]
- Updated dependencies [850e642]
- Updated dependencies [ad92e2f]

  - @neurodesk/runtime-support@0.5.0
  - @neurodesk/webapp-components@0.13.0
  - @neurodesk/dwi2trx@0.5.20261014

- Updated dependencies [27c9549]

- Updated dependencies [850e642]

- Updated dependencies [ad92e2f]
  - @neurodesk/runtime-support@0.5.0
  - @neurodesk/webapp-components@0.13.0
  - @neurodesk/dwi2trx@0.5.20261014

## 0.5.20261012

### Patch Changes

- Updated dependencies
  - @neurodesk/webapp-components@0.12.3
  - @neurodesk/dwi2trx@0.5.20261012
  - @neurodesk/runtime-support@0.4.3

## 0.5.20261010

### Patch Changes

- Updated dependencies
  - @neurodesk/webapp-components@0.12.2
  - @neurodesk/runtime-support@0.4.2
  - @neurodesk/dwi2trx@0.5.20261010
- Updated dependencies

  - @neurodesk/runtime-support@0.4.1
  - @neurodesk/dwi2trx@0.5.20261010
  - @neurodesk/webapp-components@0.12.1

- Updated dependencies

  - @neurodesk/webapp-components@0.12.2
  - @neurodesk/runtime-support@0.4.2
  - @neurodesk/dwi2trx@0.5.20261010

  - @neurodesk/runtime-support@0.4.1
  - @neurodesk/dwi2trx@0.5.20261010
  - @neurodesk/webapp-components@0.12.1

- Updated dependencies

  - @neurodesk/webapp-components@0.12.2
  - @neurodesk/runtime-support@0.4.2
  - @neurodesk/dwi2trx@0.5.20261010

- Updated dependencies
  - @neurodesk/runtime-support@0.4.1
  - @neurodesk/dwi2trx@0.5.20261010
  - @neurodesk/webapp-components@0.12.1

## 0.5.20261009

### Minor Changes

- 18697e2: Add the `dwi2trx` command line for the tensor fit: `dwi2trx DWI BVAL BVEC OUTPUT_DIR [--mask FILE | --no-mask]` runs the web app's MindGrab brain mask (on the CPU) and `niimath --dtifit` with the same vendored WebAssembly build, and writes all eleven dtifit maps under the web app's download names. Tractography is not included, because it needs WebGPU with subgroups. The fit now lives in `@neurodesk/dwi2trx`, which the web app imports. The app moves to MindGrab 0.1.20260925. Its `fit` and `tractography` automation operations accept an optional brain `mask` input and return every dtifit map. Portable archives for Linux x64 and Windows x64 and a signed macOS installer run offline. Their release check fits the pinned example and requires every map to match the web app's own download voxel for voxel.

### Patch Changes

- Updated dependencies [66bf9e9]
- Updated dependencies [501ea0c]
- Updated dependencies [18697e2]
- Updated dependencies [64ffefa]

  - @neurodesk/webapp-components@0.12.0
  - @neurodesk/dwi2trx@0.5.20261009
  - @neurodesk/runtime-support@0.3.0

- Updated dependencies [66bf9e9]

- Updated dependencies [501ea0c]

- Updated dependencies [18697e2]

- Updated dependencies [64ffefa]
  - @neurodesk/webapp-components@0.12.0
  - @neurodesk/dwi2trx@0.5.20261009
  - @neurodesk/runtime-support@0.3.0

## 0.4.20261007

### Patch Changes

- Updated dependencies [22aa4bf]
  - @neurodesk/webapp-components@0.11.1
  - @neurodesk/runtime-support@0.2.1
- Updated dependencies
  - @neurodesk/webapp-components@0.11.0
  - @neurodesk/runtime-support@0.2.0
- Updated dependencies [70f2770]

  - @neurodesk/webapp-components@0.10.2

- Updated dependencies [22aa4bf]

  - @neurodesk/webapp-components@0.11.1
  - @neurodesk/runtime-support@0.2.1

- Updated dependencies

  - @neurodesk/webapp-components@0.11.0
  - @neurodesk/runtime-support@0.2.0

- Updated dependencies [70f2770]
  - @neurodesk/webapp-components@0.10.2

## 0.4.20261004

### Patch Changes

- Updated dependencies
  - @neurodesk/webapp-components@0.10.1
- Updated dependencies [0204fe1]
- Updated dependencies [ec85a09]
  - @neurodesk/webapp-components@0.10.0
- Updated dependencies [257192b]
  - @neurodesk/runtime-support@0.1.3
- Updated dependencies

  - @neurodesk/webapp-components@0.9.0

- Updated dependencies

  - @neurodesk/webapp-components@0.10.1

- Updated dependencies [0204fe1]

- Updated dependencies [ec85a09]

  - @neurodesk/webapp-components@0.10.0

- Updated dependencies [257192b]

  - @neurodesk/runtime-support@0.1.3

  - @neurodesk/webapp-components@0.9.0

- Updated dependencies [257192b]

  - @neurodesk/runtime-support@0.1.3

- Updated dependencies
  - @neurodesk/webapp-components@0.9.0

## 0.4.20261003

### Patch Changes

- Updated dependencies
  - @neurodesk/webapp-components@0.8.0

## 0.4.20260930

### Patch Changes

- Updated dependencies
- Updated dependencies

  - @neurodesk/webapp-components@0.7.0

- Updated dependencies

  - @neurodesk/webapp-components@0.6.2

- Updated dependencies

  - @neurodesk/webapp-components@0.7.0

  - @neurodesk/webapp-components@0.7.0

## 0.4.20260928

### Patch Changes

- Updated dependencies

  - @neurodesk/webapp-components@0.6.1

- 93381e8: Every app now opens on its workspace and shows live status only in the bottom bar: a short message, a progress bar, elapsed time and a cancel × that appears while a run can be cancelled. Start pages, landing overlays and welcome modals are gone, and their copy moved to About. Every app has a technical log below the viewer that starts collapsed. Sidebar help longer than 90 characters moved into info tooltips or About, and each sidebar has one primary action. `ProgressManager` now drives the design-system footer, including the elapsed counter and the cancel button.

  The shared example selector shows one short line once an example loads; the description and expected result moved to a tooltip beside the Example label. NiiMath gained the shared layout tabs and About dialog and no longer ships app CSS.

- Updated dependencies
- Updated dependencies [93381e8]
- Updated dependencies [93381e8]

  - @neurodesk/webapp-components@0.6.0

- Updated dependencies

- Updated dependencies [93381e8]

  - @neurodesk/webapp-components@0.6.0

  - @neurodesk/webapp-components@0.6.1

### Minor Changes

- Expose typed operations across the application catalog, including multiple inputs, DICOM series selection, variable artifacts and viewer workflows. Share awaited processing and cancellation between each app and its agent adapter. Publish verified result reports and scientific provenance.

  Add bounded desktop viewer sessions and MCP controls using public viewer APIs. Native SynthSeg now reports per-label counts and physical volumes. Include real-model CPU checks and a Mac runner for Metal, WebGPU and buffer-planning evidence without raising the validated SynthSeg limit.

## 0.3.20260928

### Patch Changes

- Updated dependencies
  - @neurodesk/webapp-components@0.5.0

## 0.3.20260924

### Patch Changes

- Updated dependencies [39a9ea5]
  - @neurodesk/webapp-components@0.4.5

## 0.3.20260923

### Patch Changes

- 3e6b9a7: Add a Support action to the shared application bar, so every webapp offers one
  route to the maintainers. It opens a GitHub issue on the monorepo that is
  already filled in: the app and its build, the browser, the window size, whether
  WebGPU and cross-origin isolation are available, and headings that ask for
  reproduction steps or, for a feature suggestion, what the app should do instead.
  The prefilled page address keeps only origin and path, because app state in a
  query or fragment can name a user's own files.

## 0.3.20260920

### Patch Changes

- Updated dependencies [4959500]

  - @neurodesk/webapp-components@0.4.4

- Updated dependencies

  - @neurodesk/webapp-components@0.4.3

- Updated dependencies

  - @neurodesk/webapp-components@0.4.2

- Updated dependencies [4959500]

  - @neurodesk/webapp-components@0.4.4

  - @neurodesk/webapp-components@0.4.3

## 0.3.20260918

### Patch Changes

- Updated dependencies

  - @neurodesk/webapp-components@0.3.1
  - @neurodesk/webapp-components@0.4.1

- Replace shared UI builders with light-DOM custom elements for consoles, file fields, result lists, viewer toolbars and example selectors. Migrate app callers, isolate control IDs and upload scopes, and preserve state while cleaning up listeners and cancelled downloads across component removal.
- Updated dependencies

  - @neurodesk/webapp-components@0.4.0

- Replace shared UI builders with light-DOM custom elements for consoles, file fields, result lists, viewer toolbars and example selectors. Migrate app callers, isolate control IDs and upload scopes, and preserve state while cleaning up listeners and cancelled downloads across component removal.

- Updated dependencies
  - @neurodesk/webapp-components@0.4.0

## 0.3.20260916

### Patch Changes

- Standardize example selection across the app catalog with complete scientific input bundles, shared cancellation and retry, and explicit processing. Add missing examples, curate existing datasets, fix QSMbly retry and TopoFit cancellation, and require example manifests and browser coverage for every app and the generator.
- Updated dependencies

  - @neurodesk/webapp-components@0.3.0

- Standardize example selection across the app catalog with complete scientific input bundles, shared cancellation and retry, and explicit processing. Add missing examples, curate existing datasets, fix QSMbly retry and TopoFit cancellation, and require example manifests and browser coverage for every app and the generator.

- Updated dependencies
  - @neurodesk/webapp-components@0.3.0

## 0.3.20260915

### Patch Changes

- Updated dependencies

  - @neurodesk/webapp-components@0.2.2

- Updated dependencies

  - @neurodesk/webapp-components@0.2.1

- Updated dependencies

  - @neurodesk/webapp-components@0.2.0

- Updated dependencies

  - @neurodesk/webapp-components@0.2.0

  - @neurodesk/webapp-components@0.2.2

  - @neurodesk/webapp-components@0.2.1

### Minor Changes

- Add a shared Standalone action and offline desktop packaging with included, checksum-verified models and runtime dependencies. Remove the lightNIIng topbar link while retaining its About statement.

## 0.2.20260914

### Patch Changes

- Updated dependencies [3cd773f]
- Updated dependencies [4add8da]

  - @neurodesk/webapp-components@0.1.5
  - @neurodesk/runtime-support@0.1.2

- Updated dependencies

  - @neurodesk/webapp-components@0.1.4

- Updated dependencies [3cd773f]

- Updated dependencies [4add8da]

  - @neurodesk/webapp-components@0.1.5
  - @neurodesk/runtime-support@0.1.2

## 0.2.20260910

### Minor Changes

- Release the complete application catalog after integrating BrowserQC, dwi2trx and SynthSeg. Preserve shared interface behavior and publish bundles with synchronized date versions.
- 8a8499b: Add diffusion tensor fitting and tractography, update BrowserQC segmentation, and unify development and production interfaces. Reject malformed QC reports and keep DICOM sidecars attached to their scans.

- Release the complete application catalog after integrating BrowserQC, dwi2trx and SynthSeg. Preserve shared interface behavior and publish bundles with synchronized date versions.

- 8a8499b: Add diffusion tensor fitting and tractography, update BrowserQC segmentation, and unify development and production interfaces. Reject malformed QC reports and keep DICOM sidecars attached to their scans.

### Patch Changes

- Updated dependencies [3fe15c3]
  - @neurodesk/runtime-support@0.1.1
