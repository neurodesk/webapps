---
"sdc": minor
"@neurodesk/topup": minor
---

Add topup to SDC as a second reverse phase-encoding method. `@neurodesk/topup` is topup-rs, a multithreaded Rust and WebAssembly port of FSL topup, distributed under the FSL licence for non-commercial use only. The About panel states the licence, and the app ships the port's source with the WebAssembly. topup uses every b ≤ 50 volume of both series and accepts unequal readout times. A missing TotalReadoutTime is taken from the other series, else set to 0.05 s; it scales the field in Hz but not the corrected images, and the sidecar records where it came from. It pads odd image dimensions for `b02b0.cnf`. Besides the field and QC images, it writes topup's `fieldcoef`, `movpar` and `acqparams`. The automation operation is `topup`.
