import { createRunController } from '@neurodesk/webapp-components/runner';

/**
 * Persistent-worker run controller for Data Science webapps.
 * Keeps a single warm worker alive across completed and caught error runs so
 * Pyodide and imported scientific packages stay warm in memory.
 */
export function createTableRunController({ createWorker, fileInput } = {}) {
  return createRunController({
    createWorker,
    fileInput,
    persistentWorker: true,
  });
}
