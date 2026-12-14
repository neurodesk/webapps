# @neurodesk/histo-mri-mapper

A DOM-free JavaScript engine for registering a cleaned 2D histology section to a 3D T1w MRI.
It runs the WebAssembly build of the Rust port of
[histo2mri](https://github.com/spittayapong/histo2mri) v0.1.1. The Rust sources are in
[`exes/histo-mri-mapper`](../../exes/histo-mri-mapper/README.md). The engine runs in the browser
and in Node 22 or later.

Implemented so far:

- 1A: preprocessing;
- 1B: matching;
- 1C: the initial surface;
- 1D: curved-sheet refinement;
- the version 5 transform grid (`*_transform_grid.npz`), as histo2mri writes it.

## Usage

```js
import { RegistrationEngine, blobByteSource } from '@neurodesk/histo-mri-mapper';

const engine = await RegistrationEngine.create({ workers: navigator.hardwareConcurrency });
const histology = await engine.openTiff(blobByteSource(cleanTifFile));      // *_desc-clean_BF.tif
const histologyMask = await engine.openTiff(blobByteSource(maskTifFile));   // *_desc-tissue_mask.tif

const run = engine.prepare({
  histology,
  histologyMask,
  mri: new Uint8Array(await t1wFile.arrayBuffer()),         // NIfTI (.nii or .nii.gz)
  mriMask: new Uint8Array(await brainMaskFile.arrayBuffer()),
  pixelSizeUm: [2.0, 2.0],                                  // required, never defaulted
  mounting: { orientation: 'coronal', rotationDeg: 0, flip: 'x' }, // required, never defaulted
  profile: 'default',                                       // or 'he-cblock' (MIND similarity)
  exportMeta: { subjectId: 'sub-X', sectionId: 'sub-X_sample-Y_stain-S', cropOriginXy: [x, y], sourceShapeHw: [h, w] },
});

const { progress, cancel, result } = run.start({ signal });
for await (const ev of progress) console.log(ev); // {type:'stage'|'progress', stage:'1A'|'1B'|'1C'|'1D'|'export', ...}
const out = await result;
// { stage1, stage2, stage3, stage4, transformGrid (npz bytes), timings, memory,
//   qc(), qcSheet(), check(), checkStage4Fixture(), checkStage4(), checkStage5(), dispose() }
download(new Blob([out.transformGrid]), 'sub-X_..._transform_grid.npz');
out.dispose();
```

## Request fields

- **Pixel size** (`pixelSizeUm`) and **mounting** (`orientation`, `rotationDeg`, `flip`) cannot
  be recovered from the images, so the request must give them. The mounting follows the BIDS
  sidecar fields `SectionOrientation`, `SectionRotation` and `SectionFlip`: rotate, then flip, in
  the viewer frame. A wrong flip registers plausibly onto the wrong side. A wrong pixel size
  rescales the whole matching. Only `rotationDeg: 0` is supported so far.
- **Histology** is read in horizontal bands through a `SlideTileSource`. A slide is never held
  whole in memory. `TiffSlideSource` reads classic TIFF and BigTIFF (strips or tiles,
  uncompressed or Deflate, with or without a horizontal predictor) from any random-access byte
  source (`blobByteSource`, `bufferByteSource`, or `fileByteSource` from `./node`).
  `ArraySlideSource` wraps pixels already in memory. Every read takes an `AbortSignal`.
- **`ransacSampleSize`** defaults to 5, as in histo2mri.
- **`profile`**: `'default'` (SSIM) or `'he-cblock'` (MIND, and the outlier filter of that
  profile); defaults to `'default'`, as in histo2mri.
- **`exportMeta`** (optional): labels the transform grid records but the images do not carry
  (`subjectId`, `sample`, `stain`, `sectionId`, `histoSource`, `mriSource`), and cleanslide's
  crop of the raw slide (`cropOriginXy`, `sourceShapeHw`, from its sidecar's `Measurements`).
- **`stopAfter: '1C'`** skips the refinement and the export. `refineStepIterations` (default 20)
  sets how many refinement iterations run between progress events and cancellation checks.

## Workers

The HOG shortlist scans of Step 1B are split into z shards. Each shard runs on a worker that
holds its own instance of the module: Web Workers in the browser, `worker_threads` in Node. The
merge is exact, so the result is identical for any number of workers. Step 1D runs on the main
instance (inside your own worker, if the engine is created in one), in bounded steps that yield
to the event loop.

## Build and test

```bash
pnpm --filter @neurodesk/histo-mri-mapper build:wasm   # needs rustc 1.100.1 + wasm32-unknown-unknown
node packages/histo-mri-mapper/scripts/build-wasm.mjs --check
pnpm --filter @neurodesk/histo-mri-mapper test
```

`wasm/histo_mri_mapper.wasm` is committed, so the web app and the Node tests run without a Rust
toolchain. After a change to `exes/histo-mri-mapper`, rebuild it with `build:wasm` on Linux and
commit the result. The build is byte-for-byte reproducible with the pinned rustc: source paths
are remapped to fixed prefixes, so no path of the build machine ends up in the module. `--check`
rebuilds and fails unless the result equals the committed module; CI
(`.github/workflows/histo-mri-mapper-native.yml`) runs it on every change to either directory.

The parity test checks every gate of Steps 1A–1D and the export against histo2mri container
fixtures, with 1 and 4 workers, and that both worker counts write identical `.npz` bytes. It runs
only when `HISTO2MRI_PARITY_FIXTURES_DIR` points to a parity set, and skips otherwise. The
fixtures are not part of this repository.

- `HISTO2MRI_PARITY_WORKERS` sets the worker counts to test (default `1,4`).
- `HISTO2MRI_PARITY_SECTIONS` limits the run to some sections.
- `HISTO2MRI_PARITY_REPORT_DIR` writes the per-run reports and transform grids.
- `HISTO2MRI_PARITY_STAGE4_FIXTURE` selects the Step 1D gates fed with the fixture's own
  refinement inputs (0 none, 1 iteration 0, 2 full schedule, 3 both; default 3, first worker
  count only), and `HISTO2MRI_PARITY_FD` the finite-difference components per control grid.
- `HISTO2MRI_PARITY_EXPECT_FAIL` lists gate-name prefixes that are reported but not asserted.

## Licence

MIT. See [LICENSE](LICENSE).
