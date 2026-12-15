---
"sdc": minor
"@neurodesk/topup": minor
---

Add topup to SDC as a second reverse phase-encoding method. `@neurodesk/topup` is topup-rs, a multithreaded Rust and WebAssembly port of FSL topup, distributed under the FSL licence for non-commercial use only. The app asks the user to agree to the licence once and ships the port's source with the WebAssembly. topup uses every b ≤ 50 volume of both series and accepts unequal readout times. It pads odd image dimensions for `b02b0.cnf`. Besides the field and QC images, it writes topup's `fieldcoef`, `movpar` and `acqparams`. The automation operation `topup` needs `acceptFslLicence: true`.
