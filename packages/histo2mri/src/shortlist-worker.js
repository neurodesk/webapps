// Browser module shortlist worker for Step 1B: one instance of the WebAssembly module scanning z
// shards of the MRI slab.
import { createShortlistHandler } from './shortlist-core.js';

const handle = createShortlistHandler((m, t) => self.postMessage(m, t));
self.addEventListener('message', (e) => handle(e.data));
