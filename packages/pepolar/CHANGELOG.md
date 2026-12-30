# @neurodesk/pepolar

## 0.2.0

### Minor Changes

- ff34997: Accept an undistorted image (total readout time 0), such as Synb0-DisCo's synthetic b0, and a `schedule` option: `default`, `synb0` (Synb0-DisCo's topup resolutions, with the movement estimated at the first five steps) or a list of steps. The default schedule's results are unchanged.

## 0.1.0

### Minor Changes

- Initial clean-room reverse phase-encoding B-spline susceptibility field estimator WebAssembly wrapper (`exes/dwi/pepolar` + `exes/dwi/pepolar-wasm`, Apache-2.0).
