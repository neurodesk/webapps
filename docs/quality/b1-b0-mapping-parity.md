# B1+ & B0 Field Mapping — Reference Container Parity

This document records the live reference verification of `@neurodesk/b1-b0-mapping` and `apps/b1-b0-mapping` against pinned **qMRLab v3.0.0** and **SciPy v1.15.2 / NumPy v2.2.4** Docker containers.

## Pinned Reference Environments

- **qMRLab container:** `vnmd/qmrlab_3.0.0@sha256:72b64db7b881267681699c99fd8c342b56d7d38b918ebcfb996b7e9c2ea1551a` (GNU Octave + qMRLab v3.0.0: `b1_afi`, `b1_dam`, `b0_dem`, `laplacianUnwrap.m`, `sunwrap.m`)
- **Python numerical oracle container:** `python@sha256:5b5fe805d367f8f5a359ded6ab2652b7f9a206453ee6ee789c0045ba6ec15016` (`numpy==2.2.4`, `scipy==1.15.2`, `nibabel==5.3.2`)
- **Pinned Hugging Face example dataset commit:** `neurodeskorg/webapps@44f508b8efa6b934bd602f5a8a559f895cd578b6`
- **Live verification script:** `packages/b1-b0-mapping/validation/verify_reference.py`
- **Host-owned offline fixture:** `packages/b1-b0-mapping/test/fixtures/b1-b0-oracle-reference.json`

## Summary of Live 4-Gate Parity Results

| Gate | Modality & Real Dataset | Masked / Valid Voxels | Comparison vs Pinned Reference | Max Abs Error | Script Assertion |
| --- | --- | --- | --- | --- | --- |
| **Gate 1** | **3D Human Brain AFI B1+** (`csjgx` v9, `88×128×32`, `2×2×5 mm`, `TR1/TR2 = 20/100 ms`, `FA = 60°`) | `140,281` masked, `135,408` valid (`4,873` out-of-domain) | Raw B1+ vs qMRLab `b1_afi.fit()` (`double` cast)<br>6 mm FWHM masked Gaussian smooth vs SciPy `gaussian_filter` | `6.661e-16`<br>`1.332e-15` | `< 1e-13`<br>`< 1e-12` |
| **Gate 2** | **3D Human Brain DAM B1+** (`kytxw` v1, `128×128×50`, `2.0×2.0×2.4 mm`, `FA = 60/120°`) | `253,697` masked, `253,214` valid (`483` out-of-domain) | Raw B1+ vs qMRLab `b1_dam` formula (`double` in Octave)<br>6 mm FWHM masked Gaussian smooth vs SciPy `gaussian_filter` | `2.220e-16`<br>`1.110e-15` | `< 1e-13`<br>`< 1e-12` |
| **Gate 3** | **3D Human Brain Dual-Echo B0** (NARPS `ds001734@1.0.5`, `106×106×33`, `2.0×2.0×4.8 mm`, `ΔTE = 2.46 ms`, `3 T`) | `153,098` masked (`10%` of `p99` mag1) | Raw 3D Laplacian vs NumPy `+π`-tie spec<br>Raw 3D Laplacian vs qMRLab Octave (`laplacianUnwrap.m`)<br>Congruent Laplacian `mod-2π` residual<br>Global `+51.8 Hz` shift recovery | `4.036e-12 Hz`<br>median `0.075 Hz` (max `2.591 Hz`)<br>`2.021e-15 rad`<br>`0.0000 Hz` | `< 1e-10 Hz`<br>documented (`π`-ties)<br>`< 1e-12 rad`<br>`±0.5 Hz` |
| **Gate 4** | **2D qMRLab `b0_dem` `sunwrap`** (`zkefh` v5, `64×64×1`, `ΔTE = 1.9 ms`) + **Bloch-Siegert B1+** (`16×16×8`, `K_BS = 0.007401 rad/µT²`) | `4,096` voxels (`b0_dem`)<br>`2,048` voxels (analytic BS phantom) | 2D `sunwrap` B0 vs qMRLab `b0_dem.fit()`<br>Bloch-Siegert peak B1+ (µT) vs analytic ground truth | `4.547e-13 Hz`<br>`1.776e-15 µT` | `< 1e-10 Hz`<br>`< 1e-12 µT` |

## Documented Differences from qMRLab Defaults

1. **Double-precision input promotion (AFI & DAM):** qMRLab's `load_nii_data` retains native `int16`/`single` storage types, causing `SF2alpha./(2*SFalpha)` in `b1_dam` to execute MATLAB/Octave integer rounding division on `int16` NIfTI files and `b1_afi` to accumulate `float32` rounding (`1.76e-5`). `@neurodesk/b1-b0-mapping` promotes all input voxels to IEEE-754 `float64` before dividing; Gate 1 compares against `b1_afi.fit()` after `double` promotion and Gate 2 evaluates the `b1_dam` equation in `double` inside Octave.
2. **Deterministic `+π` branch-cut handling in 3D Laplacian unwrapping:** On 12-bit Siemens integer phase-difference volumes (such as NARPS `ds001734`), exact integer `0` maps to `-π`, where Octave's `angle(exp(-iπ))` and `angle(exp(iπ))` can flip sign across complex-division rounding noise (`1e-16`), producing a `0.075 Hz` median (`2.591 Hz` max) difference on NARPS across 44 exact `π` ties. `@neurodesk/b1-b0-mapping` explicitly canonicalizes `|φ ± π| ≤ 1e-12` to `+π`, matching the NumPy `+π`-tie reference to `4.036e-12 Hz`.
3. **Default B0 unwrapping (`laplacian_congruent`) preserves global DC offsets and exact `2π` congruence:** Pure Laplacian unwrapping drops the `k = 0` DC mode and smooths across boundaries. `@neurodesk/b1-b0-mapping` defaults to `laplacian_congruent`, which aligns the Laplacian solution using a circular-mean-anchored median residual before snapping each voxel to the nearest integer `2π` multiple of wrapped phase (preserving global off-resonance shifts, verified with `+51.8000 Hz` recovery in Gate 3). Note that `laplacian_congruent` is `2π`-congruent rather than globally exact: voxels where the underlying Laplacian bias exceeds `π` can still receive a wrong `2π` turn, so the engine emits a warning whenever `> 5%` of masked residuals fall near `±π` and recommends `sunwrap` with a magnitude image for steep multi-wrap fields.
4. **Separate binary `usable_mask` and categorical `validity_mask`:** Out-of-domain voxels (e.g., `S1 ≤ 0`, `S2 ≤ 0`, or `|cos α| > 1` in AFI; `|S2/(2·S1)| > 1` in DAM; zero/invalid magnitude skipped by `sunwrap`) are flagged as `2` in `validity_mask` and `0` in `usable_mask`, and excluded from normalized masked Gaussian smoothing and ROI summary statistics.

## Reproducing Live Verification

```sh
python3 packages/b1-b0-mapping/validation/verify_reference.py
```

Note: passing `--write-fixture` overwrites the tracked host-owned `packages/b1-b0-mapping/test/fixtures/b1-b0-oracle-reference.json` in place; omit it for read-only verification.
