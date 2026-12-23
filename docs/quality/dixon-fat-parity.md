# Dixon Fat Numerical Verification & Reference Parity

`@neurodesk/dixon-fat` is verified against an independent Python/NumPy/SciPy (`scipy.optimize.least_squares`) reference harness in [`packages/dixon-fat/validation/verify_reference.py`](../../packages/dixon-fat/validation/verify_reference.py) and offline pure-JS unit tests in [`packages/dixon-fat/test/dixon-fat.test.js`](../../packages/dixon-fat/test/dixon-fat.test.js).

## Methods Verified

1. **Multi-echo Complex (`multi-echo-complex`)**: Exact closed-form active-set non-negative shared-phase variable projection (`W ≥ 0, F ≥ 0, φ₀ ∈ (−π, π]`) with the 6-peak human fat spectrum (Hamilton et al., *NMR Biomed* 2011, `10.1002/nbm.1622`; ISMRM Fat-Water Toolbox convention, Hu et al., *MRM* 2012, `10.1002/mrm.24369`; Yu et al., *MRM* 2008, `10.1002/mrm.21737`), sparse coarse-to-fine `2×2×2` cost-profile pooled 6-neighbor red-black ICM off-resonance regularization (default `λ = 0.005`), active-bound projected damped Gauss-Newton / LM continuous refinement, and optional signed phase-constrained projection (`[-10, 110]%`) for endpoint noise-bias reduction near 0% and 100% (Liu et al., *MRM* 2007, `10.1002/mrm.21301`).
2. **Multi-echo Magnitude Only (`multi-echo-mag`)**: Exact separable variable projection + active-bound projected damped Gauss-Newton refinement across both water-dominant (`[0, 50]%`) and fat-dominant (`[50, 100]%`) branches with residual branch-gap diagnostics (Bydder et al., *MRI* 2008, `10.1016/j.mri.2007.08.012`; Hernando et al., *MRM* 2010, `10.1002/mrm.22455`).
3. **Dixon Water / Fat Pair (`dixon-pair`)**: Pre-reconstructed 3D magnitude Water and Fat Signal Fat Fraction (`100 · F / (W + F)`) with non-negativity guard (`> 1%` negative rejection), validity mask, and swapped-input warning.

## Verbatim Verification Output (`python3 packages/dixon-fat/validation/verify_reference.py`)

Reproducible from a clean `TMPDIR` (downloads and verifies the pinned SHA-256 example files from Hugging Face):

```text
=== Suite 1: Synthetic Multi-Echo Complex & Magnitude Ground Truth vs Independent SciPy ===
  Complex (12 cases, 8 noiseless + 4 SNR=30): valid=12/12 | max |dFF|=0.00001% | max |dR2*|=0.0001 s^-1 | max |dPsi|=0.0000 Hz
  Magnitude full-range (8 noiseless cases): valid=8/8 | max |dFF|=0.00001% | max |dR2*|=0.0000 s^-1

=== Suite 2: Real 3T Human Knee 6-Echo GRE (Rossi et al. 2023, V7/MEGRE, 84x80x32x6, SHA-256 verified) ===
  Spatial regularization lambda sweep (100% of masked voxels):
    lambda=0.0  : valid=79642/92000 (86.6%) | FF med=92.56% (IQR 79.52) | R2* med=59.9 s^-1 | psi med=12.6 Hz (IQR 30.1) | water<30%=28.4% fat>70%=62.4% | clamped=1904 sweeps=0
    lambda=0.005: valid=78850/92000 (85.7%) | FF med=91.00% (IQR 86.56) | R2* med=58.7 s^-1 | psi med=13.5 Hz (IQR 29.0) | water<30%=32.0% fat>70%=58.8% | clamped=3608 sweeps=5
    lambda=0.02 : valid=78724/92000 (85.6%) | FF med=90.43% (IQR 87.56) | R2* med=58.6 s^-1 | psi med=13.7 Hz (IQR 28.9) | water<30%=32.7% fat>70%=58.1% | clamped=3832 sweeps=4
    lambda=0.05 : valid=78712/92000 (85.6%) | FF med=90.41% (IQR 87.61) | R2* med=58.6 s^-1 | psi med=13.7 Hz (IQR 28.9) | water<30%=32.7% fat>70%=58.1% | clamped=3875 sweeps=4
  Complex SciPy local-optimum parity (400 stratified knee voxels, W/M/F): |dFF| med=0.00001% p95=0.0001% | |dR2*| med=0.0000 p95=0.000 s^-1 | |dPsi| med=0.0000 p95=0.000 Hz
  Magnitude full-range SciPy parity (300 knee voxels incl. 150 bound faces, unconverged=5871/92000): |dFF| med=0.00000% p95=0.0012% | |dR2*| med=0.0000 p95=0.014 s^-1

=== Suite 3: Dixon Water/Fat Pair Exact Arithmetic Parity ===
  Dixon pair (78436 valid voxels): max |dSFF|=3.81e-06%

ALL DIXON-FAT REFERENCE VERIFICATION SUITES PASSED!
```
