---
"@neurodesk/webapp-components": patch
---

Add shared ONNX Runtime Web worker initialization (`@neurodesk/webapp-components/worker/ort`) and Promise + `AbortSignal` Web Worker task/pool helpers (`@neurodesk/webapp-components/worker/task`, `@neurodesk/webapp-components/worker/pool`). Migrate browser ONNX workers across the catalogue to probe nested module workers via `resolveWasmThreads()` (fixing embedded-browser WASM hangs) and standardize WebGPU probing/fallback, and consolidate multi-worker pools onto `createWorkerPool()` and `runWorkerTask()`.
