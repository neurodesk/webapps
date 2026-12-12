# Threaded ITK-Wasm Emscripten Toolchain

Derived from `itkwasm/emscripten@sha256:d6c35290a9f1c5cfeb8168c18bbf64d78394cd111b6a19c6091921e98a3aaa1d` (ITK 5.4.6).

## Why this image exists

Upstream `itkwasm/emscripten` compiles and links ITK with `-pthread`, but `/ITK/Modules/Core/Common/CMakeLists.txt` disables `ITK_USE_PTHREADS` under Emscripten (`elseif(CMAKE_USE_PTHREADS_INIT AND NOT EMSCRIPTEN AND NOT WASI)`). Without `ITK_USE_PTHREADS`:

- `ITK_USE_POOL_MULTI_THREADER` is undefined (`itkPoolMultiThreader.cxx` and `itkThreadPool.cxx` are omitted from `libITKCommon`).
- `PlatformMultiThreader` falls back to `itkPlatformMultiThreaderSingle.cxx`, running every work unit on the calling thread regardless of `ITK_GLOBAL_DEFAULT_NUMBER_OF_THREADS`.

## What this image changes

`patch-itk.py` makes two minimal edits inside `/ITK` and rebuilds `/ITK-build` with Ninja:

1. Enables `ITK_USE_PTHREADS` in `/ITK/Modules/Core/Common/CMakeLists.txt` when `EMSCRIPTEN AND CMAKE_HAVE_LIBC_PTHREAD` holds.
2. Guards `pthread_atfork(...)` in `/ITK/Modules/Core/Common/src/itkThreadPool.cxx` with `!defined(__EMSCRIPTEN__)` (WebAssembly has no `fork()`).

The resulting `/ITK-build/Modules/Core/Common/itkConfigure.h` defines both `ITK_USE_PTHREADS` and `ITK_USE_POOL_MULTI_THREADER 1`, with `ITK_DEFAULT_THREADER` resolving to `Pool`. The image's `/ITKWebAssemblyInterface-build` and `/ITKMeshToPolyData-build` trees are left untouched because our ANTs/ITK kernels link only `${ITK_LIBRARIES}` from `/ITK-build`.

## Published digest

`ghcr.io/neurodesk/itkwasm-emscripten-threaded@sha256:bbf51bcb7aa04d1d00bfb9af178feb8dcf7f1d1dd1f45a35f5db7b62ef8f3648`

Kernel build scripts resolve this image through `ensure.sh`, which prefers the pinned GHCR digest and falls back to building a content-addressed local tag (`itk-5.4.6-<sha256(Dockerfile+patch-itk.py)>`) from this `Dockerfile` if GHCR cannot be pulled. Note: the GHCR package must be set to **Public** in GitHub org package settings (`https://github.com/orgs/neurodesk/packages/container/itkwasm-emscripten-threaded/settings`) for anonymous pulls in CI and contributor environments.

## Usage in ITK kernels

- Link with `-sPTHREAD_POOL_SIZE=Module['pthreadPoolSize']||0` and include `'ENV'` and `'PThread'` in `EXPORTED_RUNTIME_METHODS`.
- Default to 1 ITK thread (`Platform` threader, `pthreadPoolSize: 0`) so existing single-threaded byte-for-byte native pins remain unchanged.
- Opt into `threads > 1` by setting `pthreadPoolSize: threads` and `Module.ENV.ITK_GLOBAL_DEFAULT_NUMBER_OF_THREADS = String(threads)` inside `preRun`, using ITK's `Pool` multi-threader, and calling `terminate()` (`module.PThread?.terminateAllThreads?.()`) when releasing the module.
- Do **not** enable ITK pthreads for `packages/ants-denoise` (`AdaptiveNonLocalMeansDenoisingImageFilter` accumulates into shared voxels without locks); use `@neurodesk/ants-denoise/slabs` instead.
