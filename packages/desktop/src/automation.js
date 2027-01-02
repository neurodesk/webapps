import { randomUUID, createHash } from 'node:crypto';
import { mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { operationFor, parseContract, validateRequest } from './contracts.js';
import { descriptorFromOperation, nativeEnvVarForApp, resolveNativeOptions } from './native.js';
import { describeFile, describeInputFiles } from './reports.js';
import { refuseCredentials } from './source-approval.js';
import { createViewerSessions } from './viewer-sessions.js';

export async function loadAutomationContracts(root, bundle) {
  const contracts = [];
  for (const app of bundle.apps) {
    const path = `site/${app.path}/automation.json`;
    const expected = bundle.files?.[path];
    if (!expected) continue;
    const bytes = await readFile(join(root, path));
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    if (bytes.length !== expected.bytes || sha256 !== expected.sha256) throw new Error(`Automation contract is corrupt: ${app.id}`);
    const contract = parseContract(JSON.parse(bytes));
    if (contract.app !== app.id || !contract.appVersion) throw new Error(`Invalid published contract: ${app.id}`);
    contracts.push({ contract, sha256 });
  }
  return contracts;
}

function normalizeNativeBinaries(nativeBinary, nativeBinaries) {
  const map = new Map();
  const entries = nativeBinaries instanceof Map ? nativeBinaries.entries() : Object.entries(nativeBinaries ?? {});
  for (const [appId, entry] of entries) {
    if (!entry) continue;
    if (typeof entry === 'string') map.set(appId, { app: appId, binary: entry, descriptor: null });
    else if (entry.binary) map.set(appId, { app: appId, descriptor: null, ...entry });
  }
  if (nativeBinary && !map.has('synthseg')) {
    map.set('synthseg', { app: 'synthseg', binary: nativeBinary, descriptor: null });
  }
  return map;
}

export function createAutomationService({ contracts, outputRoot, execute, nativeBinary, nativeBinaries, sessionOptions }) {
  const catalog = new Map(contracts.map(entry => [entry.contract.app, entry]));
  const nativeMap = normalizeNativeBinaries(nativeBinary, nativeBinaries);
  const runs = new Map();
  const sessionWatchers = new Set();
  const notifySessions = event => {
    for (const watcher of sessionWatchers) watcher(event);
  };
  const viewers = createViewerSessions({ ...sessionOptions, onRelease: id => notifySessions({ type: 'closed', id }) });
  let closed = false;
  let active;
  const lookup = app => {
    const entry = catalog.get(app);
    if (!entry) throw new Error(`No automation contract for app: ${app}`);
    return entry;
  };
  const runFor = id => {
    const run = runs.get(id);
    if (!run) throw new Error(`Unknown run: ${id}`);
    return run;
  };
  const snapshot = run => structuredClone(run.snapshot);
  const resourcesFor = run => {
    if (run.snapshot.state !== 'succeeded') return [];
    return [
      { uri: run.snapshot.reportUri, name: `${run.snapshot.app} run ${run.snapshot.id}`, mimeType: 'application/json' },
      ...Object.entries(run.snapshot.report.artifacts).map(([role, artifact]) => ({
        uri: `neurodesk://runs/${run.snapshot.id}/artifacts/${role}`,
        name: artifact.filename,
        mimeType: artifact.mediaType,
      })),
    ];
  };
  const nativeEntryFor = (app, operation) => {
    const entry = nativeMap.get(app);
    if (!entry) return null;
    if (app === 'synthseg' || entry.descriptor || operation?.scanner) return entry;
    return null;
  };
  const validateInternal = async (app, value) => {
    const { contract } = lookup(app);
    const targetOperation = contract.schemaVersion === 2 ? operationFor(contract, value?.operation) : contract;
    const nativeEntry = nativeEntryFor(app, targetOperation);
    const allowNative = Boolean(nativeEntry || targetOperation?.scanner);
    const request = await validateRequest(contract, value, { allowNative });
    const explicitOptions = value?.parameters && typeof value.parameters === 'object'
      ? Object.keys(value.parameters).filter(key => value.parameters[key] !== undefined)
      : [];
    if (request.engine === 'native') {
      if (!nativeEntry) {
        if (app === 'synthseg') throw new Error('Native SynthSeg is unavailable. Set NEURODESK_SYNTHSEG_BIN to its installed executable.');
        throw new Error(`Native ${app} is unavailable. Set ${nativeEnvVarForApp(app)} or place a scanner.json bundle in NEURODESK_NATIVE_BIN_DIR.`);
      }
      if (nativeEntry.catalogVerified === false) {
        throw new Error(`Native ${app} descriptor failed catalog SHA-256 verification and cannot run.`);
      }
      if (request.retainViewer) throw new Error('The native engine does not provide a viewer');
      if (app === 'synthseg') {
        if (request.parameters.ct === undefined) throw new Error('Native SynthSeg requires an explicit ct parameter.');
        if (request.inputs.image.length !== 1 || !/\.nii(?:\.gz)?$/i.test(request.inputs.image[0])) {
          throw new Error('Native SynthSeg requires one NIfTI input; convert DICOM with the browser engine first.');
        }
        if (!nativeEntry.descriptor) {
          for (const key of explicitOptions) {
            if (key !== 'mode' && key !== 'ct') {
              throw new Error(`synthseg: parameter "${key}" is not supported by the native executable`);
            }
          }
        }
      }
      if (app !== 'synthseg' || nativeEntry.descriptor) {
        const activeDescriptor = nativeEntry.descriptor
          ?? descriptorFromOperation(contract, targetOperation, { executable: basename(nativeEntry.binary) });
        request.parameters = resolveNativeOptions(activeDescriptor, {
          options: request.parameters ?? {},
          explicitOptions,
          contractParameters: targetOperation.parameters ?? null,
        });
        const scannerInputs = activeDescriptor.inputs ?? [];
        for (const inputSpec of scannerInputs) {
          const files = request.inputs[inputSpec.role];
          if (!files) continue;
          if (!Array.isArray(files) || files.length !== 1) {
            throw new Error(`Native ${app} requires one file for input "${inputSpec.role}"; convert DICOM with the browser engine first.`);
          }
          const field = targetOperation.inputs?.[inputSpec.role];
          if (field?.formats?.includes('nifti') && field.formats.includes('dicom') && !/\.nii(?:\.gz)?$/i.test(files[0])) {
            throw new Error(`Native ${app} requires a NIfTI input for "${inputSpec.role}"; convert DICOM with the browser engine first.`);
          }
        }
      }
    }
    return { request, explicitOptions };
  };
  const projectRequest = async (operation, request) => {
    const inputs = { ...request.inputs };
    const privateInputs = {};
    for (const [role, field] of Object.entries(operation.inputs)) {
      if (field.record !== 'count') continue;
      const source = inputs[role];
      try {
        privateInputs[role] = field.source === 'files'
          ? await describeInputFiles(source ?? [], 'count', promise => promise)
          : { count: source ? 1 : 0 };
      } catch {
        throw new Error(`${role}: cannot measure private input files.`);
      }
    }
    const hasPrivateInputs = Object.keys(privateInputs).length > 0;
    const recordedRequest = { ...request, inputs: { ...inputs, ...privateInputs } };
    return { recordedRequest, privateInputs, hasPrivateInputs };
  };
  const validate = async (app, value) => {
    const { request } = await validateInternal(app, value);
    const { contract } = lookup(app);
    const operation = operationFor(contract, request.operation);
    const { recordedRequest } = await projectRequest(operation, request);
    return recordedRequest;
  };
  // Writes one at a time, so a later source approval cannot be overwritten by an earlier, slower save.
  const persist = run => run.saving = (run.saving ?? Promise.resolve()).catch(() => {})
    .then(() => writeFile(join(run.directory, 'run.json'), `${JSON.stringify(run.snapshot, null, 2)}\n`, { mode: 0o600 }));
  const recordSource = async (sessionId, entry) => {
    const run = [...runs.values()].find(candidate => candidate.snapshot.session?.id === sessionId);
    if (!run) return;
    run.snapshot.sources = [...run.snapshot.sources ?? [], entry];
    await persist(run).catch(error => console.error(`Could not save run record: ${error.message}`));
  };
  return {
    async listApps() {
      return [...catalog.values()].map(({ contract, sha256 }) => {
        const operations = contract.schemaVersion === 2 ? Object.values(contract.operations) : [contract];
        const engines = new Set();
        for (const op of operations) {
          if (op.engines.includes('browser')) engines.add('browser');
          if (nativeEntryFor(contract.app, op)) engines.add('native');
        }
        return {
          ...structuredClone(contract),
          contractSha256: sha256,
          availableEngines: [...engines],
        };
      });
    },
    async describeApp(app) {
      const { contract, sha256 } = lookup(app);
      return { ...structuredClone(contract), contractSha256: sha256 };
    },
    validate,
    async start(app, value) {
      const { request, explicitOptions } = await validateInternal(app, value);
      const { contract, sha256 } = lookup(app);
      const operation = operationFor(contract, request.operation);
      const { recordedRequest, privateInputs, hasPrivateInputs } = await projectRequest(operation, request);
      if (active && active.snapshot.state !== 'running') await active.done.catch(() => {});
      if (closed) throw new Error('Automation service is closed');
      if (active) throw new Error(`Another scientific run is active: ${active.snapshot.id}`);
      if (request.retainViewer) viewers.assertCapacity();
      const id = randomUUID();
      const directory = resolve(outputRoot, id);
      const outputDirectory = join(directory, 'outputs');
      const controller = new AbortController();
      const run = {
        directory,
        outputDirectory,
        controller,
        snapshot: { id, app, engine: request.engine, request: recordedRequest, state: 'running', phase: 'preparing', startedAt: new Date().toISOString() },
      };
      runs.set(id, run);
      active = run;
      run.snapshot.contractSha256 = sha256;
      run.done = (async () => {
        const timer = setTimeout(() => controller.abort(new Error(`Run timed out after ${request.timeoutMs} ms`)), request.timeoutMs);
        let retained;
        let sessionInfo;
        let accepted;
        try {
          await mkdir(directory, { recursive: true, mode: 0o700 });
          await mkdir(outputDirectory, { recursive: true, mode: 0o700 });
          await persist(run);
          controller.signal.throwIfAborted();
          run.snapshot.phase = 'processing';
          const nativeEntry = nativeEntryFor(app, operation);
          const outcome = await execute({
            contract, operation, request, explicitOptions, outputDirectory, signal: controller.signal,
            nativeBinary: nativeEntry?.binary ?? nativeBinary,
            nativeEntry,
            onProgress(page) {
              if (controller.signal.aborted) return;
              run.snapshot.phase = page.state === 'succeeded' ? 'exporting' : 'processing';
              if (!hasPrivateInputs) run.snapshot.message = page.message;
            },
            acceptBrowserOutcome(candidate) {
              controller.signal.throwIfAborted();
              if (accepted) throw new Error('Browser outcome was already accepted');
              retained = candidate.session;
              if (retained && !request.retainViewer) throw new Error('Execution returned an unrequested viewer session');
              if (!retained && request.retainViewer) throw new Error('Execution did not provide the requested viewer session');
              if (retained) sessionInfo = viewers.add({ app, runId: id, adapter: retained,
                isReady: () => run.snapshot.state === 'succeeded',
              });
              accepted = candidate;
            },
          });
          if (request.engine === 'native') controller.signal.throwIfAborted();
          const result = retained ? outcome.report : outcome;
          const report = hasPrivateInputs ? { ...result, inputs: { ...result.inputs, ...privateInputs } } : result;
          run.snapshot = {
            ...run.snapshot,
            state: 'succeeded',
            phase: 'complete',
            finishedAt: new Date().toISOString(),
            reportUri: `neurodesk://runs/${id}/report`,
            report: { ...report, executionId: id, engine: request.engine, contractSha256: sha256, outputDirectory },
            ...(sessionInfo && { session: sessionInfo }),
          };
          if (sessionInfo) notifySessions({ type: 'ready', session: sessionInfo });
        } catch (error) {
          if (sessionInfo) await viewers.close(sessionInfo.id);
          else if (retained) await retained.close();
          const cancelled = controller.signal.aborted && controller.signal.reason?.name === 'AbortError';
          const duplicate = error.code === 'DUPLICATE_BASENAME';
          const failure = hasPrivateInputs ? {
            code: duplicate ? 'DUPLICATE_BASENAME' : 'EXECUTION_FAILED',
            message: duplicate ? 'Duplicate input basename. Rename colliding files before browser transfer.'
              : cancelled ? 'Run cancelled' : controller.signal.aborted ? 'Run timed out' : 'Private input processing failed.',
          } : error;
          const failedSnapshot = {
            ...run.snapshot,
            state: cancelled ? 'cancelled' : 'failed',
            phase: 'complete',
            finishedAt: new Date().toISOString(),
            error: { code: cancelled ? 'CANCELLED' : controller.signal.aborted ? 'TIMEOUT' : failure.code ?? 'EXECUTION_FAILED',
              message: String(failure.message ?? failure), ...(failure.candidates && { candidates: failure.candidates }) },
          };
          try {
            await rm(outputDirectory, { recursive: true, force: true });
          } finally {
            run.snapshot = failedSnapshot;
          }
        } finally {
          clearTimeout(timer);
          await persist(run).catch(error => console.error(`Could not save run record: ${error.message}`));
          if (active === run) active = undefined;
        }
      })();
      // Store failures in the run record; no detached rejection may end the server.
      run.done.catch(error => console.error(`Run cleanup failed: ${error.message}`));
      return snapshot(run);
    },
    async get(id) {
      return snapshot(runFor(id));
    },
    async listSessions() { return viewers.list(); },
    async viewerCommand(sessionId, command, args) { return viewers.command(sessionId, command, args); },
    async closeSession(sessionId) { return viewers.close(sessionId); },
    /**
     * Grants a session a source its run was not given, recording each new approval and each refusal in the run record.
     * Sources the session can already load are returned without a record.
     */
    async grantSource(sessionId, source) {
      // Refused before anyone is asked, like input URLs, so neither the dialog nor the run record shows a password.
      refuseCredentials(source.url ?? source.path);
      const requestedAt = new Date().toISOString();
      let granted;
      try {
        granted = await viewers.grantSource(sessionId, source);
      } catch (error) {
        await recordSource(sessionId, { ...source, requestedAt, outcome: 'refused', reason: String(error?.message ?? error) });
        throw error;
      }
      if (granted.approval !== 'existing') {
        await recordSource(sessionId, { ...source, requestedAt, outcome: 'approved', approval: granted.approval, grantedUrl: granted.url });
      }
      return granted;
    },
    /** Calls `watcher` with `{ type: 'ready', session }` once a retained viewer accepts commands and `{ type: 'closed', id }` when it goes. */
    watchSessions(watcher) {
      sessionWatchers.add(watcher);
      return () => sessionWatchers.delete(watcher);
    },
    async cancel(id) {
      const run = runFor(id);
      if (run.snapshot.state === 'running') {
        run.controller.abort(new DOMException('Run cancelled', 'AbortError'));
        await run.done;
      }
      return snapshot(run);
    },
    async listResources() {
      return [...runs.values()].flatMap(resourcesFor);
    },
    async readResource(uri) {
      for (const run of runs.values()) {
        const resource = resourcesFor(run).find(candidate => candidate.uri === uri);
        if (!resource) continue;
        if (uri === run.snapshot.reportUri) return [{ uri, mimeType: 'application/json', text: JSON.stringify(run.snapshot.report, null, 2) }];
        const role = uri.slice(uri.lastIndexOf('/') + 1);
        const artifact = run.snapshot.report.artifacts[role];
        if (artifact.filename !== basename(artifact.filename)) throw new Error('Invalid artifact filename');
        const path = await realpath(join(run.outputDirectory, artifact.filename));
        if (dirname(path) !== await realpath(run.outputDirectory)) throw new Error('Artifact escaped its run directory');
        const actual = await describeFile(path);
        if (actual.sha256 !== artifact.sha256 || actual.bytes !== artifact.bytes) throw new Error('Artifact changed after completion');
        if (actual.bytes > 64 * 1024 * 1024) throw new Error(`Artifact exceeds the 64 MiB MCP read limit. Read the verified local file: ${path}`);
        const bytes = await readFile(path);
        return artifact.mediaType === 'application/json'
          ? [{ uri, mimeType: artifact.mediaType, text: bytes.toString('utf8') }]
          : [{ uri, mimeType: artifact.mediaType, blob: bytes.toString('base64') }];
      }
      throw new Error(`Unknown or unavailable resource: ${uri}`);
    },
    async close() {
      closed = true;
      if (active) {
        active.controller.abort(new DOMException('MCP connection closed', 'AbortError'));
        await active.done;
      }
      await viewers.closeAll();
    },
  };
}
