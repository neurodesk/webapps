# GlioMODA

Segments adult gliomas on native full-head or BraTS/SRI24 brain MRI with the GlioMODA networks
(Canisius et al., medRxiv 2025). The inference method, models and validation are in
`packages/gliomoda`, shared SRI24 alignment and skull stripping live in `packages/brats-preprocess`,
and this app is the browser interface.

- Input: one to four NIfTI images or DICOM series (full-head native scans on different grids, or
  prepared `240 × 240 × 155`, `1 mm` SRI24 volumes). Each file takes the sequence its name states
  (`t1c`, `t1ce`, `t1gd`, `flair`, `t2f`, `fla`, `t1`, `t1n`, `t1w`, `t2`, `t2w`, and BIDS `ce-`
  T1w), the rest fill the free sequences, and four selects change the assignment.
- Preprocessing: `Auto` (default) co-registers native or skull-on scans to the centre sequence
  (`t1c → t1n → t2f → t2w`), aligns rigidly to SRI24 with Greedy (single composed interpolation),
  skull-strips with SynthStrip (default), MindGrab or BET, and back-projects probabilities onto the
  centre input's native grid. Already skull-stripped SRI24 inputs skip preprocessing for
  byte-identical results; `Never` refuses off-grid inputs.
- Model: the GlioMODA network for the assigned sequences, read from the manifest; the ResEncL
  network is offered when all four are present.
- Output: `<case>_gliomoda_seg.nii.gz` (uint8 BraTS labels: 1 necrotic core, 2 oedema,
  3 enhancing tumour, on the centre input grid and affine), optional `<case>_gliomoda_brain_mask.nii.gz`
  when preprocessing ran, and `<case>_gliomoda_volumes.tsv` (voxels and ml per label, whole tumour
  and tumour core, with `grid=native` when preprocessed).
- Runtime: `src/worker.js` runs preprocessing and ONNX Runtime Web inference on WebGPU, or on the
  CPU when WebGPU is missing or fails. One worker per run, terminated to cancel.
- Analysis scope & research use: Only tissue inside the extracted brain is analysed. Tumours at
  the skull base or outside the brain, and very small tumours, can be missed. Check the brain mask.
  An empty result does not exclude disease. Research use only, not for diagnosis.

Examples:
- `upenn-gbm-00002`: skull-stripped SRI24 UPENN-GBM-00002 (TCIA, CC BY 4.0) for atlas-grid parity.
- `ds007045-sub-bo101`: defaced full-head clinical 4-sequence glioblastoma on four distinct native
  grids from OpenNeuro `ds007045` v3.0.0 (CC0, Filimonova et al., *Scientific Data* 2026).

## Tests

- `test/config.test.js`: sequence names, assignment, model choice for all 15 combinations, the
  label colours.
- `e2e/app.spec.js`: example assignment and model choice; Auto acceptance and Never refusal of an
  off-grid image; CPU parity runs held to the container's labels
  (`packages/gliomoda/validation/container-reference.json`); model download failure and retry;
  cancelling a run and an example download.
- `test/offline.mjs`: the desktop build refuses off-grid input in Never mode and segments the
  bundled example offline.
