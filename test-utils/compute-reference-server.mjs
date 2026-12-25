// Node reference implementation of the remote compute protocol v1 with the
// simulated nesvor, sct, histo2mri and relion tools. Used by browser tests, the desktop
// workflow and the protocol conformance tests. With `singleOwner` it also
// serves the HPC features: projects, data roots and the relion tool.
// See docs/architecture/remote-compute-protocol.md.
import { createServer } from 'node:http';
import { createHash, randomBytes } from 'node:crypto';
import { createReadStream, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { availableParallelism, hostname as osHostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { RELION_COMMANDS, RELION_DEFINITION, jobTypeDirectory, parseRelionLogLine, relionCommand, resolveInputPaths, validateRelionSpec } from '../packages/cryo-em/src/spec.js';
import { canonicalRoots, compareBytes, isInside, listEntries, matchPattern, resolveFile } from './data-roots.mjs';
import { checkReferences, isMrc, launchLines, missingOutputs, syntheticLog, writeJobEnd, writeOutputs } from './relion-simulator.mjs';
import { isNifti1, readVolume, writeFloat32Volume } from './nifti-fixture.mjs';
import { validateSctSpec, sctArgv, SCT_IMAGE, SCT_VERSION, SCT_COMMANDS } from '../apps/spinalcordtoolbox/web/js/app/analysis-spec.js';
import { validateNesvorSpec, nesvorArgv } from '../apps/nesvor/src/spec.js';
import { HISTO2MRI_COMMANDS, HISTO2MRI_IMAGE, HISTO2MRI_STEPS, HISTO2MRI_VERSION, OUTPUT_PREFIX, PREPROCESS_STAGES, histo2mriArgv, histo2mriOutputs, parseHisto2mriLogLine, validateHisto2mriSpec } from '../apps/histo2mri/src/remote-spec.js';
import { QC_PNG, simulatedPreparedMri, syntheticTransformGrid } from './histo2mri-simulator.mjs';
import { createPacsGateway } from './pacs-reference.mjs';

export const REFERENCE_VERSION = '0.1.20260921';
export const NESVOR_IMAGE = 'vnmd/nesvor_0.5.0@sha256:4a9b346297bd5c10af4047745b6fa82f2912e06c8fecaab615f2adcb32599f64';
// The relion image is pinned by digest once the multi-arch rebuild is published.
export const RELION_IMAGE = 'vnmd/relion_5.1.1@sha256:14c760762a640c7dca9033cc261d80428ceee74239e9e60eb2a5080962c1c3a0';
export const SESSION_IDLE_DAYS = 14;
const SESSION_IDLE_MS = SESSION_IDLE_DAYS * 24 * 60 * 60 * 1000;
const SINGLE_OWNER = 'single-owner';
const LOCAL_PROFILE = 'local';
const ACTIVE = ['queued', 'running', 'cancelling'];
const ALWAYS_ALLOWED = ['https://webapps.neurodesk.org', 'https://neurodesk.github.io'];
const HOST_NOT_ALLOWED_MESSAGE = 'Without HTTPS, this server only answers requests for its own host names, localhost, or IP addresses. Open the server by IP address or localhost, use HTTPS, or pass --allow-origin for this host.';

function isIpHost(host) {
  if (host.startsWith('[') && host.endsWith(']')) return isIP(host.slice(1, -1)) === 6;
  return isIP(host) === 4;
}

function normalizeDnsName(host) {
  if (typeof host !== 'string' || isIpHost(host)) return null;
  const lower = host.trim().toLowerCase();
  const stripped = lower.endsWith('.') ? lower.slice(0, -1) : lower;
  if (!stripped) return null;
  if (!stripped.split('.').every(label => /^[a-z0-9_-]+$/.test(label))) return null;
  if (isIP(stripped) === 4) return null;
  return stripped;
}

function parseAuthority(raw, scheme) {
  if (typeof raw !== 'string' || !raw || /[/?#@\s]/.test(raw)) return null;
  let host;
  let portText = null;
  if (raw.startsWith('[')) {
    const close = raw.indexOf(']');
    if (close < 0) return null;
    host = raw.slice(0, close + 1).toLowerCase();
    if (isIP(host.slice(1, -1)) !== 6) return null;
    const rest = raw.slice(close + 1);
    if (rest) {
      if (!rest.startsWith(':')) return null;
      portText = rest.slice(1);
    }
  } else {
    const colon = raw.indexOf(':');
    if (colon >= 0) {
      if (raw.indexOf(':', colon + 1) >= 0) return null;
      host = raw.slice(0, colon).toLowerCase();
      portText = raw.slice(colon + 1);
    } else {
      host = raw.toLowerCase();
    }
  }
  if (!host) return null;
  let port = null;
  if (portText !== null) {
    if (!/^\d+$/.test(portText)) return null;
    const parsed = Number(portText);
    if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65535) return null;
    port = parsed;
  }
  const url = `${scheme}://${host}${port === null ? '' : `:${port}`}`;
  if (!URL.canParse(url)) return null;
  const defaultPort = scheme === 'https' ? 443 : 80;
  const normal = port !== null && port !== defaultPort ? `${host}:${port}` : host;
  return { host, normal, origin: `${scheme}://${normal}` };
}

function parseResolvConfDomains(text) {
  const domains = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.split(/[#;]/)[0].trim();
    if (!line) continue;
    const [directive, ...rest] = line.split(/\s+/);
    const key = directive.toLowerCase();
    if (key === 'domain' && rest[0]) {
      const domain = rest[0].replace(/\.+$/, '').toLowerCase();
      if (domain) domains.push(domain);
    } else if (key === 'search') {
      for (const token of rest) {
        const domain = token.replace(/\.+$/, '').toLowerCase();
        if (domain) domains.push(domain);
      }
    }
  }
  return domains;
}

function parseHostsAliases(text, short) {
  const prefix = `${short}.`;
  const aliases = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.split('#')[0].trim();
    if (!line) continue;
    const [ip, ...rest] = line.split(/\s+/);
    const names = rest
      .map(token => token.toLowerCase().replace(/\.$/, ''))
      .filter(Boolean);
    if (ip !== '127.0.1.1' && !names.includes(short)) continue;
    for (const name of names) {
      if (name.startsWith(prefix)) aliases.push(name);
    }
  }
  return aliases;
}

function localHostnames() {
  const raw = [];
  for (const candidate of [osHostname(), process.env.HOSTNAME, process.env.COMPUTERNAME]) {
    if (candidate?.trim()) raw.push(candidate.trim());
  }
  for (const path of ['/proc/sys/kernel/hostname', '/etc/hostname']) {
    try {
      const text = readFileSync(path, 'utf8').trim();
      if (text) raw.push(text);
    } catch { /* absent on non-Linux */ }
  }
  const domains = [];
  try { domains.push(...parseResolvConfDomains(readFileSync('/etc/resolv.conf', 'utf8'))); } catch { /* absent */ }
  try {
    const domain = readFileSync('/proc/sys/kernel/domainname', 'utf8').trim();
    if (domain && domain !== '(none)') domains.push(domain);
  } catch { /* absent */ }
  if (process.env.USERDNSDOMAIN?.trim()) domains.push(process.env.USERDNSDOMAIN.trim());
  let hostsText = null;
  try { hostsText = readFileSync('/etc/hosts', 'utf8'); } catch { /* absent */ }

  const names = new Set();
  for (const entry of raw) {
    const lower = entry.trim().toLowerCase();
    const full = lower.endsWith('.') ? lower.slice(0, -1) : lower;
    if (!full) continue;
    names.add(full);
    const short = full.split('.')[0];
    if (!short) continue;
    names.add(short);
    names.add(`${short}.local`);
    for (const domain of domains) {
      const dom = domain.trim().toLowerCase().replace(/\.$/, '');
      if (dom) names.add(`${short}.${dom}`);
    }
    if (hostsText) {
      for (const alias of parseHostsAliases(hostsText, short)) names.add(alias);
    }
  }
  return [...names];
}

function buildAllowedHosts({ host, allowOrigins }) {
  const allowed = new Set();
  const addDns = value => {
    const name = normalizeDnsName(value);
    if (name && name !== 'localhost' && !name.endsWith('.localhost')) allowed.add(name);
  };
  for (const name of localHostnames()) addDns(name);
  if (host) {
    const parsed = parseAuthority(host, 'http');
    if (parsed) addDns(parsed.host);
  }
  for (const origin of allowOrigins) {
    const trimmed = String(origin ?? '').trim().replace(/\/+$/, '');
    const match = /^https?:\/\/(.+)$/i.exec(trimmed);
    const parsed = match ? parseAuthority(match[1], 'http') : null;
    if (parsed) addDns(parsed.host);
  }
  return allowed;
}

function allowsPlainHttpHost(host, allowedNames) {
  if (isIpHost(host)) return true;
  const name = normalizeDnsName(host);
  if (!name) return false;
  if (name === 'localhost' || name.endsWith('.localhost')) return true;
  return allowedNames.has(name);
}
const STAGES = [
  ['Data loading starts ...', 'Loading stacks', 0.02],
  ['Registration starts ...', 'Motion correction', 0.25],
  ['Reconsturction starts ...', 'Reconstruction', 0.4],
  ['NeSVoR training starts.', 'Reconstruction', 0.4],
];

function timestamp() {
  return new Date().toISOString().replace('T', ' ').slice(0, 19);
}

function logLine(level, message) {
  return `${timestamp()} [${level}] ${message}`;
}

function contentTypeOf(name) {
  const extension = name.includes('.') ? name.split('.').at(-1).toLowerCase() : '';
  const types = {
    json: 'application/json',
    star: 'text/plain',
    txt: 'text/plain',
    out: 'text/plain',
    err: 'text/plain',
    log: 'text/plain',
    sbatch: 'text/plain',
    png: 'image/png',
    pdf: 'application/pdf',
    eps: 'application/postscript',
    gz: 'application/gzip',
  };
  return types[extension] ?? 'application/octet-stream';
}

// The canonical `<project>/<Type>/jobNNN`, anchored to the canonical project
// directory: jobs write the project, so a symlink anywhere in `directory`
// could point outside it, and such a directory throws.
function jobDirOf(projectDir, directory) {
  const expected = join(realpathSync(projectDir), directory);
  if (realpathSync(expected) !== expected || !statSync(expected).isDirectory()) throw new Error(`${directory} is not a directory of its project`);
  return expected;
}

// Every regular file under a project job's directory, recursively, sorted by
// project-relative name. A symlink is listed only when its canonical target is
// a file inside the job directory.
function listJobFiles(projectDir, directory, maxDownloadBytes) {
  let jobDir;
  try {
    jobDir = jobDirOf(projectDir, directory);
  } catch {
    return [];
  }
  const outputs = [];
  const pending = [[jobDir, directory]];
  while (pending.length) {
    const [folder, prefix] = pending.pop();
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      const name = `${prefix}/${entry.name}`;
      const path = join(folder, entry.name);
      if (entry.isDirectory()) {
        pending.push([path, name]);
        continue;
      }
      let target = path;
      if (entry.isSymbolicLink()) {
        try {
          target = realpathSync(path);
        } catch {
          continue;
        }
        if (!isInside(jobDir, target)) continue;
      }
      const stat = statSync(target);
      if (!stat.isFile()) continue;
      outputs.push({ name, bytes: stat.size, contentType: contentTypeOf(entry.name), download: stat.size <= maxDownloadBytes });
    }
  }
  return outputs.sort((a, b) => compareBytes(a.name, b.name));
}

function pad3(value) {
  return String(value).padStart(3, '0');
}

/**
 * Start the reference server. HPC options (protocol "HPC features"):
 * `singleOwner` maps every pairing to one owner and enables projects, data
 * roots and the relion tool; `dataRoots` is `{ id: absolutePath }`; `dataDir`
 * holds the projects (default: a temporary directory removed on close);
 * `maxDownloadBytes` marks larger project outputs `download: false`;
 * `localProfile` is the built-in `local` resource profile; `clock` returns
 * the time in milliseconds for session idle expiry. `cpu` is the server's
 * `--cpu` mode.
 */
export function startReferenceServer({
  port = 0,
  host = '127.0.0.1',
  token = 'test-token',
  allowOrigins = [],
  stageDelayMs = 40,
  maxUploadBytes = 512 * 1024 * 1024,
  maxFiles = 40,
  singleOwner = false,
  dataRoots = {},
  dataDir = null,
  maxDownloadBytes = 2 * 1024 * 1024 * 1024,
  localProfile = { cpus: availableParallelism(), gpus: 0 },
  clock = Date.now,
  pacs = null,
  strictOrigins = false,
  cpu = false,
} = {}) {
  const jobs = new Map();
  const sessions = new Map();
  const owners = new Map();
  const submissions = new Map();
  const projects = new Map();
  const roots = canonicalRoots(dataRoots);
  const ownsDataDir = !dataDir;
  if (dataDir) mkdirSync(dataDir, { recursive: true });
  const dataPath = realpathSync(dataDir ?? mkdtempSync(join(tmpdir(), 'nd-compute-reference-')));
  const projectsDir = join(dataPath, 'projects');
  mkdirSync(projectsDir, { recursive: true });

  // Persist sessions + owner provenance in dataPath so restarts and mode
  // switches follow the exact same provenance contract as exes/compute-server.
  const sessionsPath = join(dataPath, 'sessions.json');
  const ownersPath = join(dataPath, 'owners.json');
  const persistAuth = () => {
    writeFileSync(sessionsPath, JSON.stringify([...sessions.entries()].map(([tok, s]) => ({
      token: tok,
      client_id: s.owner,
      last_used: s.lastUsed,
      created_mode: s.createdMode,
    }))), { mode: 0o600 });
    const ownerObj = {};
    for (const [id, prov] of owners.entries()) {
      ownerObj[id] = {
        created_mode: prov.createdMode,
        shared_ever: prov.sharedEver,
        issued_credentials: prov.issuedCredentials,
      };
    }
    writeFileSync(ownersPath, JSON.stringify(ownerObj), { mode: 0o600 });
  };
  if (existsSync(ownersPath)) {
    const rawOwners = JSON.parse(readFileSync(ownersPath, 'utf8'));
    for (const [id, p] of Object.entries(rawOwners)) {
      owners.set(id, {
        createdMode: p.created_mode || 'unknown',
        sharedEver: Boolean(p.shared_ever),
        issuedCredentials: Number(p.issued_credentials || 0),
      });
    }
  }
  if (existsSync(sessionsPath)) {
    const rawSessions = JSON.parse(readFileSync(sessionsPath, 'utf8'));
    const liveCounts = new Map();
    for (const r of rawSessions) {
      liveCounts.set(r.client_id, (liveCounts.get(r.client_id) || 0) + 1);
      sessions.set(r.token, {
        owner: r.client_id,
        lastUsed: r.last_used ?? clock(),
        createdMode: r.created_mode || (r.client_id === SINGLE_OWNER ? 'single' : 'unknown'),
      });
    }
    for (const [id, count] of liveCounts.entries()) {
      const existing = owners.get(id) || {
        createdMode: id === SINGLE_OWNER ? 'single' : 'unknown',
        sharedEver: count > 1 || id === SINGLE_OWNER,
        issuedCredentials: count,
      };
      if (id === SINGLE_OWNER) { existing.createdMode = 'single'; existing.sharedEver = true; }
      if (count > 1) existing.sharedEver = true;
      if (count > existing.issuedCredentials) existing.issuedCredentials = count;
      owners.set(id, existing);
    }
  }
  const pacsGateway = pacs ? createPacsGateway({ dataPath, config: pacs, singleOwner, sessions, owners, persistAuth, clock }) : null;
  let failNext = null;
  let running = null;
  let runningJob = Promise.resolve();
  let closed = false;
  const queue = [];

  const allowedHostNames = buildAllowedHosts({ host, allowOrigins });

  // The one host the request names (`undefined` when it names none), or `null`
  // when `Host` is repeated, malformed, or conflicts with an absolute target.
  const requestHost = request => {
    const scheme = request.socket?.encrypted ? 'https' : 'http';
    const hosts = request.headersDistinct.host ?? [];
    if (hosts.length > 1) return null;
    const target = /^https?:\/\/([^/?#]*)/i.exec(request.url)?.[1];
    const parsed = [...hosts, ...(target === undefined ? [] : [target])].map(entry => parseAuthority(entry, scheme));
    if (parsed.some(item => item === null)) return null;
    if (parsed.length === 0) return undefined;
    return parsed.every(item => item.normal === parsed[0].normal) ? parsed[0] : null;
  };

  const allowed = (origin, own) => {
    if (!origin) return true;
    const normalized = origin.replace(/\/+$/, '').toLowerCase();
    if (allowOrigins.some(o => o.replace(/\/+$/, '').toLowerCase() === normalized)) return true;
    if (own) {
      const match = /^(https?):\/\/(.+)$/i.exec(normalized);
      const parsed = match ? parseAuthority(match[2], match[1].toLowerCase()) : null;
      if (parsed && parsed.origin === own) return true;
    }
    if (strictOrigins) return false;
    if (ALWAYS_ALLOWED.includes(normalized)) return true;
    return /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(normalized);
  };

  const cors = (request, response, own) => {
    const origin = request.headers.origin;
    const ok = allowed(origin, own);
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('Vary', 'Origin');
    if (origin && ok) {
      response.setHeader('Access-Control-Allow-Origin', origin);
      response.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, Idempotency-Key');
      response.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
      response.setHeader('Access-Control-Allow-Private-Network', 'true');
      response.setHeader('Access-Control-Max-Age', '600');
      response.setHeader('Access-Control-Expose-Headers', 'Content-Disposition');
    }
    return ok;
  };

  const json = (response, status, payload) => {
    response.writeHead(status, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify(payload));
  };
  const fail = (response, status, code, message) => json(response, status, { error: { code, message } });

  // Sessions are keyed by credential. In single-owner mode a credential idle
  // for SESSION_IDLE_DAYS is revoked; every use refreshes it.
  const ownerOf = request => {
    const header = request.headers.authorization || '';
    if (!header.startsWith('Bearer ')) return undefined;
    const credential = header.slice(7);
    const session = sessions.get(credential);
    if (!session) return undefined;
    if (singleOwner && clock() - session.lastUsed > SESSION_IDLE_MS) {
      sessions.delete(credential);
      return undefined;
    }
    session.lastUsed = clock();
    return session.owner;
  };

  const projectDirOf = id => join(projectsDir, id);

  const publicJob = job => ({
    id: job.id,
    tool: job.spec.tool,
    command: job.spec.command,
    status: job.status,
    position: job.status === 'queued' ? queue.indexOf(job) + (running ? 1 : 0) : 0,
    progress: job.progress,
    stage: job.stage,
    message: job.message,
    simulated: true,
    createdAt: job.createdAt,
    startedAt: job.startedAt,
    finishedAt: job.finishedAt,
    error: job.error,
    outputs: publicOutputs(job),
    project: job.project,
    directory: job.directory,
    dependsOn: job.dependsOn,
    scheduler: null,
  });

  // v1 outputs exist only after success; a project job lists its directory
  // once it has ended, whatever the outcome.
  const publicOutputs = job => {
    if (job.project) return ['succeeded', 'failed', 'cancelled'].includes(job.status) ? job.listing : [];
    if (job.status !== 'succeeded') return [];
    return job.outputs.map(({ name, bytes, contentType }) => ({ name, bytes: bytes.length, contentType }));
  };

  const emit = (job, event, data) => {
    job.events.push({ event, data });
    for (const listener of job.listeners) listener(event, data);
  };
  const log = (job, level, message) => {
    const line = logLine(level.toUpperCase(), message);
    job.log.push(line);
    job.message = message;
    emit(job, 'log', { line, level });
  };
  const progress = (job, fraction, stage) => {
    job.progress = fraction;
    job.stage = stage;
    emit(job, 'progress', { fraction, stage });
  };
  const setStatus = (job, status) => {
    job.status = status;
    emit(job, 'status', { status, position: publicJob(job).position });
  };
  const sleep = (job, ms) => new Promise(resolve => {
    const timer = setTimeout(resolve, ms);
    job.wake = () => { clearTimeout(timer); resolve(); };
  });

  const finish = (job, status, error = null) => {
    job.finishedAt = new Date().toISOString();
    job.error = error;
    if (job.project) job.listing = listJobFiles(projectDirOf(job.project), job.directory, maxDownloadBytes);
    setStatus(job, status);
    emit(job, 'done', publicJob(job));
    job.listeners.clear();
  };

  const runSct = async job => {
    const fileNames = Object.fromEntries(Object.entries(job.files).map(([role, bytes]) => [role, `${role}.nii${bytes[0] === 31 && bytes[1] === 139 ? '.gz' : ''}`]));
    log(job, 'info', `Simulated run of: ${sctArgv(job.validated, fileNames).join(' ')}`);
    log(job, 'warning', 'SIMULATED SCT artifacts; no scientific analysis was performed');
    const wantsFailure = failNext;
    failNext = null;
    await sleep(job, stageDelayMs * 8);
    if (job.cancelled) return finish(job, 'cancelled');
    if (wantsFailure) return finish(job, 'failed', { code: 'tool-failed', message: wantsFailure });
    job.outputs = job.spec.command === 'process_segmentation'
      ? [{ name: 'morphometry.csv', bytes: Buffer.from('Simulated,MEAN(area)\ntrue,0\n'), contentType: 'text/csv' }]
      : [
        { name: 'lesion_analysis.xlsx', bytes: Buffer.from('SIMULATED SCT spreadsheet placeholder\n'), contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' },
        { name: 'lesion_analysis.pkl', bytes: Buffer.from('SIMULATED SCT pickle placeholder\n'), contentType: 'application/octet-stream' },
        { name: fileNames.lesion.replace('lesion.', 'lesion_label.'), bytes: job.files.lesion, contentType: fileNames.lesion.endsWith('.gz') ? 'application/gzip' : 'application/octet-stream' },
      ];
    job.outputs.push({ name: 'log.txt', bytes: Buffer.from(`${job.log.join('\n')}\n`), contentType: 'text/plain' });
    progress(job, 1, 'Finished');
    finish(job, 'succeeded');
  };

  // The simulated relion tool: log the command lines, check every file the
  // inputs reference, replay RELION-format log lines, then write the outputs,
  // run.out, run.err and the exit marker (test-utils/relion-simulator.mjs).
  const runRelion = async job => {
    const context = {
      projectDir: projectDirOf(job.project),
      directory: job.directory,
      validated: job.validated,
      inputPaths: resolveInputPaths(job.validated, job.directory),
      dataRoots: roots,
    };
    const out = [];
    const err = [];
    const say = (level, line) => {
      out.push(line);
      if (level === 'error') err.push(line);
      log(job, level, line);
    };
    const end = (status, error = null, marker = null) => {
      try {
        writeJobEnd(context, { out, err, marker });
      } catch (writeError) {
        log(job, 'error', `Could not write the job's log: ${writeError.message}`);
      }
      finish(job, status, error);
    };
    const failed = message => end('failed', { code: 'tool-failed', message }, 'RELION_JOB_EXIT_FAILURE');
    const wantsFailure = failNext;
    failNext = null;
    try {
      const command = relionCommand(job.validated, { directory: job.directory, profile: localProfile });
      for (const line of launchLines(command)) say('info', `Simulated run of: ${line}`);
      say('warning', 'SIMULATED relion: no RELION program runs and every output is a placeholder');
      try {
        checkReferences(context);
      } catch (error) {
        say('error', `ERROR: ${error.message}`);
        return failed(error.message);
      }
      for (const line of syntheticLog(job.validated)) {
        if (job.cancelled) return end('cancelled');
        const parsed = parseRelionLogLine(job.validated, line);
        say(parsed.level, line);
        if (parsed.progress) progress(job, parsed.progress[0], parsed.progress[1]);
        await sleep(job, stageDelayMs);
      }
      if (job.cancelled) return end('cancelled');
      if (wantsFailure) {
        say('error', `ERROR: ${wantsFailure}`);
        return failed(`${command.program} exited with status 1`);
      }
      for (const line of writeOutputs(context)) say('info', line);
      const missing = missingOutputs(context);
      if (missing.length) {
        const message = `required outputs are missing: ${missing.join(', ')}`;
        say('error', `ERROR: ${message}`);
        return failed(message);
      }
      progress(job, 1, 'Finished');
      return end('succeeded', null, 'RELION_JOB_EXIT_SUCCESS');
    } catch (error) {
      say('error', `ERROR: ${error.message}`);
      return failed(error.message);
    }
  };

  // The simulated histo2mri tool: histo2mri's console lines through the shared
  // progress mapping, then a synthetic version-5 transform grid that matches
  // the registration MRI and, when the MRI is prepared, placeholder prepared
  // files (test-utils/histo2mri-simulator.mjs).
  const runHisto2mri = async job => {
    const gz = name => (job.files[name]?.[0] === 31 && job.files[name]?.[1] === 139 ? '.gz' : '');
    const fileNames = {
      mri: `mri.nii${gz('mri')}`,
      mri_mask: `mri_mask.nii${gz('mri_mask')}`,
      histo: 'histo.tif',
      histo_mask: 'histo_mask.tif',
    };
    const preprocessOnly = job.validated.command === 'preprocess-mri';
    const prepares = preprocessOnly || job.validated.options.preprocessMri === true;
    const say = (level, line) => {
      log(job, level, line);
      const parsed = parseHisto2mriLogLine(job.validated, job.log.at(-1));
      if (parsed.progress) progress(job, parsed.progress[0], parsed.progress[1]);
    };
    say('info', `Simulated run of: ${histo2mriArgv(job.validated, fileNames).join(' ')}`);
    say('warning', preprocessOnly
      ? 'SIMULATED histo2mri: no MRI preprocessing was performed; the prepared T1w is the raw MRI and the brain mask its nonzero voxels'
      : 'SIMULATED histo2mri: no registration was performed; the transform grid is a synthetic placeholder');
    const wantsFailure = failNext;
    failNext = null;
    const lines = [`${OUTPUT_PREFIX} ... RUNNING`];
    if (preprocessOnly) {
      PREPROCESS_STAGES.forEach(([stage]) => lines.push(`    ${OUTPUT_PREFIX}: ${stage}`));
    } else {
      if (job.validated.options.cleanslide) lines.push(`${OUTPUT_PREFIX} ... cleaned with cleanslide (simulated)`);
      if (prepares) lines.push(`${OUTPUT_PREFIX} ... prepared the MRI (QC: /job/out/${OUTPUT_PREFIX}_qc_00_mri_preproc.png)`);
      HISTO2MRI_STEPS.forEach((step, index) => lines.push(`[${index + 1}/${HISTO2MRI_STEPS.length}] ${step}`));
    }
    for (const line of lines) {
      if (job.cancelled) return finish(job, 'cancelled');
      say('info', line);
      await sleep(job, stageDelayMs);
    }
    if (job.cancelled) return finish(job, 'cancelled');
    if (wantsFailure) {
      say('error', `${OUTPUT_PREFIX} ... FAILED (${wantsFailure})`);
      return finish(job, 'failed', { code: 'tool-failed', message: 'histo2mri exited with status 1' });
    }
    let grid = null;
    let prepared = null;
    try {
      if (prepares) prepared = simulatedPreparedMri(job.files.mri, fileNames.mri);
      if (!preprocessOnly) {
        grid = syntheticTransformGrid({
          mri: prepared ? prepared.t1w : job.files.mri,
          mriSource: prepared ? `/job/out/${OUTPUT_PREFIX}_T1w.nii.gz` : `/job/in/${fileNames.mri}`,
          histo: job.files.histo,
          orientation: job.validated.options.orientation,
          profile: job.validated.options.profile ?? 'default',
          cleanslide: job.validated.options.cleanslide === true,
        });
      }
    } catch (error) {
      say('error', `${OUTPUT_PREFIX} ... FAILED (simulated: ${error.message})`);
      return finish(job, 'failed', { code: 'tool-failed', message: 'histo2mri exited with status 1' });
    }
    say('info', `${OUTPUT_PREFIX} ... DONE (simulated)`);
    job.outputs = histo2mriOutputs(job.validated)
      .filter(output => output.required || output.contentType === 'image/png')
      .map(({ name, contentType }) => {
        if (name === 'transform_grid.npz') return { name, contentType, bytes: grid };
        if (name === 'preproc_T1w.nii.gz') return { name, contentType, bytes: prepared.t1w };
        if (name === 'brain_mask.nii.gz') return { name, contentType, bytes: prepared.mask };
        if (name === 'preproc_T1w.json') return { name, contentType, bytes: prepared.sidecar };
        if (name === 'log.txt') return { name, contentType, bytes: Buffer.from(`${job.log.join('\n')}\n`) };
        return { name, contentType, bytes: QC_PNG };
      });
    finish(job, 'succeeded');
    return null;
  };

  const run = async job => {
    job.startedAt = new Date().toISOString();
    setStatus(job, 'running');
    if (job.spec.tool === 'sct') return runSct(job);
    if (job.spec.tool === 'histo2mri') return runHisto2mri(job);
    if (job.spec.tool === 'relion') return runRelion(job);
    log(job, 'info', `Simulated run of: nesvor ${nesvorArgv(job.validated, undefined, { cpu }).join(' ')}`);
    const wantsFailure = failNext;
    failNext = null;
    for (const [line, stage, fraction] of STAGES) {
      if (job.cancelled) return finish(job, 'cancelled');
      log(job, 'info', line);
      progress(job, fraction, stage);
      await sleep(job, stageDelayMs);
    }
    const iterations = job.validated.options.iterations;
    for (const fractionDone of [0.5, 0.75, 0.9, 1]) {
      if (job.cancelled) return finish(job, 'cancelled');
      const iteration = Math.round(iterations * fractionDone);
      log(job, 'info', `     0:00:0${Math.round(fractionDone * 9)}            1 ${String(iteration).padStart(12)}    1.000e-01    5.000e-03`);
      progress(job, 0.4 + 0.5 * fractionDone, 'Reconstruction');
      await sleep(job, stageDelayMs);
    }
    if (job.cancelled) return finish(job, 'cancelled');
    if (wantsFailure) {
      log(job, 'error', `Unhandled exception:\n${wantsFailure}`);
      return finish(job, 'failed', { code: 'tool-failed', message: `nesvor exited with status 1: ${wantsFailure}` });
    }
    log(job, 'info', 'Results saving starts ...');
    progress(job, 0.92, 'Sampling volume');
    try {
      const first = readVolume(job.files[job.validated.stacks[0].file]);
      const sum = new Float64Array(first.data);
      let count = 1;
      for (const stack of job.validated.stacks.slice(1)) {
        const volume = readVolume(job.files[stack.file]);
        if (volume.dims.join('x') !== first.dims.join('x')) {
          log(job, 'warning', `Skipping ${stack.file}: dimensions differ from the first stack`);
          continue;
        }
        for (let index = 0; index < sum.length; index += 1) sum[index] += volume.data[index];
        count += 1;
      }
      for (let index = 0; index < sum.length; index += 1) sum[index] /= count;
      const volume = writeFloat32Volume(first.header, sum);
      log(job, 'info', "Command 'nesvor reconstruct' finished, overall time: 0.4 s");
      progress(job, 1, 'Finished');
      job.outputs = [
        { name: 'volume.nii.gz', bytes: volume, contentType: 'application/gzip' },
        { name: 'log.txt', bytes: Buffer.from(`${job.log.join('\n')}\n`), contentType: 'text/plain' },
      ];
      finish(job, 'succeeded');
    } catch (error) {
      log(job, 'error', error.message);
      finish(job, 'failed', { code: 'tool-failed', message: error.message });
    }
    return null;
  };

  const pump = () => {
    if (closed || running || !queue.length) return;
    running = queue.shift();
    for (const job of queue) emit(job, 'status', { status: 'queued', position: publicJob(job).position });
    runningJob = run(running).finally(() => {
      running = null;
      pump();
    });
  };

  const fingerprintOf = (validated, files) => JSON.stringify({ validated, files: Object.keys(files).sort().map(name => [name, createHash('sha256').update(files[name]).digest('hex')]) });

  const enqueue = (response, owner, scopedKey, fingerprint, fields) => {
    const job = {
      id: randomBytes(16).toString('hex'),
      owner,
      status: 'queued',
      progress: null,
      stage: null,
      message: null,
      createdAt: new Date().toISOString(),
      startedAt: null,
      finishedAt: null,
      error: null,
      outputs: [],
      project: null,
      directory: null,
      dependsOn: [],
      listing: [],
      log: [],
      events: [],
      listeners: new Set(),
      cancelled: false,
      wake: null,
      ...fields,
    };
    jobs.set(job.id, job);
    submissions.set(scopedKey, { id: job.id, fingerprint });
    queue.push(job);
    json(response, 202, { id: job.id, status: 'queued', position: publicJob(job).position });
    pump();
    return job;
  };

  const replay = (response, previous, fingerprint) => {
    if (previous.fingerprint !== fingerprint) return fail(response, 409, 'conflict', 'Idempotency-Key was already used for different content');
    const existing = jobs.get(previous.id);
    if (!existing) return fail(response, 409, 'conflict', 'The original job has been deleted; use a new submission key');
    return json(response, 202, { id: existing.id, status: existing.status, position: publicJob(existing).position });
  };

  // Data-root inputs must resolve now; the job sees the roots again when it runs.
  const checkDataInputs = validated => {
    for (const [name, value] of Object.entries(validated.inputs)) {
      if (typeof value !== 'object' || 'part' in value) continue;
      const root = roots.get(value.root);
      if (!root) throw new Error(`inputs.${name}.root names an unknown data root`);
      try {
        if ('pattern' in value) matchPattern(root, value.path, value.pattern);
        else resolveFile(root, value.path);
      } catch (error) {
        throw new Error(`inputs.${name}: ${error.message}`);
      }
    }
  };

  // Each project path input must be a listed output of a succeeded job in the
  // same project; those jobs become the direct dependencies.
  const resolveDependencies = (project, validated) => {
    const dependsOn = [];
    for (const [name, value] of Object.entries(validated.inputs)) {
      if (typeof value !== 'string') continue;
      const directory = value.split('/').slice(0, 2).join('/');
      const source = project.jobIds.map(id => jobs.get(id)).find(job => job.directory === directory);
      const listed = source?.status === 'succeeded' && source.listing.some(output => output.name === value);
      if (!listed) throw new Error(`inputs.${name}: ${value} is not a listed output of a succeeded job in this project`);
      if (!dependsOn.includes(source.id)) dependsOn.push(source.id);
    }
    return dependsOn;
  };

  const submitRelion = (response, owner, scopedKey, spec, files) => {
    if (!singleOwner) return fail(response, 400, 'invalid-spec', 'The relion tool exists only on a server in single-owner mode');
    let validated;
    let dependsOn;
    let project;
    try {
      if (spec.profile !== undefined && spec.profile !== LOCAL_PROFILE) throw new Error(`profile must be ${LOCAL_PROFILE}`);
      validated = validateRelionSpec(spec, { parts: Object.keys(files), profile: localProfile });
      project = projects.get(validated.project);
      if (!project) throw new Error(`project ${validated.project} does not exist`);
      for (const name of Object.keys(files)) {
        if (!isMrc(files[name])) throw new Error(`${name} is not an MRC file`);
      }
      checkDataInputs(validated);
      dependsOn = resolveDependencies(project, validated);
    } catch (error) {
      return fail(response, 400, 'invalid-spec', error.message);
    }
    const fingerprint = fingerprintOf(validated, files);
    const previous = submissions.get(scopedKey);
    if (previous) return replay(response, previous, fingerprint);
    project.allocated += 1;
    const directory = `${jobTypeDirectory(validated.command)}/job${pad3(project.allocated)}`;
    const jobDir = join(projectDirOf(project.id), directory);
    mkdirSync(jobDir, { recursive: true });
    for (const [name, bytes] of Object.entries(files)) writeFileSync(join(jobDir, `${name}.mrc`), bytes);
    const job = enqueue(response, owner, scopedKey, fingerprint, { spec, validated, files: {}, project: project.id, directory, dependsOn });
    project.jobIds.push(job.id);
    return null;
  };

  const submit = async (request, response, owner) => {
    const key = request.headers['idempotency-key'];
    if (typeof key !== 'string' || !key.trim() || key.length > 200) return fail(response, 400, 'invalid-spec', 'A nonempty Idempotency-Key of at most 200 characters is required');
    const scopedKey = `${owner}:${key}`;
    const type = request.headers['content-type'] || '';
    if (!type.startsWith('multipart/form-data')) return fail(response, 400, 'invalid-spec', 'Expected multipart/form-data');
    const length = Number(request.headers['content-length'] || 0);
    if (length > maxUploadBytes) return fail(response, 413, 'too-large', `Upload exceeds ${maxUploadBytes} bytes`);
    let form;
    try {
      form = await new Response(Readable.toWeb(request), { headers: { 'content-type': type } }).formData();
    } catch (error) {
      return fail(response, 400, 'invalid-spec', `Could not read the upload: ${error.message}`);
    }
    const specPart = form.get('spec');
    if (!specPart) return fail(response, 400, 'invalid-spec', 'Missing spec part');
    let spec;
    try {
      spec = JSON.parse(typeof specPart === 'string' ? specPart : await specPart.text());
    } catch {
      return fail(response, 400, 'invalid-spec', 'spec is not valid JSON');
    }
    const files = {};
    for (const [name, value] of form.entries()) {
      if (name === 'spec' || typeof value === 'string') continue;
      files[name] = Buffer.from(await value.arrayBuffer());
    }
    if (Object.keys(files).length > maxFiles) return fail(response, 413, 'too-large', `More than ${maxFiles} files`);
    if (spec?.tool === 'relion') return submitRelion(response, owner, scopedKey, spec, files);
    if (spec?.tool === 'histo2mri') {
      let validated;
      try {
        validated = validateHisto2mriSpec(spec, Object.keys(files), files);
        for (const name of ['mri', 'mri_mask'].filter(part => files[part])) {
          if (!isNifti1(files[name])) throw new Error(`part '${name}' is not a NIfTI-1 file`);
        }
      } catch (error) {
        return fail(response, 400, 'invalid-spec', error.message);
      }
      const fingerprint = fingerprintOf(validated, files);
      const previous = submissions.get(scopedKey);
      if (previous) return replay(response, previous, fingerprint);
      enqueue(response, owner, scopedKey, fingerprint, { spec, validated, files });
      return null;
    }
    let validated;
    try {
      validated = spec?.tool === 'sct' ? validateSctSpec(spec, Object.keys(files)) : validateNesvorSpec(spec, Object.keys(files));
    } catch (error) {
      return fail(response, 400, 'invalid-spec', error.message);
    }
    for (const name of Object.keys(files)) {
      if (!isNifti1(files[name])) return fail(response, 400, 'invalid-spec', `${name} is not a NIfTI-1 file`);
    }
    const fingerprint = fingerprintOf(validated, files);
    const previous = submissions.get(scopedKey);
    if (previous) return replay(response, previous, fingerprint);
    enqueue(response, owner, scopedKey, fingerprint, { spec, validated, files });
    return null;
  };

  const readJson = async request => {
    try {
      return await new Response(Readable.toWeb(request)).json();
    } catch {
      return undefined;
    }
  };

  const publicProject = project => ({
    id: project.id,
    name: project.name,
    createdAt: project.createdAt,
    jobs: project.jobIds.map(id => jobs.get(id)).map(job => ({
      id: job.id,
      command: job.spec.command,
      directory: job.directory,
      status: job.status,
      dependsOn: job.dependsOn,
      createdAt: job.createdAt,
      finishedAt: job.finishedAt,
    })),
  });

  const projectRoute = async (request, response, route) => {
    if (route.length === 1 && request.method === 'POST') {
      const body = await readJson(request);
      const name = body?.name;
      const valid = typeof name === 'string' && [...name].length >= 1 && [...name].length <= 100 && !/\p{Cc}/u.test(name);
      if (!valid) return fail(response, 400, 'invalid-spec', 'name must be 1 to 100 characters without control characters');
      const project = { id: randomBytes(16).toString('hex'), name, createdAt: new Date().toISOString(), allocated: 0, jobIds: [] };
      mkdirSync(projectDirOf(project.id), { recursive: true });
      projects.set(project.id, project);
      return json(response, 201, publicProject(project));
    }
    if (route.length === 1 && request.method === 'GET') {
      const listed = [...projects.values()].reverse().map(project => ({ id: project.id, name: project.name, createdAt: project.createdAt, jobCount: project.jobIds.length }));
      return json(response, 200, { projects: listed });
    }
    const project = route.length === 2 ? projects.get(route[1]) : undefined;
    if (!project) return fail(response, 404, 'not-found', 'Unknown project');
    if (request.method === 'GET') return json(response, 200, publicProject(project));
    if (request.method !== 'DELETE') return fail(response, 404, 'not-found', 'Not found');
    const members = project.jobIds.map(id => jobs.get(id));
    if (members.some(job => ACTIVE.includes(job.status))) return fail(response, 409, 'conflict', 'Cancel the project\'s jobs and wait for them to stop before deletion');
    for (const job of members) jobs.delete(job.id);
    rmSync(projectDirOf(project.id), { recursive: true, force: true });
    projects.delete(project.id);
    response.writeHead(204);
    response.end();
    return null;
  };

  const rootRoute = (request, response, route, url) => {
    if (route.length === 1 && request.method === 'GET') return json(response, 200, { roots: [...roots.keys()].map(id => ({ id, label: id })) });
    const root = route.length === 3 && route[2] === 'entries' && request.method === 'GET' ? roots.get(route[1]) : undefined;
    if (!root) return fail(response, 404, 'not-found', 'Not found');
    try {
      return json(response, 200, listEntries(root, url.searchParams.get('path') ?? '', url.searchParams.get('cursor')));
    } catch {
      return fail(response, 404, 'not-found', 'No such directory in this root');
    }
  };

  // A project output: a listed name, canonically inside the job's directory.
  const serveProjectOutput = (response, job, name) => {
    const output = job.listing.find(item => item.name === name);
    let path = null;
    try {
      const jobDir = jobDirOf(projectDirOf(job.project), job.directory);
      const target = realpathSync(join(projectDirOf(job.project), name));
      if (isInside(jobDir, target)) path = target;
    } catch {
      path = null;
    }
    if (!output || !path || !['succeeded', 'failed', 'cancelled'].includes(job.status)) return fail(response, 404, 'not-found', 'Unknown output');
    if (!output.download) return fail(response, 413, 'too-large', `${name} is larger than the download limit of ${maxDownloadBytes} bytes`);
    const size = statSync(path).size;
    response.writeHead(200, {
      'Content-Type': output.contentType,
      'Content-Length': size,
      'Content-Disposition': `attachment; filename="${name.split('/').at(-1)}"`,
    });
    // A test may delete the file while it is served; that ends this response, not the server.
    createReadStream(path).on('error', () => response.destroy()).pipe(response);
    return null;
  };

  const events = (request, response, job) => {
    response.writeHead(200, { 'Content-Type': 'text/event-stream', 'Connection': 'keep-alive' });
    const send = (event, data) => response.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    send('status', { status: job.status, position: publicJob(job).position });
    if (job.progress !== null) send('progress', { fraction: job.progress, stage: job.stage });
    for (const entry of job.events) if (entry.event === 'log') send('log', entry.data);
    if (['succeeded', 'failed', 'cancelled'].includes(job.status)) {
      send('done', publicJob(job));
      response.end();
      return;
    }
    const keepalive = setInterval(() => response.write(': keepalive\n\n'), 15000);
    const listener = (event, data) => {
      send(event, data);
      if (event === 'done') {
        clearInterval(keepalive);
        response.end();
      }
    };
    job.listeners.add(listener);
    request.on('close', () => {
      clearInterval(keepalive);
      job.listeners.delete(listener);
    });
  };

  const rejectHost = (request, response, status, code, message) => {
    const pathname = (() => {
      try { return new URL(request.url, 'http://localhost').pathname; }
      catch { return request.url || '/'; }
    })();
    const isApi = pathname === '/api/v1' || pathname.startsWith('/api/v1/');
    if (isApi) {
      const payload = JSON.stringify({ error: { code, message } });
      response.writeHead(status, {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(payload),
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      });
      response.end(payload);
    } else {
      const payload = `${message}\n`;
      response.writeHead(status, {
        'Content-Type': 'text/plain; charset=utf-8',
        'Content-Length': Buffer.byteLength(payload),
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      });
      response.end(payload);
    }
  };

  const server = createServer(async (request, response) => {
    const named = requestHost(request);
    if (named === null) {
      rejectHost(request, response, 400, 'invalid-host', 'Invalid or conflicting Host header.');
      return;
    }
    if (!request.socket?.encrypted) {
      if (named === undefined) {
        rejectHost(request, response, 400, 'invalid-host', 'Host header is required.');
        return;
      }
      if (!allowsPlainHttpHost(named.host, allowedHostNames)) {
        rejectHost(request, response, 421, 'host-not-allowed', HOST_NOT_ALLOWED_MESSAGE);
        return;
      }
    }
    const url = new URL(request.url, `http://${request.headers.host || 'localhost'}`);
    const originAllowed = cors(request, response, named?.origin);
    if (request.method === 'OPTIONS') {
      // Match Rust cors.rs: return 204 with CORS headers when allowed, and 204
      // with NO CORS/PNA headers when denied so browser preflight fails cleanly.
      response.writeHead(204);
      response.end();
      return;
    }
    if (!originAllowed) return fail(response, 403, 'forbidden', 'Origin is not allowed');
    if (url.pathname === '/__test/fail-next' && request.method === 'POST') {
      failNext = 'RuntimeError: CUDA out of memory';
      response.writeHead(204);
      response.end();
      return;
    }
    if (!url.pathname.startsWith('/api/v1/')) return fail(response, 404, 'not-found', 'Not found');
    const route = url.pathname.slice('/api/v1/'.length).split('/');
    if (route[0] === 'pair' && route.length === 1 && request.method === 'POST') {
      let body;
      try { body = await new Response(Readable.toWeb(request)).json(); }
      catch { return fail(response, 400, 'invalid-spec', 'Expected JSON pairing request'); }
      if (body.code !== token) return fail(response, 401, 'unauthorized', 'Invalid pairing code');
      const clientId = singleOwner ? SINGLE_OWNER : randomBytes(16).toString('hex');
      const credential = randomBytes(32).toString('hex');
      const mode = singleOwner ? 'single' : 'pairing';
      sessions.set(credential, { owner: clientId, lastUsed: clock(), createdMode: mode });
      const prev = owners.get(clientId);
      if (prev) {
        prev.issuedCredentials += 1;
        if (prev.issuedCredentials > 1 || clientId === SINGLE_OWNER) prev.sharedEver = true;
      } else {
        owners.set(clientId, {
          createdMode: mode,
          sharedEver: mode !== 'pairing' || clientId === SINGLE_OWNER,
          issuedCredentials: 1,
        });
      }
      persistAuth();
      return json(response, 200, { token: credential, clientId });
    }
    const presentedToken = (request.headers.authorization || '').startsWith('Bearer ')
      ? request.headers.authorization.slice(7)
      : null;
    const owner = ownerOf(request);
    const isAuthorized = Boolean(owner);
    if (route[0] === 'info' && route.length === 1 && request.method === 'GET') {
      const info = { service: 'neurodesk-compute', version: REFERENCE_VERSION, protocol: 1, auth: 'pairing' };
      if (isAuthorized) {
        Object.assign(info, {
          simulated: true,
          runner: 'simulate',
          gpu: { available: false, name: null },
          tools: [
            { id: 'nesvor', version: '0.5.0', image: NESVOR_IMAGE, commands: ['reconstruct'], gpuRequired: true, gpuOptional: false, gpu: { available: false, name: null } },
            { id: 'sct', version: SCT_VERSION, image: SCT_IMAGE, commands: SCT_COMMANDS, gpuRequired: false, gpuOptional: false },
            { id: 'histo2mri', version: HISTO2MRI_VERSION, image: HISTO2MRI_IMAGE, commands: [...HISTO2MRI_COMMANDS], gpuRequired: false, gpuOptional: true, gpu: { available: false, name: null } },
          ],
          limits: { maxUploadBytes, maxFiles, maxDownloadBytes },
          ownership: singleOwner ? 'single' : 'pairing',
          features: singleOwner ? ['projects', 'dataRoots'] : [],
        });
        if (singleOwner) {
          info.tools.push({ id: 'relion', version: RELION_DEFINITION.version, image: RELION_IMAGE, commands: [...RELION_COMMANDS], gpuRequired: false, gpuOptional: false });
          info.dataRoots = [...roots.keys()].map(id => ({ id, label: id }));
          info.profiles = [{ name: LOCAL_PROFILE, summary: `${localProfile.gpus} GPUs, ${localProfile.cpus} CPUs` }];
        }
        if (pacsGateway && presentedToken) {
          const dicom = pacsGateway.infoForOwner(owner, presentedToken);
          if (dicom) info.dicom = dicom;
        }
      }
      return json(response, 200, info);
    }
    if (!isAuthorized) return fail(response, 401, 'unauthorized', 'A valid bearer token is required');
    if (route[0] === 'session' && route.length === 1 && request.method === 'DELETE') {
      const tok = request.headers.authorization.slice(7);
      const removed = sessions.get(tok);
      sessions.delete(tok);
      persistAuth();
      if (pacsGateway && removed) pacsGateway.onOwnerDisconnected(removed.owner);
      response.writeHead(204);
      response.end();
      return;
    }
    if (route[0] === 'dicom') {
      if (!pacsGateway) return fail(response, 404, 'not-found', 'Not found');
      return pacsGateway.handleRoute(request, response, route, owner, presentedToken, json, fail);
    }
    if (route[0] === 'projects' || route[0] === 'roots') {
      if (!singleOwner) return fail(response, 404, 'not-found', 'Not found');
      if (route[0] === 'roots') return rootRoute(request, response, route, url);
      return projectRoute(request, response, route);
    }
    if (route[0] !== 'jobs') return fail(response, 404, 'not-found', 'Not found');
    if (route.length === 1 && request.method === 'POST') return submit(request, response, owner);
    if (route.length === 1 && request.method === 'GET') return json(response, 200, { jobs: Array.from(jobs.values()).filter(job => job.owner === owner).map(publicJob) });
    const job = jobs.get(route[1]);
    if (!job || job.owner !== owner) return fail(response, 404, 'not-found', 'Unknown job');
    if (route.length === 2 && request.method === 'GET') return json(response, 200, publicJob(job));
    if (route.length === 3 && route[2] === 'cancel' && request.method === 'POST') {
      if (['queued', 'running', 'cancelling'].includes(job.status)) {
        job.cancelled = true;
        const index = queue.indexOf(job);
        if (index >= 0) {
          queue.splice(index, 1);
          finish(job, 'cancelled');
        } else {
          setStatus(job, 'cancelling');
          job.wake?.();
        }
      }
      return json(response, 200, publicJob(job));
    }
    if (route.length === 2 && request.method === 'DELETE') {
      if (['queued', 'running', 'cancelling'].includes(job.status)) return fail(response, 409, 'conflict', 'Cancel the job and wait for its runner to stop before deletion');
      if (job.project) {
        const dependants = [...jobs.values()].filter(other => other.dependsOn.includes(job.id));
        if (dependants.length) return fail(response, 409, 'conflict', `${dependants.map(other => other.directory).join(', ')} depends on this job; delete it first`);
        rmSync(join(projectDirOf(job.project), job.directory), { recursive: true, force: true });
        const project = projects.get(job.project);
        project.jobIds = project.jobIds.filter(id => id !== job.id);
      }
      jobs.delete(job.id);
      response.writeHead(204);
      response.end();
      return null;
    }
    if (route.length === 3 && route[2] === 'events' && request.method === 'GET') return events(request, response, job);
    if (route.length >= 4 && route[2] === 'outputs' && request.method === 'GET') {
      // A name may contain '/', percent-encoded in one segment or as further segments.
      let name;
      try {
        name = route.slice(3).map(decodeURIComponent).join('/');
      } catch {
        return fail(response, 404, 'not-found', 'Unknown output');
      }
      if (job.project) return serveProjectOutput(response, job, name);
      const output = job.status === 'succeeded' ? job.outputs.find(item => item.name === name) : null;
      if (!output) return fail(response, 404, 'not-found', 'Unknown output');
      response.writeHead(200, {
        'Content-Type': output.contentType,
        'Content-Length': output.bytes.length,
        'Content-Disposition': `attachment; filename="${output.name}"`,
      });
      response.end(output.bytes);
      return null;
    }
    return fail(response, 404, 'not-found', 'Not found');
  });

  return new Promise((resolve, reject) => {
    server.on('error', reject);
    server.listen(port, host, () => {
      const address = server.address();
      const origin = `http://${host}:${address.port}`;
      resolve({
        origin,
        port: address.port,
        token,
        dataDir: dataPath,
        pacs: pacsGateway,
        close: async () => {
          closed = true;
          pacsGateway?.close();
          await new Promise(done => {
            for (const job of jobs.values()) {
              job.cancelled = true;
              job.wake?.();
            }
            server.closeAllConnections?.();
            server.close(() => done());
          });
          await runningJob.catch(() => {});
          if (ownsDataDir) rmSync(dataPath, { recursive: true, force: true });
        },
      });
    });
  });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const argument = (name, fallback) => {
    const index = process.argv.indexOf(name);
    return index < 0 ? fallback : process.argv[index + 1];
  };
  const dataRoots = {};
  process.argv.forEach((value, index) => {
    if (value !== '--data-root') return;
    const [id, ...path] = process.argv[index + 1].split('=');
    dataRoots[id] = path.join('=');
  });
  const server = await startReferenceServer({
    port: Number(argument('--port', 8766)),
    host: argument('--host', '127.0.0.1'),
    token: argument('--token', 'test-token'),
    allowOrigins: (argument('--allow-origin', '') || '').split(',').filter(Boolean),
    stageDelayMs: Number(argument('--stage-delay-ms', 400)),
    singleOwner: process.argv.includes('--single-owner'),
    dataRoots,
    dataDir: argument('--data-dir', null),
    maxDownloadBytes: Number(argument('--max-download-bytes', 2 * 1024 * 1024 * 1024)),
  });
  console.log(`neurodesk-compute reference server (simulated tools) listening at ${server.origin} token=${server.token}`);
}
