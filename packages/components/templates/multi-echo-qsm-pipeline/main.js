import { mountImagingWorkspace } from '../../src/core/index.js';
import { FileIOController } from '../../src/file-io/index.js';

const workspace = mountImagingWorkspace({ controls: '#controls', viewer: '#viewer', status: '#status', title: 'QSM Pipeline' });
const files = new FileIOController({ mode: 'bucketed' });
globalThis.templateApp = { workspace, files };
