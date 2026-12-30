import { downloadFile } from '../file-io/download.js';
import { convertsDicom, describeFile, prepareImageInput, projectInputFiles } from './files.js';
import { createViewerRegistry } from './viewers.js';
import { createAgentConnection } from './agent-connection.js';

let pageRegistration;
const copy = value => structuredClone(value);
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const terminal = new Set(['idle', 'succeeded', 'failed', 'cancelled']);

function validateRegistration(contract, app, operations, convertDicom) {
  if (contract.schemaVersion !== 2 || contract.app !== app || !object(contract.operations)) throw new Error('Invalid application automation contract');
  if (!/^\d+\.\d+\.\d{8}$/.test(contract.appVersion)) throw new Error('The published contract needs an application version');
  if (Object.keys(contract.operations).sort().join('\0') !== Object.keys(operations).sort().join('\0')) throw new Error('Registered operation keys must match the contract exactly');
  for (const [name, operation] of Object.entries(contract.operations)) {
    if (typeof operations[name] !== 'function') throw new Error(`Missing operation callback: ${name}`);
    for (const input of Object.values(operation.inputs)) {
      if (convertsDicom(input) && typeof convertDicom !== 'function') throw new Error(`Operation ${name} declares DICOM conversion without a converter`);
    }
  }
}

async function makeArtifacts(result, operation, signal) {
  if (!Array.isArray(result.artifacts)) throw new Error('The operation must return an artifacts array');
  const files = new Map();
  const records = {};
  const names = new Set(['report.json']);
  const counts = new Map();
  for (const artifact of result.artifacts) {
    if (!Object.hasOwn(operation.artifacts, artifact.role)) throw new Error(`Undeclared artifact role: ${artifact.role}`);
    counts.set(artifact.role, (counts.get(artifact.role) ?? 0) + 1);
  }
  for (const [role, field] of Object.entries(operation.artifacts)) {
    const count = counts.get(role) ?? 0;
    if (count < (field.minimum ?? 1) || count > (field.maximum ?? Infinity)) throw new Error(`Artifact cardinality mismatch: ${role}`);
  }
  const indices = new Map();
  for (const artifact of result.artifacts) {
    const { role, file } = artifact;
    const field = operation.artifacts[role];
    const index = indices.get(role) ?? 0;
    indices.set(role, index + 1);
    const id = artifact.id ?? (counts.get(role) === 1 ? role : `${role}-${index + 1}`);
    if (!/^[a-z][a-zA-Z0-9_-]*$/.test(id) || id === 'report' || files.has(id)) throw new Error(`Invalid or duplicate artifact ID: ${id}`);
    if (!file || typeof file.arrayBuffer !== 'function' || !file.size || !file.name || /[\\/]/.test(file.name)) throw new Error(`The ${role} output is empty or invalid`);
    if (names.has(file.name)) throw new Error(`Duplicate or reserved output filename: ${file.name}`);
    names.add(file.name);
    const allowedTypes = Array.isArray(field.type) ? field.type : [field.type];
    const type = artifact.type ?? (allowedTypes.length === 1 ? allowedTypes[0] : undefined);
    if (!allowedTypes.includes(type)) throw new Error(`The ${role} output needs a declared semantic type`);
    const metadata = { role, type };
    for (const key of ['mediaType', 'space', 'labelSystem']) {
      if (artifact[key] !== undefined && artifact[key] !== field[key]) throw new Error(`The ${role} output cannot override ${key}`);
      if (field[key] !== undefined) metadata[key] = field[key];
    }
    records[id] = { ...metadata, ...await describeFile(file, signal) };
    files.set(id, file);
  }
  return { files, records };
}

// The address an operation receives for a url input, or null when the request leaves it out.
function sourceAddress(role, source) {
  if (!object(source) || typeof source.url !== 'string') return null;
  const url = new URL(source.url);
  if (!['https:', 'http:'].includes(url.protocol)) throw new Error(`Unsupported source URL: ${role}`);
  return url.href;
}

/**
 * `sourceRoots` maps a url input role to the app's own function from the address it receives to the
 * address it reads under (a store's root), which the WebMCP tools ask the person to allow before a run.
 */
export function registerAppAutomation({ app, operations, convertDicom, sourceRoots = {}, contractUrl = 'automation.json', contract: providedContract, document: doc = globalThis.document, target = globalThis, download = downloadFile }) {
  const adopted = new Map();
  const viewers = createViewerRegistry();
  // Snapshot caller-owned defaults immediately. Only remote contracts wait for first use.
  let contract = providedContract && copy(providedContract);
  let active;
  let artifacts = new Map();
  /** @type {any} */
  let snapshot = { schemaVersion: 2, app, runId: null, state: 'idle' };
  const transfer = doc.createElement('input');
  transfer.type = 'file';
  transfer.multiple = true;
  transfer.hidden = true;
  transfer.id = 'neurodesk-input-transfer';
  transfer.dataset.neurodeskInput = 'dataset';
  if (doc.getElementById(transfer.id)) throw new Error('Application automation is already registered');
  doc.body.append(transfer);
  let ready;
  function ensureReady() {
    if (!ready) {
      ready = loadContract().catch(error => {
        ready = undefined;
        throw error;
      });
    }
    return ready;
  }

  async function loadContract() {
    if (!contract) {
      const response = await fetch(new URL(contractUrl, doc.baseURI));
      if (!response.ok) throw new Error(`Automation contract could not be loaded (${response.status})`);
      contract = await response.json();
    }
    validateRegistration(contract, app, operations, convertDicom);
    snapshot.appVersion = contract.appVersion;
    return copy(contract);
  }

  function failureFrom(error) {
    const detail = error && typeof error === 'object' ? error : null;
    let message = 'Operation failed';
    try {
      const text = detail?.message ? String(detail.message) : String(error);
      if (text) message = text;
    } catch {
      message = 'Operation failed';
    }
    let candidates;
    if (detail?.candidates) {
      try {
        candidates = copy(detail.candidates);
      } catch {
        candidates = undefined;
      }
    }
    return {
      message,
      ...(detail?.code && { code: detail.code }),
      ...(candidates !== undefined && { candidates }),
    };
  }

  async function execute(run, request, operation, sourceFiles) {
    const { signal } = run.controller;
    const inputs = {};
    const inputDetails = {};
    const inputRecords = {};
    const conversions = {};
    try {
      for (const [role, field] of Object.entries(operation.inputs)) {
        signal.throwIfAborted();
        if (field.source !== 'files') {
          const href = sourceAddress(role, request.inputs?.[role]);
          if (href === null) {
            if (field.minimum > 0) throw new Error(`Missing input: ${role}`);
            inputs[role] = [];
            inputRecords[role] = [];
            continue;
          }
          inputs[role] = { url: href };
          inputRecords[role] = { url: href };
          continue;
        }
        const files = sourceFiles.get(role) ?? [];
        if (!files.length && field.minimum > 0) throw new Error(`Missing input: ${role}`);
        inputRecords[role] = await projectInputFiles(files, field.record, {
          describe: file => describeFile(file, signal),
          size: file => file.size,
        });
        if (files.length && convertsDicom(field)) {
          const prepared = await prepareImageInput(files, field, { selection: request.selections?.[role], convertDicom, signal });
          inputs[role] = prepared.files;
          inputDetails[role] = prepared.details;
          conversions[role] = prepared.details.conversion;
        } else {
          if (files.length < field.minimum || files.length > (field.maximum ?? Infinity)) throw new Error(`Input cardinality mismatch: ${role}`);
          if (request.selections?.[role] !== undefined) throw new Error(`Input ${role} does not support series selection`);
          inputs[role] = files;
          inputDetails[role] = { sidecars: [] };
        }
      }
      signal.throwIfAborted();
      const result = await operations[run.operation]({ inputs, parameters: copy(run.parameters), signal, inputDetails,
        progress(update) {
          if (active !== run || signal.aborted || terminal.has(snapshot.state)) return;
          snapshot = { ...snapshot, ...(typeof update === 'string' ? { message: update } : { ...(update.message !== undefined && { message: String(update.message) }), ...(Number.isFinite(update.value) && { progress: update.value }) }) };
        },
      });
      signal.throwIfAborted();
      if (!object(result)) throw new Error('The operation did not return a result');
      const completed = await makeArtifacts(result, operation, signal);
      if (operation.mode === 'viewer' && (!object(result.summary) || Object.keys(result.summary).length === 0 || viewers.list().length === 0)) {
        throw new Error('A viewer operation must return a source summary and register its real viewer');
      }
      signal.throwIfAborted();
      if (active !== run) return;
      const report = { schemaVersion: 2, app, appVersion: contract.appVersion, runId: run.id, operation: run.operation,
        status: 'succeeded', inputs: inputRecords, parameters: copy(run.parameters), artifacts: completed.records,
        provenance: { ...copy(result.provenance ?? {}), ...(Object.keys(conversions).length && { inputConversions: conversions }) },
        ...(result.measurements !== undefined && { measurements: copy(result.measurements) }),
        ...(result.summary !== undefined && { summary: copy(result.summary) }),
      };
      artifacts = completed.files;
      artifacts.set('report', new File([JSON.stringify(report, null, 2)], 'report.json', { type: 'application/json' }));
      snapshot = { ...snapshot, state: 'succeeded', report };
    } catch (error) {
      if (active !== run || signal.aborted) return;
      artifacts.clear();
      snapshot = { ...snapshot, state: 'failed', error: failureFrom(error) };
      run.controller.abort(error);
    }
  }

  function adopt(role, files) {
    if (!terminal.has(snapshot.state)) throw new Error('An operation is already running');
    if (!Object.values(contract.operations).some(operation => Object.hasOwn(operation.inputs, role) && operation.inputs[role].source === 'files')) throw new Error(`Unknown file input role: ${role}`);
    adopted.set(role, files);
    return { role, count: files.length };
  }

  // A command that names a run acts only while that run is the current one, checked here so that no
  // other command can start a run between the check and the act.
  function bound(request) {
    if (request.runId !== undefined && request.runId !== snapshot.runId) {
      throw Object.assign(new Error(`Run ${request.runId} is not the current run; its outputs are gone`), { code: 'RUN_NOT_CURRENT', current: snapshot.runId });
    }
  }

  function requestedOperation(request, fields) {
    const name = request.operation ?? contract.defaultOperation;
    if (!Object.hasOwn(contract.operations, name)) throw new Error(`Unknown operation: ${name}`);
    const operation = contract.operations[name];
    for (const field of fields) {
      if (request[field] !== undefined && !object(request[field])) throw new Error(`${field} must be an object`);
      for (const role of Object.keys(request[field] ?? {})) if (!Object.hasOwn(operation.inputs, role)) throw new Error(`Unknown input role: ${role}`);
    }
    return operation;
  }

  async function dispatch(command, request = {}) {
    const initial = snapshot;
    await ensureReady();
    if (!object(request)) throw new Error('Automation command arguments must be an object');
    if (command === 'describe') return copy(contract);
    if (command === 'snapshot') {
      bound(request);
      return copy(snapshot);
    }
    if (command === 'cancel') {
      bound(request);
      if (!active || terminal.has(snapshot.state)) return { cancelled: false };
      artifacts.clear();
      snapshot = { ...snapshot, state: 'cancelled' };
      active.controller.abort(new DOMException('Cancelled', 'AbortError'));
      return { cancelled: true };
    }
    if (command === 'adopt') {
      const adoption = adopt(request.role, Array.from(transfer.files ?? []));
      transfer.value = '';
      return adoption;
    }
    if (command === 'sources') {
      const operation = requestedOperation(request, ['inputs']);
      return Object.fromEntries(Object.entries(request.inputs ?? {}).map(([role, source]) => {
        if (operation.inputs[role].source === 'files') throw new Error(`Input ${role} takes files, not an address`);
        const address = sourceAddress(role, source);
        if (address === null) throw new Error(`Input ${role} needs a url`);
        const root = sourceRoots[role]?.(address) ?? address;
        return [role, { address, root: new URL(root).href }];
      }));
    }
    if (command === 'start') {
      // Keep the idle check and activation in one turn, after loading Zod.
      // Reset and competing starts replace the snapshot while we wait.
      const { operationParametersSchema } = await import('./parameters.js');
      if (snapshot !== initial && snapshot.state === 'idle') throw new Error('Examination cleared');
      if (snapshot !== initial || !terminal.has(snapshot.state)) throw new Error('An operation is already running');
      const operation = requestedOperation(request, ['inputs', 'selections']);
      const name = request.operation ?? contract.defaultOperation;
      const parameters = operationParametersSchema(operation.parameters).parse(request.parameters);
      const run = { id: crypto.randomUUID(), operation: name, controller: new AbortController(), parameters };
      active = run;
      artifacts.clear();
      snapshot = { schemaVersion: 2, app, appVersion: contract.appVersion, runId: run.id, operation: name, state: 'running' };
      const files = new Map(adopted);
      adopted.clear();
      execute(run, copy(request), operation, files).catch(error => {
        if (active !== run || run.controller.signal.aborted) return;
        artifacts.clear();
        snapshot = { ...snapshot, state: 'failed', error: failureFrom(error) };
        run.controller.abort(error);
      });
      return { runId: run.id, state: 'running' };
    }
    if (command === 'download') {
      bound(request);
      if (snapshot.state !== 'succeeded' || !artifacts.has(request.artifactId)) throw new Error('The requested completed artifact is unavailable');
      // The checksum the caller recorded for the output, which this run's file must still have.
      if (request.sha256 !== undefined && snapshot.report.artifacts[request.artifactId]?.sha256 !== request.sha256) {
        throw Object.assign(new Error(`Run ${request.runId ?? snapshot.runId} no longer holds the ${request.artifactId} output it ended with`), { code: 'RUN_NOT_CURRENT', current: snapshot.runId });
      }
      await download(artifacts.get(request.artifactId));
      return { artifactId: request.artifactId };
    }
    if (command.startsWith('viewers.')) return viewers.dispatch(command, request);
    throw new Error(`Unknown automation command: ${command}`);
  }
  // A workspace may discard an examination without unloading the page. Release
  // adopted inputs, completed artifacts and reports along with the visible UI.
  function reset() {
    active?.controller.abort(new DOMException('Examination cleared', 'AbortError'));
    active = undefined;
    adopted.clear();
    artifacts.clear();
    transfer.value = '';
    snapshot = { schemaVersion: 2, app, appVersion: contract?.appVersion, runId: null, state: 'idle' };
    target.dispatchEvent?.(new target.Event('neurodesk-automation-reset'));
  }
  const handle = {
    get ready() { return ensureReady(); },
    dispatch, reset,
    registerViewer: (id, adapter) => viewers.register(id, adapter),
    agentConnection: options => createAgentConnection(() => viewers.niivue(), options),
  };
  target.neurodeskAutomation = Object.freeze({
    dispatch,
    running: () => !terminal.has(snapshot.state),
    async adopt(role, files) {
      await ensureReady();
      return adopt(role, files);
    },
  });
  // The shell's WebMCP module loads apart from the app and may arrive before or after this registration.
  target.dispatchEvent?.(new target.Event('neurodesk-automation'));
  pageRegistration = handle;
  return handle;
}

export function registerViewer(id, adapter) {
  if (!pageRegistration) throw new Error('Register app automation before attaching a viewer');
  return pageRegistration.registerViewer(id, adapter);
}
