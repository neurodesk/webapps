import common from './common.py?raw';

const indexURL = 'https://cdn.jsdelivr.net/pyodide/v0.27.0/full/';

// The pinned runtime and wheels are also inventoried for standalone use.
// Input remains a JSON value. Never splice cell data or field names into code.
export function pythonAnalysis(library, source) {
  return async (table, parameters) => {
    const message = 'Loading ' + library + ' locally…';
    self.postMessage({ type: 'progress', fraction: 0.25, message });
    const { loadPyodide } = await import(/* @vite-ignore */ indexURL + 'pyodide.mjs');
    const py = await loadPyodide({ indexURL });
    await py.loadPackage(library, { errorCallback: error => { throw new Error(String(error)); } });
    self.postMessage({ type: 'progress', fraction: 0.55, message: 'Analysing observations…' });
    py.globals.set('payload', JSON.stringify({ headers: table.headers, rows: table.rows, parameters }));
    try {
      const text = py.runPython(common + '\n' + source + '\nencode(analyze())');
      return JSON.parse(text);
    } catch (error) {
      const line = error.message.trim().split('\n').at(-1);
      throw new Error(line.replace(/^(ValueError|RuntimeError): /, ''));
    }
  };
}
