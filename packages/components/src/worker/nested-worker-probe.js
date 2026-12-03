// Started by canStartNestedWorkers (runtime.js): replying proves that this
// browser starts a module worker from a server script inside a worker, as
// threaded ONNX Runtime WASM does for its threads.
self.postMessage('nested-worker-probe:ok');
