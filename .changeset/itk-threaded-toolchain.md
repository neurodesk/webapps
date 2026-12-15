---
"@neurodesk/n4": minor
"@neurodesk/hmc-registration": minor
"@neurodesk/registration": minor
---

Rebuild the N4, HMC registration, and SYNcro/ANTs registration WebAssembly kernels against a threaded ITK-Wasm toolchain (`scripts/itkwasm-emscripten-threaded`, `ITK_USE_PTHREADS` + `ITK_USE_POOL_MULTI_THREADER` enabled). Default execution stays 1 ITK thread (`Platform` threader, `pthreadPoolSize: 0`), preserving byte-for-byte native-reference parity on every host; callers can now opt into `threads > 1` (ITK `Pool` multi-threader with a pre-sized Emscripten pthread pool and `terminate()` cleanup — note that multi-threaded results depend slightly on the thread count due to floating-point reduction order).
