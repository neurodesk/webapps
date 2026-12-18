// Node worker_threads entrypoint for the Step 1B shortlist worker.
import { parentPort } from 'node:worker_threads';
import { createShortlistHandler } from './shortlist-worker.js';

const handle = createShortlistHandler((m, t) => parentPort.postMessage(m, t));
parentPort.on('message', handle);
