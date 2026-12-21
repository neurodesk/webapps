# @neurodesk/pepolar

The browser and Node wrapper of [`exes/dwi/pepolar`](../../exes/dwi/pepolar/README.md), a clean-room Apache-2.0 reverse phase-encoding cubic B-spline susceptibility field and rigid movement estimator following Andersson, Skare and Ashburner (2003) (*NeuroImage* 20(2):870–888).

No FSL code was read, and nothing from FSL is linked or shipped.

`scripts/build-wasm.mjs` builds two modules of [`exes/dwi/pepolar-wasm`](../../exes/dwi/pepolar-wasm) into `wasm/` (gitignored):

- `wasm/threads`: multithreaded (`wasm-bindgen-rayon`) for cross-origin isolated pages;
- `wasm/single`: single-threaded fallback for any page and Node tests.

Both use `nightly-2025-11-15` (with `rust-src` and `wasm32-unknown-unknown`) and `wasm-pack` 0.13.1.

```js
import { acqparamsText, loadPepolar, runPepolar, threadCount } from "@neurodesk/pepolar";

const { api, threads } = await loadPepolar({ threadsUrl, singleUrl, threads: threadCount() });
const result = runPepolar({
  api,
  image,
  acqparams: acqparamsText([
    { direction: "j-", readout: 0.035, volumes: 3 },
    { direction: "j", readout: 0.035, volumes: 3 },
  ]),
  onLog: (line) => console.log(line),
});
// result.field, result.fieldcoef, result.corrected, result.correctedMean, result.movpar
```

`options` takes the command line's settings: `schedule` (`"default"`, `"synb0"` or a list of steps, as `--schedule`), `knotSpacing`, `lambda`, `motion` and `fslAcqparams`.
A readout time of 0 marks an undistorted image, such as Synb0-DisCo's synthetic b0. The field is then all in the distorted images, and the undistorted one only moves:

```js
const result = runPepolar({
  api,
  image, // the distorted b0, then the synthetic b0
  acqparams: acqparamsText([
    { direction: "j-", readout: 0.06, volumes: 1 },
    { direction: "j-", readout: 0, volumes: 1 },
  ]),
  options: { schedule: "synb0", lambda: 3000 },
});
```

