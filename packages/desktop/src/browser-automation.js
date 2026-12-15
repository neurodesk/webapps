import { basename, dirname } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { describeInputFiles, verifyOperationReport } from './reports.js';

const companionPattern = /\.(?:nii(?:\.gz)?|json|bval|bvec)$/i;

/** Fail outstanding browser calls when Electron loses their renderer. */
export function watchRendererExit(contents) {
  const controller = new AbortController();
  const exited = (_event, details) => {
    const error = new Error(`Browser renderer exited: ${details.reason} (exit code ${details.exitCode})`);
    error.code = 'RENDERER_EXIT';
    controller.abort(error);
  };
  contents.on('render-process-gone', exited);
  return { signal: controller.signal, dispose: () => contents.removeListener('render-process-gone', exited) };
}

export function browserDispatcher(contents, { signal, timeoutMs = 30000 } = {}) {
  const commands = new Set(['describe', 'adopt', 'start', 'snapshot', 'cancel', 'download',
    'viewers.list', 'viewers.state', 'viewers.crosshair', 'viewers.tab', 'viewers.regions',
    'viewers.volumes', 'viewers.display', 'viewers.canvas', 'viewers.niivue']);
  const deadline = Date.now() + timeoutMs;
  async function bounded(promise) {
    signal?.throwIfAborted();
    if (Date.now() >= deadline) throw new Error('Browser operation timed out');
    let timer;
    let abort;
    try {
      return await new Promise((resolve, reject) => {
        abort = () => reject(signal.reason);
        timer = setTimeout(() => reject(new Error('Browser operation timed out')), Math.max(1, deadline - Date.now()));
        signal?.addEventListener('abort', abort, { once: true });
        if (signal?.aborted) abort();
        Promise.resolve(promise).then(resolve, reject);
      });
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
    }
  }
  return {
    bounded,
    async ready() {
      while (!await bounded(contents.executeJavaScript('Boolean(globalThis.neurodeskAutomation?.dispatch)'))) {
        await bounded(new Promise(resolve => setTimeout(resolve, 100)));
      }
      return this.call('describe');
    },
    async call(command, args = {}) {
      if (!commands.has(command)) throw new Error(`Unsupported browser command: ${command}`);
      const result = await bounded(contents.executeJavaScript(`(async () => {
        try { return { ok: true, value: await globalThis.neurodeskAutomation.dispatch(${JSON.stringify(command)}, ${JSON.stringify(args)}) }; }
        catch (error) { return { ok: false, message: String(error?.message ?? JSON.stringify(error) ?? error) }; }
      })()`));
      if (!result.ok) throw new Error(result.message);
      return result.value;
    },
  };
}

export async function runBrowserOperation(contents, { contract, operation, request, artifacts, signal, onProgress = () => {}, mountDirectory }) {
  const page = browserDispatcher(contents, { signal, timeoutMs: request.timeoutMs });
  const manifest = await page.ready();
  const registered = manifest.contract ?? manifest;
  if (!isDeepStrictEqual(registered, contract)) throw new Error('Registered app contract differs from its published contract');
  const inputs = {};
  const browserInputs = {};
  let snapshot;
  let runId;
  let exportMessage;
  async function observe() {
    signal?.throwIfAborted();
    artifacts.assertHealthy();
    snapshot = await page.call('snapshot');
    if (snapshot.runId !== runId) throw new Error('App operation changed during execution');
    if (snapshot.state === 'failed' || snapshot.state === 'cancelled') {
      const error = new Error(`${contract.app} reported an error: ${snapshot.error?.message ?? snapshot.message}`);
      error.code = snapshot.error?.code;
      error.candidates = snapshot.error?.candidates;
      throw error;
    }
    onProgress(exportMessage ? { ...snapshot, message: exportMessage } : snapshot);
    return snapshot;
  }
  const pause = () => page.bounded(new Promise(resolve => setTimeout(resolve, 100)));
  try {
    contents.debugger.attach('1.3');
    for (const [role, field] of Object.entries(operation.inputs)) {
      const source = request.inputs[role];
      if (field.source === 'files') {
        // Chromium transfers plain File objects and discards their parent directories.
        // Reject colliding basenames only when flattening can break interpretation: private
        // count-only study inputs, BIDS datasets, or file lists that carry sidecar/gradient companions.
        const sidecarPattern = /\.(?:json|bval|bvec)$/i;
        const hasCompanionPairing = field.record === 'count'
          || field.type === 'neuro:bids'
          || (source ?? []).some(path => sidecarPattern.test(basename(path)));
        if (hasCompanionPairing) {
          const names = new Set();
          const stemDirs = new Map();
          for (const path of source ?? []) {
            const base = basename(path).normalize('NFC').toLowerCase();
            const isCompanion = companionPattern.test(base);
            if (field.record === 'count' || isCompanion) {
              if (names.has(base)) {
                throw Object.assign(new Error('Duplicate input basename. Rename colliding files before browser transfer.'),
                  { code: 'DUPLICATE_BASENAME' });
              }
              names.add(base);
            }
            if (isCompanion) {
              const stem = base.replace(companionPattern, '');
              const dir = dirname(path).normalize('NFC');
              const prevDir = stemDirs.get(stem);
              if (prevDir !== undefined && prevDir !== dir) {
                throw Object.assign(new Error('Duplicate input basename. Rename colliding files before browser transfer.'),
                  { code: 'DUPLICATE_BASENAME' });
              }
              stemDirs.set(stem, dir);
            }
          }
        }
        inputs[role] = await describeInputFiles(source ?? [], field.record, page.bounded);
        if (!source) continue;
        const { root } = await page.bounded(contents.debugger.sendCommand('DOM.getDocument'));
        const { nodeId } = await page.bounded(contents.debugger.sendCommand('DOM.querySelector', { nodeId: root.nodeId, selector: '#neurodesk-input-transfer' }));
        if (!nodeId) throw new Error('App file transfer input is unavailable');
        await page.bounded(contents.debugger.sendCommand('DOM.setFileInputFiles', { nodeId, files: source }));
        await page.call('adopt', { role });
      } else if (!source) {
        inputs[role] = [];
      } else {
        const url = field.source === 'directory' ? await page.bounded(mountDirectory(source.directory)) : source.url;
        browserInputs[role] = { url };
        inputs[role] = { url };
      }
    }
    const started = await page.call('start', {
      operation: request.operation, inputs: browserInputs, parameters: request.parameters, selections: request.selections,
    });
    runId = started.runId ?? started.id;
    if (!runId) throw new Error('App did not return an operation ID');
    while ((await observe()).state !== 'succeeded') await pause();
    const ids = [...Object.keys(snapshot.report?.artifacts ?? {}), 'report'];
    for (const [index, artifactId] of ids.entries()) {
      exportMessage = `Exporting ${artifactId} (${index + 1}/${ids.length})`;
      onProgress({ ...snapshot, message: exportMessage });
      await artifacts.download(artifactId, () => page.call('download', { artifactId }), observe);
    }
    exportMessage = 'Verifying exported artifacts';
    await observe();
    return await artifacts.verify(({ output, downloads }) =>
      page.bounded(verifyOperationReport({ operation, snapshot, downloads, output, inputs, parameters: request.parameters })));
  } finally {
    if (!contents.isDestroyed() && contents.debugger.isAttached()) contents.debugger.detach();
  }
}
