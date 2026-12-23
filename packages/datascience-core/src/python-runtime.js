const indexURL = 'https://cdn.jsdelivr.net/pyodide/v0.27.0/full/';

export const RUN_WRAPPER = [
  'import warnings as _warnings',
  '_scope = {"payload": _payload}',
  'try:',
  '    with _warnings.catch_warnings():',
  '        exec(_code, _scope)',
  '        _result = _scope["encode"](_scope["analyze"]())',
  'finally:',
  '    _scope.clear()',
  '_result',
].join('\n');

let pyodidePromise = null;
const loadedPackages = new Set();

function fatalError(message, cause) {
  const error = new Error(message || 'Python runtime failed.');
  error.fatal = true;
  if (cause) error.cause = cause;
  return error;
}

function getPyodide() {
  if (!pyodidePromise) {
    pyodidePromise = import(/* @vite-ignore */ indexURL + 'pyodide.mjs')
      .then(({ loadPyodide }) => loadPyodide({ indexURL }))
      .catch(error => {
        pyodidePromise = null;
        throw fatalError(error?.message || 'Failed to load Python runtime.', error);
      });
  }
  return pyodidePromise;
}

// The pinned runtime and wheels are also inventoried for standalone use.
// Input remains a JSON value. Never splice cell data or field names into code.
export function createPythonAnalysis(commonSource, library, source, { loadRuntime } = {}) {
  let localPromise = null;
  const localPackages = loadRuntime ? new Set() : loadedPackages;

  function acquireRuntime() {
    if (!loadRuntime) return getPyodide();
    if (!localPromise) {
      localPromise = Promise.resolve()
        .then(() => loadRuntime({ indexURL }))
        .catch(error => {
          localPromise = null;
          throw fatalError(error?.message || 'Failed to load Python runtime.', error);
        });
    }
    return localPromise;
  }

  function resetRuntime() {
    if (loadRuntime) {
      localPromise = null;
    } else {
      pyodidePromise = null;
    }
    localPackages.clear();
  }

  function hasRuntime() {
    return loadRuntime ? Boolean(localPromise) : Boolean(pyodidePromise);
  }

  return async (table, parameters, _others, progress) => {
    const report = progress ?? ((fraction, message) => {
      self.postMessage({ type: 'progress', fraction, message });
    });
    const pkg = typeof library === 'function' ? library(parameters) : library;
    if (!hasRuntime() || (pkg && !localPackages.has(pkg))) {
      report(0.25, 'Loading ' + pkg + ' locally…');
    }
    const py = await acquireRuntime();
    if (pkg && !localPackages.has(pkg)) {
      try {
        await py.loadPackage(pkg, {
          errorCallback: error => {
            throw new Error(String(error));
          },
        });
      } catch (error) {
        resetRuntime();
        throw fatalError(error?.message || 'Failed to load ' + pkg + '.', error);
      }
      localPackages.add(pkg);
    }
    report(0.55, 'Analysing observations…');
    const globals = py.toPy({
      _payload: JSON.stringify({ headers: table.headers, rows: table.rows, parameters }),
      _code: commonSource + '\n' + source,
    });
    try {
      const text = py.runPython(RUN_WRAPPER, { globals });
      return JSON.parse(text);
    } catch (error) {
      const isFatal = Boolean(error?.pyodide_fatal_error) || error?.name !== 'PythonError';
      if (isFatal) {
        resetRuntime();
        throw fatalError(error?.message || 'Python runtime failed fatally.', error);
      }
      const line = (error.message || '').trim().split('\n').at(-1) || 'Analysis failed.';
      throw new Error(line.replace(/^(ValueError|RuntimeError): /, ''));
    } finally {
      globals.clear?.();
      globals.destroy?.();
    }
  };
}
