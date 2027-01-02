// Shared test harness for running the compiled Rust `neurodesk-compute --runner simulate`
// binary from Node tests and falling back cleanly to the Node reference server on
// Node-only CI runners (or when a test requests JS-only in-process hooks such as
// `clock`, `nesvorStartupWarning`, or `MemoryPacsBackend`).
//
// Also consolidates the duplicated binary discovery, ephemeral port allocation,
// readiness polling, and `neurodesk-compute pacs ...` operator CLI wrappers across
// the PACS and remote-compute conformance suites.

import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const BIN_NAME = process.platform === 'win32' ? 'neurodesk-compute.exe' : 'neurodesk-compute';
const COMPUTE_SOURCE_INPUTS = [
  'exes/compute-server/Cargo.toml',
  'exes/compute-server/Cargo.lock',
  'exes/compute-server/build.rs',
  'exes/compute-server/src',
  'packages/local-http/src/catalog-origins.json',
  'apps/nesvor/src/spec.json',
  'apps/spinalcordtoolbox/web/js/app/analysis-spec.json',
  'apps/histo2mri/src/remote-spec.json',
  'packages/cryo-em/src/commands.json',
];

function newestMtimeMs(path) {
  let stat;
  try {
    stat = statSync(path);
  } catch {
    return 0;
  }
  if (!stat.isDirectory()) return stat.mtimeMs;
  let newest = stat.mtimeMs;
  for (const entry of readdirSync(path, { withFileTypes: true })) {
    const mtime = newestMtimeMs(join(path, entry.name));
    if (mtime > newest) newest = mtime;
  }
  return newest;
}

function isBinaryFresh(binaryPath) {
  let binMtime;
  try {
    binMtime = statSync(binaryPath).mtimeMs;
  } catch {
    return false;
  }
  for (const rel of COMPUTE_SOURCE_INPUTS) {
    if (newestMtimeMs(join(REPO_ROOT, rel)) > binMtime) return false;
  }
  return true;
}

export function findComputeBinary({ binary = null, preferRelease = true, allowStale = false } = {}) {
  if (binary) {
    const resolved = resolve(binary);
    return existsSync(resolved) ? resolved : null;
  }
  if (process.env.COMPUTE_SERVER_BINARY) {
    const resolved = resolve(process.env.COMPUTE_SERVER_BINARY);
    return existsSync(resolved) ? resolved : null;
  }
  const release = join(REPO_ROOT, 'exes/compute-server/target/release', BIN_NAME);
  const debug = join(REPO_ROOT, 'exes/compute-server/target/debug', BIN_NAME);
  const candidates = preferRelease ? [release, debug] : [debug, release];
  for (const candidate of candidates) {
    if (!existsSync(candidate)) continue;
    if (allowStale || isBinaryFresh(candidate)) return candidate;
  }
  return null;
}

export function freePort(host = '127.0.0.1') {
  return new Promise((resolvePort, rejectPort) => {
    const server = createNetServer();
    server.listen(0, host, () => {
      const { port } = server.address();
      server.close(() => resolvePort(port));
    });
    server.on('error', rejectPort);
  });
}

export async function waitForComputeServer(url, {
  timeoutMs = 15_000,
  headers = {},
  fetchImpl = fetch,
  getLogs = () => '',
} = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const response = await fetchImpl(`${url}/api/v1/info`, { headers });
      if (response.ok) return;
      lastError = new Error(`HTTP ${response.status}`);
    } catch (error) {
      lastError = error;
    }
    await new Promise(resolveWait => setTimeout(resolveWait, 60));
  }
  const logs = getLogs();
  throw new Error(
    `compute server at ${url} did not become ready within ${timeoutMs} ms (${lastError?.message ?? 'no response'})`
    + (logs ? `\n--- server logs ---\n${logs}` : ''),
  );
}

/**
 * Pure CLI argument builder for `neurodesk-compute serve --runner simulate`.
 */
export function buildComputeServeArgs({
  host = '127.0.0.1',
  port,
  dataDir,
  token = 'test-token',
  singleOwner = false,
  cpu = false,
  allowOrigins = [],
  allowHosts = [],
  strictOrigins = false,
  dataRoots = {},
  maxDownloadBytes = null,
  maxUploadBytes = null,
  maxFiles = null,
  pacsConfigPath = null,
  tlsCert = null,
  tlsKey = null,
  insecureHttp = !tlsCert && !tlsKey,
  extraArgs = [],
} = {}) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`port must be a valid TCP port number, got ${port}`);
  }
  if (!dataDir) throw new Error('dataDir is required');
  const args = [
    'serve',
    '--runner', 'simulate',
    '--listen', `${host}:${port}`,
    '--data-dir', dataDir,
  ];
  const env = { ...process.env };
  if (insecureHttp) args.push('--insecure-http');
  if (tlsCert) args.push('--tls-cert', tlsCert);
  if (tlsKey) args.push('--tls-key', tlsKey);
  if (singleOwner) {
    args.push('--single-owner');
    if (token) env.NEURODESK_COMPUTE_TOKEN = token;
  } else if (token) {
    args.push('--token', token);
  }
  if (cpu) args.push('--cpu');
  if (strictOrigins) args.push('--strict-origins');
  for (const origin of allowOrigins) args.push('--allow-origin', origin);
  for (const allowedHost of allowHosts) args.push('--allow-host', allowedHost);
  for (const [id, rootPath] of Object.entries(dataRoots)) {
    args.push('--data-root', `${id}=${rootPath}`);
  }
  if (maxDownloadBytes !== null && maxDownloadBytes !== undefined) {
    args.push('--max-download-bytes', String(maxDownloadBytes));
  }
  if (maxUploadBytes !== null && maxUploadBytes !== undefined) {
    args.push('--max-upload-bytes', String(maxUploadBytes));
  }
  if (maxFiles !== null && maxFiles !== undefined) {
    args.push('--max-files', String(maxFiles));
  }
  if (pacsConfigPath) args.push('--pacs-config', pacsConfigPath);
  if (extraArgs.length) args.push(...extraArgs);
  return { args, env };
}

/**
 * Wraps the `neurodesk-compute pacs ...` operator CLI subcommands against one server data directory.
 */
export function createPacsCliOperator(binary, { dataDir, pacsConfigPath, getLogs = () => '' }) {
  const runCli = (args, { parseJson = false } = {}) => {
    try {
      const stdout = execFileSync(binary, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
      return parseJson ? JSON.parse(stdout) : stdout;
    } catch (error) {
      const logs = getLogs();
      throw new Error(
        `CLI ${args.join(' ')} failed: ${error.stderr || error.message}`
        + (logs ? `\n--- server logs ---\n${logs}` : ''),
      );
    }
  };
  const baseArgs = () => [
    '--data-dir', dataDir,
    ...(pacsConfigPath ? ['--pacs-config', pacsConfigPath] : []),
  ];
  return {
    runCli,
    grantOwner({
      owner,
      principal,
      nodeId = 'lab',
      operations = ['search', 'retrieve', 'store'],
      outputFamilies = ['derivedMR'],
      patientIds = [],
      studyUids = [],
      allowAllStudies = false,
      operator = null,
    }) {
      const args = [
        'pacs', 'grant',
        ...baseArgs(),
        '--owner', owner,
        '--principal', principal,
        '--node', nodeId,
        '--operations', Array.isArray(operations) ? operations.join(',') : operations,
        '--output-families', Array.isArray(outputFamilies) ? outputFamilies.join(',') : outputFamilies,
      ];
      if (allowAllStudies) args.push('--allow-all-studies');
      for (const id of patientIds) args.push('--patient-id', id);
      for (const uid of studyUids) args.push('--study-uid', uid);
      if (operator) args.push('--operator', operator);
      return runCli(args);
    },
    revokeOwner(owner, operator = 'ops') {
      return runCli(['pacs', 'revoke-owner', ...baseArgs(), '--owner', owner, '--operator', operator]);
    },
    rotatePairingCode(newCode, operator = 'ops') {
      return runCli(['pacs', 'rotate-pairing-code', ...baseArgs(), '--new-code', newCode, '--operator', operator]);
    },
    recordSlotEvidence(transferId, slot, status, operator, note) {
      return runCli([
        'pacs', 'record-slot-evidence', ...baseArgs(),
        '--transfer-id', transferId,
        '--slot', String(slot),
        '--status', status,
        '--operator', operator,
        '--note', note,
      ]);
    },
    authorizeRevision(transferId, operator, note) {
      return runCli([
        'pacs', 'authorize-revision', ...baseArgs(),
        '--transfer-id', transferId,
        '--operator', operator,
        '--reviewed-destination', note,
      ]);
    },
    recordViewerConfirmation({
      transferId,
      viewerProduct,
      viewerVersion,
      operator,
      patientVerified = true,
      studyVerified = true,
      geometryVerified = true,
      unitsVerified = true,
      notes = '',
      parseJson = true,
    }) {
      const args = [
        'pacs', 'record-viewer-confirmation', ...baseArgs(),
        '--transfer-id', transferId,
        '--operator', operator,
        '--viewer-product', viewerProduct,
        '--viewer-version', viewerVersion,
      ];
      if (patientVerified) args.push('--patient-verified');
      if (studyVerified) args.push('--study-verified');
      if (geometryVerified) args.push('--geometry-verified');
      if (unitsVerified) args.push('--units-verified');
      if (notes) args.push('--notes', notes);
      return runCli(args, { parseJson });
    },
    listTransfers() {
      return runCli(['pacs', 'list-transfers', ...baseArgs(), '--json'], { parseJson: true });
    },
    listProtected() {
      return runCli(['pacs', 'list-protected', ...baseArgs(), '--json'], { parseJson: true });
    },
    resolveProtected({ recordId, operator, reason, note = '' }) {
      const args = [
        'pacs', 'resolve-protected', ...baseArgs(),
        '--record-id', recordId,
        '--operator', operator,
        '--reason', reason,
      ];
      if (note) args.push('--note', note);
      return runCli(args);
    },
  };
}

/**
 * Starts the compiled Rust `neurodesk-compute --runner simulate` binary and waits until ready.
 */
export async function startSimulatedComputeServer(options = {}) {
  const binary = findComputeBinary({ binary: options.binary ?? null });
  if (!binary) {
    throw new Error(
      'neurodesk-compute binary not found. Build it with `cargo build --release` in exes/compute-server or set COMPUTE_SERVER_BINARY.',
    );
  }
  const host = options.host ?? '127.0.0.1';
  const port = options.port && options.port > 0 ? options.port : await freePort(host);
  const ownsWorkDir = !options.dataDir;
  const workDir = ownsWorkDir ? mkdtempSync(join(process.env.TMPDIR || tmpdir(), 'nd-compute-sim-')) : null;
  const dataDir = options.dataDir ? resolve(options.dataDir) : join(workDir, 'data');
  mkdirSync(dataDir, { recursive: true });

  let pacsConfigPath = options.pacsConfigPath ?? null;
  const writePacsConfig = config => {
    const target = pacsConfigPath ?? join(workDir ?? dataDir, 'pacs.json');
    pacsConfigPath = target;
    writeFileSync(target, `${JSON.stringify(config, null, 2)}\n`);
    return target;
  };
  if (options.pacs && !pacsConfigPath) {
    writePacsConfig(options.pacs);
  }

  const token = options.token ?? 'test-token';
  const { args, env } = buildComputeServeArgs({
    ...options,
    host,
    port,
    dataDir,
    token,
    pacsConfigPath,
  });
  const scheme = options.tlsCert && options.tlsKey ? 'https' : 'http';
  const origin = `${scheme}://${host}:${port}`;

  const child = spawn(binary, args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', chunk => { stdout += chunk.toString('utf8'); });
  child.stderr.on('data', chunk => { stderr += chunk.toString('utf8'); });
  const getLogs = () => `${stdout}${stderr}`;

  const close = async () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM');
      await new Promise(done => {
        const timer = setTimeout(() => {
          if (child.exitCode === null) child.kill('SIGKILL');
          done();
        }, 5000);
        child.once('exit', () => {
          clearTimeout(timer);
          done();
        });
      });
    }
    if (ownsWorkDir && workDir) rmSync(workDir, { recursive: true, force: true });
  };

  try {
    await waitForComputeServer(origin, {
      timeoutMs: options.startupTimeoutMs ?? 15_000,
      fetchImpl: options.fetchImpl ?? fetch,
      getLogs,
    });
  } catch (error) {
    await close();
    throw error;
  }

  const pacsCli = createPacsCliOperator(binary, { dataDir, pacsConfigPath, getLogs });
  return {
    origin,
    port,
    token,
    dataDir,
    pacsConfigPath,
    backend: 'rust',
    binary,
    child,
    getLogs,
    runCli: pacsCli.runCli,
    pacsCli,
    writePacsConfig,
    close,
  };
}

/**
 * Returns true when `options` can be served by `neurodesk-compute --runner simulate`
 * (no JS-only in-process hooks like `clock`, `nesvorStartupWarning`, or custom JS PACS backends).
 */
export function canUseSimulatedBinary(options = {}) {
  if (options.backend === 'node') return false;
  if (options.clock || options.nesvorStartupWarning || options.pacsBackend) return false;
  if (options.pacs?.nodes?.some(node => node.adapter && typeof node.adapter !== 'object')) return false;
  if (options.pacs?.nodes?.some(node => node.adapter?.type === 'memory')) return false;
  return Boolean(findComputeBinary({ binary: options.binary ?? null }));
}

/**
 * Starts a simulated compute server for tests: prefers the real compiled Rust
 * `neurodesk-compute --runner simulate` binary when available and compatible,
 * falling back to the Node reference server on Node-only runners or when JS-only
 * hooks are requested.
 */
export async function startComputeTestServer(options = {}) {
  const mode = options.backend ?? process.env.COMPUTE_SERVER_BACKEND ?? 'auto';
  if (mode === 'rust') {
    return startSimulatedComputeServer(options);
  }
  if (mode === 'auto' && canUseSimulatedBinary(options)) {
    return startSimulatedComputeServer(options);
  }
  const { startReferenceServer } = await import('./compute-reference-server.mjs');
  const server = await startReferenceServer(options);
  return { ...server, backend: 'node' };
}

if (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  const argument = (name, fallback) => {
    const index = process.argv.indexOf(name);
    return index >= 0 && process.argv[index + 1] !== undefined ? process.argv[index + 1] : fallback;
  };
  const repeated = name => {
    const values = [];
    process.argv.forEach((value, index) => {
      if (value === name && process.argv[index + 1] !== undefined) {
        values.push(...process.argv[index + 1].split(',').filter(Boolean));
      }
    });
    return values;
  };
  const dataRoots = {};
  process.argv.forEach((value, index) => {
    if (value !== '--data-root') return;
    const [id, ...path] = process.argv[index + 1].split('=');
    dataRoots[id] = path.join('=');
  });
  const server = await startComputeTestServer({
    backend: argument('--backend', process.env.COMPUTE_SERVER_BACKEND ?? 'auto'),
    port: Number(argument('--port', 8766)),
    host: argument('--host', '127.0.0.1'),
    token: argument('--token', 'test-token'),
    allowOrigins: repeated('--allow-origin'),
    allowHosts: repeated('--allow-host'),
    singleOwner: process.argv.includes('--single-owner'),
    cpu: process.argv.includes('--cpu'),
    dataRoots,
    dataDir: argument('--data-dir', null),
  });
  console.log(`neurodesk-compute (${server.backend}) listening at ${server.origin} token=${server.token}`);
}
