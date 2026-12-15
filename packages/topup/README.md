# @neurodesk/topup

The WebAssembly build of [topup-rs](../../exes/topup/README.md), a Rust port of
FSL `topup`. It estimates the susceptibility field (Hz) from b0 images
acquired with reverse phase encoding. It returns the field, the corrected
images, the spline coefficients (`_fieldcoef`, which FSL's `applytopup` and
`eddy` accept) and the movement parameters.

**Licence:** the FSL licence ([LICENSE](LICENSE)), for non-commercial use
only. See [NOTICE](NOTICE). Apps that bundle this package must pass this
licence on to their users and ship the source (`exes/topup`).

## Use

In the browser, use the threaded build. `pnpm --filter @neurodesk/topup
build:wasm` writes it to `wasm/`. Serve that folder unbundled, from a
cross-origin-isolated page, and run it in `src/worker.js`:

```js
const worker = new Worker(new URL("@neurodesk/topup/worker", import.meta.url), { type: "module" });
worker.postMessage({
  moduleUrl: new URL("topup-wasm/topup_rs_wasm.js", location.href).href,
  threads: 8,
  image,                     // 4D NIfTI-1 bytes of the b0 volumes
  acqparams: acqparamsText([{ direction: "j", readout: 0.0632, volumes: 1 },
                            { direction: "j-", readout: 0.0632, volumes: 1 }]),
});
// Messages back: { log } for each cost-function line, then { result } or { error }.
```

In Node, `loadTopupSingleThread()` from `@neurodesk/topup/single` loads the
committed single-threaded build (`wasm-single/`). It gives the same bytes as
the threaded build and the native command line.

The b02b0 configuration subsamples by 2, so every image dimension must be
even. `evenPadding`, `padVolumes` and `cropVolumes` add a repeated slice at
the end of odd axes and remove it from the outputs.

## Build

- `build:wasm`: the threaded build. Needs the pinned nightly toolchain.
- `build:wasm-single`: rebuilds `wasm-single/`. Needs the pinned nightly,
  wasm-pack 0.13.1 and binaryen `version_117`. With `--check`, it fails when
  the committed files differ from a rebuild.
