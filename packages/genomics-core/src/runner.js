import { createHandoffActions, createRunController } from '@neurodesk/webapp-components/runner';

export { createHandoffActions };

/**
 * Shared run-ownership and worker lifecycle controller for genomics webapps.
 * Spawns a fresh worker per run via `@neurodesk/webapp-components/runner`.
 */
export function createGenomicsRunController({ createWorker, fileInput, onStatus, onLog } = {}) {
  return createRunController({
    createWorker,
    fileInput,
    persistentWorker: false,
    onStatus,
    onLog,
  });
}
