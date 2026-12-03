---
"@neurodesk/webapp-components": minor
"calmar": patch
---

`canStartNestedWorkers()` checks whether a worker can start a module worker from a server script, and `resolveWasmThreads()` returns the ONNX Runtime WASM thread count a worker can actually use: `getOptimalWasmThreads()`, or 1 when nested workers cannot start. Threaded ONNX Runtime WASM starts its threads as nested workers and waits for them without a timeout, so in a browser that refuses them (the Claude desktop app's browser pane serves top-level workers but not nested ones) creating a session never returned.

CALMaR's inference worker uses it: where threads cannot start it runs on one thread and says so in the log, instead of stopping at "loading model".
