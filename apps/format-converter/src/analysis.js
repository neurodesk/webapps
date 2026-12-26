import workerUrl from '@duckdb/duckdb-wasm/dist/duckdb-browser-eh.worker.js?url';
import { createConverter } from './converter.js';

const wasmUrl = 'https://cdn.jsdelivr.net/npm/@duckdb/duckdb-wasm@1.30.0/dist/duckdb-eh.wasm';

export const { readFormat, analyze } = createConverter({ workerUrl, wasmUrl });
