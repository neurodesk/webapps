# @neurodesk/edgereg

## 0.6.20261230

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

- 11013bd: Elastix and N4 now use the viewer's image coordinates when NIfTI headers disagree and explain when a sheared image needs resampling. N4 and FireANTs stop oversized gzip files and explain damaged input. EdgeReg warns when a better-scoring mask placement differs by at least one voxel but the original alignment is kept. FireANTs separates shear from rotation, retries mirrored or collapsed registrations and warns if the problem persists.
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

## 0.6.20261219

### Minor Changes

- 18cbb2c: Add MRI scanner console `scanner.json` bindings (`apps/<id>/automation.json`) and structured `--report <file>` JSON artifact reporting to 10 additional portable CLIs (`ants`, `brainchomp`, `deface`, `edgereg`, `elastix`, `fireants`, `lst-ai`, `seedseg`, `spinalcordtoolbox`, `vesselboost`) for direct drop-in reuse on Philips PRIDE and GE SIGNAWorks consoles without rebuilding.

## 0.5.20261124

### Patch Changes

- Updated dependencies [f316dac]
- Updated dependencies [01e85d7]
- Updated dependencies [dce0e7f]
- Updated dependencies [94d6e09]
  - @neurodesk/node-drivers@0.4.0
  - @neurodesk/webapp-components@0.29.0

## 0.5.20261119

### Patch Changes

- Updated dependencies [3db69e4]
  - @neurodesk/webapp-components@0.28.1

## 0.5.20261113

### Patch Changes

- Updated dependencies [3ae3eb4]
- Updated dependencies [3f0eab6]
  - @neurodesk/webapp-components@0.28.0

## 0.5.20261111

### Patch Changes

- Updated dependencies [d643e8d]
- Updated dependencies [3beb743]
- Updated dependencies [a2675b9]
- Updated dependencies [8fca61b]
- Updated dependencies [83f5bb1]
- Updated dependencies [65a2e2b]
  - @neurodesk/webapp-components@0.27.0

## 0.5.20261109

### Patch Changes

- Updated dependencies [6ca6f49]
  - @neurodesk/webapp-components@0.26.0

## 0.5.20261108

### Patch Changes

- Updated dependencies [fbe693d]
- Updated dependencies [af1bc1e]
- Updated dependencies [7539ad5]
- Updated dependencies [aa722fe]
- Updated dependencies [8327887]
- Updated dependencies [6102c59]
  - @neurodesk/webapp-components@0.25.0

## 0.5.20261104

### Patch Changes

- Updated dependencies
  - @neurodesk/webapp-components@0.24.0

## 0.5.20261103

### Patch Changes

- Updated dependencies [491c3ce]
  - @neurodesk/webapp-components@0.23.0
- Updated dependencies [8e9346d]
- Updated dependencies [239dedd]
- Updated dependencies [71881c8]
  - @neurodesk/webapp-components@0.22.4
  - @neurodesk/node-drivers@0.3.2

## 0.5.20261031

### Patch Changes

- Updated dependencies [d8ac48c]
- Updated dependencies [b84a269]
  - @neurodesk/webapp-components@0.22.3
  - @neurodesk/node-drivers@0.3.1

## 0.5.20261027

### Patch Changes

- Updated dependencies
  - @neurodesk/webapp-components@0.22.2
- Updated dependencies
  - @neurodesk/webapp-components@0.22.1

## 0.5.20261025

## 0.5.20261024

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

## 0.5.20261022

### Patch Changes

- Updated dependencies [d32b485]
  - @neurodesk/webapp-components@0.19.0

## 0.5.20261020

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

## 0.5.20261019

### Patch Changes

- Updated dependencies [af2e8db]

- Updated dependencies [b3404ec]
  - @neurodesk/webapp-components@0.16.3

## 0.5.20261018

### Patch Changes

- Updated dependencies [7c0d201]

  - @neurodesk/webapp-components@0.16.2

- Updated dependencies [46935f7]

  - @neurodesk/webapp-components@0.16.1

- Updated dependencies [ea2a6d2]

- Updated dependencies [0511cd7]

- Updated dependencies [3329c39]

  - @neurodesk/webapp-components@0.16.0

- Updated dependencies [3329c39]

  - @neurodesk/webapp-components@0.16.0

## 0.4.20261018

### Patch Changes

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

## 0.4.20261017

### Patch Changes

- Updated dependencies [b547d52]
  - @neurodesk/webapp-components@0.14.3

## 0.4.20261016

### Patch Changes

- Updated dependencies

  - @neurodesk/webapp-components@0.14.2

- Updated dependencies [7443048]

  - @neurodesk/webapp-components@0.14.1

- Updated dependencies [7443048]
  - @neurodesk/webapp-components@0.14.1

## 0.4.20261015

### Patch Changes

- Updated dependencies [dd65e6a]

- Updated dependencies [dcc74e7]
  - @neurodesk/webapp-components@0.14.0

## 0.4.20261014

### Patch Changes

- Updated dependencies [27c9549]

- Updated dependencies [850e642]

- Updated dependencies [ad92e2f]
  - @neurodesk/webapp-components@0.13.0

## 0.4.20261012

### Patch Changes

- Updated dependencies
  - @neurodesk/webapp-components@0.12.3

## 0.4.20261010

### Patch Changes

- Updated dependencies

  - @neurodesk/webapp-components@0.12.2

- Move caller-pinned MindGrab and niimath Node drivers and their independent browser parity validation to dependency-free `@neurodesk/node-drivers`. Migrate every command line and remove the old runtime-support exports. Keep SynthSR and SynthStrip browser runtimes out of production Node deployments so portable brain-extraction and BrowserQC archives omit browser dependencies.

  - @neurodesk/node-drivers@0.2.0
  - @neurodesk/webapp-components@0.12.1

- Updated dependencies
  - @neurodesk/node-drivers@0.2.0
  - @neurodesk/webapp-components@0.12.1

## 0.4.20261009

### Minor Changes

- 20e97ab: Add the `edgereg` command line: `edgereg MOVING FIXED OUTPUT_DIR [--robust-fov]` runs the web app's `register` operation in Node with the same niimath `-allineate` WebAssembly build, and writes the web app's download under the same name. The method now lives in `@neurodesk/edgereg`, which the web app imports. Portable archives for Linux x64 and Windows x64 and a signed macOS installer run offline. Their release check registers the pinned example and requires the output's header and voxels to hash identically to the web app's own download; native niimath built from source is held to measured limits.

### Patch Changes

- Updated dependencies [66bf9e9]

- Updated dependencies [501ea0c]

- Updated dependencies [64ffefa]
  - @neurodesk/webapp-components@0.12.0
  - @neurodesk/runtime-support@0.3.0
