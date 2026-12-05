# SimCortex

SimCortex reconstructs left and right white and pial surfaces jointly from a
whole-head T1-weighted MRI. MRI masking, N4, MNI152 registration, segmentation,
initial geometry, deformation and export run locally. The viewer uses NiiVue
0.69.0, the version used by the original browser implementation. The workspace
and WebMCP operation use the same acquisition, validation and reconstruction
handlers.

The result archive contains the input in native space, the preprocessed MNI152
volume, nine-class segmentation, a soft ribbon map (deformation input), the four deformed
surfaces in each space, two inverse RAS-mm vertex transforms, provenance, and
a README. The largest-component white surfaces are derived copies. Initial
surfaces are used internally and labeled as such in synthetic validation.
Reconstruction is for research use. Deformation preserves mesh connectivity,
and final-surface collision checks require separate analysis. The ZIP retains
the native input MRI bytes. Provenance lists the exported input filename
and SHA-256 hash under `checksums`. For DICOM input, the retained MRI is the
locally converted NIfTI. Renaming files does not anonymize the data.

## Source

The scientific reference is [SimCortex v2.0.0](https://github.com/Neuro-iX/SimCortex).
The browser port comes from SimCortex-WebApp 1.0.0-rc.4, commit
`f2bf33d1fe616e1b1dace67078ee15048e51c9f0`. That source repository is currently
private. The [standalone web application](https://simcortex.app) is public.
The Neurodesk app version comes from this app's package manifest. The
application source is Apache-2.0. See [LICENSE.txt](public/LICENSE.txt) and
[third-party notices](public/THIRD_PARTY_NOTICES.txt).

The imported engine, reader, kernels, models and geometry are app-local.
Neurodesk supplies the shell and local DICOM conversion. The input, compute,
and export workers are independently bundled, and the CPU pool uses its own
nested workers. The primary browser mode requires the segmentation and
deformation models. Hardware WebGPU is preferred and self-checked, with CPU
fallback and explicit CPU retry after a failed GPU run.

## Scientific assets

Reconstruction uses the original FSL 3.3 `MNI152_T1_1mm.nii.gz` registration
target and two FP32 browser packs exported without retraining from
`seg_best_dice.pt` and `deform_best_rmse.pth`. The
[model manifest](../../models/simcortex.manifest.json) pins the exact dataset
revision, both pack manifests, both binaries, the checkpoint identities and
the compressed and decoded template. The browser verifies the returned
bytes before use. The full offline desktop bundle includes the pinned
model packs and compressed template. Electron runtime qualification is pending.

The model packs are distributed under CC BY 4.0. Credit Kaveh Moradkhani
and Sylvain Bouix for [SimCortex v2: Pre-trained Models and Reproducibility Files](https://doi.org/10.5281/zenodo.22710781)
and cite the [SimCortex v2 paper](https://arxiv.org/abs/2610.07378). The
registration template is distributed under the
[FSL non-commercial licence](https://fsl.fmrib.ox.ac.uk/fsl/docs/license.html).
It is derived from the MNI ICBM152 non-linear model, copyright 1993–2009 Louis
Collins, McConnell Brain Imaging Centre, Montreal Neurological Institute,
McGill University. The dataset includes the asset-specific LICENSE, NOTICE
and README. The dataset's default MIT terms do not apply to the packs or
the template.

The Standalone dialog lists the SimCortex 2.0.0 Neurocontainer for the Python/CUDA
reference. The CLI is `simcortex`, and the MRI-only workflow uses
`scripts/run_pipeline.py`. Browser-to-Python parity requires separate validation.

## Updating the engine

Use the pinned browser commit as the base of a manual three-way comparison.
Apply upstream changes under `app/frontend/src/compute/` and the selected
`src/viewer/` modules. Keep the Neurodesk worker and asset boundaries when
resolving differences. Review the original notices and the scientific snapshot,
rerun the synthetic parity suite, then update the pinned source and export
provenance together. Updates use this manual procedure.

## Validation

```sh
pnpm --filter simcortex test
pnpm --filter simcortex typecheck
pnpm --filter simcortex lint
pnpm --filter simcortex build
pnpm --filter simcortex test:e2e
```

Keep generated fixtures outside the repository. From the pinned browser source,
use `tools/golden/make_golden.py --out "$SIMCORTEX_GOLDEN_DIR"` for seeded
random network weights and tensors, `tools/golden/make_preproc_golden.py` for
ANTsPy reference cases, and `tools/golden/make_initsurf_golden.py --full` for
geometry and the full-grid phantom. Each accepts the same `--out` argument.
Use the reference link and scientific Python dependencies from that checkout.
`SIMCORTEX_TEST_LUT` optionally names the reference Nighres LUT for the
exhaustive test. The browser computes simple points directly.
Set `SIMCORTEX_REPORT=1` to print the original numerical parity metrics.

CI enables the browser's pinned public asset checks through the test-data
provisioner. Asset delivery runs without inference. Full reconstruction is
tagged `@heavy` and runs for direct SimCortex changes, nightly and manual runs.
Shared-only PR and main-push runs skip the heavy test.

For local asset delivery only, use
`SIMCORTEX_RELEASED_ASSETS=1 pnpm --filter simcortex test:e2e released.spec.js --grep "approved assets are delivered"`.
For a full run, omit the grep and allow up to 45 minutes for reconstruction.
The released-model CPU browser workflow has been verified. Full WebMCP
reconstruction and hardware WebGPU qualification are pending.
Confirm GPU feature level and self-check,
CPU fallback when requested, output hashes and native/MNI152 alignment. For
independent real-MRI comparison, use an approved evaluation scan and the
official reference workflow with the same template and checkpoints.


The soft ribbon map stores the logistic of the negative, smoothed signed distance
to the initial ribbon level-set mask. It is a geometric initialization prior for
the deformation network. It describes the initial level sets and carries no
calibrated tissue probability. The file remains download-only under the
`ribbon_prob` output role and retains its `desc-ribbon_prob.nii.gz` suffix.

Segmentation classes 1 and 2 identify left and right inner-cerebrum regions
used as white seeds. These classes can include structures beyond cerebral white
matter. Slice contours show transverse triangle crossings. At an exact-plane
edge, each incident triangle with a vertex on the negative side contributes
the edge. Coplanar faces are omitted, and vertex contact can yield a degenerate
segment. Stroke width and rasterization affect the appearance of small gaps.
