---
"@neurodesk/greedy": minor
"greedy": minor
---

Add inverse warp output (`-iw`/`-oinv`, `-wp`, standalone `-iw IN OUT`, and `-r transform,-1`), multichannel weighted registration (`-w`/`-i` pairs and moving-image mask `-mm`), affine and rigid NCC (`-m NCC RxRxR` with `-gm`, including `register_affine_masked_wasm` and `register_rigid_masked_wasm`), and ITK-compatible B-spline (`-ri BSPLINE [ORDER]`) and Gaussian (`-ri GAUSSIAN SIGMA [ALPHA]`) reslicing to `greedy-rs`, `greedy-rs-wasm`, and `@neurodesk/greedy`.
