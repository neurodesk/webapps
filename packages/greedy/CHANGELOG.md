# @neurodesk/greedy

## 0.11.20261230

### Minor Changes

- ba3de9b: Add C++ Greedy's default deformable update (no `-sv`) to greedy-rs as an option of the browser API: `RegistrationChannels.register_compositive` composes each smoothed, normalized update into the displacement field (`u ← g + u∘(id + g)`) and solves the inverse warp per voxel, as Greedy's `-iw` does. `register_svf` and the CLI are unchanged: they still run the stationary-velocity registration.

  With the NCC metric, the moving mask (`-mm`) now follows C++ Greedy 1.3: a sample is outside the mask only when all 8 trilinear mask corners are zero, coarse mask levels are thresholded at 0.5, and under an initial transform the mask is resliced with nearest neighbour. NMI and SSD runs are unchanged.

- 72f6ae1: Add inverse warp output (`-iw`/`-oinv`, `-wp`, standalone `-iw IN OUT`, and `-r transform,-1`), multichannel weighted registration (`-w`/`-i` pairs and moving-image mask `-mm`), affine and rigid NCC (`-m NCC RxRxR` with `-gm`, including `register_affine_masked_wasm` and `register_rigid_masked_wasm`), and ITK-compatible B-spline (`-ri BSPLINE [ORDER]`) and Gaussian (`-ri GAUSSIAN SIGMA [ALPHA]`) reslicing to `greedy-rs`, `greedy-rs-wasm`, and `@neurodesk/greedy`.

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

- f086c1c: The threaded browser build of Greedy may grow to 2 GiB instead of 1 GiB. Reslicing a full-resolution CT (512 × 507 × 356 voxels after de-shearing, about 370 MB) aborted at 1 GiB and completes at 2 GiB. Results are unchanged.

  Greedy now lets its line search reject an NMI trial with a single occupied joint histogram bin instead of
  aborting the registration.

- ee5d6b6: Add ANTs-style per-axis deformation restriction to stationary-velocity registration: `-restrict-deformation WxWxW` on the CLI, `RegistrationChannels.set_restrict_deformation` in WebAssembly and `restrictDeformation` in `registerMultichannelSvfGreedy`. The default leaves registrations unchanged.
- da995a7: Fix standalone warp inversion convergence and residual verification, preserve f64 precision in NCC box sums, reject empty masks and zero NCC radii, and skip inverse warp exponentiation on forward-only CLI runs.
- 149b107: NODDI and tensor fitting now keep small variations in a diffusion shell together. Head motion correction rotates FSL directions independently of voxel size and keeps them at unit length.

  Easy MP2RAGE now recognizes floating-point UNI scans in the native tool and rejects unclear intensity ranges or invalid acquisition times before writing T1 maps.

  Greedy warns when it uses the qform instead of a conflicting sform. The native Disconnectome mask reader accepts more NIfTI types and both byte orders, ignores non-finite background and thresholds probability maps above 0.5.

- b665dca: Add a greedy registration option to SyN-SDC: `registration: 'greedy'` in `correctSusceptibility`, `--registration greedy` on the command line and a Registration selector in the web app. greedy-rs runs the affines, the SyN step (deformation restricted to the phase-encoding axis as in ANTs) and the resampling, and a JavaScript Laplacian replaces ImageMath. It is roughly 10-15 times faster than ANTs; its metrics differ and it does not use the prior. ANTs stays the default and unchanged. `@neurodesk/hmc-registration` exports its `.mat` reader as `./mat`, and `@neurodesk/greedy` its module worker as `./worker`.

## 0.10.20261124

### Patch Changes

- 01e85d7: SYNcro resamples sheared images such as gantry-tilted CT onto an orthogonal grid that covers the source voxels. Areas outside the scan take its darkest intensity. Lesion masks use nearest-neighbor sampling on the corresponding scan grid. Provenance records which inputs were resampled. Greedy now reports an error for a sheared sform without a qform, matching ITK.

## 0.9.20261119

## 0.9.20261113

## 0.9.20261111

### Minor Changes

- 3beb743: Add Histology to MRI, a browser app that registers 2D histology sections (RGB or greyscale TIFF, PNG or JPEG) to an MRI volume. The user gives the slice axis and an approximate slice; the app samples the MRI on that plane, chooses the section's orientation, registers it rigidly and affinely with Greedy's NMI metric, optionally searches the plane's offset and tilt, and finishes with a Greedy stationary-velocity warp, all in one worker per run. It downloads the section warped onto the MRI plane (RGBA NIfTI), the sections drawn into the MRI grid, and Greedy-compatible affine and warp files in world coordinates, and overlays the result on the MRI with adjustable opacity. On a synthetic test (an MRI slice deformed by a known affine and smooth warp and re-coloured as H&E) the mean landmark error falls from 7.5 mm (12.5 voxels of 0.6 mm) to 0.21 mm (0.35 voxels); on the AHEAD example it falls from 6.8 mm (11.3 voxels) to 1.8 mm (3.0 voxels) at six manual landmarks, where the plane search and warp did not reduce it (the affine alone gives 1.7 mm).

  `@neurodesk/webapp-components/file-io/tiff` gains `readTiffImage`, which reads one greyscale or colour image (RGB with alpha dropped, white-is-zero inverted, palette, YCbCr, CMYK and CIELab converted to RGB) and refuses stacks, channel stacks and over-budget images before decoding. The new `@neurodesk/webapp-components/file-io/raster-image` reads PNG and JPEG sizes from their headers (walking JPEG segments) and decodes them to RGBA without EXIF rotation.

  `@neurodesk/greedy`'s `registerAffineGreedy` and `registerRigidGreedy` take an optional `initial` matrix, and the package exports its single-threaded build as `@neurodesk/greedy/wasm-single` for bundled workers.

### Patch Changes

- a2675b9: Add Light-sheet atlas, a microscopy app that registers a cleared mouse brain to the Allen Mouse Brain CCFv3 (50 µm, from the BrainGlobe Atlas API) with Greedy and counts cell candidates per brain region, following BrainGlobe's brainreg and cellfinder. It reads TIFF stacks and OME-Zarr images plane by plane, detects candidates with a port of cellfinder's classical detection (identical to cellfinder 1.10.1 on its test crop: every thresholded plane and all 38 candidates), and writes the registered atlas labels, the candidate list and a per-region table of candidate counts, volumes and densities. Counts are of unclassified candidates. The Allen atlas is for research and noncommercial use only. On BrainGlobe's test brain its labels agree with brainreg's with a whole-brain Dice of 0.97.

  `@neurodesk/webapp-components` gains `file-io/microscopy-stack`, plane-by-plane readers for TIFF stacks (multi-page or one file per plane, with OME-XML and ImageJ voxel sizes read by the shared `file-io/tiff` parsers; a single OME-TIFF's z planes are the pages its TiffData maps, and a mapping the reader cannot follow, such as planes in another file, is refused before any pixel is decoded; OME-TIFF folders and files with several image series are refused) and OME-Zarr folders. `micrometresPerUnit` also reads the NGFF spellings meter and centimeter. `@neurodesk/greedy` exports its single-threaded WebAssembly glue as `@neurodesk/greedy/wasm-single` for bundlers.

## 0.8.20261109

## 0.8.20261108

## 0.8.20261104

## 0.8.20261103

## 0.8.20261031

### Minor Changes

- 1a4882c: greedy-rs registers with Greedy's neighbourhood cross-correlation for stationary-velocity warps: `-m NCC 2x2x2` (any radius) on the command line, `register_svf_masked_wasm` with metric `NCC 2x2x2` in WebAssembly and `registerSvfGreedy` in JavaScript. Its gradient is the exact one of Greedy's unweighted NCC. On five T1-to-ICBM 2009c registrations it matched Greedy 1.4's correlation to within 0.004. Unlike Greedy, it adds no random noise to the images, so its results stay deterministic.

## 0.7.20261029

### Patch Changes

- 4761b2c: Fix the masked (`-gm`) NMI affine diverging on a whole-head T1 to template pair (#623). The fixed pyramid now applies Greedy's masked downsampling, so the masked objective matches Greedy's, and the command line starts from the physical identity unless `-ia-image-centers` is given, as Greedy does; the WebAssembly affine functions take that choice as an argument and the app wrappers keep starting from image centres.

## 0.6.20261027

## 0.6.20261025

## 0.6.20261024

## 0.6.20261022

## 0.6.20261020

## 0.6.20261019

## 0.6.20261018

## 0.5.20261018

## 0.5.20261017

## 0.5.20261016

## 0.5.20261015

## 0.5.20261014

## 0.5.20261012

## 0.4.20261010

## 0.4.20261009

## 0.4.20261007

## 0.4.20261004

## 0.4.20261003

## 0.4.20260930

## 0.4.20260928

## 0.3.20260928

## 0.3.20260924

## 0.3.20260923

## 0.3.20260920

## 0.3.20260918

## 0.3.20260916

## 0.3.20260915

## 0.2.20260914

### Minor Changes

- Add offline Greedy native packaging for Linux x64, Windows x64 and Apple ARM, with an isolated signed and notarized macOS installer release. Add an npm-installable CLI that bundles native binaries and validates installed packages on each target. Document the catalog-wide CLI rollout and remaining pipeline ports.

## 0.1.20260914

### Patch Changes

- 3cd773f: Greedy and EdgeReg show all three viewer panels on phones. TopoFit conforms axis-aligned and oblique scans through the pinned npm niimath WebAssembly worker. SYNcro now matches the native three-input workflow, offers four checksum-pinned tutorials, defaults to MindGrab and Greedy with SynthStrip and ANTs alternatives, uses niimath for lesion and masking operations, and switches one NiiVue viewer between images with automatic lesion overlays. SynthSR lets adapter limits govern its largest activation buffer, so validated 256×256×192 scans and larger volumes on capable GPUs are attempted while other shared U-Net callers retain their existing limit. Add the standalone ANTS registration demo.

## 0.1.20260911

### Patch Changes

- Add native Greedy command-line help, retain upstream Greedy attribution in the CLI and npm package, and align the package and native Rust versions.

- dc50e56: Normalize NIfTI spatial units to millimetres and preserve scaled integer intensities when writing registered images. Isolate registration workers so cancelled input reads cannot affect a subsequent run.

  Use the shared download helper in both registration apps and expose Greedy command-line instructions through the application bar.

- Add nearest-neighbor reslice interpolation for discrete masks and label maps.

## 0.1.0

### Minor Changes

- Add the reusable Greedy Rust/WebAssembly registration package and the Greedy browser app with affine and deformable modes, brain-only defaults, and MindGrab extraction for custom images.

- Reject invalid NIfTI spatial geometry and verify the Rust workspace alongside the browser wrapper.
