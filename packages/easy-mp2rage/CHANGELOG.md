# @neurodesk/easy-mp2rage

## 0.9.20261231

### Patch Changes

- e39dd9e: Bring over fixes from `thomshaw92/Easy-MP2RAGE-T1-Map` and credit its author in About. SA2RAGE B1 and T1 maps change, and so do T1 maps made with a B1 map that is 0 outside the head.

  - Put back the sign of the first SA2RAGE image, which a magnitude image loses where B1 is above about 1.1 (the middle of the brain at 7T). A B1 of 1.3 read 0.93 there, and a T1 of 1500 ms read 1205 ms.
  - Smooth the SA2RAGE B1 by the signal, and a B1 map only over the voxels that have a value. Air no longer lowers B1 or removes T1 at the edge of the head.
  - Give a T1 to dark channels in the head that are open to the outside, to the darkest voxels, such as fluid, and to a head that reaches the edge of the volume.
  - Leave out T1 below about 0.5 s and brain outside the SA2RAGE field of view, which got wrong values.
  - Accept the two SA2RAGE images in either order, and refuse empty ones and SA2RAGE pulses that do not fit their timing.
  - In the Python command line, read the SA2RAGE settings and the time between MP2RAGE pulses from the header or sidecar, warn about each assumed value, and add `--mp2rage-nz`, `--sa2rage-nz`, `--sa2rage-trflash` and `--sa2rage-keep-sign`.
  - In DICOM, tell an SA2RAGE from the scanner's own B1 map made from it and from a tfl scan's anatomical image, which could be taken for INV2, and join an SA2RAGE saved as two series.
  - Take the nominal flip angle of a tfl B1 map from its header or sidecar. It was 80 degrees for every map, so B1 from a 90 degree map was 12.5% too high. The Rust command line warns when it falls back to 80.
  - Multiply B1 by the MP2RAGE's reference voltage over the B1 scan's, from the headers or sidecars. B1 holds only at the voltage of its own scan. Every command line has `--b1-scale` for it, and the page's log and `parameters.json` give the factor.
  - Add an optional residual slope of T1 on B1, `--t1-b1-slope` and a field under Sequence parameters. It is off by default.
  - In the page, apply the rescale slope and intercept of DICOM files, say how many files were left out and why, refuse multi-frame files, and read nested sequences.
  - Fill the MP2RAGE values only from the UNI's own header or sidecars, including sidecars at the top of a BIDS dataset, and keep values that were typed.
  - In a BIDS dataset, leave out `derivatives/`, `sourcedata/` and receive field maps (`RB1COR`), take INV1 and INV2 from the UNI's own acquisition, and use a SA2RAGE stored in two files.
  - Return a BIDS session whose download was declined to pending for recalculation, drop a run that was stopped, and refuse a change of roles during a run.
  - Say how many voxels a B1 map does not cover, and list the input names in `parameters.json`.

## 0.9.20261230

### Patch Changes

- 53c2287: Handle edge-case inputs and clearer warnings across MR-spectroscopy, QSMbly, Easy MP2RAGE, PhantomKit, and Pipeline Builder:

  - **MR-spectroscopy (`lcmodel`)**: Keep metabolite names and ratios on LCModel prior-outlier rows (`+`/`-`), pair infix and hyphen/dot water references (`P-act`/`P-ref`, `P.act`/`P.ref`, `SVS-ref.nii.gz`), warn when an unsuppressed water scan is loaded as a metabolite spectrum, and show specific loader errors for missing companion files or truncated TWIX files.
  - **QSMbly (`qsmbly`)**: Order multi-echo magnitude and phase files by sidecar `EchoTime` when complete, check annotated echoes before running, let removing JSON sidecars clear wrong echo times without discarding manual order, and show validation and run errors in the status bar.
  - **Easy MP2RAGE (`easy-mp2rage`)**: Read BIDS MP2RAGE sidecar fields (applying slice partial Fourier to scalar `NumberShots` and ignoring B1/SA2RAGE sidecars), note preset or assumed parameters, normalize `-0.5..0.5` and lightly overshooting resampled UNI inputs while refusing out-of-range UNI or millisecond timing parameters.
  - **PhantomKit (`phantomkit`)**: Report template alignment quality (foreground Dice, correlation, and NMI), warn in the status bar, report, and exports when alignment is poor, and retry transient HTTP errors when downloading pinned phantom templates.
  - **Pipeline Builder (`pipeline-builder`)**: Catch step cycles, self-references, and undeclared workflow inputs in step conditions before export while warning on unknown step parameters or unrecognized condition syntax.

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

## 0.9.20261219

### Minor Changes

- 5f9182d: Add `scanner.json` bindings and `--report <file>` support to six more MRI portable CLIs (Wave 3: `brain2print`, `browserqc`, `dwi2trx`, `easy-mp2rage`, `hmc`, `noddi`) for zero-rebuild deployment on Philips PRIDE and GE SIGNAWorks scanner consoles.

## 0.8.20261124

### Patch Changes

- Updated dependencies [dce0e7f]
- Updated dependencies [94d6e09]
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

## 0.8.20261106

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
  - @neurodesk/webapp-components@0.22.4

## 0.8.20261031

### Patch Changes

- Updated dependencies [d8ac48c]
- Updated dependencies [b84a269]
  - @neurodesk/webapp-components@0.22.3

## 0.8.20261027

### Patch Changes

- Updated dependencies
  - @neurodesk/webapp-components@0.22.2
- Updated dependencies
  - @neurodesk/webapp-components@0.22.1

## 0.8.20261024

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

## 0.8.20261022

### Patch Changes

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

- Updated dependencies [dd65e6a]

- Updated dependencies [dcc74e7]
  - @neurodesk/webapp-components@0.14.0

## 0.8.20261014

### Patch Changes

- Updated dependencies [27c9549]

- Updated dependencies [850e642]

- Updated dependencies [ad92e2f]
  - @neurodesk/webapp-components@0.13.0

## 0.8.20261012

### Patch Changes

- Updated dependencies
  - @neurodesk/webapp-components@0.12.3

## 0.8.20261010

### Minor Changes

- Advance already released same-day consumers for the shared NIfTI reader fix without reusing immutable release versions.

### Patch Changes

- Updated dependencies

  - @neurodesk/webapp-components@0.12.2

  - @neurodesk/webapp-components@0.12.1

- Updated dependencies

  - @neurodesk/webapp-components@0.12.2

- Updated dependencies
  - @neurodesk/webapp-components@0.12.1

## 0.7.20261010

### Patch Changes

- Align Rust/WASM with the Python reference: derive no-INV2 masks from absolute UNI contrast around its median, and use 0.35–1.7 for B1 extension fitting and extrapolation. Match the unregularized minimum-norm polynomial fit and even-sized median fallback. No-INV2 maps and optional extension results can change. Add independent Python goldens for both B1 sources, fallback, both clamp bounds, sparse samples and rank-deficient fits, and rebuild the shared WASM.

## 0.7.20261009

### Patch Changes

- Updated dependencies [66bf9e9]

- Updated dependencies [501ea0c]
  - @neurodesk/webapp-components@0.12.0

## 0.7.20261007

### Minor Changes

- b7dd98f: Add the `easy-mp2rage` command line with `correct` and `denoise`, the web app's batch operations with the same parameters and output files. It runs the web app's WebAssembly core with Node, and portable Linux x64, Windows x64 and macOS arm64 archives bundle the Node runtime. Before release, each archive must reproduce the Python golden phantom and match the web worker on the pinned 7 T example voxel for voxel. The web app now loads its WebAssembly core and NIfTI code from `@neurodesk/easy-mp2rage`, and `parameters.json` from denoising records the regularization instead of unused MP2RAGE settings.

### Patch Changes

- Updated dependencies [22aa4bf]

  - @neurodesk/webapp-components@0.11.1

- Updated dependencies

  - @neurodesk/webapp-components@0.11.0

- b7dd98f: The web app and the command line refuse INV1 or INV2 images that have UNI's dimensions but a different orientation, voxel size or origin, instead of combining them voxel for voxel with the wrong anatomy. `parameters.json` now records every setting that changes a result: the tfl reference angle, FOV extension, the uncorrected fallback and whether the mask came from INV2 or UNI. Each release archive is checked against Python pipeline outputs for every option, and the committed WebAssembly core is rebuilt from source and compared before packaging.

- Updated dependencies [70f2770]

  - @neurodesk/webapp-components@0.10.2

- Updated dependencies [70f2770]
  - @neurodesk/webapp-components@0.10.2
