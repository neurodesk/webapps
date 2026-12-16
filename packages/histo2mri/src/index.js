// @neurodesk/histo2mri: the histo2mri (v0.1.1) registration engine in WebAssembly.
// DOM-free: runs in browsers (module Workers) and in Node (worker_threads).

export { RegistrationEngine, validateRequest, cleanslideOptions, exportMetaOf, shardRanges } from './engine.js';
export { SlideTileSource, ArraySlideSource, ArrayRgbSlideSource, TiffSlideSource, blobByteSource, bufferByteSource, throwIfAborted } from './slide-tile-source.js';
export { compileHmmModule, HmmWasm, HmmError, DEFAULT_WASM_URL } from './wasm.js';
export { WorkerPool, defaultWorkerFactory } from './worker-pool.js';
export { discoverBids } from './bids.js';
