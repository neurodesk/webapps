# Tumor Kinetics Verification

`@neurodesk/tumor-kinetics` (`packages/tumor-kinetics/`) is verified against an independent Python/NumPy/SciPy/NiBabel re-implementation of the specification running inside a pinned offline Docker container (`python@sha256:5b5fe805d367f8f5a359ded6ab2652b7f9a206453ee6ee789c0045ba6ec15016`, NumPy 2.2.4, SciPy 1.15.2, NiBabel 5.3.2; `--network none --user "$(id -u):$(id -g)"`) via [`packages/tumor-kinetics/validation/verify_reference.py`](../../packages/tumor-kinetics/validation/verify_reference.py), with committed benchmark fixture [`packages/tumor-kinetics/test/fixtures/tumor-kinetics-oracle-reference.json`](../../packages/tumor-kinetics/test/fixtures/tumor-kinetics-oracle-reference.json).

## Pinned Real Datasets (CC BY 4.0)

Both shipped examples are prepared deterministically by [`packages/tumor-kinetics/validation/prepare_example.py`](../../packages/tumor-kinetics/validation/prepare_example.py) from the **PROTEAS** Zenodo release (`10.5281/zenodo.23171182`, concept `10.5281/zenodo.15499111`, CC BY 4.0; companion paper Flouri et al., *Scientific Data* 2025, `10.1038/s41597-025-06131-0`) and mirrored at Hugging Face commit `722f00b9f4ae6d369cf4597147be3176e5170ea8`:

| Example | Grid & Visits | Tracked Targets / Non-Targets | Enhancing Tumor Volume (Label 2) | Mask-Only Categories (1D / 2D / 3D) | Kinetics | Change-Map SHA-256 (8,928,000 vox) |
| --- | --- | --- | --- | --- | --- | --- |
| **PROTEAS P17a** (FSRT enlarging metastasis) | `240×240×155×5`, `1 mm³`, days `0, 52, 140, 233, 322` | `1 / 2` | `7.749 → 8.114 → 13.555 → 19.500 → 18.140 mL` (+134.1%) | `PD / PD / PD` (best pre-PD: `SD`) | Exp SGR `+0.265%/d` (VDT `261.9 d`, $R^2=0.818$); Gompertz $K=21.78$ mL ($R^2=0.920$); Logistic $K=20.38$ mL ($R^2=0.933$, $\Delta\text{BIC}=0.85$ weak preference) | `c46a6b4d452d...` (exact match) |
| **PROTEAS P08** (SRS multi-lesion regressing metastases) | `240×240×155×5`, `1 mm³`, days `0, 48, 105, 193, 329` | `3 / 0` | `14.261 → 17.019 → 5.472 → 2.641 → 1.524 mL` (−89.3%) | `PR / PR / PR` (Target 1 resolves at day 193) | Exp SGR `−0.726%/d` ($T_{1/2}=95.5\text{ d}$, $R^2=0.793$, non-monotonic flagged) | `3b4574faa37e...` (exact match) |

## Verification Gates

1. **Gate 1 — Real PROTEAS `P17a` & `P08` Specification Re-implementation Parity:** Compartments (`|Δ| <= 1e-9 mL`), tracked target/non-target counts (exact), 1D & 2D voxel-center outer-envelope sums (`|Δ| <= 1e-6`), per-visit 1D/2D/3D threshold-derived response categories (exact string parity), spatial Dice/Jaccard/centroid shift (`|Δ| <= 1e-9`), voxel-exact 8,928,000-voxel `change_map` SHA-256 (0 mismatched voxels), and SciPy `curve_fit` NLS parameter/SSE/R²/BIC parity.
2. **Gate 2 — Analytic Phantoms & Clinical Edge Cases:** Exact recovery (`rel err <= 1e-4`) of Exponential, Gompertz, Logistic, and Exponential Decay; exact `−65%` floating-point boundary (`(0.021 - 0.060)/0.060` → `PR`); degenerate `[1, 0, 3]` bound-hit rejection (not promoted by BIC); early-phase 7-day Jacobian ill-conditioning flag on $K$; 6 persistent lesions with `maxTargets = 5` (6th tracked as baseline non-target, `0` new lesions, `SD`); residual 1-voxel non-CR guard (`PR` → `CR` only at 0 total voxels); RECIST 1.1 §4.3.2 split summation, coalesced single-counting, and genuine new-lesion PD.
3. **Gate 3 — Geometry & Transform Suite:**
   - **3a:** All 48 axis permutations & sign flips on `P17a` (`max |Δ| <= 1e-9`).
   - **3b:** 30° axial-plane Z-rotation and mm/µm/m spatial-unit affine scaling equivalence (`|Δ| <= 1e-9`, complemented by NIfTI header unit tests in `apps/tumor-kinetics/test/tumor-kinetics-app.test.mjs`).
   - **3c:** Anisotropic (`2 × 0.5 × 1 mm`) + `6 mm` through-plane shear verified against independent Python expectations (exact sheared slice separation `1.000000 mm`, not column norm `6.083 mm`).
4. **Gate 4 — Committed Fixture Parity:** Re-running `verify_reference.py` without `--write-fixture` verifies exact discrete outputs, categories, and change-map hashes plus tight numerical tolerances (`1e-6` rel / `1e-7` abs) against the committed offline fixture.

## Running Locally

```sh
python3 packages/tumor-kinetics/validation/verify_reference.py --work-dir "$TMPDIR/tumor-probe"
```
