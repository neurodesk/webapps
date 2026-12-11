# @neurodesk/ants-denoise

ANTs `DenoiseImage` (the adaptive non-local means filter of Manjón et al. 2010, from the ITKAdaptiveDenoising module) in WebAssembly, `wasm/ants-denoise.{mjs,wasm}` (8.24 MB).

`createDenoiser({createModule, wasmBinary, onLog})` initializes the module. `denoise({image, mask, noiseModel, shrinkFactor, patchRadius, searchRadius})` accepts NIfTI bytes, gzipped or not, and returns uncompressed float32 NIfTI-1 bytes. The defaults are the `DenoiseImage` defaults: `Gaussian`, shrink factor 1, patch radius 1, search radius 2. `noiseModel` can also be `Rician`. The adapter passes every setting explicitly and runs one ITK thread, so the result is the same on every host. The optional mask selects the patch centres that are denoised. Voxels farther than the patch radius from the mask keep their values up to float rounding. In Node, `loadDenoise({onLog})` from `@neurodesk/ants-denoise/node` checks `DENOISE_WASM_SHA256` (`src/pin.js`) before it loads the module.

The toolchain builds without C++ exception catching. An ITK error, such as an unreadable file or a mask on a different grid, aborts the module. `denoise()` then rejects, and the denoiser refuses further work; create a new one. The toolchain also sends module output to the console. The adapter passes the same lines to `onLog` after each run.

On a 193x229x193 T1 the module took 588 seconds in Node on the validation host with a 464 MB heap. Its output was byte-identical to a probe build of the same sources (sha256 `58c3e0e2…`). `test/denoise.test.js` repeats that check when `ANTS_DENOISE_REFERENCE` names the T1.

On the MS FLAIR example of the ANTs DenoiseImage app (240x240x81), the module's output equals native ANTs 2.6.5 `DenoiseImage` (Neurodesk container `ants_2.6.5_20261012`, `ITK_GLOBAL_DEFAULT_NUMBER_OF_THREADS=1`) byte for byte: Gaussian and Rician noise, Rician inside a mask of the nonzero voxels, and patch and search radii of 2 and 2, 1 and 3, and 2 and 3. With its default threads, native ANTs gives other voxels (13.6 % of them, by up to 39.8 on a range of 2011), because the adaptive filter's estimates depend on how ITK splits the image. In Node the example took 57 seconds with a 802 MB heap (1058 MB with the Rician model), and a 166x210x160 whole-head T1 took 394 seconds. `apps/ants-denoise/e2e/expected.json` pins two of these native outputs, and the app's browser tests reproduce them.

## Several workers: `@neurodesk/ants-denoise/slabs`

The module runs one ITK thread: the pinned ITK-Wasm toolchain builds ITK without `ITK_USE_PTHREADS`, so neither of ITK's multi-threaded threaders is compiled in. `denoiseInSlabs({image, mask, parts, settings, denoise})` uses several workers instead. It cuts a 3D NIfTI-1 image into z-slabs, each with a halo of its neighbours' slices, and runs up to `parts` of them at once through `denoise({image, mask})`, which the caller backs with one worker (one module) per call. It then joins the slabs' interiors. `settings` must match what `denoise` passes to `DenoiseImage`, and callers own worker cancellation/termination on abort or slab failure.

The joined output matches one `denoise` call: byte-identical (header included) on axis-aligned volumes with dyadic z-spacing and origin (e.g. 0.5, 1, 1.5, 2 mm), and within float32 resampling rounding (typically < 1e-5 relative error) on oblique grids or non-dyadic spacings/origins because `DenoiseImage.cxx` finishes with a `float` `ResampleImageFilter` whose index-to-point rounding depends on slab-local z numbering. The filter gives each voxel a value from the input within a fixed reach: the local mean and variance (radius 1), the search radius, two patch radii, and for the Rician model ITK's `DiscreteGaussianImageFilter` of variance 2 mm² on the bias image (half-width capped at 32 voxels). It also uses one global number, the input's maximum. `haloSlices(settings)` is beyond that reach (16 slices at the defaults and 1 mm for Rician, 10 for Gaussian). A slab that doesn't contain the maximum gets it in its outermost halo slice, a halo away from anything it keeps.

Each slab keeps at least two halos of interior. An image too thin for two slabs, a shrink factor other than 1, non-finite float voxels, invalid radii, and files the slabs don't handle (NIfTI-2, 4D, unusual datatypes) all go to one call unchanged. Peak memory holds the inflated input, all halo-padded slab copies, all outputs, and the joined buffer in JS alongside a 256 MiB minimum initial WebAssembly heap per concurrent worker (`-sINITIAL_MEMORY=268435456`), so choose `parts` within the browser's memory budget.

Native multi-threaded `DenoiseImage` is not deterministic, and the slabs avoid that: its threads add patch estimates and counts into shared voxels without locks (`itkAdaptiveNonLocalMeansDenoisingImageFilter.hxx`), which is where the 13.6 % of differing voxels above comes from.

Checks:
- `test/slabs.test.js`: byte-identical output on Gaussian and Rician (with and without a mask, gzipped outputs, negative `scl_slope`, and thin 0.125 mm Rician slices), within float32 resampling rounding on 1.2 mm, oblique sform, and 100 µm volumes, plus header/quaternion validation and fallback paths.
- A 208x240x256 T1 (Rician, 8 slabs): 0 of 12,779,520 voxels differ from one call. Run one after another, the slabs take 393 s against 336 s for one call; run at once, the whole image takes about as long as one slab (about 50 s).

Rebuild from the repository root:

```bash
bash packages/ants-denoise/scripts/build.sh /storage/tmp/ants-denoise-build
```

The script downloads the pinned ANTs and ITKAdaptiveDenoising source archives, checks their sha256 and compiles `native/` in the same digest-pinned toolchain with two jobs and no network. After a rebuild, update `src/pin.js` and the pinned phantom output in `test/denoise.test.js`.
