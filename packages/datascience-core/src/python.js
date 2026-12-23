import common from './common.py?raw';

const indexURL = 'https://cdn.jsdelivr.net/pyodide/v0.27.0/full/';
let pyodidePromise = null;
const loadedPackages = new Set();

function getPyodide() {
  if (!pyodidePromise) {
    pyodidePromise = import(/* @vite-ignore */ indexURL + 'pyodide.mjs')
      .then(({ loadPyodide }) => loadPyodide({ indexURL }))
      .catch(error => {
        pyodidePromise = null;
        throw error;
      });
  }
  return pyodidePromise;
}

// The pinned runtime and wheels are also inventoried for standalone use.
// Input remains a JSON value. Never splice cell data or field names into code.
export function pythonAnalysis(library, source) {
  return async (table, parameters, _others, progress) => {
    const report = progress ?? ((fraction, message) => {
      self.postMessage({ type: 'progress', fraction, message });
    });
    const pkg = typeof library === 'function' ? library(parameters) : library;
    if (!pyodidePromise || (pkg && !loadedPackages.has(pkg))) {
      report(0.25, 'Loading ' + pkg + ' locally…');
    }
    const py = await getPyodide();
    if (pkg && !loadedPackages.has(pkg)) {
      await py.loadPackage(pkg, {
        errorCallback: error => {
          throw new Error(String(error));
        },
      });
      loadedPackages.add(pkg);
    }
    report(0.55, 'Analysing observations…');
    const globals = py.toPy({
      payload: JSON.stringify({ headers: table.headers, rows: table.rows, parameters }),
    });
    try {
      const code = common + '\n' + source + '\ntry:\n    _out = encode(analyze())\nfinally:\n    warnings.showwarning = _original_showwarning\n_out';
      const text = py.runPython(code, { globals });
      return JSON.parse(text);
    } catch (error) {
      const line = error.message.trim().split('\n').at(-1);
      throw new Error(line.replace(/^(ValueError|RuntimeError): /, ''));
    } finally {
      globals.destroy();
    }
  };
}
