# samsrf

## 0.8.20261230

### Patch Changes

- 8f21232: Publish Example Data Wave 2 bundles to Hugging Face (`neurodeskorg/webapps@6f80d6d7790bc000afe0b6e59d165cd7d8b60730`), wire 69 real-measured example bundles across 65 webapps with 207 offline attribution files (`README.md`, verbatim `LICENSE`, `NOTICE.txt`), clear `plasmid-verify` from `registry/upload-only.json`, mirror 12 formerly online-only dental publisher examples into the offline asset lock, and update example hydration, concurrency guards, and disclosures across 15 apps (`cbct-qa`, `ceph-3d`, `cbct-ceph`, `pa-ceph`, `smile-design`, `canal-tracer`, `dental-film-ruler`, `cbct-panorama`, `implant-planner`, `canal-curvature`, `bone-level`, `mandible-indices`, `surfannotate`, `cryo-em`, and `study-deidentify`).
- 7bb26bb: Add local folder mounts across the shared shell and imaging apps:

  - **Phase 1 (Shared read-only local folders):** Add `@neurodesk/webapp-components/local-mounts` with read-only File System Access API mounting (`showDirectoryPicker`) and `<input webkitdirectory>` snapshot fallback, opt-in IndexedDB handle persistence with `BroadcastChannel` synchronization, a shared **Folders** action in the app bar (with the Menu breakpoint raised to 1240 px so titles remain legible), a **Local folders…** entry in `nd-example-selector`, and `local_mounts: disabled` registry policy enforcement for Study De-identify.
  - **Phase 2 (Result save-back):** Add `Save to local folder` in `nd-result-list` using the downloadable `result.file` (never `handoffFile`), synchronous single-gesture `readwrite` elevation, origin-wide export locking, companion-stem collision pairing, and orphan-free cleanup on abort or error.
  - **Phase 3 (Direct handle integrations):** Add direct local OME-Zarr browsing and chunk streaming in ZARRo, mounted-folder export targets with origin export leases in OME-Zarr Converter and SamSrf, and Save-to-folder export in DICOM View.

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
  - @neurodesk/samsrf@0.8.20261230

## 0.8.20261216

### Minor Changes

- a1885c1: - Add customisable per-map lower and upper colour-scheme scale bounds in the **Colours** panel (with one-sided or two-sided overrides, clamping of passing values outside the bounds to the scheme ends, legend/location feedback, and persistence in `localStorage` and `SamSrf_defaults.json`).
  - Add in-browser **Batch** analysis mode for multi-participant and multi-session study folders (supporting flat, BIDS-like, and mixed 1/2/3-session layouts, **One job per session** vs **Combine sessions per participant** with collision-safe bilateral pairing, run filtering, manual queue snapshots, per-job failure isolation, cancel/resume, in-viewer inspection, flat batch ZIP export, and optional direct folder saving via File System Access).
- 76dd2b0: Add customisable colour schemes, hemisphere-mirrored polar-angle colour wheels, and direct bilateral cortical surface support to SamSrf.

  - **`@neurodesk/samsrf/bilateral`**: add pure bilateral assembly helpers (`combineMeshes`, `combineScalars`, `combineLabels`, `combinePreprocessed`, `splitMaps`, `pairHemisphereRuns`, `nvertLhFromFaces`, `BILATERAL_X_SHIFTS`) matching SamSrf's `samsrf_bilat_srf` convention.
  - **Customisable colour schemes & legends (`apps/samsrf`)**: bundle all 13 upstream SamSrf `41ed1e96` colour tables (9 exact 256-row copies and 4 linearly resampled from 360 rows; defaulting to CVD-friendly `-romao`, `fire`, and `hawaii`), SurfAnnotate palettes (`ybgr`, `rygbp`, `rybc`, `rygbp-ecc`, `rybc-ecc`), and classic palettes; support loading custom RGB(A) tables (`.csv`, `.txt`, `.tsv`, `.lut`, `.cmap`), NiiVue `.json`/`.clut` colormaps, and `SamSrf_defaults.json` round-trip with `localStorage` persistence; add a live colour-scale legend strip with visual-field polar wheel(s) and scalar colour bar.
  - **Hemisphere-mirrored polar wheel**: mirror right-hemisphere polar angles (`θ → 180° − θ`) per vertex so contralateral visual-field locations share identical colours in left, right, and bilateral views, with an optional toggle in the Colours section.
  - **Bilateral surfaces & analyses**: pair `lh` and `rh` runs, `.label` ROIs, and display surfaces directly for `prf` and `rc` analyses (with bilateral toolbar cameras, side-by-side LH/RH polar wheels, split `lh_*`/`rh_*` GIfTI exports alongside `bi_*_lossless.bin`, and bilateral saved-result reload).

- e181c51: Add the Aqil, Knapen & Dumoulin (2021) divisive-normalisation (DN) pRF model (`Divisive_Normalisation: true`, preset `divnorm`) to the SamSrf engine, package, Inspector, and web app. Uses the identifiable formulation `p(t) = (E - Delta * N) / (N + NormConst)` (algebraically equivalent to Aqil et al.'s `(a*E + b)/(c*N + d) - b/d` up to overall GLM `Beta` for `Delta >= 0` with `Delta = b * c / (a * d)` and `NormConst = d / c` in % pRF overlap, extending `Delta` to `Only_Positive: 0` so compression-dominated vertices near `Delta = 0` are not zeroed, with exact zero response on blank frames), cached `(E, N)` search-space generation, Gaussian/DoG fine-fit auto-seeding, exact Inspect time-course replay with linear-regime 2D spatial profile rendering, and full support across Nelder-Mead, Hooke-Jeeves, BOBYQA, Bounded LM, concurrent HRF fitting, and single precision.
- a35238d: Align DoG fine-fit auto-seeding with SamSrf's balanced zero-DC `FitDoG.m` triple (`Centre = Sigma * sqrt(2)`, `Surround = Sigma * 2`, `Delta = 0.5`) when falling back from Gaussian `Sigma`, and enable `Data_Precision: "single"` for reverse-correlation 2D `Prf_Function` fits across the Rust/WASM core, CLI, and web app (including "Use MATLAB fit settings"), while keeping connective-field Gaussian (`Fit_pRF = 1`) fits double-only.
- 98c8824: Fix Hooke-Jeeves fine fitting for compressive spatial summation (`Compressive_Nonlinearity`) and concurrent HRF (`Hrf: "Inf"`), and add opt-in bounded forward-pRF fine-fit optimizers (`Fine_Fit_Optimizer`: `"bobyqa"` and `"bounded-lm"` for BOBYQA-style bounded quadratic approximation after Powell 2009 and variable-projection bounded Levenberg-Marquardt) with fine-fit provenance metadata and UI selector controls.
- 59665d9: Add an interactive SamSrf inspection workspace (`Inspect` view tab and sidebar disclosure) backed by `@neurodesk/samsrf/inspect`:

  - Inspect observed vs. predicted BOLD time series (forward pRF with canonical, subject, custom, or fitted HRF, CSS, and downsampling; CF target vs. peak seed `Vx` with ROI-scoped global-signal correction; RC peak-pixel OLS replay), 2D pRF / CF seed spatial profiles, cross-vertex summary scatters, two-result map comparisons (with circular error for polar angle and physical-unit checks), and CSV time-series export.
  - Load saved SamSrf results (`_maps.zip`, standalone `_lossless.bin`, or loose scalar GIfTI maps with optional `_provenance.json` / `_model.json`) directly without re-running an analysis, and attach matching runs/apertures (or CF seed/template) afterwards to unlock time-series replay.
  - Pick vertices directly on the 3D cortical surface with click-without-drag depth picking and a synchronized vertex marker layer.

- 6a40698: Improve out-of-the-box MATLAB SamSrf parity and workflow hardening: default forward pRF runs to the standard scaled exponential `2D Gaussian` grid (`gaussian`) while keeping `example-gaussian` selectable, add a **Use MATLAB fit settings** action in Advanced settings (`Data_Precision: "single"` for supported models and `Css_Convention: "samsrf"` when CSS is active, with immediate single-precision refusal validation and no-op preservation), prefer stored `nR^2` over raw `R^2` for `Seed_Fine_Fit` quality gating (`buildSeedMatrix`, `qualityRow: 'auto'`), viewer map thresholding (evaluated in float64 to stay consistent with Inspect), and inspector scatters/comparisons (matching MATLAB `samsrf_surf` and row-1 gating while keeping raw `R^2` for Peak R² and R²-vs-ceiling plots), and harden bilateral run preprocessing and provenance to use the paired sorted order returned by `pairHemisphereRuns`.
- ed3f4a9: Add fine-fit seeding (`Seed_Fine_Fit`) and vertex-wise HRF support (`RLat`, `ULat`, `RDisp`, `UDisp`, `AmpRat`, with legacy `R/U` alias) across the Rust/WASM core, `@neurodesk/samsrf` package and CLI (`--seed-maps`, `--seed-map`, vertex-wise `--hrf`, lossless v2), and the SamSrf web app (one-click "Use last results", `_maps.zip`, `_lossless.bin`, loose `.gii`/3D `.nii` maps, bilateral LH+RH pairs, per-parameter seed mapping, and Inspect replay).
- cccf6de: Remove the general "Drop surfaces" input from SamSrf's Data section and expose targeted Connective Fields geometry inputs (`area` and conditional `white` when `Smoothing > 0`) inside the CF controls, keeping optional cortical preview surfaces separate from scientific analysis validation. Automatically save `<prefix>_model.json` (SamSrf analysis parameters) alongside unified `<prefix>_provenance.json` in Output, the `.zip` download, automation artifacts, and the `samsrf` CLI.
- ca885df: Add end-to-end volumetric NIfTI support (4D `.nii`/`.nii.gz` runs and 3D NIfTI ROI masks) across `@neurodesk/samsrf` (library + CLI) and the SamSrf web application: streaming per-run double-precision preprocessing, 3D float32 NIfTI map export, lossless and provenance volume geometry round-trips, NiiVue multiplanar slice viewing with inverse-affine voxel picking and crosshair synchronisation, Inspect voxel `(i, j, k)` / world mm readouts, and typed volumetric automation operations (`prf-volume`, `rc-volume`).

### Patch Changes

- Updated dependencies [76dd2b0]
- Updated dependencies [e181c51]
- Updated dependencies [a35238d]
- Updated dependencies [98c8824]
- Updated dependencies [59665d9]
- Updated dependencies [6a40698]
- Updated dependencies [ed3f4a9]
- Updated dependencies [cccf6de]
- Updated dependencies [ca885df]
  - @neurodesk/samsrf@0.8.20261216

## 0.7.20261124

### Patch Changes

- 94d6e09: In a browser that offers WebMCP, every app registers tools with the browser's built-in AI agent. The agent can read what the app does, load any of its examples, use the files you already opened or ask you to choose others, run any operation and wait for its report, run it again with other settings without asking for the files again, move and restyle the viewer, and save an output of the run it names. When it needs a decision, it asks you in a dialog that says an AI agent is asking, and closing the dialog declines. It uses files you opened in the app only after you confirm them in a dialog that lists them. It loads data from a web address only after you allow that address, the viewer gets that one file and not a redirect, and for a ZARRo store the dialog names the store's address, under which ZARRo then reads without following a redirect. It changes only how the viewer shows images, never their data or position, it never removes what the viewer shows unless the dialog says so, and it cannot capture the viewer or save images from it. When you use the page yourself, a request the agent already started does nothing more, and before it uses its files or the results of its latest run again it asks you in one dialog that names them and what that run was given, its files and the address it read; declining releases them. A dialog names what it asks about as it is when it opens, and if that changes before you allow it, it shows the change in place and asks again; loading the same example again is no change, and on the third change the dialog closes as declined. Escape, the close button and a click beside the dialog all decline, also after it showed a change. After you allow it, the agent gets that run's report and outputs exactly as the run ended, even if the page shows other results by then. Opening other files, picking an example or a handoff releases them at once, so it never runs on or reports an earlier examination by mistake. It can read what the viewer shows at any time, as you see it. Each app's Privacy dialog says what such an agent can read and do. Browsers without WebMCP load none of this. No browser enables WebMCP by default yet: Chrome offers it behind a testing flag, and each catalogue can hold an origin trial token for its host.

  Automation contracts can mark a parameter `required: true`. Easy MP2RAGE's acquisition values, QSMbly's echo times and field strength and micro-sam's prompts are now required, and the desktop contract schema and NeuroFlow tools accept and publish the mark.

- Updated dependencies [dce0e7f]
- Updated dependencies [07673cd]
- Updated dependencies [d6c42f1]
- Updated dependencies [d1c6725]
- Updated dependencies [94d6e09]
  - @neurodesk/webapp-components@0.29.0
  - @neurodesk/samsrf@0.7.20261124

## 0.7.20261120

### Minor Changes

- 4333170: SamSrf results can be downloaded losslessly. Beside the float32 GIfTI maps, the app and the `samsrf` command line write `<prefix>_lossless.bin`: every `Srf.Data` value in float64 (NaN payloads and signed zeros kept), the imaginary parts of a complex SamSrf-convention CSS fit, `Srf.Raw_Data` and the analysed vertices, in a small documented format (`writeLossless`, `readLossless`; README "Lossless export"). Both write the same bytes for the same result, and each provenance JSON names the file and its SHA-256. The app lists it in the results and the zip, and automation returns it as the `lossless` artifact. The validation comparators read it: `compare_ui_cli.py` compares a download's double values and imaginary parts with MATLAB and requires them to equal the engine harness's, and `lossless.py` does the same for one file from the command line. The GIfTI maps, defaults and refusals are unchanged.
- 4333170: The `samsrf` command line takes a subject's HRF fit with `--hrf hrf_*.mat` for `prf` and `rc`. The model's `Hrf` must name that file (`Hrf: "hrf_fit"` reads `hrf_fit.mat`). The kernel is the one the web app builds, `hrf.oldSchool(TR, fP)`, so the maps are the app's byte for byte. The command line refuses a fit not named `hrf_*.mat`, a model that names a fit without `--hrf`, a fit the model does not name, and `--hrf` with `cf`. A missing fit, a file that is not a MAT file and an `fP` that is missing or not four values stop the run before the runs are read. `readAnalysisInputs` reads the fit (`subjectHrf`), `analysisSpec` turns it into `spec.hrf` with the new `subjectHrfKernel`, and `@neurodesk/samsrf/inputs` holds the file-name rules (`isSubjectHrf`, `isSubjectHrfFile`, `subjectHrfName`), which the app now imports instead of keeping its own copies. Runs without a subject fit give the same files as before.

  Automation takes the fit as the optional `subjectHrf` input of `prf` and `rc`, as the Subject HRF field does, and refuses a file not named `hrf_*.mat`.

  On phones and in landscape, the viewer's info line and the collapsed log no longer run past the viewer into the status bar. The site theme's minimum canvas height now applies only to the legacy shells, because the shared workspace's grid already sizes the viewer. At 390 × 844 the info line had ended 13 px below the top of the status bar and the log was hidden.

### Patch Changes

- Updated dependencies [4333170]
- Updated dependencies [4333170]
  - @neurodesk/samsrf@0.7.20261120

## 0.6.20261119

### Patch Changes

- Updated dependencies [3db69e4]
  - @neurodesk/webapp-components@0.28.1
  - @neurodesk/samsrf@0.6.20261119

## 0.6.20261118

### Patch Changes

- Add explicit current, MATLAB AMD and MATLAB Intel arithmetic references. The default preserves existing numerical output; Intel requires double precision. Bind preprocessing and shards to the selected reference, and record it in CLI provenance and browser ZIP downloads. Keep documented hull and norm limitations explicit.
- Updated dependencies
  - @neurodesk/samsrf@0.6.20261118
- fbfb3a4: With the explicit `matlab-amd` arithmetic reference, regress the global signal out of double courses as MATLAB R2023b does in `samsrf_removenoise`: `B = [X ones] \ Y` by column-pivoted QR over every course at once, then `Y - X * B` with each row's rounded products added in column order. The default `current` reference retains the previous normal-equation double path; this QR path is opt-in. On the AMD hosts of the pinned reverse-correlation recordings, every double residual now equals MATLAB's (52,500 of 52,500 values; 8,973 before), and the gate holds them bit for bit instead of within 1e-13 of a course's peak. Courses that the regression leaves as rounding now get MATLAB's maps there. On the pinned SamSrfAnalysis matrix, the double connective-field run with global-signal correction now matches MATLAB in R², Beta and Suppression; only its centroid y0 still differs. With main's reverse-correlation grid, the Node/WASM matrix matches 18 of 24 runs and 160 of 168 maps on the AMD host (157 before); on the Intel host one raw value gains exactness and seven lose it. The rule was chosen from two operation orders on all recorded AMD values, with no separate held-out set; Intel hosts differ.
- Updated dependencies [fbfb3a4]

  - @neurodesk/samsrf@0.6.20261118

- a778fb3: SamSrf draws its maps on FreeSurfer surfaces that end at their faces, as MATLAB's `write_surf` writes them. NiiVue 1.0.0-rc.26 could not read such a surface: it logged the error, the app showed "Ready", and every run then ended with "Cannot read properties of undefined (reading 'layers')" after offering its maps. The viewer now reads every surface with the engine's own reader and draws it from mz3, so it shows the mesh the analysis reads, and a surface that cannot be shown is reported in the status bar. A surface still loading when Clear inputs or another surface replaces it never becomes the shown surface or reports an error: before, the replaced surface could stay on screen, and the next run could end with the same error after offering its maps.

  A model whose `Hrf` names a subject's HRF fit (`hrf_*.mat`) now runs in the app. The app takes the file in a Subject HRF field or from a dropped folder and gives the engine SamSrf's old-school kernel built from the file's `fP`. A file not named `hrf_*.mat` is refused, a malformed one stops the run with its name, and vertex-wise HRF maps are still refused.

  The CSS convention help now says that downloaded maps keep the real parts of SamSrf's complex results, as SamSrf's GIfTI export does.

- b104599: Write MATLAB's NaN in every merged map and exported GIfTI: the negative quiet NaN `0xFFF8000000000000`, `0xFFC00000` in single, which MATLAB R2023b on x86-64 produces for its `NaN` constant and for invalid operations. The engine wrote Rust's positive NaN, so maps that agreed in every value still differed from MATLAB in their NaN bits: the connective-field hull x0 and y0 at one vertex each, and every map of the 11 rejected vertices of the double reverse-correlation Gaussian run. Earlier reports called these signed zeros. Every NaN of the pinned MATLAB recordings is the negative one (a locally recorded prediction followed by a census; no prior Git commit was verified). Against the AMD host of the pinned SamSrfAnalysis source recording, the Node/WASM matrix now matches 17 of 24 runs and 154 of 168 maps (15 and 145 before). A NaN that SamSrf passes on from its input is not covered by the recordings. Intel hosts, the global-signal sum, the double 2D reverse-correlation fits, geometry, and compiled-container and production-interface parity are still open, and both public single-fit refusals remain.
- Updated dependencies [b104599]
  - @neurodesk/samsrf@0.6.20261118
- fcc327c: Return the imaginary parts of SamSrf's complex CSS results. With `Css_Convention: "samsrf"`, a negative predicted response (interpolated apertures dip below zero) makes the CSS objective and the betas complex, and MATLAB saves R², nR², Beta and Baseline with their imaginary parts in `Srf.Data`. `Job.merge` now returns those parts as `imaginary`, in the layout of `maps.data`, and `null` when every result is real. A zeroed R² over a negative noise ceiling gives nR² `-0 + 0i`, as in MATLAB. Exported maps still keep only the real parts, as `samsrf_expand_srf` does, and the default `nonnegative` convention is unchanged. The SamSrfAnalysis matrix runners now pass `Css_Convention: "samsrf"` for forward models, because SamSrf always takes complex CSS powers. Against the AMD host of the pinned SamSrfAnalysis source recording, both CSS runs now equal MATLAB in every real and imaginary `Srf.Data` value and every GIfTI, in both precisions (12 to 15 of 21 vertices differed). The Node/WASM matrix there matches 15 of 24 runs and 145 of 168 maps (13 and 129 before), Chromium gives the same bytes, and pull-request CI now holds every map of that matrix to a frozen outcome. Intel hosts, the global-signal sum, geometry, and compiled-container and production-interface parity are still open, and both public single-fit refusals remain.
- Updated dependencies [fcc327c]
  - @neurodesk/samsrf@0.6.20261118
- 38a8ec8: Preserve the previous convex-hull result when extreme coordinates make its area NaN. Freeze polygon and RC hull output bits and guard the formerly exact CF values in both precisions and reject incomplete hull-area recordings and fractional indices.
- Updated dependencies [38a8ec8]
  - @neurodesk/samsrf@0.6.20261118
- Use MATLAB R2023b's reverse-correlation pixel grid for 2D pRF fits: `linspace(-a, a, n)` is `(2i - (n - 1)) * (a / (n - 1))` with the ends set to `-a` and `a`. A pre-registered recording (round hull-area-1, AMD host) confirmed it on 208 grids, 55 of them where the ends matter. MATLAB's saved 100-pixel matrix grid equals it at every point, where the earlier grid differed at 59 of 100. The double RC Gaussian fits start at the peak pixel, so on the SamSrfAnalysis matrix against source MATLAB they gain MATLAB's `R^2`, `x0` and `y0` in 24 AMD and 23 Intel values at nine vertices, and no value is lost; no other real, imaginary or exported map value changes. Together with MATLAB's NaN (b104599), the double reverse-correlation Gaussian run now equals MATLAB's on the AMD host: the Node/WASM matrix there matches 18 of 24 runs and 157 of 168 maps (17 and 154 before), and 57 maps on Intel (55 before). Convex-hull estimates keep the earlier hull and, in reverse correlation, the earlier grid. MATLAB's stored vertex order and its area and centroid arithmetic match far more recorded values. But on the recordings they lose twelve real-template CF values across both precisions and hosts, and one reverse-correlation `Fwhm` that the earlier evaluation matched, and 2,578 polygon-recording values. So they stay a gated diagnostic, `HullOrder::Stored`, until they lose nothing. MATLAB's `convexHull` area remains unidentified after the round refuted every candidate. The diagnostic stored-order hull keeps a finite centroid where its fitted arithmetic would overflow; production retains the previous overflow behavior.
- Updated dependencies
  - @neurodesk/samsrf@0.6.20261118

## 0.6.20261117

### Patch Changes

- 0826864: Compute double connective-field profiles using MATLAB R2023b's correlation operation order, replacing the dot product of unit-normalized courses. All 4,914 values in 26 unsmoothed reference cases match the recorded AMD results, and the Node/WASM source-MATLAB matrix now matches 13 runs and 129 of 168 maps. The constant-course recording confirms that QR rounding can produce a varying residual after detrending; some recorded constants instead produce zero courses and NaN noise ceilings. Intel agreement, global-signal summation, geometry and compiled-container/production-UI parity remain incomplete. Both public single-fit refusals remain in place.
- Updated dependencies [0826864]
  - @neurodesk/samsrf@0.6.20261117

## 0.6.20261116

### Patch Changes

- 09a13c8: Preserve singleton detrending's offset removal and reject incompatible dimensions in the factored double solver. Preprocessing reference tests now require both fixture directories, complete unique run identities and exact payload byte lengths.
- Updated dependencies [09a13c8]
  - @neurodesk/samsrf@0.6.20261116
- e9db087: Use MATLAB R2023b's `conv` for every HRF convolution (`prf_convolve_hrf`), MATLAB's `corr` for the noise ceiling and for the reverse-correlation `R^2`, and one `[Y ones] \ X` over every aperture pixel for double reverse-correlation profiles, as the single profiles already did. The coarse search, the fitted Beta and Baseline and the reverse-correlation regressors still used a plain in-order sum, the noise ceiling an unscaled Pearson correlation, and double profiles a centred solve, each a last-bit difference. Against the AMD host of the pinned SamSrfAnalysis recording, the Node package API using the committed WASM now gives MATLAB's maps bit for bit in 11 of 22 supported runs (6 before), including every double pRF Gaussian and custom-HRF run, every double noise ceiling, and every double reverse-correlation `R^2` and `Beta`; every double reverse-correlation profile of the pinned reverse-correlation recordings equals MATLAB's on its AMD hosts (75,600 + 28,800 values). Double 2D reverse-correlation fits now sum their squared residuals and `R^2` in MATLAB's `sum` and `mean` orders, as the single fits already did; they still differ from MATLAB. Double convex-hull centroids, double connective-field profiles, CSS through SamSrfAnalysis and every Intel host still differ. The public single RC 2D and CF Gaussian refusals are unchanged.
- 92fc6d2: Detrend, z-score and average time courses as MATLAB R2023b does in `samsrf_gii2srf`. `detrend` now removes the line fitted by one `[linspace(0,1,n)' ones] \ Data` over every vertex of the run, rounded as MKL's `?ormqr` rounds each vertex by its place among them; `zscore` uses MATLAB's `mean` and `sum`; and averaged runs are summed in run order, as `nanmean(Data, 3)` does, even when the noise ceiling also needs the odd and even runs. The previous centred normal equations and odd-plus-even sum moved double courses by up to 1.2e-14. On the AMD host of the pinned SamSrfAnalysis recording, every double and single preprocessed course of the 22 runs whose saved `Srf.Y` is this stage's output now equals MATLAB's (168,000 of 168,000 values; 86,876 before), and the Node/WASM maps equal source MATLAB's in 93 of 168 maps (77 before). The Intel host's MKL rounds the double solve in another order and still differs. Averaging with the noise ceiling over every vertex of a hemisphere needs a third running sum (about 1 GB instead of 671 MB for 134,260 vertices and 250 volumes). The public single RC 2D and CF Gaussian refusals are unchanged.
- Updated dependencies [e9db087]
- Updated dependencies [92fc6d2]
  - @neurodesk/samsrf@0.6.20261116

## 0.6.20261115

### Patch Changes

- 5546dff: Follow MATLAB R2023b's sparse `conv` for kernels of 2-8 taps (input order, every product rounded before it is added, on predictions with fewer than a quarter of their samples nonzero) and double the block for a convolution whose full output is exactly 8 blocks long (4,096 complex or 8,192 real samples). A third pre-registered recording on two AMD hosts held out both: 12 sparse short-kernel courses, where the previous path missed up to 3,766 parts per course, and the exact-8-block courses, where the previous block length missed 251-434. It also confirmed the complex and real thresholds and replayed the previous recording's 12 held-out courses byte for byte. Dense predictions, kernels of 9 taps or more away from exactly 8 blocks, and the public single RC 2D and CF Gaussian refusals are unchanged.
- Updated dependencies [5546dff]
  - @neurodesk/samsrf@0.6.20261115
- 14fa495: Follow MATLAB R2023b's sparse `conv` (fewer than a quarter of the samples nonzero, kernels of 9 taps or more) in which products it rounds before adding: every product for kernels of at most 16 taps, and products near 8 KiB block boundaries when the convolution is longer than 16 KiB. Two pre-registered MATLAB recordings found the rule on discovery courses and confirmed it on held-out ones (12 courses with 13-300 taps, complex and real, every kept output part); the previous port fused every product and missed up to 15,219 parts per course. HRF kernels of 9-16 taps (for a 32 s HRF, repetition times of about 2.1-4 s) change sparse predictions at every length; longer kernels only on convolutions longer than 1,024 complex or 2,048 real samples. Kernels of fewer than 9 taps and dense predictions are unchanged. The public single RC 2D and CF Gaussian refusals are unchanged.
- Updated dependencies [14fa495]
  - @neurodesk/samsrf@0.6.20261115

## 0.6.20261114

### Patch Changes

- Compute `gampdf`'s normaliser for shapes of at least 1 as MATLAB R2023b does, with `log(2π)` and `log(k)` taken separately. For about one shape in ten that is not a half-integer, the previous `log(2πk)` changed the gamma density by up to 63 ULP, so pRF fits that also fit the HRF left MATLAB's optimizer path after 15 to 35 evaluations. A pre-registered MATLAB recording on an AMD and an Intel host located the difference; with this change every recorded fitted-HRF kernel and gamma density equals MATLAB's on both hosts, and all 12,604 recorded double non-CSS optimizer evaluations, including 9,418 that fit the HRF, equal MATLAB's on the AMD reference host. The SPM-canonical, de Haas and default double-gamma kernels keep their bits (checked at TRs 0.5 to 3), as do half-integer shapes; other double-gamma parameters can change in the last bits. Single precision, CSS and the refused single RC 2D and CF Gaussian fits are unchanged; on Intel hosts the objective still differs through MKL's AVX-512 `corr`.
- Updated dependencies
  - @neurodesk/samsrf@0.6.20261114
- Compute the double-precision pRF objective without CSS in MATLAB R2023b's `conv` and `corr` operation orders, as the CSS objective already did. The plain sums and unscaled Pearson correlation it used before moved Nelder-Mead fine fits on flat objectives: 14 vertices of the nine recorded double forward pipelines ended elsewhere on a plateau, were kept where MATLAB rejected them (or the reverse), or reached another optimum. On MATLAB's AMD reference recording, those pipelines now match every x0, y0, Sigma, noise ceiling and zero/NaN mask bit for bit, and every fine fit's R² and nR²; Beta, Baseline and coarse-only R² stay within a 1e-12 relative ceiling. All 3,186 recorded optimizer evaluations with fixed HRF kernels equal MATLAB's. Fits that also fit the HRF still differ from MATLAB in the last bits after their first 15-35 evaluations. Single precision, both CSS conventions and the refused single RC 2D and CF Gaussian fits are unchanged; MKL's Intel AVX-512 branch is not reproduced.
- Updated dependencies
  - @neurodesk/samsrf@0.6.20261114
- 796bc2d: Follow MATLAB R2023b's real `x'*y` at every length: adjacent products summed in pairs below 51 elements and MKL's `ddot` from 51. Double CSS fits on fewer than 51 volumes could differ from MATLAB in the last bit; all 1,200 recorded `corr` objectives at 25-250 elements now equal MATLAB's on the AMD reference host (223 differed before). MKL's Intel AVX-512 branch remains a documented host difference.
- Updated dependencies [796bc2d]
  - @neurodesk/samsrf@0.6.20261114

## 0.6.20261113

### Patch Changes

- Updated dependencies [3ae3eb4]
- Updated dependencies [3f0eab6]
- Updated dependencies [09ac35f]
  - @neurodesk/webapp-components@0.28.0
  - @neurodesk/samsrf@0.6.20261113
- f266cf5: For complex least-squares solves with several right-hand sides, multiply by MKL's diagonal reciprocal with exact power-of-two prescaling. All 292 recorded complex 8-column MATLAB R2023b solves on the AMD reference hosts now match MATLAB's values, bit for bit except imaginary zeros MATLAB stores as real. Real and single-RHS arithmetic is unchanged; MKL's Intel AVX-512 branch remains unsupported.
- Updated dependencies [f266cf5]
  - @neurodesk/samsrf@0.6.20261113

## 0.6.20261112

### Minor Changes

- 4312c49: Solve Beta and Baseline with the summation orders of MKL's own `?gemv`, `?ormqr`, `?trsv` and `?trsm` as MATLAB R2023b runs them on AMD hosts, read from MKL's summation trees, and with LAPACK's `?ladiv` in the reflectors. On 348 recorded MATLAB solves, 300 coefficients are now bit-identical (previously 123), including every real double design; the rest stay within the empirical acceptance scale. A new multi-column solve reproduces MATLAB's `A \ B` for reverse correlation and the global regression to adopt. Results on Intel hosts, where MKL's AVX-512 branch sums differently, are not reproduced.

### Patch Changes

- The least-squares factorization now ends each reflector at its last nonzero entry before updating the next column, as LAPACK's `xLARF` does. This was the last step where the port differed from MATLAB R2023b's MKL on the AMD reference hosts: with it every step of all 345 recorded MKL chains (pivot, factor, reflectors, Q^H y and coefficients) is bit-identical, and so are all 190 recorded double 8-column solves (184 before) besides the 214 single ones. The recorded nonnegative double CSS pipeline's last differing Beta/Baseline coefficient now equals MATLAB's (126 identical, 0 differing). Single-column coefficients are unchanged (346 of 348 bit-identical; the other two differ only in the sign of an imaginary zero MATLAB stores as real). Complex multi-column solves and MKL's Intel AVX-512 branch are still not reproduced.
- Internal single-precision reverse-correlation 2D fits now evaluate `samsrf_fit2dprf`'s objective and R² in single arithmetic, as MATLAB R2023b does on a single profile. The three recorded single RC 2D cases replay exactly from each MATLAB host's profiles (every parameter, R², and fitted, below-threshold and rejected vertex). On the AMD (MKL CNR `auto`) reference host, every map value equals MATLAB's from the raw runs. Before, 3 to 8 vertices per case differed, some fitted where MATLAB rejected them. Single RC 2D and single CF Gaussian fits remain refused in the API, command line and app: no bound covers other inputs, the Hooke-Jeeves fine fit has no recording, and MATLAB's AVX-512 host differs from the port in the profile.
- Updated dependencies
  - @neurodesk/samsrf@0.6.20261112
- The single-precision least-squares solve now reproduces MATLAB R2023b's MKL in three more operations: `snrm2` squares the rescaling ratio first, as the reference Fortran reads; complex `?unmqr` sums the real and imaginary halves of `v^H c` in separate accumulators; and `ctrsv` divides in double. On MATLAB's AMD reference hosts every single reverse-correlation profile and map value now equals MATLAB's bit for bit (82-96% of profile entries before), and 346 of the 348 recorded `[ones x] \ y` designs are bit-identical (300 before); the other two differ only in the sign of an imaginary zero MATLAB does not store. In double, the recorded original CSS pipeline's Beta and Baseline now equal MATLAB's bit for bit (two coefficients differed); the nonnegative control keeps its one differing coefficient. Single Gaussian fits stay refused, and the Intel AVX-512 host is not reproduced.
- Improve the Benson reader with empirical single-precision sine and cosine kernels adapted from fdlibm. The reader now equals all recorded MATLAB templates, including held-out V1 seeds, and the raw-input hull/summary gates require exact template coordinates. Internal Gaussian CF gates also match the recorded AMD cases, but public single Gaussian CF and RC 2D fits remain refused: remaining whole-atlas coordinate and exponential discrepancies have no established end-to-end acceptance bound. Preserve the exhaustive trig recording, fixed-exception digest gates, and upstream notices.
- Updated dependencies
  - @neurodesk/samsrf@0.6.20261112
- a67952b: Single-precision reverse-correlation profiles and the connective-field global-signal regression now solve every right-hand side in one least-squares call, as MATLAB does: `[Y ones] \ X` over all aperture pixels and `[X ones] \ Y` over all ROI courses. On the AMD (MKL CNR `auto`) reference host, single CF results with global-signal correction now equal MATLAB R2023b's bit for bit, residuals and profiles alike. Single RC profiles rise from 31% to 82-96% identical. A course with a NaN keeps its column position as zeros and comes back zeroed; MATLAB's result for such a course was not recorded. Single Gaussian CF fits stay refused because the Benson reader's x0 and y0 are not yet bit-identical.
- Updated dependencies [a67952b]
  - @neurodesk/samsrf@0.6.20261112
- Updated dependencies [5bb36bb]
  - @neurodesk/samsrf@0.6.20261112
- Updated dependencies [4312c49]
  - @neurodesk/samsrf@0.6.20261112

## 0.5.20261112

### Patch Changes

- 36dee9d: Single-precision connective-field profiles now equal MATLAB R2023b's bit for bit on the AMD (MKL CNR `auto`) reference host. `corr(y, X)` forms its product in MKL's recorded `y' * A` order (four-lane blocks of four columns, eight lanes for the rest) and limits coefficients to [-1, 1] as `corr.m` does. Without global-signal correction, every single convex-hull and summary-statistics map and every recorded profile matches. Single Gaussian CF fits (`Fit_pRF = 1`) stay refused. Their arithmetic (MATLAB's single `exp` and the mixed single and double objective) reproduces MATLAB's maps from MATLAB's template, but the Benson reader's x0 and y0, and the single global regression, are not yet bit-identical.
- Updated dependencies [36dee9d]
  - @neurodesk/samsrf@0.5.20261112
- c95c6ab: Connective-field convex hulls now use an empirical compatibility model of MATLAB R2023b `polyshape`: vertices move to its fixed-point grid (centred, scaled by a power of ten and truncated), self-intersecting clusters are resolved with the even-odd rule, and the 1e-8 thinness cleaning works on that grid. All 253 polygons of the 741-case MATLAB reference now pass without exclusions, and 25,980 of 26,073 recorded polygons give MATLAB's hull vertices bit for bit; the remaining 93 are nearly collinear point clouds whose crossings MATLAB resolves by snapping. Maps from the real Benson templates are unchanged.

  The unresolved cases retain frozen port regression outcomes. Unrepresentable grid scales return an empty hull before integer conversion, preventing overflow or nontermination on extreme coordinates. The package includes Clipper and fdlibm notices.

- Updated dependencies [c95c6ab]
  - @neurodesk/samsrf@0.5.20261112

## 0.5.20261111

### Minor Changes

- 06f57ad: SamSrf: `Data_Precision: "single"` now runs reverse-correlation pRF analyses with the convex hull and connective fields with summary statistics or convex hulls, reproducing MATLAB's single correlations, regressions, smoothing, thresholds, medians and global signal. A constant course now follows MATLAB's rank rule in double too, so its hull matches. Gates hold both MATLAB R2023b hosts of the raw-input recording and of new constant, low-variance and threshold-boundary cases. Single 2D fits are still refused.

### Patch Changes

- Updated dependencies [06f57ad]
  - @neurodesk/samsrf@0.5.20261111

## 0.4.20261111

### Patch Changes

- a811ddf: Read the app version from package.json, so the config always reports the released version.
- ef9cded: Connective-field convex hulls now triangulate the template like MATLAB's `delaunay` when points are cocircular (exact predicates with CGAL's symbolic perturbation instead of Delaunator), and drop polygon spikes narrower than 1e-8 of the span as MATLAB's `polyshape` does. Maps from real Benson templates are unchanged. New MATLAB R2023b recordings cover polygon boundary sweeps, Delaunay ties, region growing and real templates of both hemispheres.
- Updated dependencies [d643e8d]
- Updated dependencies [3beb743]
- Updated dependencies [a2675b9]
- Updated dependencies [8fca61b]
- Updated dependencies [83f5bb1]
- Updated dependencies [ef9cded]
- Updated dependencies [65a2e2b]
  - @neurodesk/webapp-components@0.27.0
  - @neurodesk/samsrf@0.4.20261111
- Updated dependencies
  - @neurodesk/samsrf@0.4.20261111

## 0.4.20261110

### Minor Changes

- 082a3c7: Solve Beta and Baseline as MATLAB's `[ones x] \ y` does: column-pivoted Householder QR in the design's class (single arithmetic for single observations), with MATLAB's rank rule. Single and double forward and CSS fits change in the last few bits of Beta and Baseline. Coefficients are not bit-identical to MATLAB in general: on 348 recorded MATLAB R2023b solves, 123 match bit for bit the rest lie within an empirical acceptance scale and are frozen per case, and every rank decision matches. Nonfinite converted inputs now give NaN coefficients.

### Patch Changes

- Updated dependencies [082a3c7]
  - @neurodesk/samsrf@0.4.20261110

## 0.3.20261110

### Patch Changes

- Updated dependencies
  - @neurodesk/samsrf@0.3.20261110

## 0.3.20261109

### Patch Changes

- Updated dependencies [6ca6f49]
  - @neurodesk/webapp-components@0.26.0
  - @neurodesk/samsrf@0.3.20261109

## 0.3.20261108

### Patch Changes

- Updated dependencies [fbe693d]
- Updated dependencies [af1bc1e]
- Updated dependencies [7539ad5]
- Updated dependencies [aa722fe]
- Updated dependencies [8327887]
- Updated dependencies [6102c59]
  - @neurodesk/webapp-components@0.25.0
  - @neurodesk/samsrf@0.3.20261108
- Preserve double CSS correlations at underflow and overflow scales and match the measured complex regression rank threshold. Add pinned MATLAB diagnostics, focused WebAssembly regression gates and native evaluation traces; remaining double CSS differences stay explicit.
- Updated dependencies
  - @neurodesk/samsrf@0.3.20261108

## 0.3.20261107

### Patch Changes

- Updated dependencies
  - @neurodesk/samsrf@0.3.20261107

## 0.3.20261106

### Minor Changes

- f1726f2: Match MATLAB's removal of retraced zero-area polygon edges before estimating connective-field hulls, preserve small polygon areas away from zero, and correct mixed-precision Benson coordinate conversion. Add optional single-precision observations for forward fits. Expand actual MATLAB reference recording to raw input conversion, both hemispheres, independent pRF data, CSS arithmetic and mesh smoothing. Add saved forward-fit precision and CSS convention controls, the opt-in complex SamSrf CSS path, and the original CF Gaussian residual summation order. Match MATLAB's pixel-reduction order and complex regression rank decisions, reject nonfinite CSS objectives, and reproduce complex simplex ties.

### Patch Changes

- Updated dependencies [f1726f2]
  - @neurodesk/samsrf@0.3.20261106

## 0.2.20261106

### Minor Changes

- Add a legacy SamSrfX 10.003 map-export convention in advanced settings and model JSON, shared by the browser and CLI. Record actual MATLAB Runtime references and verify matched-precision fits and legacy exports in CI. Document the remaining default-single versus float64 fitting differences.

### Patch Changes

- Updated dependencies
  - @neurodesk/samsrf@0.2.20261106

## 0.1.20261106

### Patch Changes

- Preserve the stimulus radius when leaving circular tuning, cancel pending folder imports when clearing inputs, and honor explicit command-line output prefixes.
- Updated dependencies
  - @neurodesk/samsrf@0.1.20261106

## 0.1.20261105

### Patch Changes

- Correct scalar HRF arrays and nearly constant prediction fits, validate hemisphere and anatomy inputs, preserve custom model grids, and align tuning presets and run ordering with SamSrf. Restore original whole-surface X001 example runs for connective-field global-signal correction and document remaining MATLAB differences with a single-precision reference mode.
- Updated dependencies
  - @neurodesk/samsrf@0.1.20261105

## 0.1.20261104

### Patch Changes

- Updated dependencies
  - @neurodesk/webapp-components@0.24.0
  - @neurodesk/samsrf@0.1.20261104

## 0.1.20261103

### Minor Changes

- 239dedd: Add SamSrf, which maps population receptive fields and connective fields on the cortical surface from GIfTI time series: a forward-model pRF fit, reverse-correlation pRF and reverse-correlation connective fields, with SamSrf's model presets, its GIfTI map set and the maps drawn on the inflated surface with an R² threshold. Shared components gain `writeMz3Scalars`, a scalar-only mz3 that NiiVue loads as a mesh layer, and `readFreeSurferCurv`.
- 5614d1f: Add a portable `samsrf` command line for Linux, Windows and macOS. `samsrf prf|rc|cf MODEL.json OUTPUT_DIR --runs RUN.gii ...` runs SamSrfAnalysis on GIfTI runs with `--roi`, `--apertures`, `--seed`, `--template` and `--surf` (or `--white` and `--area`), SamSrf's normalise and average switches (`--no-normalise`, `--concatenate`) and `--shards N` worker threads, and writes the web app's GIfTI map set with a provenance file. `@neurodesk/samsrf/node` gains `readAnalysisInputs`, `analysisSpec`, `runJob` and `shardRanges`, which the command line and the validation share. Its release check runs `rc` on the example's V1-V3 label and the `prf` fit and `cf` on 200 vertices, and holds every map byte for byte to the same job run in-process. The package now follows the app's date version.

### Patch Changes

- Updated dependencies [491c3ce]
  - @neurodesk/webapp-components@0.23.0
  - @neurodesk/samsrf@0.1.20261103
- Updated dependencies [8e9346d]
- Updated dependencies [239dedd]
- Updated dependencies [5614d1f]
- Updated dependencies [10dcdf7]
  - @neurodesk/webapp-components@0.22.4
  - @neurodesk/samsrf@0.1.20261103
