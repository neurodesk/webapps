# Histology to MRI

Registers one 2D histology section to a 3D MRI on a curved surface through the volume, with
[histo2mri](https://github.com/spittayapong/histo2mri). In the browser it runs
`@neurodesk/histo2mri`, the Rust port of histo2mri 0.2.0 built as WebAssembly with SIMD128, in
Web Workers; cancelling terminates the workers.

1. **Inputs**: one 3D NIfTI MRI and one histology section (TIFF, PNG or JPEG, or a section picked
   from a BIDS microscopy folder). A brain mask is optional when **Preprocess raw MRI** is on,
   which generates it; a tissue mask is optional when **Clean the raw slide first** is on, which
   generates it. Run in browser reads TIFF sections and masks (TIFF or PNG raw slides when
   cleaning); for PNG or JPEG otherwise, export the CLI.
2. **Section settings**: the pixel size and the mounting (cutting plane, rotation, flip; rotate,
   then flip, in the viewer frame) cannot be recovered from the images and are never defaulted;
   nothing runs until all are set. A calibrated OME-TIFF or ImageJ TIFF fills in the pixel
   size. A wrong flip registers plausibly onto the wrong side.
3. **Raw slide cleaning** (optional): cleanslide 0.2.0 inverts and stretches the slide and writes
   its tissue mask. In the browser it works at up to 20 µm per pixel to fit browser memory; the
   transform grid still maps back to the full-resolution slide.
4. **Raw MRI preparation** (optional): histo2mri 0.2.0 `preprocess-mri`, with ANTs N4 bias
   correction in WebAssembly (`@neurodesk/n4`) and SynthSeg 2.0 on WebGPU
   (`@neurodesk/synthseg`, 53 MB model downloaded on first use and checked against its SHA-256).
   It runs at 1 mm only: without WebGPU or enough memory it is refused, with no CPU or coarser
   fallback.
5. **Registration**: matching, initial surface and curved-sheet refinement, as histo2mri
   0.2.0. The engine and its numerical parity are described in
   [`packages/histo2mri`](../../packages/histo2mri/README.md) and
   [`exes/histo2mri`](../../exes/histo2mri/README.md).

Three routes run the same request:

- **Run in browser** (default): everything on this computer; nothing is uploaded.
- **Run on compute server**: sends the inputs to a `neurodesk-compute` server, which runs the
  pinned container
  `vnmd/histo2mri_0.2.0@sha256:fd1e60506ad8beae62be58f5087a6c2419b9a1d952b18280769be4f3db8e7d6a`
  at full resolution, with its registration QC images and, when enabled, cleanslide outputs.
  It uses an NVIDIA GPU of the Turing generation (2018) or newer with driver 525.60.13 or
  newer (tested with 535; Blackwell cards such as the RTX 50 series need 570.26 or newer);
  otherwise it runs on the CPU, much more slowly.
  While a server that offers histo2mri is connected, this is the highlighted run button and
  **Run in browser** is the secondary one.
- **Export CLI**: a runnable shell script for `histo2mri register`, or `histo2mri bids` for a
  BIDS folder. The app registers one section at a time; for a whole dataset, run
  `histo2mri bids` in the container.

The result opens in a 3D NiiVue view with the histology drawn into the MRI, and in a zoomable
MRI-on-histology view (NiiVue `NVSlide` tiles at the slide's full resolution) with linked
crosshairs.

Outputs: the version 5 `*_transform_grid.npz`; the histology in MRI space (NIfTI); the
histology and the MRI on the registered sheet (two pixel-matched TIFFs); the MRI on the
histology at full slide resolution (TIFF); with preparation, the prepared T1w, brain mask and a
QC image; the run log; or all of them as one ZIP.

## Validation

On NextBrain `NB_EX9-19` (`sub-NBEX919_sample-P2306_stain-HE`), provisioned with
`scripts/e2e-test-data.mjs`:

- `e2e/nextbrain-clean.spec.js`: with a prepared MRI and brain mask, the browser writes the
  pinned reference transform grid byte for byte, and requests nothing for preprocessing.
- `e2e/nextbrain-webgpu.spec.js` (full scan, hardware WebGPU) compares the browser run with
  the reference Python container run (`histo2mri 0.2.0` on CPU) on the same scan. The browser
  prepares the raw MRI with WebGPU SynthSeg 2.0 and WebAssembly N4, then registers the section.
  - Brain mask Dice: 1.0 (limit ≥ 0.9999).
  - Prepared T1w, 95th-percentile relative difference: 2.82e-5 (limit < 1e-4).
  - Registered sheets, 95th-percentile 3D displacement: 0.776 mm (limit < 1 mm).

Step-by-step parity of the engine with the histo2mri container is in
[`packages/histo2mri`](../../packages/histo2mri/README.md) and
[`exes/histo2mri`](../../exes/histo2mri/README.md).
