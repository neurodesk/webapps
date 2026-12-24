# @neurodesk/denoise

## 0.2.20261224

### Minor Changes

- 267d72f: Add WebGPU compute-shader acceleration for Zero-Shot Noise2Noise with automatic CPU fallback, extract the shared denoising core into `@neurodesk/denoise`, and ship a portable Node command line (`denoise`) packaged via `exes/node-cli`.

### Patch Changes

- b97dab6: Prevent a race in `reserveOutputDir` where a lock winner scanning an empty output directory could mistake a losing contender's disappearing or mid-write `.denoise-lock-tmp-*` directory for a non-empty user entry.
