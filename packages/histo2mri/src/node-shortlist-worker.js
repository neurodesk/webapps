// Node worker_threads shortlist worker for Step 1B (paired with node.js).
import { parentPort } from 'node:worker_threads';
import { createShortlistHandler } from './shortlist-core.js';

const handle = createShortlistHandler((m, t) => parentPort.postMessage(m, t));
parentPort.on('message', handle);
