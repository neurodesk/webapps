# dwi-pepolar

The susceptibility field (Hz) of two or more b0 volumes with different phase encoding, and the head's movement between them.
The crate is a library and a command line, `pepolar`; `exes/dwi/pepolar-wasm` is the same code for the browser.

It is a clean-room implementation of the method of Andersson, Skare and Ashburner (2003), "How to correct susceptibility distortions in spin-echo echo-planar images", NeuroImage 20(2):870-888, doi:10.1016/S1053-8119(03)00336-7.
No FSL code was read, and nothing from FSL is linked or shipped. FSL topup's output is used only as a reference in the benchmark below.
Image interpolation follows Unser (1999), "Splines: a perfect fit for signal and image processing", IEEE Signal Processing Magazine 16(6):22-38.
The NIfTI and rigid transform modules are `exes/dwi/shoreline`'s files.

## Command line

```bash
pepolar --image ap.nii.gz --image pa.nii.gz --pe j-,j --readout 0.035,0.035 --out b0 --threads 8
pepolar --image b0s.nii.gz --acqparams acqparams.txt --out b0
```

`pepolar --help` lists the options.

A readout time of 0 marks an undistorted image, such as the synthetic b0 of Synb0-DisCo: the field is then all in the distorted images, and the undistorted one only moves.

```bash
pepolar --image b0_and_synthetic.nii.gz --pe j-,j- --readout 0.06,0 --schedule synb0 --out b0
```

`--schedule` sets the resolutions: `default` (the seven steps under "Method"), `synb0`, or a list of steps `knots:fwhm:sampling:lambda:motion` (knot spacing and smoothing in mm, sampling in mm or `Nv` voxels, the step's relative weight, and 1 or 0 to estimate the movement at that step or keep it).
`synb0` has the knot spacing (20, 16, 14, 12, 10, 6, 4 mm), smoothing (8, 6, 4, 3, 3, 2, 1 mm) and subsampling (2 voxels, then 1 at the last two steps) of Synb0-DisCo's topup configuration (`synb0.cnf`), and estimates the movement at the first five steps only, as `synb0.cnf` does.
Its relative weights follow the default schedule's by knot spacing, because topup's weights (scaled by the current squared difference) are not on the same scale as this estimator's.
At a step without movement, the images also set the field's mean (see "Method").
Phase encoding is along the file's voxel axes, as BIDS `PhaseEncodingDirection`.
`--fsl-acqparams` takes vectors along FSL's axes, which count x from the other end when the affine has a positive determinant.

| Output | Content |
| --- | --- |
| `BASE_field.nii.gz` | the field in Hz, in the position of the first volume |
| `BASE_fieldcoef.nii.gz` | its B-spline coefficients in the format that `dwi-pe-field` and `shoreline --topup` read (intent code 2016) |
| `BASE_corrected.nii.gz`, `BASE_corrected_mean.nii.gz` | the undistorted, aligned volumes and their mean |
| `BASE_movpar.txt` | one line `tx ty tz rx ry rz` per volume, in mm and radians about the centre of the grid, along the file's voxel axes |

`BASE_movpar.txt` does not follow FSL's convention for the axes and the centre of rotation.

## Method

Volume m at the voxel x of the first volume's undistorted space is

`f_m(x) = y_m(R_m(x) + T_m ω(x) p_m) · (1 + T_m p_m · ∇ω(x))`

with the field ω, the readout time T, the phase encoding vector p and the head position R.
The estimate minimises `1/(V·M) Σ_x Σ_m (f_m(x) - f̄(x))²` plus `λ/2` times the field's bending energy (normalised by volume count `M` so the balance with `λ` is invariant to replicating volumes).
Voxels outside any volume do not count. The images are scaled to a mean of 100, so λ does not depend on the scanner's scale.
The Jacobian term `1 + T_m p_m · ∇ω(x)` evaluates `∇ω` in the reference frame (exact without head rotation, and a standard small-angle approximation when head rotation is small).

- The field is a cubic B-spline on the `dwi-pe-field` knot grid (intent code 2016). Its values, slopes and adjoint are applied one axis at a time. The bending energy is the exact integral, from one-dimensional Gram matrices.
- Seven coarse-to-fine steps go from 20 mm knots on images smoothed by 8 mm to 4 mm knots on the images as they are (`Options::default`), following standard multi-resolution EPI unwarping practice (coarse 8→6→4→2→0 mm Gaussian smoothing with progressively refined knot spacing).
- Each step is a Levenberg-Marquardt minimisation of the field and the movement together. Conjugate gradients solve its linear systems without forming them.
- A constant field and a translation along the phase encoding axis look the same in the images. The field's mean over the head is therefore set to 0 Hz, as the scanner's centre frequency is set on the head. With `--no-motion` the images determine the mean.
- Sums over threads are in a fixed order, so the result does not depend on the number of threads.

## Benchmark

The six subjects of `docs/architecture/dwi-reverse-pe-options.md` (CC0, 2 mm, one mean b0 per side), compared with FSL 6.0.7 topup's field inside the brain with that document's `evaluate.py`.
AP-PA is the mean absolute difference of the two corrected images over their mean. Δfield is the median absolute difference in Hz after removing the median offset.

| Subject | AP-PA | AP-PA / topup | Δfield (Hz) | r | Wall, 8 threads (s) | Peak memory (MB) |
| --- | --- | --- | --- | --- | --- | --- |
| ds005134 sub-01 | 0.0668 | 0.912 | 0.97 | 0.9957 | 9.1 | 84 |
| ds004146 sub-0001 | 0.0490 | 0.971 | 0.61 | 0.9965 | 10.1 | 97 |
| ds004146 sub-0002 | 0.0517 | 0.877 | 0.67 | 0.9979 | 8.3 | 109 |
| ds004146 sub-0003 | 0.0663 | 1.025 | 1.27 | 0.9971 | 8.7 | 98 |
| ds004146 sub-0004 | 0.0670 | 0.861 | 0.95 | 0.9968 | 8.3 | 103 |
| ds004146 sub-0005 | 0.0468 | 0.992 | 0.65 | 0.9964 | 8.1 | 106 |
| Mean | 0.0579 | 0.940 | 0.85 | 0.9967 | 8.8 | 99 |

Against the gradient-echo field map of ds005134 sub-01, the only independent measurement, the median absolute difference is 2.73 Hz; topup's is 2.74 Hz.
The times are from a shared 16-core machine under load.

`evaluate.py` applies the field alone, without the estimated movement, as the images were aligned before.

λ = 100 was chosen on these six subjects, so they are not an independent test of it. The choice is not sharp: λ from 30 to 200 gives a mean Δfield of 0.96 to 0.85 Hz and a largest AP-PA ratio of 1.00 to 1.04.
A larger λ is smoother and closer to the field map. A smaller λ, or `--knot-mm 2`, makes the two images more alike.

## Tests

```bash
cargo test --manifest-path exes/dwi/Cargo.toml -p dwi-pepolar --release
```

`tests/phantom.rs` recovers known fields and movements on an analytic head: anterior-posterior and left-right pairs, both affine handednesses, unequal readout times over five volumes, and odd dimensions.
It also reads every coefficient file back through `dwi-pe-field`.
