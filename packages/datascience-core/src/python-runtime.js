const indexURL = 'https://cdn.jsdelivr.net/pyodide/v0.27.0/full/';

export const RUN_WRAPPER = [
  'import sys as _sys',
  'import warnings as _warnings',
  '_scope = {"payload": _payload}',
  'try:',
  '    with _warnings.catch_warnings():',
  '        exec(_code, _scope)',
  '        _result = _scope["encode"](_scope["analyze"]())',
  'finally:',
  '    _scope.clear()',
  '    for _attr in ("last_traceback", "last_value", "last_type", "last_exc"):',
  '        if hasattr(_sys, _attr):',
  '            setattr(_sys, _attr, None)',
  '_result',
].join('\n');

export const CLEAR_LAST_EXC = [
  'import sys as _sys',
  'for _attr in ("last_traceback", "last_value", "last_type", "last_exc"):',
  '    if hasattr(_sys, _attr):',
  '        setattr(_sys, _attr, None)',
].join('\n');

let pyodidePromise = null;
const loadedPackages = new Set();

function fatalError(message, cause) {
  const error = new Error(message || 'Python runtime failed.');
  error.fatal = true;
  if (cause) error.cause = cause;
  return error;
}

function summarizePackageErrors(lines, fallback) {
  const cleaned = [];
  for (const raw of lines) {
    for (const part of String(raw ?? '').split(/\r?\n/)) {
      const line = part.trim();
      if (!line || /^at\s/.test(line)) continue;
      if (!cleaned.includes(line)) cleaned.push(line);
    }
  }
  if (fallback) {
    const joined = cleaned.join(' ');
    const first = String(fallback).split(/\r?\n/).map(s => s.trim()).find(s => s && !/^at\s/.test(s));
    if (first && !cleaned.includes(first) && !joined.includes(first)) cleaned.push(first);
  }
  const detail = cleaned.join(' ').replace(/\s+/g, ' ').trim();
  const base = 'Could not download the analysis software. Check the connection and run again.';
  if (!detail) return base;
  const trimmed = detail.length > 220 ? detail.slice(0, 217) + '…' : detail;
  return base + ' (' + trimmed + ')';
}

function getPyodide() {
  if (!pyodidePromise) {
    pyodidePromise = import(/* @vite-ignore */ indexURL + 'pyodide.mjs')
      .then(({ loadPyodide }) => loadPyodide({ indexURL }))
      .catch(error => {
        pyodidePromise = null;
        throw fatalError(summarizePackageErrors([], error?.message || 'Failed to load Python runtime.'), error);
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
      const loadErrors = [];
      try {
        await py.loadPackage(pkg, {
          errorCallback: message => {
            const text = String(message ?? '').trim();
            if (text) loadErrors.push(text);
          },
        });
        if (loadErrors.length) {
          throw new Error(loadErrors.join(' '));
        }
      } catch (error) {
        resetRuntime();
        throw fatalError(summarizePackageErrors(loadErrors, error?.message || 'Failed to load ' + pkg + '.'), error);
      }
      localPackages.add(pkg);
    }
    report(0.55, 'Analysing observations…');
    let globals = null;
    let outcome;
    let userError = null;
    try {
      globals = py.toPy({
        _payload: JSON.stringify({ headers: table.headers, rows: table.rows, parameters }),
        _code: commonSource + '\n' + source,
      });
      const text = py.runPython(RUN_WRAPPER, { globals });
      outcome = JSON.parse(text);
    } catch (error) {
      const isFatal = Boolean(error?.pyodide_fatal_error) || error?.name !== 'PythonError';
      if (isFatal) {
        if (globals) {
          try {
            globals.clear?.();
            globals.destroy?.();
          } catch {
            // Runtime is already marked fatal and will be discarded.
          }
        }
        resetRuntime();
        throw fatalError(error?.message || 'Python runtime failed fatally.', error);
      }
      const line = (error.message || '').trim().split('\n').at(-1) || 'Analysis failed.';
      userError = new Error(line.replace(/^(ValueError|RuntimeError): /, ''));
    }

    try {
      if (globals) {
        globals.clear?.();
        globals.destroy?.();
      }
      if (userError) {
        py.runPython(CLEAR_LAST_EXC);
      }
    } catch (cleanupError) {
      resetRuntime();
      throw fatalError(cleanupError?.message || 'Python runtime cleanup failed.', cleanupError);
    }

    if (userError) throw userError;
    return outcome;
  };
}
