# topup-rs

A Rust port of FSL `topup` (FSL 6.0.7.20, topup 2203.5). It estimates the
susceptibility off-resonance field from b0 images acquired with different
phase-encoding directions. It is multithreaded, and it builds for the command
line and for WebAssembly (`packages/topup`).

**Licence:** the FSL licence ([LICENCE.FSL](LICENCE.FSL)), for non-commercial
use only. This is not the GPL or Apache licence that most of this repository
uses. See [NOTICE](NOTICE).

## What it supports

topup-rs supports the options that `b02b0.cnf` and the other bundled configs use:
- cubic splines;
- spline interpolation;
- bending-energy regularisation;
- double precision;
- Levenberg-Marquardt and scaled conjugate gradient optimisers;
- movement estimation.

It rejects other values of `--splineorder`, `--interp`, `--regmod` and
`--numprec` with an error.

The outputs have FSL's formats:
- `<out>_fieldcoef.nii.gz`, readable by FSL's `applytopup` and `eddy`;
- `<out>_movpar.txt`;
- `--fout` (field in Hz);
- `--iout` and `<iout>_mean`.

## Command line

```sh
cargo build --release -p topup-rs
target/release/topup-rs --imain=b0s.nii.gz --datain=acqparams.txt \
  --config=b02b0.cnf --out=topup --fout=field --iout=corrected --nthr=8 -v
```

Without `--config`, it uses the bundled `b02b0.cnf`. Any other `--name=value`
overrides that config option.

## Results against FSL topup

The test data are 100 ADNI reverse-PE b0 pairs (116×116×82, 2 mm) from the
SDC audit. topup-rs and FSL topup were run with the same config, and the two
fields were compared in a brain mask:
- **Field:** median absolute difference after removing the median offset is
  0.0037 Hz (maximum 0.063 Hz). Correlation r > 0.99999 in every session.
- **Movement parameters:** within 0.0025 mm or rad.
- **Registration quality:** the BBR cost of the corrected b0 against the T1 is
  the same as FSL's (median difference 3e-6).
- **Cost trace:** matches FSL's `--verbose` trace to about five significant
  digits, with the same number of iterations.
- **Speed and memory:** 10.0 s and 0.19 GB at 8 threads; FSL takes 53.7 s and
  0.29 GB.

Wall time on the same node, by thread count:

| Threads  | 1  | 2  | 4  | 8   | 16  | 32  |
|----------|----|----|----|-----|-----|-----|
| Time (s) | 44 | 23 | 13 | 8.3 | 6.2 | 5.2 |

The outputs are byte-identical at every thread count: parallel sums use a fixed
block order. The WebAssembly build gives the same bytes as the native build.

Deliberate differences from FSL, all at floating-point rounding level:
- separable (per-axis) sums for the field, gradient and Hessian;
- Gauss-Jordan instead of NEWMAT LU for the small per-axis fit matrices;
- block-ordered parallel sums.

## Tests

```sh
cargo test -p topup-rs-core
```
