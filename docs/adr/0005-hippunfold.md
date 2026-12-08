# ADR-0005: Browser-native HippUnfold v2.4.1 with clean-room MIT Rust geometry kernels

- Status: accepted
- Date: 2026-12-07

## Context

Hippocampal subfield segmentation and surface unfolding are core neuroimaging workflows for aging, epilepsy, and memory research. Upstream [HippUnfold](https://github.com/khanlab/hippunfold) v2.4.1 (`817119d8`, MIT) orchestrates a 398-step Snakemake pipeline combining ANTs (`N4BiasFieldCorrection`, `antsApplyTransforms`, 2D `antsRegistration`), NiftyReg (`reg_aladin`, `reg_resample`), nnU-Net v1 3D tissue segmentation (T1w, T2w, and contrast-agnostic SynthSeg v0.2), Paul Yushkevich's Greedy + Convert3D (`c3d`), LayNii (`LN2_LAYERS`), Connectome Workbench (`wb_command`, GPL-2.0+), and Python VTK/PyVista/scipy meshing and Laplace–Beltrami solvers.

Running HippUnfold entirely in the browser poses four architectural constraints:

1. **License hygiene:** Connectome Workbench is GPL-2.0+, and we must not vendor GPL code into an MIT browser core or mutate the existing `exes/greedy` distribution.
2. **WebGPU/WASM model compatibility:** nnU-Net v1's 3D `ConvTranspose3d` layers (including anisotropic `[1, 2, 1]` strides at the bottleneck) hit poor or missing WebGPU shader support in ONNX Runtime Web, and fp32 checkpoints (~117 MB each × 15 folds) are unnecessarily heavy for browser delivery.
3. **2D ANTs SyN kernel:** Existing `@neurodesk/hmc-registration` compiles 3D-only ITK (`antsRegistration -d 3`), whereas HippUnfold's `unfoldreg_ants` requires 2D multi-channel SyN registration (`antsRegistration -d 2`) in unfolded coordinates.
4. **Memory budget:** Upstream runs hemispheres in parallel and ensembles all 5 folds by default; browser tabs require serial hemisphere execution and an optional fast single-fold default alongside full 5-fold ensembling.

## Decision

Implement HippUnfold v2.4.1 natively in the browser across four cleanly layered components:

1. **All 3 published nnU-Net v1 models × 5 folds (15 ONNX files):**
   - Export `Task101_hcp1200_T1w`, `Task102_hcp1200_T2w`, and `Task203_synthseg` (`synthseg_v0.2`) directly from pinned upstream Zenodo/Hugging Face checkpoints using `packages/hippunfold/scripts/export_model.py`.
   - Rewrite all 5 `ConvTranspose` nodes (including anisotropic `[1, 2, 1]`) into exact `1×1×1 Conv` + `Reshape` + `Transpose` + `Reshape` depth-to-space equivalents (`max_diff = 0.0`) and quantize weights ≥ 1024 elements to float16 (`Cast` back to fp32), halving each fold from ~117 MB to 58.4 MiB with `≥ 99.996%` argmax parity.
   - Mirror all 15 ONNX folds, CITI168 & UPenn templates, `multihist7sgi` surface/label/2D-metric atlases (MIT, Zenodo 23843485), and CC0 OpenNeuro `ds002168` T1w & T2w examples to `neurodeskorg/webapps` at immutable Hugging Face commits `301fd1a9934cfbd1bebd688d956fdcff2a59dc1b` (models, templates, 2D metric slices, examples) and `f5576dfff369435d7df490c56b30eace9b09cf43` (gzipped GIFTI atlases and rigid transform via HF Xet CDN), pinned in `models/hippunfold.manifest.json`, `apps/hippunfold/examples.json`, `registry/offline-assets.sources.json`, and `registry/offline-assets.lock.json`.
   - Default to a single-fold fast browser mode (`~59 MB` download, 5× faster; dentate gyrus reconstruction opt-in in Advanced settings to keep default browser peak memory bounded) and expose the full 5-fold ensemble in Advanced settings.

2. **Clean-room MIT Rust workspace (`exes/hippunfold`):**
   - `hippunfold-core` implements all non-ANTs/non-NiftyReg/non-LayNii stages from mathematical first principles: NIfTI-1 & GIFTI XML+GZipBase64Binary I/O, Convert3D label/SDT/crop/slice operations, multi-channel SSD Greedy moments/affine/deformable registration for template shape injection and inner/outer half-thickness warping, cell-to-point Marching Tetrahedra isosurfacing, hole filling, QEM decimation, tangential mesh improvement, boundary terminal assignment, cotangent Laplace–Beltrami CG solver (AP/PD), Taubin/Rusinkiewicz normal-projection mean curvature (with vertex-scaled Laplacian smoothing `round(10 * V / 5000).clamp(10, 40)` to match upstream's physical diffusion radius on a ~5k-vertex mesh; empirically, fixed 10 iterations on our ~17k-vertex mesh reduced `sub-1425` L CA4 Dice from `0.956` to `0.9496`), smoothing-based gyrification (sGI), unfolded flatmap construction, barycentric surface/metric/label resampling, 2D ITK warp application, ribbon-to-volume mapping, and 3D KD-tree nearest-GM subfield propagation.
   - `hippunfold-wasm` compiles the core to a single 673 KB (255 KB gzip) WASM module (`packages/hippunfold/wasm/`).
   - `hippunfold-cli` exposes every stage natively for reproducible parity validation against upstream v2.4.1 without touching `exes/greedy`.

3. **Shared & dedicated WASM C++ kernels:**
   - Reuse `@neurodesk/n4` (with upstream `-d 3 -i in -o [out,bias]` arguments), `@neurodesk/hmc-registration` (`antsApplyTransforms` 3D), and `@neurodesk/laynii` (`LN2_LAYERS` v2.10.0, verified bit-identical `MAE = 0.000000` against upstream LayNii v2.7.0).
   - Add reusable `@neurodesk/niftyreg` (`packages/niftyreg`, BSD-3-Clause, pinned `8ad2f115`) for deterministic `reg_aladin`, `reg_resample`, and `reg_f3d` in single-threaded WASM.
   - Add dedicated 2D ANTs SyN WASM (`packages/hippunfold/ants2d`, pinned ANTs `52bc0ab5`, `Dimension=2`) for `unfoldreg_ants`.

4. **Standard imaging workspace (`apps/hippunfold`):**
   - Uses the canonical `@neurodesk/webapp-components` shell, NiiVue 3-Plane + Native 3D GIFTI surface + Unfolded Flatmap views, subfield/thickness/curvature/sGI overlays, BIDS-named outputs + ZIP bundle, and WebMCP `automation.json` contract.

## Consequences

- Zero GPL Workbench dependencies enter the repository, and `exes/greedy` stays completely untouched.
- Browser downloads stay light (`~59 MB` for single-fold fast mode) while full 5-fold upstream nnU-Net parity (`fg Dice ≥ 0.999` on `sub-1425`: T1w L & R, T2w R, SynthSeg R) remains one toggle away in Advanced settings.
- Subfield volumes are measured directly on the native-space 0.2 mm cropped segmentation (`space-crop{T1w|T2w}`) and exported in upstream wide `volumes.tsv` format (`subject\themi\tSub\tCA1\tCA2\tCA3\tCA4\tDG\tSRLM\tCyst`), matching upstream `qc.smk:compute_subfield_volumes` to `< 0.01 mm³` on identical masks.
- All 48 remote assets are pinned across two immutable Hugging Face commits and locked for offline desktop distribution.
- Reference parity tests live in `packages/hippunfold/test/reference/parity.test.js` (`test:reference`, asserting shape-injection Dice `≥ 0.98`, LayNii IO MAE `< 1e-4`, subfield Dice `≥ 0.95` on Sub/CA1/CA4/DG/SRLM, GIFTI structure metadata, and `< 0.01 mm³` crop volume parity against upstream v2.4.1), keeping `pnpm test:packages` strictly offline.
