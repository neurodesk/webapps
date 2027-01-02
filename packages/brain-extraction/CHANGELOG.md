# @neurodesk/brain-extraction

## 0.7.20270101

### Patch Changes

- @neurodesk/synthsr@0.7.20270101

## 0.7.20261230

### Patch Changes

- @neurodesk/synthsr@0.7.20261230
- @neurodesk/synthstrip@0.2.0

## 0.7.20261219

### Minor Changes

- Add machine-readable `scanner.json` run contracts stamped into portable CLI archives, Ed25519-signed `scanner-catalog.json` generation/verification, static Linux ELF glibc/GLIBCXX baseline verification, structured `--report <file>` JSON output across all 12 scanner CLIs, `--classical-only` offline mode + `--report` for QSMbly, and the consolidated pure-Rust `exes/qiba-msk` CLI.

### Patch Changes

- Updated dependencies
- Updated dependencies
- Updated dependencies [d9f0974]
  - @neurodesk/synthsr@0.7.20261219

## 0.6.20261124

### Minor Changes

- f316dac: Migrate every MindGrab/MindMap/MindSnap app, package and Node driver from the preview `@brainchop/mindgrab` releases (`0.1.20260813`, `0.1.20260925`, `0.1.20261008`) to `@brainchop/core@1.0.0`.

  - Replaces `-gpu.wasm` binaries with `@brainchop/core`'s pure-JS WebGPU V4 runtime (`models/*.bin`, optional `shader-f16` with `f32` fallback, automatic `LowMem128` + paced Z-chunking), alongside updated WebGL2 (`glGetError` / `isContextLost()` checks) and threaded CPU WASM fallbacks.
  - Picks up explicit `inference-failed` errors on empty masks or degenerate segmentations, MindMap-18 v4.0 Gold, MindSnap-104 v4.0 Gold, MindMap-Fast v3.5 (`16chan18cls` alias), and coil-flare-safe conform (`f_high = 0.98`).
  - Unifies all shared MindGrab WASM binaries under `_runtime/mindgrab/1.0.0/` (`mindgrab-wasm-1-0-0`), strips duplicate bundled MindGrab weights/WASM from `ants`, `fireants`, `greedy`, `brain2print`, and `fastprep`, updates `brainchop-mindgrab` CLI options (`-v`/`--version`, `--no-turbo`), updates package/repository links to `neuroneural/brainchop-core`, and re-records all Chromium CPU validation baselines (MindGrab FreeSurfer SynthSeg Dice 0.9799).

### Patch Changes

- Updated dependencies [f316dac]
- Updated dependencies [01e85d7]
  - @neurodesk/node-drivers@0.4.0
  - @neurodesk/synthsr@0.6.20261124
  - @neurodesk/synthstrip@0.2.0

## 0.5.20261119

### Patch Changes

- @neurodesk/synthsr@0.6.20261119
- @neurodesk/synthstrip@0.2.0

## 0.5.20261113

### Patch Changes

- Updated dependencies [9312d3a]
  - @neurodesk/synthsr@0.6.20261113
  - @neurodesk/synthstrip@0.2.0

## 0.5.20261112

## 0.5.20261111

### Patch Changes

- @neurodesk/synthsr@0.6.20261111
- @neurodesk/synthstrip@0.2.0

## 0.5.20261109

### Patch Changes

- @neurodesk/synthsr@0.6.20261109
- @neurodesk/synthstrip@0.2.0

## 0.5.20261108

### Patch Changes

- @neurodesk/synthsr@0.6.20261108
- @neurodesk/synthstrip@0.2.0

## 0.5.20261104

### Patch Changes

- @neurodesk/synthsr@0.6.20261104
- @neurodesk/synthstrip@0.2.0

## 0.5.20261103

### Patch Changes

- @neurodesk/synthsr@0.6.20261103
- @neurodesk/synthstrip@0.2.0
- Updated dependencies [71881c8]
  - @neurodesk/node-drivers@0.3.2
  - @neurodesk/synthsr@0.6.20261103
  - @neurodesk/synthstrip@0.2.0

## 0.5.20261031

### Patch Changes

- Updated dependencies [d8ac48c]
  - @neurodesk/node-drivers@0.3.1
  - @neurodesk/synthsr@0.6.20261031
  - @neurodesk/synthstrip@0.2.0

## 0.5.20261027

### Patch Changes

- c85586a: Rebuild the BET kernel from QSM.rs 95be94b, the commit QSMbly's browser bundle now locks. BET's source is unchanged between the two commits and the mask on the test image is identical. The module stays 84,345 bytes, with different embedded source paths and code layout.
- @neurodesk/synthsr@0.6.20261027
- @neurodesk/synthstrip@0.2.0
- @neurodesk/synthsr@0.6.20261027
- @neurodesk/synthstrip@0.2.0

## 0.5.20261025

### Patch Changes

- @neurodesk/synthsr@0.6.20261025
- @neurodesk/synthstrip@0.2.0
- Updated dependencies [99037b6]
  - @neurodesk/synthsr@0.6.20261025
  - @neurodesk/synthstrip@0.2.0

## 0.5.20261024

### Patch Changes

- @neurodesk/synthsr@0.6.20261024
- @neurodesk/synthstrip@0.2.0
- Updated dependencies [5b5ff35]
  - @neurodesk/node-drivers@0.3.0
  - @neurodesk/synthsr@0.6.20261024
  - @neurodesk/synthstrip@0.2.0
- @neurodesk/synthsr@0.6.20261024
- @neurodesk/synthstrip@0.2.0
- @neurodesk/synthsr@0.6.20261024
- @neurodesk/synthstrip@0.2.0
- @neurodesk/synthsr@0.6.20261024
- @neurodesk/synthstrip@0.2.0
- @neurodesk/synthsr@0.6.20261024
- @neurodesk/synthstrip@0.2.0
- Updated dependencies
- Updated dependencies [5b5ff35]
  - @neurodesk/synthsr@0.6.20261024
  - @neurodesk/node-drivers@0.3.0
  - @neurodesk/synthstrip@0.2.0
- @neurodesk/synthsr@0.6.20261024
- @neurodesk/synthstrip@0.2.0

## 0.5.20261022

### Patch Changes

- @neurodesk/synthsr@0.6.20261022
- @neurodesk/synthstrip@0.2.0

## 0.5.20261020

### Patch Changes

- @neurodesk/synthsr@0.6.20261020
- @neurodesk/synthstrip@0.2.0
- Updated dependencies
  - @neurodesk/synthstrip@0.2.0

## 0.4.20261020

### Patch Changes

- @neurodesk/synthsr@0.6.20261020
- @neurodesk/synthstrip@0.1.5
- Record the injected MindGrab runtime's actual version in brain extraction provenance, including SYNcro's separately pinned build.
  - @neurodesk/synthsr@0.6.20261020
  - @neurodesk/synthstrip@0.1.5
- Updated dependencies [d1fa022]

  - @neurodesk/synthsr@0.6.20261020
  - @neurodesk/synthstrip@0.1.5

- @neurodesk/synthsr@0.6.20261020

- 657c330: Record the injected MindGrab runtime's actual version in brain extraction provenance, including SYNcro's separately pinned build.

  - @neurodesk/synthsr@0.6.20261020
  - @neurodesk/synthstrip@0.1.5

- @neurodesk/synthstrip@0.1.5

- Updated dependencies [d1fa022]

  - @neurodesk/synthsr@0.6.20261020
  - @neurodesk/synthstrip@0.1.5

- 657c330: Record the injected MindGrab runtime's actual version in brain extraction provenance, including SYNcro's separately pinned build.

- Record the injected MindGrab runtime's actual version in brain extraction provenance, including SYNcro's separately pinned build.

  - @neurodesk/synthsr@0.6.20261020
  - @neurodesk/synthstrip@0.1.5

- Record the injected MindGrab runtime's actual version in brain extraction provenance, including SYNcro's separately pinned build.

- @neurodesk/synthsr@0.6.20261020
- @neurodesk/synthstrip@0.1.5
- @neurodesk/synthsr@0.6.20261020

- @neurodesk/synthsr@0.6.20261020
- @neurodesk/synthstrip@0.1.5
- @neurodesk/synthsr@0.6.20261020
- @neurodesk/synthstrip@0.1.5
- @neurodesk/synthsr@0.6.20261020

## 0.4.20261019

### Patch Changes

- @neurodesk/synthsr@0.6.20261019

- @neurodesk/synthstrip@0.1.5

- 5ad652c: Load the shared compact BET WebAssembly kernel in the browser instead of a second full QSM bundle. Align its core pin with QSMbly while preserving the existing BET mask references and original image geometry.

- Updated dependencies [da2584b]
  - @neurodesk/synthsr@0.6.20261019
  - @neurodesk/synthstrip@0.1.5

## 0.4.20261018

### Patch Changes

- @neurodesk/synthsr@0.6.20261018
- @neurodesk/synthstrip@0.1.5
- @neurodesk/synthsr@0.6.20261018
- @neurodesk/synthstrip@0.1.5

- @neurodesk/synthsr@0.6.20261018

- @neurodesk/synthstrip@0.1.5

## 0.4.20261017

### Patch Changes

- @neurodesk/synthsr@0.6.20261017
- @neurodesk/synthstrip@0.1.5

- @neurodesk/synthsr@0.6.20261017

- @neurodesk/synthstrip@0.1.5

## 0.4.20261016

### Patch Changes

- @neurodesk/synthsr@0.6.20261016
- @neurodesk/synthstrip@0.1.5
- @neurodesk/synthsr@0.6.20261016
- @neurodesk/synthstrip@0.1.5

- @neurodesk/synthsr@0.6.20261016

- @neurodesk/synthstrip@0.1.5

## 0.4.20261015

### Patch Changes

- @neurodesk/synthsr@0.6.20261015
- @neurodesk/synthstrip@0.1.5
- Updated dependencies [84d192a]

  - @neurodesk/synthsr@0.6.20261015

- @neurodesk/synthsr@0.6.20261015

- @neurodesk/synthstrip@0.1.5

- Updated dependencies [84d192a]
  - @neurodesk/synthsr@0.6.20261015

## 0.4.20261014

### Patch Changes

- Updated dependencies [850e642]
  - @neurodesk/synthsr@0.6.20261014
  - @neurodesk/synthstrip@0.1.5

## 0.4.20261012

### Patch Changes

- @neurodesk/synthsr@0.6.20261012
- @neurodesk/synthstrip@0.1.5

- @neurodesk/synthsr@0.6.20261012

- @neurodesk/synthstrip@0.1.5

## 0.4.20261010

### Patch Changes

- @neurodesk/synthsr@0.6.20261010
- @neurodesk/synthstrip@0.1.5
- Move caller-pinned MindGrab and niimath Node drivers and their independent browser parity validation to dependency-free `@neurodesk/node-drivers`. Migrate every command line and remove the old runtime-support exports. Keep SynthSR and SynthStrip browser runtimes out of production Node deployments so portable brain-extraction and BrowserQC archives omit browser dependencies.
- Updated dependencies

  - @neurodesk/node-drivers@0.2.0
  - @neurodesk/synthsr@0.6.20261010
  - @neurodesk/synthstrip@0.1.5

- @neurodesk/synthsr@0.6.20261010

- @neurodesk/synthstrip@0.1.5

- Move caller-pinned MindGrab and niimath Node drivers and their independent browser parity validation to dependency-free `@neurodesk/node-drivers`. Migrate every command line and remove the old runtime-support exports. Keep SynthSR and SynthStrip browser runtimes out of production Node deployments so portable brain-extraction and BrowserQC archives omit browser dependencies.

- Updated dependencies
  - @neurodesk/node-drivers@0.2.0
  - @neurodesk/synthsr@0.6.20261010
  - @neurodesk/synthstrip@0.1.5

## 0.4.20261009

### Minor Changes

- bb10737: Add the `brain-extraction` command line: SynthStrip on ONNX Runtime Node and BET on a single-threaded WebAssembly build of the same qsm-core BET the web app runs, writing the web app's brain image and mask under the same names. It takes `--method synthstrip|bet` and BET's `--fractional-intensity`; `--method mindgrab` explains that MindGrab follows with #162. The SynthStrip model is installed with SHA-256 checks on every load, and the command line ships as portable Linux x64 and Windows x64 archives and a signed macOS arm64 installer that each bundle Node and the model. Each release must reproduce the web app's results on the pinned T1 example, as recorded in a browser: identical NIfTI headers, brain intensities and mask voxel counts, a BET mask identical bit for bit, and a SynthStrip mask Dice of 0.99995 or better. The web app now takes its download names and NIfTI writer from `@neurodesk/brain-extraction`, and its SynthStrip model pin from `@neurodesk/synthstrip/model`.
- 07f3a14: Add `--method mindgrab` to the `brain-extraction` command line. It runs `@brainchop/mindgrab`'s CPU module through the shared Node driver with the web app's options and writes the brain image and mask the web app downloads. The web app and the command line now both use `@brainchop/mindgrab` 0.1.20260925. Each release must reproduce the web app's MindGrab CPU result on the pinned T1 example bit for bit, as recorded in a browser, with identical NIfTI headers and brain intensities.

- bb10737: Add the `brain-extraction` command line: SynthStrip on ONNX Runtime Node and BET on a single-threaded WebAssembly build of the same qsm-core BET the web app runs, writing the web app's brain image and mask under the same names. It takes `--method synthstrip|bet` and BET's `--fractional-intensity`; `--method mindgrab` explains that MindGrab follows with #162. The SynthStrip model is installed with SHA-256 checks on every load, and the command line ships as portable Linux x64 and Windows x64 archives and a signed macOS arm64 installer that each bundle Node and the model. Each release must reproduce the web app's results on the pinned T1 example, as recorded in a browser: identical NIfTI headers, brain intensities and mask voxel counts, a BET mask identical bit for bit, and a SynthStrip mask Dice of 0.99995 or better. The web app now takes its download names and NIfTI writer from `@neurodesk/brain-extraction`, and its SynthStrip model pin from `@neurodesk/synthstrip/model`.

- 07f3a14: Add `--method mindgrab` to the `brain-extraction` command line. It runs `@brainchop/mindgrab`'s CPU module through the shared Node driver with the web app's options and writes the brain image and mask the web app downloads. The web app and the command line now both use `@brainchop/mindgrab` 0.1.20260925. Each release must reproduce the web app's MindGrab CPU result on the pinned T1 example bit for bit, as recorded in a browser, with identical NIfTI headers and brain intensities.

### Patch Changes

- Updated dependencies [bb10737]
- Updated dependencies [64ffefa]

  - @neurodesk/synthstrip@0.1.4
  - @neurodesk/runtime-support@0.3.0
  - @neurodesk/synthsr@0.6.20261009

- Updated dependencies [bb10737]

- Updated dependencies [64ffefa]
  - @neurodesk/synthstrip@0.1.4
  - @neurodesk/runtime-support@0.3.0
  - @neurodesk/synthsr@0.6.20261009

## 0.1.23

### Patch Changes

- @neurodesk/synthsr@0.6.20261007

## 0.1.22

### Patch Changes

- @neurodesk/synthsr@0.6.20261007

## 0.1.21

### Patch Changes

- @neurodesk/synthsr@0.6.20261007

## 0.1.20

### Patch Changes

- Updated dependencies
  - @neurodesk/synthsr@0.6.20261005

## 0.1.19

### Patch Changes

- Updated dependencies
  - @neurodesk/synthsr@0.6.20261004

## 0.1.18

### Patch Changes

- @neurodesk/synthsr@0.6.20261004

## 0.1.17

### Patch Changes

- @neurodesk/synthsr@0.6.20261004

## 0.1.16

### Patch Changes

- Updated dependencies [257192b]
  - @neurodesk/synthsr@0.6.20261004

## 0.1.15

### Patch Changes

- @neurodesk/synthsr@0.5.20261004

## 0.1.14

### Patch Changes

- @neurodesk/synthsr@0.5.20261003

## 0.1.13

### Patch Changes

- @neurodesk/synthsr@0.5.20260930

## 0.1.12

### Patch Changes

- @neurodesk/synthsr@0.5.20260930

## 0.1.11

### Patch Changes

- @neurodesk/synthsr@0.5.20260928

## 0.1.10

### Patch Changes

- @neurodesk/synthsr@0.5.20260928

## 0.1.9

### Patch Changes

- @neurodesk/synthsr@0.4.20260928

## 0.1.8

### Patch Changes

- @neurodesk/synthsr@0.4.20260924

## 0.1.7

### Patch Changes

- @neurodesk/synthsr@0.4.20260923

## 0.1.6

### Patch Changes

- @neurodesk/synthsr@0.4.20260920

## 0.1.5

### Patch Changes

- @neurodesk/synthsr@0.4.20260920

## 0.1.4

### Patch Changes

- @neurodesk/synthsr@0.4.20260920

## 0.1.3

### Patch Changes

- @neurodesk/synthsr@0.4.20260918

## 0.1.2

### Patch Changes

- @neurodesk/synthsr@0.4.20260918

## 0.1.1

### Patch Changes

- @neurodesk/synthsr@0.4.20260916
