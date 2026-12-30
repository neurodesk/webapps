# lcmodel

## 0.10.20261230

### Minor Changes

- 20602fb: Add native functional MRS (fMRS) preprocessing, windowed LCModel fitting, and dynamic spectral projection GLM across FID-A, WASM, the `@neurodesk/lcmodel` library/CLI, and the LCModel web app.

  - **FID-A / WASM preprocessing (`exes/fida`, `packages/lcmodel/wasm`):** Preserve individual transients with true acquisition indices and timestamps through coil combination, multi-pass bad-average removal, drift correction, consistent grand-mean phasing, optional BOLD T2\* linewidth matching, and LCModel `.COORD`-aligned complex transient spectra. Add TWIX `_onlyrfoff` / `_rfoff` water detection and affirmative water-reference sharing.
  - **fMRS statistical analysis & reporting (`@neurodesk/lcmodel`):** Parse BIDS `events.tsv` / CSV stimulus schedules; build sliding-window, event-block, and condition-pooled bins; classify per-window QC; fit continuous-time AR(1) (`CAR(1)`) REML windowed contrasts and linear time trends with complete-case linewidth control and zero-variance suppression; fit two-stage fixed-template dynamic spectral projection GLMs with complex alignment RMS gating, per-component VIF rank guards, and Newey-West HAC standard errors; export time-course CSVs, condition contrasts CSV, SVG figures, and printable HTML reports; expose CLI `--fmrs-*` flags, empirical macromolecule (`nsimul=0`), and baseline stiffness (`dkntmn`).
  - **LCModel web app, basis library & automation (`apps/lcmodel`, `models/lcmodel.manifest.json`):** Add the simulated 7 T STEAM TE 6 ms basis set (`steam-7t-te6`) with exact-TE recommendation tie-breaking, Functional MRS controls, interactive Time course views (metabolite trajectories, QC, per-transient drift even when every window fit fails, and condition/dynamic stats with clickable window inspection), grand-mean and per-window downloads, and the `fit-fmrs` WebMCP/automation operation.
  - **Page drop & Undo (`@neurodesk/webapp-components`):** Route `.tsv`/`.csv` files to compatible `metadata` inputs and preserve opted-in auxiliary inputs (`restoreWithUndo: true`) on the active Undo snapshot, including synchronously before async replacement reads/renders finish.

- 9019d55: Add AG Henning `MR_spectroS` 12-step preprocessing (including metabolite-cycled MRS) and ProFit-1D–style `mAIC` spline baseline smoothness selection to MR-spectroscopy:

  - Rust port of `MR_spectroS` (`exes/fida/src/ops/mr_spectros.rs`) covering tail truncation (250 ms), pre-coil-combination FID frequency/phase alignment, metabolite-cycled `MC-Rescale` and `MC-Recon` (including NIfTI-MRS `DIM_METCYCLE`), transient summation, per-coil Klose eddy-current correction, SVD coil combination, NAA spectral alignment, 3-pass HSVD water suppression, `ReverseMC` with 4th HSVD pass, final 200 ms truncation, and ProFit-1D–compatible `BRUKER= T` `.RAW` export.
  - Read-only LCModel conditional spline baseline effective dimension (`ED`) and modified AIC (`mAIC`, Borbath et al. 2021) diagnostics in `exes/lcmodel` without altering Fortran-ported solver parity, paired with an opt-in `baselineSelection: "maic"` `dkntmn` sweep in `@neurodesk/lcmodel`.
  - Opt-in controls in `/mr-spectroscopy` (`Preprocessing` pipeline selector, detector phase-cycling toggle, and `Fitting settings` baseline selection), matching CLI flags (`--preprocessing-pipeline`, `--mc-undo-phase-cycling`, `--baseline-selection`), WebMCP contract parameters/artifacts, HTML report provenance, and citations (Borbath et al. 2021; Giapitzakis et al. 2018).

- a47f83a: Integrate MRSI-VoxelSpectrum-Viewer capabilities into MR-spectroscopy: 3D NiiVue anatomical overlay with oblique MRSI-frame alignment, side-by-side map comparison on a shared colour scale (including LCModel vs QUEST), multi-criterion QC map filtering (%SD, SNR, FWHM), NIfTI and MindMap GM/WM/CSF ROI masks with ROI mean spectrum and QC-filtered ROI table, interactive spectrum inspection (drag-to-zoom, 1H/31P/2H peak markers, complex Real/Imag/Abs, zero-order phase dial, stable axis, display-only B0 shift, per-coil channel selection, SVG/PNG/matplotlib Python export), instant ppm-band and spectral-point maps with NIfTI export, 1D X/Y/Z spatial profiles, lazy File.slice() streaming for large/non-1H NIfTI-MRS and Siemens CSI DICOM MRSI, pre-fitted LCModel .coord grid folders, and 2H DMI multi-repetition peak-integral time courses.
- 6aa9c25: Move the metabolite quantification table out of the left sidebar into a responsive docked panel inside the main viewer pane (`.nd-viewer-split` / `.nd-viewer-stage` / `.nd-viewer-aside`), showing both ratio and tissue-corrected columns simultaneously without a column switcher while keeping the left Results section focused on summary and downloads.
- d1e48e4: Rename the LCModel webapp to MR-spectroscopy at `/mr-spectroscopy/` with `/lcmodel/` redirected via `former_paths` (preserving historical analytics and keeping the `lcmodel` internal id, package, CLI and Hugging Face paths unchanged), add time-domain QUEST / Subtract-QUEST fitting with AQSES-style frequency selection (`exes/tdfit`, linked into `packages/lcmodel/src/lcmodel.wasm`), and add a de-identified 7 T Bruker ParaVision PRESS example (`bruker-press-7t.zip`) with its matched simulated basis set (`press-7t-te11.basis.gz`) and `.zip` archive import support.
- 623c258: Add multi-voxel MRSI / chemical shift imaging (CSI) analysis and end-to-end per-step pipeline error propagation to MR-spectroscopy:

  - Multi-voxel NIfTI-MRS (NIfTI-1 and NIfTI-2) and Siemens RDA CSI readers in FID-A (`exes/fida/src/mrsi`), optional DC-preserving spatial k-space Hamming filter, VOI/SNR/lipid auto-masking, cached QUEST basis preparation (`exes/tdfit` `PreparedBasis` + phase-rotated coarse global search), parallel Web Worker pool, interactive MRSI heatmap + click-to-inspect voxel spectrum/table view, affine-preserving NIfTI-1 (`.nii.gz`) map exports, per-voxel CSV, printable HTML report, CLI support, and WebMCP `fit-mrsi` operation.
  - Openly licensed human 2D semi-LASER MRSI example (CHBH Zenodo 7701228, CC-BY-4.0) with a matched FID-A `slaser-3t-te40` 3 T TE 40 ms basis set pinned on Hugging Face.
  - Opt-in end-to-end per-step error propagation (`errorBudget: "off" | "analytic" | "full"`) decomposing uncertainty across FID-A preprocessing (paired delete-group transient jackknife with zero thermal double-counting), spectral fit CRLB (including unrounded LCModel `stdErrors`), Klose ECC phase-noise transfer, water-reference Fisher CRLB, oblique voxel-box placement shifts on MindMap tissue maps, and exact analytical Gasparovic/Harris relaxation & water-content Jacobians, plus separate discrete signed method sensitivities, interactive Error budget view, CSV/JSON/HTML report exports, and CLI/WebMCP flags.

### Patch Changes

- 4ebe0fd: Fix Bruker ParaVision 360 spectroscopy import and preprocessing in `exes/fida` (rebuilt into `packages/lcmodel/src/lcmodel.wasm`): read dynamic group delay from `acqus`/`acqu` or `acqp` `ACQ_RxFilterInfo`, support multi-coil `PVM_RefScan` (including Bruker `@N*(V)` RLE arrays) with receiver-gain scaling, fall back cleanly to `pdata/<n>/fid_proc.64` and `pdata/<n>/fid_refscan.64` (including 1-coil water references alongside multi-coil spectra), apply `PVM_FrqWorkOffset` carrier-frequency shifts to place water on 4.65 ppm, handle 1-average multi-receiver scans and flat-root Bruker folders, and preserve ParaVision 5.1 FID-A parity.
- abaecea: Discard B0-corrected spectral maps when the field map changes, preserve uncorrected maps, and omit empty fit curves from spectrum displays and SVG exports.
- 53c2287: Handle edge-case inputs and clearer warnings across MR-spectroscopy, QSMbly, Easy MP2RAGE, PhantomKit, and Pipeline Builder:

  - **MR-spectroscopy (`lcmodel`)**: Keep metabolite names and ratios on LCModel prior-outlier rows (`+`/`-`), pair infix and hyphen/dot water references (`P-act`/`P-ref`, `P.act`/`P.ref`, `SVS-ref.nii.gz`), warn when an unsuppressed water scan is loaded as a metabolite spectrum, and show specific loader errors for missing companion files or truncated TWIX files.
  - **QSMbly (`qsmbly`)**: Order multi-echo magnitude and phase files by sidecar `EchoTime` when complete, check annotated echoes before running, let removing JSON sidecars clear wrong echo times without discarding manual order, and show validation and run errors in the status bar.
  - **Easy MP2RAGE (`easy-mp2rage`)**: Read BIDS MP2RAGE sidecar fields (applying slice partial Fourier to scalar `NumberShots` and ignoring B1/SA2RAGE sidecars), note preset or assumed parameters, normalize `-0.5..0.5` and lightly overshooting resampled UNI inputs while refusing out-of-range UNI or millisecond timing parameters.
  - **PhantomKit (`phantomkit`)**: Report template alignment quality (foreground Dice, correlation, and NMI), warn in the status bar, report, and exports when alignment is poor, and retry transient HTTP errors when downloading pinned phantom templates.
  - **Pipeline Builder (`pipeline-builder`)**: Catch step cycles, self-references, and undeclared workflow inputs in step conditions before export while warning on unknown step parameters or unrecognized condition syntax.

- 74e1bfa: Upgrade example data across 42 webapps using already-pinned Hugging Face assets (Wave 1): replace BrowserQC's undefaced `t1_crop.nii.gz` (and its sidecar) with defaced CC0 MR-ART T1w scans (`brain2print` and `brainchop` remain for a separate follow-up); promote faster/domain-appropriate primary examples for T1 Mapping, T2 Mapping, N4, and LCModel and add multi-contrast/CT examples for SynthSeg and Radiomics; replace non-commercial FSL templates across EdgeReg, Greedy, ANTs, FireANTs, and Elastix (and SYNcro's non-commercial CT) with permissive MNI152NLin2009cAsym and CC-BY-4.0 UCLH CT (with bundled attribution notices); exclude survey `year` from default PCA Explorer and K-Means features, declare `GPL-2.0-or-later` on all Orthodont examples, and reassign 8 Data Science apps onto richer CC0/CC-BY tables; upgrade OMOP Survival (competing deaths), OMOP Disclosure Audit (RREF cell suppression), and OMOP Oncology (unmasked synthetic KPIs); fix Dixon Fat's off-resonance alias bound (`<= 250 Hz`); and synchronize offline asset inventories and lockfiles.
- 65b1452: Fix Giapitzakis et al. (2018) paper title (`human brain at 9.4 T`), add `ProFit-1D` to the app's package credits with full attribution to Anke Henning's group (MPI for Biological Cybernetics / UTSW), and disable `MR_spectroS` with a clear explanation for SPECIAL (ISIS) and MEGA-PRESS (edited) datasets which require FID-A.
- 4588e69: Fix MRSI geometry, indexing, ingestion, alignment, quantification, and viewer issues (#1410):

  - **`.coord` grids & parsing**: gate ROI/B0 overlays behind an explicit NIfTI grid reference (header-only NIfTI-1/2 reader accepting complex NIfTI-MRS cubes), apply one study-wide 0/1-based index base with an in-place override, support native LCModel `sl<slice>_<row>-<col>` and `r<row>_c<col>(_s<slice>)?` names, preserve Fortran `D` exponents and glued numbers, warn on unreadable or truncated `.coord` blocks, and split SVG curves cleanly around non-finite points.
  - **Spectral axes, alignment & averaging**: place DC at the exact `fftshift` center `n / 2` in Rust and JS, honor DICOM `(0018,9053)` ChemicalShiftReference, phase-align `DIM_DYN` averages across Rust and JS (direct and bounded-memory slab streaming), align ROI mean spectra using B0 maps (with SNR-gated complex phase alignment), QUEST global shifts, or SNR-gated zero-mean cross-correlation without bridging `PPMGAP`, and keep fit/baseline traces coupled under Match peaks.
  - **QUEST time-domain fitting**: tighten per-metabolite MAP priors in both refinement and Fisher CRLB, rank broad Subtract-QUEST HSVD poles by energy with a single amplitude refit, include background nuisance columns and smooth residual-variance scaling in CRLB, and use projected-gradient convergence checks.
  - **Ingestion & viewer usability**: stack multi-slice/multi-coil DICOM MRSI series and reject multi-series folders clearly, locate Siemens CSA headers via private creator `"SIEMENS CSA HEADER"`, reject untagged 5D DMI cubes while supporting explicit `DIM_COIL` (time and frequency domain), stream slab-based spectral maps, report out-of-coverage B0 voxels, fix 3D NiiVue canvas sizing, clarify P98 and shared colour scales, warn when keeping a prior T1, explain the QUEST MRSI default, handle non-1H (2H/31P) `.nii` and `.nii.gz` nucleus/field metadata and unavailable Raw SNR cleanly, and guard tiny ppm ranges against infinite tick loops.

- ae64a6d: Fix the MRSI map canvas stretching over the controls, voxel spectrum, and metabolite table inside `.nd-viewer-canvas-wrapper`, wrap MRSI controls and narrow-viewport voxel tables cleanly, and add a Playwright non-overlap regression test.
- db09aeb: Harden MRSI-Viewer integration (#1060 follow-up): preserve DMI sform/qform when `fovMm` is set, convert scalar NIfTI ROI/B0 affines to mm, validate DICOM spectroscopy data representation/signal domain/element length and apply classic VE half-voxel shift, bound lazy NIfTI-MRS payload/dims, resample mismatched ppm axes in ROI averaging, preserve explicit unsupported nuclei, prevent spectral-map self-comparison and stale coil/repetition exports, make Pearson r scale-invariant, sanitize exported Python filename comments, and add MRSI-VoxelSpectrum-Viewer MIT attribution to `packages/lcmodel/NOTICE`.
- 6834876: Report when a spectral map is cancelled or cleared. Show plot controls only for traces available in the selected voxel, including when a partial LCModel file has no fit.
- d408a43: Histology to MRI keeps the page responsive while reading tissue masks and explains what to check when few points match.

  MR-spectroscopy retries interrupted basis downloads on the command line and reports damaged or oversized basis sets in the browser. Spinal Cord Toolbox retries temporary download failures during validation. SynthSeg is less likely to mistake masked phase images or padded MRI scans for CT.

- fc506bf: Fix 2 critical and 6 high-severity bugs across 8 Neuro webapps identified by the catalog-wide QA audit:

  - **phantomkit**: Migrate viewer layout tabs (`3-Plane`, `Axial`, `Coronal`, `Sagittal`, `3D`), `Report` round-trips, overlay opacity slider, location change listener, and session clearing from removed NiiVue 0.x methods (`setSliceType`, `setMultiplanarLayout`, `setOpacity`) to the NiiVue 1.0 API.
  - **videpe**: Virtualize and memoize unstacked EEG channel plots (reducing mounted canvases from 259 to ~25), batch NiiVue multi-volume `updateGLVolume()` uploads and skip redundant colormap rescans, parallelize example loading, move FieldTrip `.mat` inverse-solution parsing into a Web Worker with `AbortSignal` cancellation, and replace the O(N²) `insideMask` spread-reduce with linear `.push()` (cutting 257-channel scalp EEG load from 96–109 s to ~6.7 s on SwiftShader and ESI toggle from >30 s timeout to ~85 ms).
  - **vesselboost**: Make Step 3 (`#runSegmentation`) immediately runnable on load once WASM preprocessing is ready (explicitly skipping untouched optional steps when running Step 3 directly), await worker `'load'` completion before announcing ready, decompress `.nii.gz` once instead of 3×, probe hardware WebGPU adapters in the inference worker with WASM fallback, remove stray closing tags in `index.html`, and replace deprecated NiiVue `textHeight`.
  - **synthseg**: Await NiiVue `show()` before firing ready status so the viewer is never blank at `t=0`, replace synchronous `Boolean(navigator.gpu)` with an async `navigator.gpu.requestAdapter()` probe, and log startup/load WebGPU-unavailable capability notices at `'warn'` level so the Technical log starts collapsed.
  - **niimath**: Track and download the actual processed artifact (`.mz3` meshes, `.png` bitmaps, or `.nii.gz` volumes) from `Save processed image`, clear previous overlay volumes/meshes on repeated runs instead of stacking stale layers, and align initial `#command` with `#moreCommands` option 0.
  - **easy-mp2rage**: Auto-preview `UNI` (or the first loaded image) immediately on example load and file ingest, pass `{ module_or_path }` to `wasm-bindgen` init to eliminate deprecation warnings, and wrap filenames cleanly in `#filetable` without breaking extensions.
  - **lcmodel**: Render an immediate unfitted raw spectrum SVG preview on load for single-voxel, group, MEGA-PRESS, and `.RAW` inputs without mutating WASM dataset state, while preserving T1 voxel localization and MRSI views.
  - **tumor-kinetics**: Center the `Longitudinal change map` preview on the peak-lesion axial slice and overlay it on the p2–p98 normalized reference T1c volume when provided, keeping exported NIfTI bytes and numerical metrics unchanged.

- d17eafc: Stop truncated spectrum curves at the last available sample, invalidate B0-corrected maps when grid geometry changes, and improve QUEST fitting at linewidth bounds.
- 3635484: Remove stale B0-corrected maps when the field or geometry changes during a rebuild. Omit missing fits and residuals from SVG and Python legends, and draw an absent baseline at zero in Python exports.
- Updated dependencies [4308431]
- Updated dependencies [1edb503]
- Updated dependencies [4ebe0fd]
- Updated dependencies [abaecea]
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
- Updated dependencies [53c2287]
- Updated dependencies [d37c324]
- Updated dependencies [143efd0]
- Updated dependencies [a48f3eb]
- Updated dependencies [b08a944]
- Updated dependencies [3771a99]
- Updated dependencies [7889509]
- Updated dependencies [e5bb8a1]
- Updated dependencies [57d7cd4]
- Updated dependencies [20602fb]
- Updated dependencies [65b1452]
- Updated dependencies [9019d55]
- Updated dependencies [4588e69]
- Updated dependencies [db09aeb]
- Updated dependencies [a47f83a]
- Updated dependencies [6aa9c25]
- Updated dependencies [d408a43]
- Updated dependencies [c35b57d]
- Updated dependencies [7bb26bb]
- Updated dependencies [dd6faf3]
- Updated dependencies [85025fb]
- Updated dependencies [d1e48e4]
- Updated dependencies [623c258]
- Updated dependencies [b1a3f1f]
- Updated dependencies [781ac80]
- Updated dependencies [1ba1091]
- Updated dependencies [0f1fb3e]
- Updated dependencies [781ac80]
- Updated dependencies [db5a0bc]
- Updated dependencies [7ab0d1f]
- Updated dependencies [866b000]
- Updated dependencies [462553f]
- Updated dependencies [d17eafc]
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
- Updated dependencies [3635484]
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
  - @neurodesk/lcmodel@0.10.20261230
  - @neurodesk/runtime-support@0.11.0

## 0.9.20261216

### Patch Changes

- Keep only public, measured inputs in the example menu and offline inventory.
  - @neurodesk/lcmodel@0.9.20261216

## 0.9.20261124

### Minor Changes

- f316dac: Migrate every MindGrab/MindMap/MindSnap app, package and Node driver from the preview `@brainchop/mindgrab` releases (`0.1.20260813`, `0.1.20260925`, `0.1.20261008`) to `@brainchop/core@1.0.0`.

  - Replaces `-gpu.wasm` binaries with `@brainchop/core`'s pure-JS WebGPU V4 runtime (`models/*.bin`, optional `shader-f16` with `f32` fallback, automatic `LowMem128` + paced Z-chunking), alongside updated WebGL2 (`glGetError` / `isContextLost()` checks) and threaded CPU WASM fallbacks.
  - Picks up explicit `inference-failed` errors on empty masks or degenerate segmentations, MindMap-18 v4.0 Gold, MindSnap-104 v4.0 Gold, MindMap-Fast v3.5 (`16chan18cls` alias), and coil-flare-safe conform (`f_high = 0.98`).
  - Unifies all shared MindGrab WASM binaries under `_runtime/mindgrab/1.0.0/` (`mindgrab-wasm-1-0-0`), strips duplicate bundled MindGrab weights/WASM from `ants`, `fireants`, `greedy`, `brain2print`, and `fastprep`, updates `brainchop-mindgrab` CLI options (`-v`/`--version`, `--no-turbo`), updates package/repository links to `neuroneural/brainchop-core`, and re-records all Chromium CPU validation baselines (MindGrab FreeSurfer SynthSeg Dice 0.9799).

### Patch Changes

- 63d3f6c: Improve Siemens STEAM support and add a de-identified Siemens 7 T STEAM example (`steam7t.dat` + `steam7t_w.dat`, CC-BY-4.0, Zenodo 5654857): write each dataset's sequence family into the exported `.RAW`/`.H2O` `$SEQPAR` block (eliminating spurious `ERROR MYBASI 11` diagnostics on STEAM fits and explaining genuine `MYBASI 11` mismatches), read and match STEAM mixing time (`TM`) across TWIX/DICOM/RDA/NIfTI-MRS and basis selection, auto-pair raw Siemens TWIX `meas_MID..._FID...` metabolite and water-reference filenames, and guard bad-average removal on scans with fewer than three averages instead of trapping in WASM.
- 94d6e09: In a browser that offers WebMCP, every app registers tools with the browser's built-in AI agent. The agent can read what the app does, load any of its examples, use the files you already opened or ask you to choose others, run any operation and wait for its report, run it again with other settings without asking for the files again, move and restyle the viewer, and save an output of the run it names. When it needs a decision, it asks you in a dialog that says an AI agent is asking, and closing the dialog declines. It uses files you opened in the app only after you confirm them in a dialog that lists them. It loads data from a web address only after you allow that address, the viewer gets that one file and not a redirect, and for a ZARRo store the dialog names the store's address, under which ZARRo then reads without following a redirect. It changes only how the viewer shows images, never their data or position, it never removes what the viewer shows unless the dialog says so, and it cannot capture the viewer or save images from it. When you use the page yourself, a request the agent already started does nothing more, and before it uses its files or the results of its latest run again it asks you in one dialog that names them and what that run was given, its files and the address it read; declining releases them. A dialog names what it asks about as it is when it opens, and if that changes before you allow it, it shows the change in place and asks again; loading the same example again is no change, and on the third change the dialog closes as declined. Escape, the close button and a click beside the dialog all decline, also after it showed a change. After you allow it, the agent gets that run's report and outputs exactly as the run ended, even if the page shows other results by then. Opening other files, picking an example or a handoff releases them at once, so it never runs on or reports an earlier examination by mistake. It can read what the viewer shows at any time, as you see it. Each app's Privacy dialog says what such an agent can read and do. Browsers without WebMCP load none of this. No browser enables WebMCP by default yet: Chrome offers it behind a testing flag, and each catalogue can hold an origin trial token for its host.

  Automation contracts can mark a parameter `required: true`. Easy MP2RAGE's acquisition values, QSMbly's echo times and field strength and micro-sam's prompts are now required, and the desktop contract schema and NeuroFlow tools accept and publish the mark.

- Updated dependencies [f316dac]
- Updated dependencies [63d3f6c]
- Updated dependencies [dce0e7f]
- Updated dependencies [94d6e09]
  - @neurodesk/runtime-support@0.10.0
  - @neurodesk/lcmodel@0.9.20261124
  - @neurodesk/webapp-components@0.29.0

## 0.8.20261119

### Patch Changes

- Updated dependencies [3db69e4]
  - @neurodesk/webapp-components@0.28.1
  - @neurodesk/lcmodel@0.8.20261119
  - @neurodesk/runtime-support@0.9.27

## 0.8.20261113

### Patch Changes

- Updated dependencies [3ae3eb4]
- Updated dependencies [3f0eab6]
- Updated dependencies [9312d3a]
  - @neurodesk/webapp-components@0.28.0
  - @neurodesk/runtime-support@0.9.26
  - @neurodesk/lcmodel@0.8.20261113

## 0.8.20261111

### Patch Changes

- Updated dependencies [d643e8d]
- Updated dependencies [3beb743]
- Updated dependencies [a2675b9]
- Updated dependencies [8fca61b]
- Updated dependencies [83f5bb1]
- Updated dependencies [65a2e2b]
  - @neurodesk/webapp-components@0.27.0
  - @neurodesk/lcmodel@0.8.20261111
  - @neurodesk/runtime-support@0.9.25

## 0.8.20261109

### Patch Changes

- Updated dependencies [6ca6f49]
  - @neurodesk/webapp-components@0.26.0
  - @neurodesk/lcmodel@0.8.20261109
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
  - @neurodesk/lcmodel@0.8.20261108
  - @neurodesk/runtime-support@0.9.23

## 0.8.20261104

### Patch Changes

- Updated dependencies
  - @neurodesk/webapp-components@0.24.0
  - @neurodesk/lcmodel@0.8.20261104
  - @neurodesk/runtime-support@0.9.22

## 0.8.20261103

### Patch Changes

- Updated dependencies [491c3ce]
  - @neurodesk/webapp-components@0.23.0
  - @neurodesk/lcmodel@0.8.20261103
  - @neurodesk/runtime-support@0.9.21
- Updated dependencies [8e9346d]
- Updated dependencies [239dedd]
  - @neurodesk/webapp-components@0.22.4
  - @neurodesk/lcmodel@0.8.20261103
  - @neurodesk/runtime-support@0.9.20

## 0.8.20261031

### Patch Changes

- Updated dependencies [d8ac48c]
- Updated dependencies [b84a269]
  - @neurodesk/runtime-support@0.9.19
  - @neurodesk/webapp-components@0.22.3
  - @neurodesk/lcmodel@0.8.20261031

## 0.8.20261027

### Patch Changes

- Updated dependencies
  - @neurodesk/webapp-components@0.22.2
  - @neurodesk/lcmodel@0.8.20261027
  - @neurodesk/runtime-support@0.9.18
- Updated dependencies
  - @neurodesk/webapp-components@0.22.1
  - @neurodesk/lcmodel@0.8.20261027
  - @neurodesk/runtime-support@0.9.17

## 0.8.20261025

### Patch Changes

- Updated dependencies [74b9c63]
  - @neurodesk/runtime-support@0.9.16
  - @neurodesk/lcmodel@0.8.20261025
- Updated dependencies [99037b6]
  - @neurodesk/runtime-support@0.9.15
  - @neurodesk/lcmodel@0.8.20261025

## 0.8.20261024

### Patch Changes

- Updated dependencies [bd5f3a8, 0066f60]
  - @neurodesk/webapp-components@0.22.0
  - @neurodesk/lcmodel@0.8.20261024
  - @neurodesk/runtime-support@0.9.12
- Updated dependencies [941884c]
- Updated dependencies [a028e96]
- Updated dependencies [650ce5f]
- Updated dependencies [343c256]
- Updated dependencies [941884c]
  - @neurodesk/webapp-components@0.21.0
  - @neurodesk/lcmodel@0.8.20261024
  - @neurodesk/runtime-support@0.9.11
- Updated dependencies [3a7e5bb]
- Updated dependencies [72cbb8d]
  - @neurodesk/webapp-components@0.20.0
  - @neurodesk/lcmodel@0.8.20261024
  - @neurodesk/runtime-support@0.9.10
- Updated dependencies [3fc9cf2]
  - @neurodesk/webapp-components@0.19.1
  - @neurodesk/lcmodel@0.8.20261024
  - @neurodesk/runtime-support@0.9.9
- Updated dependencies
  - @neurodesk/webapp-components@0.21.1
  - @neurodesk/lcmodel@0.8.20261024
  - @neurodesk/runtime-support@0.9.14
- Updated dependencies [328cb77]
  - @neurodesk/webapp-components@0.20.1
  - @neurodesk/lcmodel@0.8.20261024
  - @neurodesk/runtime-support@0.9.13
- Updated dependencies [14a8b29]
- Updated dependencies [941884c]
  - @neurodesk/webapp-components@0.20.0
  - @neurodesk/lcmodel@0.8.20261024
  - @neurodesk/runtime-support@0.9.12
- Updated dependencies
  - @neurodesk/webapp-components@0.19.3
  - @neurodesk/lcmodel@0.8.20261024
  - @neurodesk/runtime-support@0.9.11
- Updated dependencies
  - @neurodesk/webapp-components@0.19.2
  - @neurodesk/lcmodel@0.8.20261024
  - @neurodesk/runtime-support@0.9.10

## 0.8.20261022

### Patch Changes

- e4ed5fc: Correct spectroscopy voxel boundary weights when measuring tissue fractions on a T1 image. Use a 6 x 6 x 6 sampling grid and symmetric quadrature weights of one half per face axis, one quarter on edges and one eighth on corners. This removes the old five-sample centre-plane bias and prevents moving it to other offsets when switching to six samples. A normalized-coordinate tolerance of 1e-10 absorbs affine roundoff; arbitrary oblique geometry still has finite-sampling error. The T1 browser reference includes the new weights and retains the corrected water calibration.
- Correct tissue and alpha concentrations by undoing LCModel's water and metabolite attenuation factors in the proper direction. Tissue correction now uses the fitted MEGA-PRESS water attenuation of 0.43 instead of the standard 0.7. With standard defaults, corrected concentrations increase by 1/0.49; the underlying LCModel fits are unchanged.
- Updated dependencies [d32b485]
  - @neurodesk/webapp-components@0.19.0
  - @neurodesk/lcmodel@0.8.20261022
  - @neurodesk/runtime-support@0.9.8

## 0.8.20261020

### Patch Changes

- Updated dependencies
  - @neurodesk/runtime-support@0.9.7
  - @neurodesk/lcmodel@0.8.20261020
- Updated dependencies [c865c0c]
  - @neurodesk/webapp-components@0.17.1
  - @neurodesk/lcmodel@0.8.20261020
  - @neurodesk/runtime-support@0.8.2
- Updated dependencies [a36fde4]

  - @neurodesk/webapp-components@0.18.0
  - @neurodesk/lcmodel@0.8.20261020
  - @neurodesk/runtime-support@0.9.5

- Updated dependencies [14db080]

- Updated dependencies [03261d0]

- Updated dependencies [c865c0c]

  - @neurodesk/webapp-components@0.17.0
  - @neurodesk/lcmodel@0.8.20261020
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

  - @neurodesk/webapp-components@0.16.0
  - @neurodesk/runtime-support@0.8.0
  - @neurodesk/lcmodel@0.8.20261020

- Updated dependencies [d1fa022]

  - @neurodesk/webapp-components@0.16.3
  - @neurodesk/runtime-support@0.9.3
  - @neurodesk/lcmodel@0.8.20261020

- Updated dependencies [4b40da1]

  - @neurodesk/webapp-components@0.17.0
  - @neurodesk/lcmodel@0.8.20261020
  - @neurodesk/runtime-support@0.9.4

  - @neurodesk/webapp-components@0.16.3
  - @neurodesk/runtime-support@0.9.3
  - @neurodesk/lcmodel@0.8.20261020

- Updated dependencies [a36fde4]

- Updated dependencies

- Updated dependencies

  - @neurodesk/webapp-components@0.17.0
  - @neurodesk/lcmodel@0.8.20261020
  - @neurodesk/runtime-support@0.8.1

- Updated dependencies

  - @neurodesk/webapp-components@0.18.0
  - @neurodesk/lcmodel@0.8.20261020
  - @neurodesk/runtime-support@0.8.2

- Updated dependencies
  - @neurodesk/runtime-support@0.9.5
  - @neurodesk/webapp-components@0.17.1
  - @neurodesk/lcmodel@0.8.20261020
- Updated dependencies [4b40da1]

- Updated dependencies
  - @neurodesk/webapp-components@0.17.2
  - @neurodesk/runtime-support@0.9.6
  - @neurodesk/lcmodel@0.8.20261020
- Updated dependencies [14db080]

## 0.8.20261019

### Patch Changes

- Updated dependencies [af2e8db]

- Updated dependencies [b3404ec]

  - @neurodesk/webapp-components@0.16.3
  - @neurodesk/lcmodel@0.8.20261019
  - @neurodesk/runtime-support@0.9.3

- Updated dependencies [da2584b]
  - @neurodesk/runtime-support@0.9.2
  - @neurodesk/lcmodel@0.8.20261019

## 0.8.20261018

### Patch Changes

- Updated dependencies [7c0d201]

  - @neurodesk/webapp-components@0.16.2
  - @neurodesk/lcmodel@0.8.20261018
  - @neurodesk/runtime-support@0.9.1

- Updated dependencies

- Updated dependencies [46935f7]

  - @neurodesk/runtime-support@0.9.0
  - @neurodesk/webapp-components@0.16.1
  - @neurodesk/lcmodel@0.8.20261018

- Updated dependencies [ea2a6d2]

- Updated dependencies [0511cd7]

- Updated dependencies [a07f659]

- Updated dependencies [3329c39]

  - @neurodesk/webapp-components@0.16.0
  - @neurodesk/runtime-support@0.8.0

- Updated dependencies [b67e4e9]

  - @neurodesk/runtime-support@0.7.2
  - @neurodesk/webapp-components@0.15.1
  - @neurodesk/lcmodel@0.8.20261018

- Updated dependencies [b68209b]

  - @neurodesk/webapp-components@0.15.0
  - @neurodesk/runtime-support@0.7.1
  - @neurodesk/lcmodel@0.8.20261018

- Updated dependencies [67a5a8f]

- Updated dependencies [b8b37d6]

- Updated dependencies [2ae93ae]

- Updated dependencies [ccb2970]

  - @neurodesk/runtime-support@0.7.0
  - @neurodesk/webapp-components@0.14.4
  - @neurodesk/lcmodel@0.8.20261018

- Updated dependencies [67a5a8f]

  - @neurodesk/runtime-support@0.7.0
  - @neurodesk/webapp-components@0.14.4
  - @neurodesk/lcmodel@0.8.20261018

- Updated dependencies [b67e4e9]
  - @neurodesk/runtime-support@0.7.2
  - @neurodesk/webapp-components@0.15.1
  - @neurodesk/lcmodel@0.8.20261018

## 0.8.20261017

### Patch Changes

- Updated dependencies [b547d52]
  - @neurodesk/webapp-components@0.14.3
  - @neurodesk/lcmodel@0.8.20261017
  - @neurodesk/runtime-support@0.6.4

## 0.8.20261016

### Patch Changes

- Persist checksum-verified model and example caches across browser restarts. Bind runtime caches to each document’s checksum manifest to avoid reusing bytes from a different deployment.

- Updated dependencies

  - @neurodesk/webapp-components@0.14.2
  - @neurodesk/runtime-support@0.6.3
  - @neurodesk/lcmodel@0.8.20261016

- Updated dependencies [7443048]

  - @neurodesk/webapp-components@0.14.1
  - @neurodesk/lcmodel@0.8.20261016
  - @neurodesk/runtime-support@0.6.2

- Updated dependencies [7443048]
  - @neurodesk/webapp-components@0.14.1
  - @neurodesk/lcmodel@0.8.20261016
  - @neurodesk/runtime-support@0.6.2

## 0.8.20261015

### Patch Changes

- Updated dependencies [c74b26f]

  - @neurodesk/runtime-support@0.6.1
  - @neurodesk/lcmodel@0.8.20261015

- e59305a: A Siemens session folder that holds the averaged (`_ave`) and unaveraged series of one acquisition beside its water-unsuppressed (`_water_off`) series now pairs that water reference with both spectra. Before, the second spectrum stopped the folder pairing, so the spectrum was fitted without water and the water series was listed as unpaired. The water series pairs only with spectra of the same study and protocol (series description without the series number and suffix).

  Series prefixes are checked against DICOM SeriesNumber or the supported
  `sub-SUBJECT-SERIES-` folder convention, preserving numeric protocol parameters.
  Sharing refuses different known VOI geometry. Missing geometry leaves a
  protocol-matching heuristic; the site's private acquisition has not been tested.

- Updated dependencies [e59305a]

  - @neurodesk/lcmodel@0.8.20261015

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
  - @neurodesk/lcmodel@0.8.20261015

- Updated dependencies [dcc74e7]
  - @neurodesk/runtime-support@0.6.0
  - @neurodesk/webapp-components@0.14.0
  - @neurodesk/lcmodel@0.8.20261015

## 0.8.20261014

### Patch Changes

- fc978bd: A user's basis file without a field strength or echo time is now named as the file missing it, instead of saying the data do not record it.

- Updated dependencies [fc978bd]

- Updated dependencies [27c9549]

- Updated dependencies [850e642]

- Updated dependencies [ad92e2f]
  - @neurodesk/lcmodel@0.8.20261014
  - @neurodesk/runtime-support@0.5.0
  - @neurodesk/webapp-components@0.13.0

## 0.8.20261013

### Patch Changes

- Keep accompanying anatomical images optional when importing spectroscopy folders. Skip unusable images with a warning, offer None when choosing a series, and clear previous anatomy when skipping. Automation uses only its explicit T1 input and never waits for the graphical series chooser.

  - @neurodesk/lcmodel@0.8.20261013

- Invalidate measured tissue correction and map downloads when replacement anatomy is adopted, before waiting for viewer presentation.

- 36d64d0: Reject imports that mix LCModel RAW and vendor spectra before replacing the current session or fit. Continue allowing RAW spectra with anatomical images.

- Finish the progress indicator and hide cancellation when automation preparation fails. Show the input error or Cancelled while preserving the loaded session.

- Updated dependencies

- 36d64d0: Reject imports that mix LCModel RAW and vendor spectra before replacing the current session or fit. Continue allowing RAW spectra with anatomical images.

  - @neurodesk/lcmodel@0.8.20261013

- Invalidate measured tissue correction and map downloads when replacement anatomy is adopted, before waiting for viewer presentation.

  - @neurodesk/lcmodel@0.8.20261013

- Updated dependencies
  - @neurodesk/lcmodel@0.8.20261013

## 0.8.20261012

### Minor Changes

- Show anatomical images immediately and display the tissue segmentation with the spectroscopy voxel. Add a separate water-reference upload for the selected dataset, preserve usable data after failed imports, and separate anatomical and spectroscopy series in mixed session folders. Load the image viewer with the page to avoid a deferred module fetch after a deployment.

### Patch Changes

- 5cc60db: Messages that let a site diagnose a failure from the technical log alone:

  - Every loaded dataset logs the parameters the fit relies on (sequence, field,
    TE, TR) and where its voxel is, or, for a GE P-file whose header does not
    make a voxel box, the header values it was built from.
  - A DICOM folder without a spectrum is reported once, with what it is
    (series, description, modality, image type, storage class, pixel data).
  - LCModel's diagnostics are explained: MYBASI 10 names the basis set's and
    the data's echo times; information lines say the fit is unaffected.
  - Tissue correction logs the T1's data type, scaling and qform/sform codes,
    the browser and WebGPU adapter, and why a large T1 goes to the CPU.

- Reject fit requests without spectroscopy from the supplied inputs before changing a loaded session. Preserve editing overrides and acquisition metadata when adding RAW water references. Keep invalid or cancelled interactive uploads and automation requests from replacing resident inputs, settings or downloads. Display anatomy and tissue images from the Results sidebar and retain independent voxel visibility.

- Updated dependencies [5cc60db]

- Updated dependencies

  - @neurodesk/lcmodel@0.8.20261012
  - @neurodesk/webapp-components@0.12.3
  - @neurodesk/runtime-support@0.4.3

  - @neurodesk/lcmodel@0.8.20261012

- Updated dependencies

  - @neurodesk/lcmodel@0.8.20261012
  - @neurodesk/webapp-components@0.12.3
  - @neurodesk/runtime-support@0.4.3

- Updated dependencies
  - @neurodesk/lcmodel@0.8.20261012

## 0.7.20261012

### Patch Changes

- Cache Siemens DICOM study and patient identifiers once per dataset during water pairing. Repeated subject names keep the same identity checks without reparsing spectroscopy data for every candidate.

- b968db1: Siemens VE spectroscopy DICOMs whose `(7FE1,1010)` element has no
  `SIEMENS CSA NON-IMAGE` private-creator label are recognised as spectra
  again, as the reader always accepted them.

- 8321cb9: Tissue correction now works for GE P-files and for high-resolution T1 images.

  - GE P-files record the voxel: its centre and size (`user8-13`) and the
    prescription plane (`tlhc`, `trhc`, `brhc`) in the image header. The reader
    now builds the voxel affine from them as spec2nii does, so a GE dataset can
    be segmented and measured on its T1 instead of reporting that the format
    does not record where the voxel is.
  - MindMap's WebGPU and WebGL2 modules have a fixed 768 MiB heap and ran out of
    memory on T1s larger than its 256³ grid (0.8 mm isotropic, GE's 512 x 512
    BRAVO), which surfaced as "the mindmap module exited cleanly but wrote no
    output". Those T1s now segment on the threaded CPU module, and a failed GPU
    run is retried there.
  - Philips spectra converted to NIfTI-MRS by spec2nii keep their `_act` and
    `_ref` names; the water reference now pairs with its spectrum in every
    format, not only SDAT/SPAR, so these datasets are water-scaled and can be
    tissue-corrected.

- Reject named Siemens DICOM water candidates when recorded study or patient identifiers conflict. Explicit filename matches remain available when identifiers are absent; arbitrary-series fallback still requires the same nonempty StudyInstanceUID. Limit the GE residual-water phasing description to multi-coil, unedited data processed by the PRESS pipeline.

- Classify Philips SDAT water references with the shared naming rule. `_water_off`, `_nows`, `_wref` and `_h2o` now pair with their spectrum instead of being loaded as additional metabolite datasets.

- Updated dependencies [8321cb9]

  - @neurodesk/lcmodel@0.7.20261012

- 1ce9fe7: Fix three failures reported from multi-site data:

  - Water references pair with `<stem>_act` and `<stem>_ws` spectra in every format, not only SDAT/SPAR, so spec2nii's conversions of Philips data (`_act`/`_ref`) are water-scaled. `_water_off` and `_nows` name a water reference. Unmatched Siemens DICOM series pair only when there is one spectrum and one water series in the folder, their nonempty StudyInstanceUIDs match, and their recorded PatientIDs do not disagree. Unmatched single-file inputs stay separate. DICOM series without spectroscopy data are skipped instead of counted as datasets.
  - NIfTI-MRS converted from GE data (`Manufacturer` GE) is phased on the residual water as GE P-files are (`run_pressproc_GEauto`), instead of being left about 60 degrees out of phase.
  - When MindMap fails on the GPU, the technical log shows the module's own output and the voxel is segmented on the CPU instead.

- Updated dependencies [1ce9fe7]

- Updated dependencies [1ce9fe7]
  - @neurodesk/lcmodel@0.7.20261012

## 0.7.20261010

### Minor Changes

- Accept same-session T1 NIfTI and DICOM for offline MindMap CPU tissue correction. Measure each dataset's voxel on shared maps and save the voxel masks, maps and segmentation provenance. Share voxel geometry with the app, align MindGrab at 0.1.20260925 and check the command line against forced-CPU app downloads on the defaced Philips T1.

### Patch Changes

- Updated dependencies

  - @neurodesk/webapp-components@0.12.2
  - @neurodesk/runtime-support@0.4.2
  - @neurodesk/lcmodel@0.7.20261010

  - @neurodesk/lcmodel@0.7.20261010
  - @neurodesk/runtime-support@0.4.1
  - @neurodesk/webapp-components@0.12.1

- Updated dependencies

  - @neurodesk/webapp-components@0.12.2
  - @neurodesk/runtime-support@0.4.2
  - @neurodesk/lcmodel@0.7.20261010

- Updated dependencies
  - @neurodesk/lcmodel@0.7.20261010
  - @neurodesk/runtime-support@0.4.1
  - @neurodesk/webapp-components@0.12.1

## 0.6.20261010

### Patch Changes

- Updated dependencies
  - @neurodesk/runtime-support@0.4.1
  - @neurodesk/webapp-components@0.12.1
  - @neurodesk/lcmodel@0.6.20261010

## 0.6.20261009

### Minor Changes

- e716626: Add the `lcmodel` command line. `lcmodel SPECTRUM [WATER ...] OUTPUT_DIR` runs the web app's fit operation in Node: FID-A preprocessing, the recommended or chosen basis set, and the LCModel fit, with the same WebAssembly module and every automation option. It reads the app's formats (twix, RDA, DICOM, P-file, SDAT/SPAR, NIfTI-MRS, Bruker, LCModel .RAW) and writes the app's downloads under the same names. Several datasets are fitted into the app's group tables. The app and the command line share one workflow module, so they make the same choices. Portable archives for Linux x64 and Windows x64 and a signed macOS installer include all 25 basis sets and run offline. Their release check requires every download on every example to match the web app's byte for byte. Tissue correction takes entered fractions; segmenting a T1 needs the web app until #203.

  The app's automation now applies `frequencyMHz` and `dwellTimeMs` to an LCModel .RAW; before, the file's own values replaced them as it loaded. A .RAW whose `$SEQPAR` names MEGA-PRESS is now fitted as a difference spectrum (mega-press-3 with the co-edited macromolecule model), as its recommended basis set already assumed; `edited: false` fits it as an unedited spectrum. The app version in reports now comes from the app's package.json.

### Patch Changes

- Updated dependencies [66bf9e9]

- Updated dependencies [501ea0c]

- Updated dependencies [e716626]

- Updated dependencies [64ffefa]
  - @neurodesk/webapp-components@0.12.0
  - @neurodesk/lcmodel@0.6.20261009
  - @neurodesk/runtime-support@0.3.0

## 0.5.20261007

### Patch Changes

- Updated dependencies [22aa4bf]

  - @neurodesk/webapp-components@0.11.1
  - @neurodesk/runtime-support@0.2.1

- Updated dependencies

  - @neurodesk/webapp-components@0.11.0
  - @neurodesk/runtime-support@0.2.0

- Fix NIfTI-MRS preprocessing for singleton coil and dynamic dimensions, and preserve echo and repetition times in milliseconds through fitting and export. Add an openly licensed PRESS NIfTI-MRS example with a water reference and a reproducible conversion recipe.

  - @neurodesk/lcmodel@0.3.2

- Updated dependencies [70f2770]

  - @neurodesk/webapp-components@0.10.2

- Updated dependencies

  - @neurodesk/lcmodel@0.3.2

- Updated dependencies [70f2770]
  - @neurodesk/webapp-components@0.10.2

## 0.5.20261005

### Patch Changes

- Shade the ppm window a MEGA-PRESS fit leaves out (1.95-1.2 ppm with the co-edited macromolecule model) and label it "not fitted", and draw the data through it. LCModel writes no points there, so the app rebuilds that stretch from the .RAW file it fitted, with LCModel's shift and phase, and leaves it empty if the rebuild does not reproduce LCModel's data.

## 0.5.20261004

### Patch Changes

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

## 0.5.20261003

### Minor Changes

- The sidebar results table fits its four columns: a select switches the last one between the ratio and the tissue-corrected value, and long combination names wrap after "+". Typing a tissue fraction and clicking a Download button straight away no longer loses the click: the shared result list keeps unchanged rows when it re-renders.

- dd05295: Separate GABA from co-edited macromolecules in MEGA-PRESS fits, and add basis sets. By default the fit now models the macromolecule signal at 3.0 ppm (MM3co) that GABA editing co-edits, tied to the macromolecule peak at 0.915 ppm as Zöllner et al. (2022) recommend, fits edited data from 4.2 to 0.5 ppm without 1.2 to 1.95 ppm (as Osprey does), and reports GABA, MM3co and GABA+ with %SD. Results lead with GABA+, the robust number; GABA and MM3co are marked as model-dependent in the table and the CSV. The previous analysis (LCModel's mega-press-3, 4.2 to 1.95 ppm, GABA reported as GABA+) stays available as the macromolecule model "None" in the LCModel settings and as the automation parameter `macromoleculeModel`. New basis sets: MEGA-PRESS at TE 80 ms, with and without macromolecule suppression (edit-OFF at 1.5 ppm, always fitted without MM3co), and PRESS and semi-LASER sets simulated with real refocusing pulse shapes across the voxel, which the app now prefers to the ideal-pulse set with the same parameters.

- 0ac9cec: Fit groups of datasets and print a report of every fit. Dropping several acquisitions, or choosing a folder of subjects, fits them one after the other with the same settings, each with its recommended basis set unless a chosen library set suits all of them or a .BASIS file was dropped. A dataset that fails, or a file that cannot be read, is listed with its error and the rest continue; the footer × stops the run and keeps the finished fits. The group table in the viewer lists each dataset's concentrations or ratios with %SD and the FID-A and LCModel quality numbers; selecting a dataset shows its fit. It downloads as a long CSV (one row per dataset and metabolite, with unit and ratio reference on every row), a wide CSV and a zip of reports. Each fit has a self-contained, printable HTML report in place of LCModel's PostScript page. Spectra in separate subject folders now pair with the water reference in their own folder, and the `fit-group` automation operation returns the group table and the reports. New example: Osprey's two-subject Philips PRESS data.

- a5c4f7d: Fit unedited spectra with a widened line-broadening prior (DESDT2 2, RFWBAS 80) by default. With the app's narrow-line FID-A basis sets, LCModel's default priors scale water-referenced concentrations 8-15 % low: 13 % below the known concentrations of synthetic spectra, and below spant's ABfit with the same basis on the same files. The widened prior recovers the synthetic concentrations to 1 % and agrees with spant within about 5 %; it applies with or without a water reference, so ratios and concentrations come from the same fit. MEGA-PRESS difference fits keep LCModel's values. "LCModel defaults" in the LCModel settings, and the automation parameter `lineBroadening`, restore LCModel's own priors. Groups, reports and fits now work together: the group table, both group CSVs and the printable report record the macromolecule model, the line-broadening prior and, when a dataset was corrected, its tissue fractions and tissue-corrected concentrations; MEGA-PRESS datasets in a group follow the macromolecule model setting; a group run with a T1 measures each dataset's own voxel on it; and GABA+ is alpha-corrected under the co-edited macromolecule model.

- 030dfcb: Add tissue-corrected concentrations. The readers now take the voxel's position, size and orientation from Siemens twix, DICOM and RDA, Philips SPAR and NIfTI-MRS headers (spec2nii's conventions). An optional T1 from the same session is segmented in the browser with MindMap's partial-volume maps, the voxel is drawn on it in a new Voxel view, and its grey matter, white matter and CSF fractions, or fractions typed in from another tool, correct the water-scaled concentrations as in Gasparovic et al. 2006 with Osprey's constants (alpha-corrected GABA and Glx for edited data). The table gains a tissue-corrected column; downloads add the corrected CSV, the inputs as JSON, the voxel mask and the tissue maps. A new example pairs Osprey's Philips PRESS data with its defaced T1.

### Patch Changes

- Updated dependencies

  - @neurodesk/webapp-components@0.8.0

- Updated dependencies [0ac9cec]
  - @neurodesk/lcmodel@0.3.1

## 0.4.20261003

### Minor Changes

- Edited MEGA-PRESS from GE P-files and Philips SDAT. Neither format records editing, so the app compares alternate transients (the editing pulse nearly erases NAA in edit-ON), splits them into edit-OFF and edit-ON, and runs FID-A's MEGA-PRESS pipeline; a switch under the dataset overrides the detection. The Philips path matches FID-A run in Octave. Adds Osprey's Philips MEGA-PRESS example. The basis section now has a visible drop zone for your own .BASIS file, and a user basis that names no sequence can be used for edited data, with a warning.

## 0.3.20261002

### Minor Changes

- Six more FID-A basis sets: PRESS at 1.5 T (TE 35 and 144 ms), STEAM at 1.5 T (TE 20 ms), and at 3 T PRESS TE 80 ms, STEAM TE 8 ms and semi-LASER TE 35 ms. The library now has fifteen sets plus the MEGA-PRESS difference set, and the recommendation picks among them. The app also publishes a typed automation contract (`fit`): preprocess and fit with a library or supplied basis set, returning the concentrations, LCModel's outputs and FID-A's report.

## 0.2.20261002

### Minor Changes

- e93c19a: GABA-edited MEGA-PRESS: FID-A's `run_megapressproc_auto` (coil combination, removal of bad averages, drift correction per subspectrum, alignment of edit-ON to edit-OFF; agrees with FID-A in GNU Octave to within 1e-7 Hz) and an LCModel fit of the difference spectrum with LCModel's MEGA-PRESS analysis (`sptype='mega-press-3'`). A new difference basis set (3 T, TE 68 ms) was simulated with FID-A's shaped 14 ms editing pulses, which reproduce the near-complete loss of the NAA singlet in the edit-ON scan that LCModel uses as its reference. The basis recommendation pairs edited data only with the difference basis and never offers it for unedited data. A Siemens MEGA-PRESS example (FID-A's, de-identified) gives GABA+/(NAA+NAAG) of 0.15 with 9 % SD; the edit-OFF spectrum is a separate download.

### Patch Changes

- Updated dependencies [e93c19a]
  - @neurodesk/lcmodel@0.3.0

## 0.1.20260930

### Minor Changes

- bd01a6a: New app: LCModel preprocesses single-voxel MR spectroscopy with FID-A and fits it with LCModel, both as Rust ports compiled to WebAssembly. It reads Siemens twix, GE P-files, Siemens RDA and DICOM, Philips SPAR/SDAT, NIfTI-MRS, Bruker and LCModel .RAW files and pairs each spectrum with its water reference. FID-A's automatic pipelines combine coils, remove bad averages, correct drift by spectral registration and, for SPECIAL, combine the ISIS subspectra; they agree with FID-A in GNU Octave to within 10^-5 Hz. The LCModel port writes the same .TABLE and .COORD numbers as the Fortran on LCModel's test case. Nine basis sets simulated with FID-A (PRESS, STEAM, semi-LASER and SPECIAL at 1.5, 3 and 7 T) are offered; the app recommends the one that matches the data's field strength, sequence and echo time and explains any mismatch, or takes the user's own .BASIS file. Results are a fit plot, per-metabolite curves, the concentration table and downloads of the LCModel files.

### Patch Changes

- Updated dependencies [bd01a6a]
  - @neurodesk/lcmodel@0.2.0
