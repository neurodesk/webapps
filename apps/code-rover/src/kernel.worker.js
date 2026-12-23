import { PyodideRemoteKernel } from '@jupyterlite/pyodide-kernel/lib/worker';
import traceProgram from './trace.py?raw';

// Keep the interpreter off the UI thread. The host can terminate this worker
// even when a first attempt at a while loop never finishes.
class RoverKernel extends PyodideRemoteKernel {
  // Pre-entered lines keep input() usable without SharedArrayBuffer or a
  // service worker. Python still receives a string for each call.
  sendInputRequest(_prompt, password) {
    if (password) throw new Error('Passwords are not supported in this lab.');
    if (!this.lines.length) throw new Error('Add a line in Python input for each input() call.');
    return this.lines.shift();
  }

  async prepare(imports, stdin) {
    this.lines = stdin.split('\n');
    // Package downloads are per interpreter. Skip already loaded dependencies on warm runs.
    const missing=imports.filter(name=>!Object.hasOwn(this._pyodide.loadedPackages,name));
    if (missing.length) await this._pyodide.loadPackage(missing);
  }
}
const kernel = new RoverKernel();
const packages = ['micropip', 'piplite', 'ipykernel', 'comm', 'pyodide-kernel', 'jedi', 'ipython'];
let ready;
let counter = 0;

function start(indexUrl, imports) {
  return kernel.initialize({
    location: '',
    mountDrive: false,
    indexUrl,
    pyodideUrl: indexUrl + 'pyodide.mjs',
    pipliteUrls: [],
    disablePyPIFallback: true,
    // Let Pyodide fetch requested wheels alongside the first interpreter load.
    loadPyodideOptions: { packages: [...packages, ...imports], jsglobals: Object.create(null) },
  });
}

// `printedOnly` leaves out the value of a bare last expression, which a program
// run as a file never shows.
async function cell(code, limit = 12000, printedOnly = false) {
  let text = '';
  let image = '';
  kernel.registerWorkerMessageCallback(({ type, bundle }) => {
    if (type === 'stream') text += bundle.text;
    if ((type === 'execute_result' && !printedOnly) || type === 'display_data') {
      if (bundle.data['image/png']) image = bundle.data['image/png'];
      else text += bundle.data['text/plain'] ?? '';
    }
    if (type === 'clear_output') {
      text = '';
      image = '';
    }
    if (text.length > limit) text = text.slice(0, limit) + '…';
  });
  const result = await kernel.execute({ code }, {
    header: { msg_id: String(++counter), msg_type: 'execute_request', session: 'rover' },
    metadata: {}, content: { code }, parent_header: {},
  });
  if (result.status === 'error') {
    const traceback = (result.traceback || []).join('\n').split('\x1b').map(s => s.replace(/^\[[\d;]*m/, '')).join('');
    return { text, error: result.ename.replace(/^<class '(.+)'>$/, '$1') + ': ' + result.evalue, traceback };
  }
  return { text, image };
}

// A second cell probes behaviour, including novel inputs, without matching
// the student's source to the worked example. A failed check is recoverable.
function probes(checks, position, telemetry) {
  return `import json as _json
from contextlib import redirect_stdout as _quiet
from io import StringIO as _buffer
def _probe(expression):
    try:
        with _quiet(_buffer()):
            return bool(eval(expression, globals()))
    except Exception:
        return False

try:
    _position = float(${position || '0'})
    if not -1e6 <= _position <= 1e6:
        _position = 0
except Exception:
    _position = 0
_samples = []
if ${telemetry ? 'True' : 'False'}:
    try:
        from itertools import islice
        _samples = [float(v) for v in islice(iter(samples), 121)]
        if not (0 < len(_samples) <= 120 and all(-1e6 <= v <= 1e6 for v in _samples)):
            _samples = []
    except Exception:
        _samples = []
print(_json.dumps(dict(position=_position, checks=[_probe(q) for q in ${JSON.stringify(checks)}], samples=_samples)))`;
}

// A project has one fresh namespace and distinct cell outputs. Stop at
// the first failed contract so later cells never run with missing inputs.
async function project(cells) {
  const outputs = [];
  for (const {source, check} of cells) {
    const result = await cell(source);
    outputs.push(result);
    if (result.error) break;
    const test = await cell(probes([check], null, false));
    if (test.error) throw new Error(test.error);
    result.passed = JSON.parse(test.text).checks[0];
    if (!result.passed) break;
  }
  return {outputs};
}

async function run({ indexUrl, code, cells, setup, checks, position, imports, stdin, preload, trace, telemetry, printedOnly }) {
  try {
    if (!ready) self.postMessage({type:'bootStage',stage:'interpreter'});
    ready ??= start(indexUrl, imports);
    await ready;
    self.postMessage({type:'bootStage',stage:'packages'});
    await kernel.prepare(imports, stdin);
  } catch (error) {
    throw Object.assign(new Error(String(error)), { beforeExecution: true });
  }
  if (preload) return;
  self.postMessage({type:'bootStage',stage:'workspace'});
  const reset = await cell('%reset -f\n' + (setup || ''));
  if (reset.error) throw new Error(reset.error);
  self.postMessage({ type: 'running' });
  if (cells) return project(cells);
  if (trace) {
    const initial = setup ? '{"points": points}' : '{}';
    const control = typeof trace === 'object'
      ? '__import__("json").loads(' + JSON.stringify(JSON.stringify(trace)) + ')' : 'None';
    const result = await cell(traceProgram + '\n_rover_report = _rover_trace(' + JSON.stringify(code) + ', ' + initial + ', ' + control + ')');
    if (result.error) throw new Error(result.error);
    const report = await cell('print(_rover_report)', 2400000);
    if (report.error) throw new Error(report.error);
    return JSON.parse(report.text);
  }
  const output = await cell(code, undefined, printedOnly);
  if (output.error) return output;
  const report = await cell(probes(checks, position, telemetry));
  if (report.error) throw new Error(report.error);
  return { ...output, ...JSON.parse(report.text) };
}

self.onmessage = async ({ data }) => {
  try {
    const output = await run(data);
    self.postMessage({ type: 'result', output });
  } catch (error) {
    self.postMessage({ type: error.beforeExecution ? 'startupError' : 'failure', message: String(error) });
  }
};
