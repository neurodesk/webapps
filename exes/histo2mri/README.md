# histo2mri (Rust)

A Rust port of the [histo2mri](https://github.com/spittayapong/histo2mri) v0.2.0 registration
pipeline, which registers a cleaned 2D histology section to a 3D T1w MRI. It is built natively
and as WebAssembly (`wasm32-unknown-unknown` with `+simd128`). The JavaScript package
[`@neurodesk/histo2mri`](../../packages/histo2mri/README.md) drives the WebAssembly
build in the browser and in Node.

Implemented so far (Steps 1A–1D and the export):

| Step | Stage of histo2mri | What it does |
|---|---|---|
| 1A | Stage 1, preprocessing | Banded TIFF decoding (Deflate, predictor 2, strips or tiles), mounting (flip), downsampling to the low-resolution grid, NIfTI loading and reorientation, MRI slab. |
| 1B | Stage 2, matching | Scale search, HOG shortlist scans over z, re-ranking, RANSAC configurations and outlier filtering. Produces the clean matches. |
| 1C | Stage 3, initial surface | Common canvas, global plane (similarity fit and RANSAC), robust TPS and the in-plane filter, residual 3D/2D TPS, histology resampled on the initial surface, fold check. |
| 1D | Stage 4, curved-sheet refinement | Warm start of the residual surface, the 32× supersampled base sheet, `pyramid_refinement` on 12², 24² and 32² control grids (in-plane B-spline FFD, normal offset, residual-free block; Adam with early stopping), both similarity profiles (`default`: SSIM, `he-cblock`: MIND), and the fold-fix rerun with the shrunk residual. Every operator has a hand-written adjoint. |
| export | Stage 5 | The version 5 `*_transform_grid.npz` (same keys, dtypes and shapes as histo2mri's). |

## Crates

- `core/`: the pipeline. Its only dependencies are `miniz_oxide`, `serde` and `serde_json`, and it
  contains no unsafe code.
- `cli/`: the native `histo2mri-parity` binary. It runs Steps 1A–1D, writes the transform grid,
  and can check each step against histo2mri parity fixtures.
- `wasm/`: a plain C ABI over the module's linear memory, without wasm-bindgen. Every export
  returns 0 or a negative error code. The output is then read with `hmm_out_ptr` and
  `hmm_out_len`. Step 1D runs in bounded steps (`hmm_stage4_step`), so a host can report
  progress and cancel between them.

## Numerical parity

Each step reproduces the reference to the following tolerances:

- Step 1A: bitwise.
- Step 1B: identical decisions (scale, configuration, matches, random streams). Scores agree to
  within 5e-5.
- Step 1C: the global plane is exact, and the robust TPS agrees to about 1e-14 relative.
- Step 1D: the final sheet is compared with the container's by 3D distance per pixel, valid
  pixels, folding and the MRI sampled on the sheet. The refinement's loss and gradients are
  computed in float64 with the reference's float32 interpolation weights. Its iteration-0
  gradients agree with float64 finite differences of the same loss. They can differ from the
  reference's float32 gradients by a few percent on single control points, where one pixel of
  the two sheets lies on different sides of a voxel plane of the trilinear MRI lookup.
- Export: affines bitwise, every other array within the Step 1D tolerances.

Getting there required reproducing several pieces of the reference exactly:

- NumPy's float32/float64 promotion rules and the BLAS summation orders;
- the PCG64 generator (NumPy `Generator`);
- MT19937 (`torch.randperm`);
- float64 thin-plate splines solved by LU with iterative refinement.

The shortlist merge is exact, so results do not depend on the number of workers.

Parity fixtures come from a histo2mri container run. They are not part of this repository.

## Build and test

Requires Rust with the `wasm32-unknown-unknown` target. The committed WebAssembly module
(`packages/histo2mri/wasm/histo2mri.wasm`) is built with rustc 1.100.1, the
version CI checks it against.

```bash
make build    # native release CLI
make test     # unit tests
make lint     # clippy (native and wasm32) and rustfmt check
make wasm     # rebuild the committed WebAssembly module of @neurodesk/histo2mri
HISTO2MRI_PARITY_FIXTURES_DIR=/path/to/parity/set make parity   # native CLI vs container fixtures
```

## CLI

```bash
histo2mri-parity run \
  --histo sub-X_desc-clean_BF.tif --histo-mask sub-X_desc-tissue_mask.tif \
  --mri sub-X_T1w.nii.gz --mri-mask sub-X_desc-brain_mask.nii.gz \
  --pixel-size-um 2.0,2.0 --orientation coronal --rotation 0 --flip x \
  [--workers N] [--ransac-sample-size N] [--profile default|he-cblock] [--out GRID.npz] \
  [--subject sub-X --sample sample-Y --stain S --section-id ID] \
  [--crop-origin-xy X,Y --source-shape-hw H,W] \
  [--fixtures DIR] [--report OUT.json] [--dump DIR]
```

`--crop-origin-xy` and `--source-shape-hw` come from cleanslide's sidecar (`Measurements`); the
transform grid uses them to map back to the raw slide. `--profile` defaults to `default`, as in
histo2mri.

Pixel size and mounting (`SectionOrientation`, `SectionRotation`, `SectionFlip`: rotate, then
flip, in the viewer frame) cannot be recovered from the images. They are therefore required and
never defaulted.

- A wrong flip registers plausibly onto the wrong side.
- Arbitrary `SectionRotation` angles are supported (nonzero rotations buffer the slide in memory before downsampling).
- `--ransac-sample-size` defaults to 5, as in histo2mri.

## Licence

MIT, as histo2mri. See [LICENSE](LICENSE).
