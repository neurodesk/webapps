# @neurodesk/registration

## 0.2.0

### Minor Changes

- 17a5895: Rebuild the N4, HMC registration, and SYNcro/ANTs registration WebAssembly kernels against a threaded ITK-Wasm toolchain (`scripts/itkwasm-emscripten-threaded`, `ITK_USE_PTHREADS` + `ITK_USE_POOL_MULTI_THREADER` enabled). Default execution stays 1 ITK thread (`Platform` threader, `pthreadPoolSize: 0`), preserving byte-for-byte native-reference parity on every host; callers can now opt into `threads > 1` (ITK `Pool` multi-threader with a pre-sized Emscripten pthread pool and `terminate()` cleanup — note that multi-threaded results depend slightly on the thread count due to floating-point reduction order).
- c3fccea: Add the OpenADS + StrokeView acute stroke MRI webapp (`apps/openads`) and reusable `@neurodesk/openads` core package, integrating Faria Lab's ADSWeb and StrokeView workflows directly into the Neurodesk imaging workspace:

  - **Full client-side DWI/PWI pipeline:** Supports pre-registered MNI152 lesion reporting, native DWI + b0/ADC segmentation (SynthStrip skull stripping, ANTs MNI152 affine/optional SyN registration, 16-pass DAGMNet DWI core segmentation, native-space restoration), and 4D PWI time-to-peak (TTP) + DAGMNet PWI hypoperfusion and core–penumbra mismatch quantification.
  - **Radiological reporting, TreeSHAP & StrokeView cohort:** Runs all 29 OpenADS Random Forest ONNX classifiers (arterial territories, anatomical lobes, MCA ASPECTS, hydrocephalus), exact Lundberg TreeSHAP feature attributions, and interactive 1,861-patient StrokeFAIR UMAP projection with k-NN clinical phenotype summaries and CSV/report exports.
  - **Pinned assets & shared engines:** Pins all 91 OpenADS/StrokeView models, atlases, SHAP forests, cohort datasets, and StrokeFAIR examples to Hugging Face (`neurodeskorg/webapps@63149f27d8461edff52e92ea18d52f69671433bb`), deduplicates `syncro-registration.wasm` via `runtime-assets/manifest.json`, and extends `@neurodesk/registration` with `registerWithArgs` and `applyTransforms` (including inverse transforms).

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

- c35b57d: Explain damaged or oversized gzip inputs and handle rotated PNG images. BISON and CALMaR load the shared reader in their denoising and report workers. Page drops in registration workflows now replace scans without filling optional fields. Region statistics skip missing intensities, and saved warnings omit filenames even when the message was cut short.
- f086c1c: SYNcro's pipeline is one Rust core (`exes/syncro`) for the web app and the standalone command. The standalone `syncro` runs native SynthSR, MindGrab (the public BrainChop Core 1.0.0 release binaries, the version the web app uses), greedy-rs and niimath (ANTs SyN from an installed ANTs with `--normalization ants`), with no Node runtime and no model download; `--threads` caps every tool and `--device` chooses where SynthSR and MindGrab run. On a 1 mm T1 with a TRACE scan and lesion it takes 17 s (ANTs 22 s), against 91 s (108 s) for the Node command. The web app runs the same core as WebAssembly and gives the same commands; its outputs agree with the native command's within the release-check tolerances. SynthStrip is no longer part of SYNcro: MindGrab is its brain extractor, with a new MindGrab device setting (automatic or CPU). `--brain-extractor`, `--cache-dir`, `--offline` and `download-models` are removed. fastprep's browser drivers move to the shared `@neurodesk/pipeline-drivers`; the registration kernel exposes its raw argv entry for them.

  The standalone release builds Greedy from the same checkout as the browser and retains the notarized macOS
  installer and Windows signing support. The browser keeps the verified MNI template separate from uploads
  and accepts qform-only NIfTI-2 scans, including 180-degree rotations.

  The Linux archive targets Ubuntu 24.04 and compatible distributions. The CLI reports a tool's launch error
  during self-check, including missing system libraries.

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

## 0.1.2

### Patch Changes

- Restore the WebAssembly stack after each kernel call so repeated corrections and transform applications do not exhaust the stack. Export the stack functions from the pinned builds and verify 200 runs on one instance.

## 0.1.1

### Patch Changes

- Preserve original operation failures while draining GPU error scopes and reject failed DICOM field fallback tasks without hanging. Resolve correctness findings with switch scopes, safe own-property checks, equivalent regular expressions and documented optional cleanup/cache behavior. Surface actionable release, filesystem and schema preload failures; retain scientific literals and arithmetic.
