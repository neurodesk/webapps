/**
 * Dedicated Pyodide Web Worker running PhantomKit's adapted SciPy analytics
 * (phantomkit_analytics.py) on small JSON vial summary tables.
 * Uses the exact pinned Pyodide v0.26.4 release registered in offline-assets.sources.json.
 */
import analyticsPythonSource from '../python/phantomkit_analytics.py?raw';

const PYODIDE_INDEX_URL = 'https://cdn.jsdelivr.net/pyodide/v0.26.4/full/';
const PYODIDE_LOAD_TIMEOUT_MS = 60_000;
let pyodideReady = null;

function postLog(message, level = 'info') {
  self.postMessage({ type: 'log', message, level });
}

function withTimeout(promise, ms, label) {
  let timer;
  return Promise.race([
    promise.finally(() => clearTimeout(timer)),
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label} timed out after ${Math.round(ms / 1000)}s.`)), ms);
    }),
  ]);
}

async function ensurePyodide() {
  if (!pyodideReady) {
    pyodideReady = withTimeout(
      (async () => {
        postLog('Loading Pyodide v0.26.4 runtime (NumPy + SciPy)…');
        const { loadPyodide } = await import(/* @vite-ignore */ `${PYODIDE_INDEX_URL}pyodide.mjs`);
        const py = await loadPyodide({
          indexURL: PYODIDE_INDEX_URL,
          stdout: (line) => postLog(`[Pyodide] ${line}`),
          stderr: (line) => postLog(`[Pyodide] ${line}`, 'warning'),
        });
        await py.loadPackage(['numpy', 'scipy']);
        await py.runPythonAsync(analyticsPythonSource);
        postLog('Pyodide NumPy/SciPy analytics module ready.');
        return py;
      })(),
      PYODIDE_LOAD_TIMEOUT_MS,
      'Pyodide initialization',
    );
  }
  return pyodideReady;
}

self.onmessage = async (event) => {
  const { id, type, payload } = event.data || {};
  if (type !== 'analyze') {
    return;
  }
  try {
    const py = await ensurePyodide();
    py.globals.set('phantomkit_payload_json', JSON.stringify(payload));
    const resultJson = await py.runPythonAsync('run_analytics_json(phantomkit_payload_json)');
    self.postMessage({ type: 'result', id, result: JSON.parse(resultJson) });
  } catch (error) {
    pyodideReady = null;
    self.postMessage({ type: 'error', id, error: error?.message || String(error) });
  }
};
