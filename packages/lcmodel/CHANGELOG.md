# @neurodesk/lcmodel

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

- 65b1452: Fix Giapitzakis et al. (2018) paper title (`human brain at 9.4 T`), add `ProFit-1D` to the app's package credits with full attribution to Anke Henning's group (MPI for Biological Cybernetics / UTSW), and disable `MR_spectroS` with a clear explanation for SPECIAL (ISIS) and MEGA-PRESS (edited) datasets which require FID-A.
- 4588e69: Fix MRSI geometry, indexing, ingestion, alignment, quantification, and viewer issues (#1410):

  - **`.coord` grids & parsing**: gate ROI/B0 overlays behind an explicit NIfTI grid reference (header-only NIfTI-1/2 reader accepting complex NIfTI-MRS cubes), apply one study-wide 0/1-based index base with an in-place override, support native LCModel `sl<slice>_<row>-<col>` and `r<row>_c<col>(_s<slice>)?` names, preserve Fortran `D` exponents and glued numbers, warn on unreadable or truncated `.coord` blocks, and split SVG curves cleanly around non-finite points.
  - **Spectral axes, alignment & averaging**: place DC at the exact `fftshift` center `n / 2` in Rust and JS, honor DICOM `(0018,9053)` ChemicalShiftReference, phase-align `DIM_DYN` averages across Rust and JS (direct and bounded-memory slab streaming), align ROI mean spectra using B0 maps (with SNR-gated complex phase alignment), QUEST global shifts, or SNR-gated zero-mean cross-correlation without bridging `PPMGAP`, and keep fit/baseline traces coupled under Match peaks.
  - **QUEST time-domain fitting**: tighten per-metabolite MAP priors in both refinement and Fisher CRLB, rank broad Subtract-QUEST HSVD poles by energy with a single amplitude refit, include background nuisance columns and smooth residual-variance scaling in CRLB, and use projected-gradient convergence checks.
  - **Ingestion & viewer usability**: stack multi-slice/multi-coil DICOM MRSI series and reject multi-series folders clearly, locate Siemens CSA headers via private creator `"SIEMENS CSA HEADER"`, reject untagged 5D DMI cubes while supporting explicit `DIM_COIL` (time and frequency domain), stream slab-based spectral maps, report out-of-coverage B0 voxels, fix 3D NiiVue canvas sizing, clarify P98 and shared colour scales, warn when keeping a prior T1, explain the QUEST MRSI default, handle non-1H (2H/31P) `.nii` and `.nii.gz` nucleus/field metadata and unavailable Raw SNR cleanly, and guard tiny ppm ranges against infinite tick loops.

- db09aeb: Harden MRSI-Viewer integration (#1060 follow-up): preserve DMI sform/qform when `fovMm` is set, convert scalar NIfTI ROI/B0 affines to mm, validate DICOM spectroscopy data representation/signal domain/element length and apply classic VE half-voxel shift, bound lazy NIfTI-MRS payload/dims, resample mismatched ppm axes in ROI averaging, preserve explicit unsupported nuclei, prevent spectral-map self-comparison and stale coil/repetition exports, make Pearson r scale-invariant, sanitize exported Python filename comments, and add MRSI-VoxelSpectrum-Viewer MIT attribution to `packages/lcmodel/NOTICE`.
- d408a43: Histology to MRI keeps the page responsive while reading tissue masks and explains what to check when few points match.

  MR-spectroscopy retries interrupted basis downloads on the command line and reports damaged or oversized basis sets in the browser. Spinal Cord Toolbox retries temporary download failures during validation. SynthSeg is less likely to mistake masked phase images or padded MRI scans for CT.

- d17eafc: Stop truncated spectrum curves at the last available sample, invalidate B0-corrected maps when grid geometry changes, and improve QUEST fitting at linewidth bounds.
- 3635484: Remove stale B0-corrected maps when the field or geometry changes during a rebuild. Omit missing fits and residuals from SVG and Python legends, and draw an absent baseline at zero in Python exports.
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

## 0.9.20261216

## 0.9.20261124

### Minor Changes

- f316dac: Migrate every MindGrab/MindMap/MindSnap app, package and Node driver from the preview `@brainchop/mindgrab` releases (`0.1.20260813`, `0.1.20260925`, `0.1.20261008`) to `@brainchop/core@1.0.0`.

  - Replaces `-gpu.wasm` binaries with `@brainchop/core`'s pure-JS WebGPU V4 runtime (`models/*.bin`, optional `shader-f16` with `f32` fallback, automatic `LowMem128` + paced Z-chunking), alongside updated WebGL2 (`glGetError` / `isContextLost()` checks) and threaded CPU WASM fallbacks.
  - Picks up explicit `inference-failed` errors on empty masks or degenerate segmentations, MindMap-18 v4.0 Gold, MindSnap-104 v4.0 Gold, MindMap-Fast v3.5 (`16chan18cls` alias), and coil-flare-safe conform (`f_high = 0.98`).
  - Unifies all shared MindGrab WASM binaries under `_runtime/mindgrab/1.0.0/` (`mindgrab-wasm-1-0-0`), strips duplicate bundled MindGrab weights/WASM from `ants`, `fireants`, `greedy`, `brain2print`, and `fastprep`, updates `brainchop-mindgrab` CLI options (`-v`/`--version`, `--no-turbo`), updates package/repository links to `neuroneural/brainchop-core`, and re-records all Chromium CPU validation baselines (MindGrab FreeSurfer SynthSeg Dice 0.9799).

### Patch Changes

- 63d3f6c: Improve Siemens STEAM support and add a de-identified Siemens 7 T STEAM example (`steam7t.dat` + `steam7t_w.dat`, CC-BY-4.0, Zenodo 5654857): write each dataset's sequence family into the exported `.RAW`/`.H2O` `$SEQPAR` block (eliminating spurious `ERROR MYBASI 11` diagnostics on STEAM fits and explaining genuine `MYBASI 11` mismatches), read and match STEAM mixing time (`TM`) across TWIX/DICOM/RDA/NIfTI-MRS and basis selection, auto-pair raw Siemens TWIX `meas_MID..._FID...` metabolite and water-reference filenames, and guard bad-average removal on scans with fewer than three averages instead of trapping in WASM.
- Updated dependencies [f316dac]
- Updated dependencies [01e85d7]
- Updated dependencies [dce0e7f]
- Updated dependencies [94d6e09]
  - @neurodesk/node-drivers@0.4.0
  - @neurodesk/webapp-components@0.29.0

## 0.8.20261119

### Patch Changes

- Updated dependencies [3db69e4]
  - @neurodesk/webapp-components@0.28.1

## 0.8.20261113

### Patch Changes

- Updated dependencies [3ae3eb4]
- Updated dependencies [3f0eab6]
  - @neurodesk/webapp-components@0.28.0

## 0.8.20261111

### Patch Changes

- Updated dependencies [d643e8d]
- Updated dependencies [3beb743]
- Updated dependencies [a2675b9]
- Updated dependencies [8fca61b]
- Updated dependencies [83f5bb1]
- Updated dependencies [65a2e2b]
  - @neurodesk/webapp-components@0.27.0

## 0.8.20261109

### Patch Changes

- Updated dependencies [6ca6f49]
  - @neurodesk/webapp-components@0.26.0

## 0.8.20261108

### Patch Changes

- Updated dependencies [fbe693d]
- Updated dependencies [af1bc1e]
- Updated dependencies [7539ad5]
- Updated dependencies [aa722fe]
- Updated dependencies [8327887]
- Updated dependencies [6102c59]
  - @neurodesk/webapp-components@0.25.0

## 0.8.20261104

### Patch Changes

- Updated dependencies
  - @neurodesk/webapp-components@0.24.0

## 0.8.20261103

### Patch Changes

- Updated dependencies [491c3ce]
  - @neurodesk/webapp-components@0.23.0
- Updated dependencies [8e9346d]
- Updated dependencies [239dedd]
- Updated dependencies [71881c8]
  - @neurodesk/webapp-components@0.22.4
  - @neurodesk/node-drivers@0.3.2

## 0.8.20261031

### Patch Changes

- d8ac48c: Convert DICOM with @niivue/dcm2niix 1.4.20261029 in every app and command line. The shared client is a thin layer over its `convert`, which pairs sidecars and gradients, times out and terminates its worker; bundler-less apps stage the same JPEG build (JPEG-LS and JPEG 2000) from npm instead of a committed 1.3 copy, and all apps share one WASM. A conversion that yields some images now keeps them; dcm2niix's last log line is reported when none are produced. Output names drop the `input_` prefix and never include the input folder, whose name can identify a patient.
- Updated dependencies [d8ac48c]
- Updated dependencies [b84a269]
  - @neurodesk/webapp-components@0.22.3
  - @neurodesk/node-drivers@0.3.1

## 0.8.20261027

### Patch Changes

- Updated dependencies
  - @neurodesk/webapp-components@0.22.2
- Updated dependencies
  - @neurodesk/webapp-components@0.22.1

## 0.8.20261025

## 0.8.20261024

### Patch Changes

- Updated dependencies [bd5f3a8, 0066f60]
  - @neurodesk/webapp-components@0.22.0
- Updated dependencies [941884c]
- Updated dependencies [a028e96]
- Updated dependencies [650ce5f]
- Updated dependencies [343c256]
- Updated dependencies [5b5ff35]
- Updated dependencies [941884c]
  - @neurodesk/webapp-components@0.21.0
  - @neurodesk/node-drivers@0.3.0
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
- Updated dependencies [5b5ff35]
  - @neurodesk/webapp-components@0.19.2
  - @neurodesk/node-drivers@0.3.0

## 0.8.20261022

### Patch Changes

- e4ed5fc: Correct spectroscopy voxel boundary weights when measuring tissue fractions on a T1 image. Use a 6 x 6 x 6 sampling grid and symmetric quadrature weights of one half per face axis, one quarter on edges and one eighth on corners. This removes the old five-sample centre-plane bias and prevents moving it to other offsets when switching to six samples. A normalized-coordinate tolerance of 1e-10 absorbs affine roundoff; arbitrary oblique geometry still has finite-sampling error. The T1 browser reference includes the new weights and retains the corrected water calibration.
- Correct tissue and alpha concentrations by undoing LCModel's water and metabolite attenuation factors in the proper direction. Tissue correction now uses the fitted MEGA-PRESS water attenuation of 0.43 instead of the standard 0.7. With standard defaults, corrected concentrations increase by 1/0.49; the underlying LCModel fits are unchanged.
- Updated dependencies [d32b485]
  - @neurodesk/webapp-components@0.19.0

## 0.8.20261020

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

## 0.8.20261019

### Patch Changes

- Updated dependencies [af2e8db]

- Updated dependencies [b3404ec]
  - @neurodesk/webapp-components@0.16.3

## 0.8.20261018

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

## 0.8.20261017

### Patch Changes

- Updated dependencies [b547d52]
  - @neurodesk/webapp-components@0.14.3

## 0.8.20261016

### Patch Changes

- Updated dependencies

  - @neurodesk/webapp-components@0.14.2

- Updated dependencies [7443048]

  - @neurodesk/webapp-components@0.14.1

- Updated dependencies [7443048]
  - @neurodesk/webapp-components@0.14.1

## 0.8.20261015

### Patch Changes

- e59305a: A Siemens session folder that holds the averaged (`_ave`) and unaveraged series of one acquisition beside its water-unsuppressed (`_water_off`) series now pairs that water reference with both spectra. Before, the second spectrum stopped the folder pairing, so the spectrum was fitted without water and the water series was listed as unpaired. The water series pairs only with spectra of the same study and protocol (series description without the series number and suffix).

  Series prefixes are checked against DICOM SeriesNumber or the supported
  `sub-SUBJECT-SERIES-` folder convention, preserving numeric protocol parameters.
  Sharing refuses different known VOI geometry. Missing geometry leaves a
  protocol-matching heuristic; the site's private acquisition has not been tested.

- Updated dependencies [dd65e6a]

- Updated dependencies [dcc74e7]
  - @neurodesk/webapp-components@0.14.0

## 0.8.20261014

### Patch Changes

- fc978bd: A user's basis file without a field strength or echo time is now named as the file missing it, instead of saying the data do not record it.

- Updated dependencies [27c9549]

- Updated dependencies [850e642]

- Updated dependencies [ad92e2f]
  - @neurodesk/webapp-components@0.13.0

## 0.8.20261013

### Patch Changes

- Finish the progress indicator and hide cancellation when automation preparation fails. Show the input error or Cancelled while preserving the loaded session.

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

- Updated dependencies
  - @neurodesk/webapp-components@0.12.3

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

- 1ce9fe7: Fix three failures reported from multi-site data:

  - Water references pair with `<stem>_act` and `<stem>_ws` spectra in every format, not only SDAT/SPAR, so spec2nii's conversions of Philips data (`_act`/`_ref`) are water-scaled. `_water_off` and `_nows` name a water reference. Unmatched Siemens DICOM series pair only when there is one spectrum and one water series in the folder, their nonempty StudyInstanceUIDs match, and their recorded PatientIDs do not disagree. Unmatched single-file inputs stay separate. DICOM series without spectroscopy data are skipped instead of counted as datasets.
  - NIfTI-MRS converted from GE data (`Manufacturer` GE) is phased on the residual water as GE P-files are (`run_pressproc_GEauto`), instead of being left about 60 degrees out of phase.
  - When MindMap fails on the GPU, the technical log shows the module's own output and the voxel is segmented on the CPU instead.

## 0.7.20261010

### Minor Changes

- Accept same-session T1 NIfTI and DICOM for offline MindMap CPU tissue correction. Measure each dataset's voxel on shared maps and save the voxel masks, maps and segmentation provenance. Share voxel geometry with the app, align MindGrab at 0.1.20260925 and check the command line against forced-CPU app downloads on the defaced Philips T1.

### Patch Changes

- Updated dependencies
  - @neurodesk/webapp-components@0.12.2

## 0.6.20261010

## 0.6.20261009

### Minor Changes

- e716626: Add the `lcmodel` command line. `lcmodel SPECTRUM [WATER ...] OUTPUT_DIR` runs the web app's fit operation in Node: FID-A preprocessing, the recommended or chosen basis set, and the LCModel fit, with the same WebAssembly module and every automation option. It reads the app's formats (twix, RDA, DICOM, P-file, SDAT/SPAR, NIfTI-MRS, Bruker, LCModel .RAW) and writes the app's downloads under the same names. Several datasets are fitted into the app's group tables. The app and the command line share one workflow module, so they make the same choices. Portable archives for Linux x64 and Windows x64 and a signed macOS installer include all 25 basis sets and run offline. Their release check requires every download on every example to match the web app's byte for byte. Tissue correction takes entered fractions; segmenting a T1 needs the web app until #203.

  The app's automation now applies `frequencyMHz` and `dwellTimeMs` to an LCModel .RAW; before, the file's own values replaced them as it loaded. A .RAW whose `$SEQPAR` names MEGA-PRESS is now fitted as a difference spectrum (mega-press-3 with the co-edited macromolecule model), as its recommended basis set already assumed; `edited: false` fits it as an unedited spectrum. The app version in reports now comes from the app's package.json.

## 0.3.2

### Patch Changes

- Fix NIfTI-MRS preprocessing for singleton coil and dynamic dimensions, and preserve echo and repetition times in milliseconds through fitting and export. Add an openly licensed PRESS NIfTI-MRS example with a water reference and a reproducible conversion recipe.

## 0.3.1

### Patch Changes

- 0ac9cec: Fit groups of datasets and print a report of every fit. Dropping several acquisitions, or choosing a folder of subjects, fits them one after the other with the same settings, each with its recommended basis set unless a chosen library set suits all of them or a .BASIS file was dropped. A dataset that fails, or a file that cannot be read, is listed with its error and the rest continue; the footer × stops the run and keeps the finished fits. The group table in the viewer lists each dataset's concentrations or ratios with %SD and the FID-A and LCModel quality numbers; selecting a dataset shows its fit. It downloads as a long CSV (one row per dataset and metabolite, with unit and ratio reference on every row), a wide CSV and a zip of reports. Each fit has a self-contained, printable HTML report in place of LCModel's PostScript page. Spectra in separate subject folders now pair with the water reference in their own folder, and the `fit-group` automation operation returns the group table and the reports. New example: Osprey's two-subject Philips PRESS data.

## 0.3.0

### Minor Changes

- e93c19a: GABA-edited MEGA-PRESS: FID-A's `run_megapressproc_auto` (coil combination, removal of bad averages, drift correction per subspectrum, alignment of edit-ON to edit-OFF; agrees with FID-A in GNU Octave to within 1e-7 Hz) and an LCModel fit of the difference spectrum with LCModel's MEGA-PRESS analysis (`sptype='mega-press-3'`). A new difference basis set (3 T, TE 68 ms) was simulated with FID-A's shaped 14 ms editing pulses, which reproduce the near-complete loss of the NAA singlet in the edit-ON scan that LCModel uses as its reference. The basis recommendation pairs edited data only with the difference basis and never offers it for unedited data. A Siemens MEGA-PRESS example (FID-A's, de-identified) gives GABA+/(NAA+NAAG) of 0.15 with 9 % SD; the edit-OFF spectrum is a separate download.

## 0.2.0

### Minor Changes

- bd01a6a: New app: LCModel preprocesses single-voxel MR spectroscopy with FID-A and fits it with LCModel, both as Rust ports compiled to WebAssembly. It reads Siemens twix, GE P-files, Siemens RDA and DICOM, Philips SPAR/SDAT, NIfTI-MRS, Bruker and LCModel .RAW files and pairs each spectrum with its water reference. FID-A's automatic pipelines combine coils, remove bad averages, correct drift by spectral registration and, for SPECIAL, combine the ISIS subspectra; they agree with FID-A in GNU Octave to within 10^-5 Hz. The LCModel port writes the same .TABLE and .COORD numbers as the Fortran on LCModel's test case. Nine basis sets simulated with FID-A (PRESS, STEAM, semi-LASER and SPECIAL at 1.5, 3 and 7 T) are offered; the app recommends the one that matches the data's field strength, sequence and echo time and explains any mismatch, or takes the user's own .BASIS file. Results are a fit plot, per-metabolite curves, the concentration table and downloads of the LCModel files.
