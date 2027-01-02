import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, readdir, realpath, rename, writeFile } from 'node:fs/promises';
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { summarizeLabels } from '@neurodesk/webapp-components/automation';
import { isValidNifti1, parseNiftiHeader, parseNiftiVolume } from '@neurodesk/webapp-components/file-io/nifti';
import freesurferLut from '@neurodesk/webapp-components/automation/freesurfer-lut' with { type: 'json' };
import * as z from 'zod/v4';
import { describeFile } from './reports.js';

const LOG_LIMIT = 65536;
const SAFE_ID = /^[a-z][a-z0-9-]*$/;
const SAFE_FIELD = /^[a-z][a-zA-Z0-9_-]*$/;
const SAFE_REL_PATH = /^(?![/\\])(?!.*(?:^|\/)\.\.(?:\/|$))[A-Za-z0-9._/-]+$/;
const PLACEHOLDER_RE = /\{([^{}]+)\}/g;
const VALID_PLACEHOLDER = /^(?:input:[a-z][a-zA-Z0-9_-]*|output_dir|output_file|report|opt:[a-z][a-zA-Z0-9_-]*|threads)$/;
const VALID_TARGETS = new Set(['linux-x64', 'windows-x64', 'macos-arm64']);
const VALID_LAYOUTS = new Set(['single-top-dir', 'flat']);
const VALID_OPTION_TYPES = new Set(['string', 'number', 'integer', 'boolean']);
const VALID_ENCODINGS = new Set(['intensity-image', 'label-map', 'quantitative-map', 'dwi-4d', 'qc-report']);
const VALID_GRID_MODES = new Set(['source-slices', 'nifti-grid', 'none']);
const VALID_GRID_CHECKS = new Set(['exact-input', 'none']);

const provenanceSchema = z.looseObject({
  package: z.literal('synthseg'),
  version: z.string().min(1),
  model: z.string().min(1),
  modelSha256: z.string().regex(/^[a-f0-9]{64}$/i),
  executionProvider: z.enum(['cpu', 'metal']),
  ct: z.boolean(),
  fast: z.boolean(),
  input: z.string().min(1),
  output: z.string().min(1),
});

export function nativeEnvVarForApp(appId) {
  return `NEURODESK_${appId.toUpperCase().replaceAll('-', '_')}_BIN`;
}

export function appIdFromNativeEnvVar(name) {
  const match = /^NEURODESK_([A-Z0-9_]+)_BIN$/.exec(name);
  if (!match) return null;
  const appId = match[1].toLowerCase().replaceAll('_', '-');
  return SAFE_ID.test(appId) ? appId : null;
}

export function currentNativeTarget() {
  const os = process.platform === 'win32' ? 'windows' : process.platform === 'darwin' ? 'macos' : 'linux';
  const arch = process.arch === 'arm64' ? 'arm64' : 'x64';
  return `${os}-${arch}`;
}

export function canonicalDescriptorSha256(descriptor) {
  const sort = node => {
    if (Array.isArray(node)) return node.map(sort);
    if (node && typeof node === 'object') {
      return Object.fromEntries(Object.keys(node).sort().map(key => [key, sort(node[key])]));
    }
    return node;
  };
  return createHash('sha256').update(`${JSON.stringify(sort(descriptor), null, 2)}\n`, 'utf8').digest('hex');
}

function assertSafeArgToken(token, where, inputRoles, optionNames) {
  if (typeof token !== 'string' || !token.length) {
    throw new Error(`${where}: argv token must be a non-empty string`);
  }
  let stripped = token;
  for (const match of token.matchAll(PLACEHOLDER_RE)) {
    const key = match[1];
    if (!VALID_PLACEHOLDER.test(key)) throw new Error(`${where}: disallowed placeholder {${key}}`);
    if (key.startsWith('input:')) {
      const role = key.slice('input:'.length);
      if (!inputRoles.has(role)) throw new Error(`${where}: unknown input placeholder {${key}}`);
    } else if (key.startsWith('opt:')) {
      const name = key.slice('opt:'.length);
      if (!optionNames.has(name)) throw new Error(`${where}: unknown option placeholder {${key}}`);
    }
    stripped = stripped.replace(match[0], '');
  }
  if (stripped.includes('{') || stripped.includes('}')) {
    throw new Error(`${where}: unbalanced braces in token ${JSON.stringify(token)}`);
  }
}

export function validateNativeDescriptor(descriptor) {
  if (!descriptor || typeof descriptor !== 'object' || Array.isArray(descriptor)) {
    throw new Error('scanner.json: must be a JSON object');
  }
  if (descriptor.schemaVersion !== 1) throw new Error(`scanner.json: unsupported schemaVersion ${descriptor.schemaVersion}`);
  if (!SAFE_ID.test(descriptor.app ?? '')) throw new Error(`scanner.json: invalid app id ${descriptor.app}`);
  if (!SAFE_REL_PATH.test(descriptor.executable ?? '') || descriptor.executable.includes('\\')) {
    throw new Error(`scanner.json: unsafe executable path ${descriptor.executable}`);
  }
  if (descriptor.target && !VALID_TARGETS.has(descriptor.target)) {
    throw new Error(`scanner.json: unsupported target ${descriptor.target}`);
  }
  if (descriptor.archiveLayout && !VALID_LAYOUTS.has(descriptor.archiveLayout)) {
    throw new Error(`scanner.json: invalid archiveLayout ${descriptor.archiveLayout}`);
  }
  if (!Array.isArray(descriptor.inputs) || !descriptor.inputs.length) {
    throw new Error('scanner.json: inputs must be non-empty');
  }
  const inputRoles = new Set();
  for (const input of descriptor.inputs) {
    if (!SAFE_FIELD.test(input?.role ?? '') || inputRoles.has(input.role)) {
      throw new Error(`scanner.json: invalid or duplicate input role ${input?.role}`);
    }
    if (typeof input.required !== 'boolean') throw new Error(`scanner.json: input ${input.role} requires boolean required`);
    inputRoles.add(input.role);
  }
  const options = descriptor.options ?? [];
  if (!Array.isArray(options)) throw new Error('scanner.json: options must be an array');
  const optionNames = new Set();
  for (const opt of options) {
    if (!SAFE_FIELD.test(opt?.name ?? '') || optionNames.has(opt.name)) {
      throw new Error(`scanner.json: invalid or duplicate option ${opt?.name}`);
    }
    if (!VALID_OPTION_TYPES.has(opt.type)) throw new Error(`scanner.json: option ${opt.name} has unsupported type ${opt.type}`);
    optionNames.add(opt.name);
  }
  if (!Array.isArray(descriptor.outputs) || !descriptor.outputs.length) {
    throw new Error('scanner.json: outputs must be non-empty');
  }
  const outputRoles = new Set();
  for (const out of descriptor.outputs) {
    if (!SAFE_FIELD.test(out?.role ?? '') || outputRoles.has(out.role)) {
      throw new Error(`scanner.json: invalid or duplicate output role ${out?.role}`);
    }
    if (!VALID_ENCODINGS.has(out.encoding)) throw new Error(`scanner.json: invalid output encoding ${out.encoding}`);
    if (out.gridMode !== undefined && !VALID_GRID_MODES.has(out.gridMode)) {
      throw new Error(`scanner.json: invalid gridMode ${out.gridMode}`);
    }
    if (out.gridCheck !== undefined && !VALID_GRID_CHECKS.has(out.gridCheck)) {
      throw new Error(`scanner.json: invalid gridCheck ${out.gridCheck}`);
    }
    outputRoles.add(out.role);
  }
  const inv = descriptor.invocation;
  if (!inv || !Array.isArray(inv.args) || !inv.args.length) {
    throw new Error('scanner.json: invocation.args must be non-empty');
  }
  for (const token of inv.args) assertSafeArgToken(token, 'invocation.args', inputRoles, optionNames);
  for (const [role, tokens] of Object.entries(inv.optionalArgs ?? {})) {
    if (!inputRoles.has(role)) throw new Error(`invocation.optionalArgs: unknown input role ${role}`);
    if (!Array.isArray(tokens) || !tokens.length) throw new Error(`invocation.optionalArgs.${role}: must be non-empty`);
    for (const token of tokens) assertSafeArgToken(token, `invocation.optionalArgs.${role}`, inputRoles, optionNames);
  }
  for (const [name, spec] of Object.entries(inv.optionArgs ?? {})) {
    if (!optionNames.has(name)) throw new Error(`invocation.optionArgs: unknown option ${name}`);
    if (Array.isArray(spec)) {
      for (const token of spec) assertSafeArgToken(token, `invocation.optionArgs.${name}`, inputRoles, optionNames);
    } else if (spec && typeof spec === 'object') {
      for (const branch of ['true', 'false']) {
        if (spec[branch] !== undefined) {
          if (!Array.isArray(spec[branch])) throw new Error(`invocation.optionArgs.${name}.${branch}: must be an array`);
          for (const token of spec[branch]) assertSafeArgToken(token, `invocation.optionArgs.${name}.${branch}`, inputRoles, optionNames);
        }
      }
    } else {
      throw new Error(`invocation.optionArgs.${name}: invalid template`);
    }
  }
  return descriptor;
}

export function descriptorFromOperation(contract, operation, { executable, version, target } = {}) {
  const op = operation ?? contract;
  const scanner = op?.scanner;
  if (!scanner) {
    throw new Error(`${op?.app ?? 'app'}: operation does not declare a scanner descriptor for native execution`);
  }
  const optionArgNames = new Set(Object.keys(scanner.invocation.optionArgs ?? {}));
  const overrides = scanner.optionOverrides ?? {};
  const allParams = { ...(op.parameters ?? {}), ...(scanner.extraOptions ?? {}) };
  const options = Object.entries(allParams)
    .filter(([name]) => optionArgNames.has(name))
    .map(([name, param]) => {
      const merged = { ...param, ...(overrides[name] ?? {}) };
      return {
        name,
        type: merged.type,
        description: merged.description,
        ...(merged.enum ? { enum: merged.enum } : {}),
        ...(merged.minimum !== undefined ? { minimum: merged.minimum } : {}),
        ...(merged.maximum !== undefined ? { maximum: merged.maximum } : {}),
        ...(merged.default !== undefined ? { default: merged.default } : {}),
      };
    });
  const inputs = scanner.inputs.map(entry => {
    const def = op.inputs[entry.role];
    return {
      role: entry.role,
      kind: entry.kind ?? (def.type === 'neuro:volume' ? 'volume' : 'sidecar'),
      required: entry.required ?? true,
      type: def.type,
      formats: def.formats ?? ['nifti'],
      description: def.description,
    };
  });
  const outputs = scanner.outputs.map(out => {
    const art = op.artifacts?.[out.role];
    return {
      role: out.role,
      encoding: out.encoding,
      mediaType: art?.mediaType ?? (out.encoding === 'qc-report' ? 'application/json' : 'application/gzip'),
      space: art?.space ?? (out.gridMode === 'nifti-grid' ? 'subject-1mm' : 'input'),
      ...(art?.labelSystem ? { labelSystem: art.labelSystem } : {}),
      seriesDescription: out.seriesDescription,
      derivationDescription: out.derivationDescription,
      gridMode: out.gridMode ?? 'source-slices',
      gridCheck: out.gridCheck ?? 'exact-input',
      required: out.required ?? true,
    };
  });
  return validateNativeDescriptor({
    schemaVersion: 1,
    app: op.app ?? contract.app,
    operation: op.operation ?? contract.defaultOperation ?? 'run',
    version: version ?? null,
    target: target ?? currentNativeTarget(),
    executable: executable ?? (op.app ?? contract.app),
    archiveLayout: 'single-top-dir',
    displayName: scanner.displayName,
    description: scanner.description,
    notices: [],
    selfCheck: { ...scanner.selfCheck },
    invocation: {
      args: [...scanner.invocation.args],
      ...(scanner.invocation.optionalArgs ? { optionalArgs: scanner.invocation.optionalArgs } : {}),
      ...(scanner.invocation.optionArgs ? { optionArgs: scanner.invocation.optionArgs } : {}),
      timeoutSecs: scanner.invocation.timeoutSecs ?? 1800,
      capabilities: scanner.invocation.capabilities ?? ['input.3d-nifti'],
      reportFlag: scanner.invocation.reportFlag ?? '--report',
    },
    inputs,
    options,
    outputs,
  });
}

function descriptorMappedOptions(descriptor) {
  const mapped = new Set(Object.keys(descriptor.invocation.optionArgs ?? {}));
  const scan = tokens => {
    for (const token of tokens ?? []) {
      for (const match of token.matchAll(PLACEHOLDER_RE)) {
        if (match[1].startsWith('opt:')) mapped.add(match[1].slice('opt:'.length));
      }
    }
  };
  scan(descriptor.invocation.args);
  for (const tokens of Object.values(descriptor.invocation.optionalArgs ?? {})) scan(tokens);
  return mapped;
}

export function resolveNativeOptions(descriptor, {
  options = {},
  explicitOptions = null,
  contractParameters = null,
} = {}) {
  validateNativeDescriptor(descriptor);
  const optionByName = new Map((descriptor.options ?? []).map(opt => [opt.name, opt]));
  const mapped = descriptorMappedOptions(descriptor);
  const explicitSet = explicitOptions !== null ? new Set(explicitOptions) : null;

  for (const [name, value] of Object.entries(options ?? {})) {
    if (value === undefined) continue;
    const isExplicit = explicitSet !== null
      ? explicitSet.has(name)
      : !(contractParameters && Object.hasOwn(contractParameters, name) && contractParameters[name]?.default === value);
    if (isExplicit && (!optionByName.has(name) || !mapped.has(name))) {
      throw new Error(`${descriptor.app}: parameter "${name}" is not supported by the native executable`);
    }
  }

  const resolvedOptions = {};
  for (const opt of descriptor.options ?? []) {
    let val;
    if (explicitSet !== null) {
      val = explicitSet.has(opt.name) && options[opt.name] !== undefined ? options[opt.name] : opt.default;
    } else if (Object.hasOwn(options, opt.name) && options[opt.name] !== undefined) {
      val = options[opt.name];
    } else {
      val = opt.default;
    }
    if (val === undefined) continue;
    if (val === '' && opt.type !== 'string' && opt.default === '') continue;
    if (opt.type === 'boolean' && typeof val !== 'boolean') {
      throw new Error(`${descriptor.app}: invalid boolean value ${JSON.stringify(val)} for option ${opt.name}`);
    }
    if (opt.type === 'integer' && (typeof val !== 'number' || !Number.isInteger(val))) {
      throw new Error(`${descriptor.app}: invalid integer value ${JSON.stringify(val)} for option ${opt.name}`);
    }
    if (opt.type === 'number' && (typeof val !== 'number' || !Number.isFinite(val))) {
      throw new Error(`${descriptor.app}: invalid numeric value ${JSON.stringify(val)} for option ${opt.name}`);
    }
    if (opt.type === 'string' && typeof val !== 'string') {
      throw new Error(`${descriptor.app}: invalid string value ${JSON.stringify(val)} for option ${opt.name}`);
    }
    if (opt.minimum !== undefined && typeof val === 'number' && val < opt.minimum) {
      throw new Error(`${descriptor.app}: option ${opt.name} (${val}) is below minimum ${opt.minimum}`);
    }
    if (opt.maximum !== undefined && typeof val === 'number' && val > opt.maximum) {
      throw new Error(`${descriptor.app}: option ${opt.name} (${val}) exceeds maximum ${opt.maximum}`);
    }
    if (opt.enum && !opt.enum.includes(val)) {
      throw new Error(`${descriptor.app}: invalid value ${JSON.stringify(val)} for option ${opt.name}`);
    }
    resolvedOptions[opt.name] = val;
  }
  return resolvedOptions;
}

export function expandNativeInvocation(descriptor, {
  inputs = {},
  outputDir,
  outputFile,
  reportPath,
  options = {},
  explicitOptions = null,
  contractParameters = null,
  threads = 1,
}) {
  const resolvedOptions = resolveNativeOptions(descriptor, { options, explicitOptions, contractParameters });
  for (const input of descriptor.inputs) {
    if (input.required && !inputs[input.role]) {
      throw new Error(`${descriptor.app}: missing required input role "${input.role}"`);
    }
  }
  const substitute = token => token.replace(PLACEHOLDER_RE, (_, key) => {
    if (key === 'output_dir') {
      if (!outputDir) throw new Error(`${descriptor.app}: outputDir is required`);
      return outputDir;
    }
    if (key === 'output_file') {
      if (!outputFile) throw new Error(`${descriptor.app}: outputFile is required`);
      return outputFile;
    }
    if (key === 'report') {
      if (!reportPath) throw new Error(`${descriptor.app}: reportPath is required`);
      return reportPath;
    }
    if (key === 'threads') return String(threads ?? 1);
    if (key.startsWith('input:')) {
      const role = key.slice('input:'.length);
      if (!inputs[role]) throw new Error(`${descriptor.app}: missing input path for role "${role}"`);
      return inputs[role];
    }
    if (key.startsWith('opt:')) {
      const name = key.slice('opt:'.length);
      if (!Object.hasOwn(resolvedOptions, name)) throw new Error(`${descriptor.app}: missing value for option "${name}"`);
      return String(resolvedOptions[name]);
    }
    throw new Error(`${descriptor.app}: unsupported placeholder {${key}}`);
  });
  const argv = descriptor.invocation.args.map(substitute);
  for (const [role, tokens] of Object.entries(descriptor.invocation.optionalArgs ?? {})) {
    if (inputs[role]) {
      for (const token of tokens) argv.push(substitute(token));
    }
  }
  for (const [name, spec] of Object.entries(descriptor.invocation.optionArgs ?? {})) {
    if (!Object.hasOwn(resolvedOptions, name)) continue;
    const val = resolvedOptions[name];
    if (Array.isArray(spec)) {
      if (val === '') continue;
      for (const token of spec) argv.push(substitute(token));
    } else {
      const branch = val ? spec.true : spec.false;
      for (const token of branch ?? []) argv.push(substitute(token));
    }
  }
  return argv;
}

function catalogInfoFor(standaloneCatalog, appId, descriptor, platform) {
  const catalogEntry = standaloneCatalog?.apps?.[appId] ?? null;
  if (!catalogEntry) return { catalogEntry: null, catalogVerified: null };
  if (!descriptor) return { catalogEntry, catalogVerified: null };
  const download = (catalogEntry.downloads ?? []).find(
    item => item.kind === 'cli' && item.platform === (descriptor.target ?? platform) && item.scanner?.descriptorSha256,
  );
  if (!download) return { catalogEntry, catalogVerified: null };
  return {
    catalogEntry,
    catalogVerified: canonicalDescriptorSha256(descriptor) === download.scanner.descriptorSha256,
  };
}

async function loadBundleFromDirectory(directory, { standaloneCatalog, platform }) {
  const descriptorPath = join(directory, 'scanner.json');
  let raw;
  try {
    const info = await lstat(descriptorPath);
    if (!info.isFile()) return null;
    raw = await readFile(descriptorPath, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  const descriptor = validateNativeDescriptor(JSON.parse(raw));
  if (descriptor.target && descriptor.target !== platform) {
    throw new Error(`scanner.json: target ${descriptor.target} does not match host platform ${platform}`);
  }
  const resolvedDir = resolve(directory);
  const binary = resolve(resolvedDir, descriptor.executable);
  const rel = relative(resolvedDir, binary);
  if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new Error(`scanner.json: executable escapes bundle directory: ${descriptor.executable}`);
  }
  const binaryInfo = await lstat(binary).catch(() => null);
  if (!binaryInfo?.isFile()) return null;
  const catalogInfo = catalogInfoFor(standaloneCatalog, descriptor.app, descriptor, platform);
  if (catalogInfo.catalogVerified === false) {
    throw new Error(`scanner.json: descriptorSha256 mismatch for ${descriptor.app} (${descriptor.target ?? platform})`);
  }
  return {
    app: descriptor.app,
    binary,
    descriptor,
    source: 'scanner.json',
    ...catalogInfo,
  };
}

export async function discoverNativeExecutables({
  env = process.env,
  searchDirs = [],
  standaloneCatalog = null,
  platform = currentNativeTarget(),
  onWarning = null,
} = {}) {
  const discovered = new Map();
  const warn = (where, error) => {
    const message = `${where}: ${error?.message ?? error}`;
    if (onWarning) onWarning(message);
  };
  const dirs = [
    ...(env.NEURODESK_NATIVE_BIN_DIR ? env.NEURODESK_NATIVE_BIN_DIR.split(delimiter).filter(Boolean) : []),
    ...searchDirs,
  ];
  for (const dir of dirs) {
    if (!isAbsolute(dir)) continue;
    const direct = await loadBundleFromDirectory(dir, { standaloneCatalog, platform }).catch(error => {
      warn(dir, error);
      return null;
    });
    if (direct && !discovered.has(direct.app)) discovered.set(direct.app, direct);
    const children = (await readdir(dir, { withFileTypes: true }).catch(() => []))
      .sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of children) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      const bundleDir = join(dir, entry.name);
      const found = await loadBundleFromDirectory(bundleDir, { standaloneCatalog, platform }).catch(error => {
        warn(bundleDir, error);
        return null;
      });
      if (found && !discovered.has(found.app)) discovered.set(found.app, found);
    }
  }
  for (const [key, value] of Object.entries(env)) {
    if (!value) continue;
    const appId = appIdFromNativeEnvVar(key);
    if (!appId) continue;
    let descriptor = null;
    let rejected = false;
    if (isAbsolute(value)) {
      const siblingPath = join(dirname(value), 'scanner.json');
      try {
        const info = await lstat(siblingPath);
        if (info.isFile()) {
          const parsed = validateNativeDescriptor(JSON.parse(await readFile(siblingPath, 'utf8')));
          if (parsed.app !== appId) {
            warn(siblingPath, new Error(`app ${parsed.app} does not match ${key}`));
            rejected = true;
          } else if (parsed.target && parsed.target !== platform) {
            warn(siblingPath, new Error(`target ${parsed.target} does not match host platform ${platform}`));
            rejected = true;
          } else {
            const check = catalogInfoFor(standaloneCatalog, appId, parsed, platform);
            if (check.catalogVerified === false) {
              warn(siblingPath, new Error(`descriptorSha256 mismatch for ${appId}`));
              rejected = true;
            } else {
              descriptor = parsed;
            }
          }
        }
      } catch (error) {
        if (error.code !== 'ENOENT') {
          warn(siblingPath, error);
          rejected = true;
        }
      }
    }
    if (rejected) continue;
    discovered.set(appId, {
      app: appId,
      binary: value,
      descriptor,
      source: descriptor ? 'env+scanner.json' : 'env',
      ...catalogInfoFor(standaloneCatalog, appId, descriptor, platform),
    });
  }
  return discovered;
}

function runExecutable(binary, args, signal, label = 'Native executable') {
  signal.throwIfAborted();
  return new Promise((resolvePromise, reject) => {
    const child = spawn(binary, args, { shell: false, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let stdout = Buffer.alloc(0);
    let stderr = Buffer.alloc(0);
    let launchError;
    let killTimer;
    const stop = () => {
      if (killTimer) return;
      child.kill('SIGTERM');
      killTimer = setTimeout(() => child.kill('SIGKILL'), 250);
    };
    child.stdout.on('data', chunk => { stdout = Buffer.concat([stdout, chunk]).subarray(-LOG_LIMIT); });
    child.stderr.on('data', chunk => { stderr = Buffer.concat([stderr, chunk]).subarray(-LOG_LIMIT); });
    child.once('error', error => { launchError = error; });
    child.once('close', (code, terminationSignal) => {
      clearTimeout(killTimer);
      signal.removeEventListener('abort', stop);
      if (signal.aborted) reject(signal.reason);
      else if (launchError) reject(launchError);
      else if (code !== 0) {
        const diagnostic = stderr.length ? stderr : stdout;
        const error = new Error(`${label} exited ${code === null ? `on ${terminationSignal}` : `with code ${code}`}: ${diagnostic.toString('utf8').trim()}`);
        error.code = 'NATIVE_EXIT';
        reject(error);
      } else resolvePromise({ stdout: stdout.toString('utf8'), stderr: stderr.toString('utf8') });
    });
    signal.addEventListener('abort', stop, { once: true });
    if (signal.aborted) stop();
  });
}

async function outputFile(path) {
  const file = await lstat(path);
  if (!file.isFile() || file.size === 0) throw new Error(`Native output must be a nonempty regular file: ${path}`);
}

async function verifyScopedOutput(outputRoot, candidatePath) {
  const target = isAbsolute(candidatePath) ? resolve(candidatePath) : resolve(outputRoot, candidatePath);
  const rel = relative(outputRoot, target);
  if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new Error(`Native output escapes its output directory: ${candidatePath}`);
  }
  await outputFile(target);
  const realRoot = await realpath(outputRoot);
  const realTarget = await realpath(target);
  const realRel = relative(realRoot, realTarget);
  if (!realRel || realRel === '..' || realRel.startsWith(`..${sep}`) || isAbsolute(realRel)) {
    throw new Error(`Native output resolves outside its output directory: ${candidatePath}`);
  }
  return target;
}

function defaultOutputFilename(out) {
  if (out.mediaType === 'application/json' || out.encoding === 'qc-report') return `${out.role}.json`;
  if (out.mediaType === 'text/csv') return `${out.role}.csv`;
  if (out.mediaType === 'text/plain') return `${out.role}.txt`;
  if (out.mediaType === 'application/x-nifti') return `${out.role}.nii`;
  return `${out.role}.nii.gz`;
}

function invocationUsesPlaceholder(descriptor, placeholder) {
  const tokens = [
    ...descriptor.invocation.args,
    ...Object.values(descriptor.invocation.optionalArgs ?? {}).flat(),
    ...Object.values(descriptor.invocation.optionArgs ?? {}).flatMap(spec => (
      Array.isArray(spec) ? spec : [...(spec.true ?? []), ...(spec.false ?? [])]
    )),
  ];
  return tokens.some(token => token.includes(placeholder));
}

function reportedOutputsMap(nativeReport) {
  const map = new Map();
  if (!nativeReport || typeof nativeReport !== 'object') return map;
  for (const field of ['outputs', 'artifacts']) {
    const value = nativeReport[field];
    if (!value) continue;
    if (Array.isArray(value)) {
      for (const item of value) {
        const candidate = item?.path ?? item?.filename ?? item?.file;
        if (item?.role && typeof candidate === 'string') map.set(item.role, candidate);
      }
    } else if (typeof value === 'object') {
      for (const [role, entry] of Object.entries(value)) {
        if (typeof entry === 'string') map.set(role, entry);
        else if (entry && typeof entry === 'object') {
          const candidate = entry.path ?? entry.filename ?? entry.file;
          if (typeof candidate === 'string') map.set(role, candidate);
        }
      }
    }
  }
  return map;
}

export async function runNativeSynthseg({ contract, request, outputDirectory, signal, binary }) {
  if (!binary || !isAbsolute(binary)) throw new Error('NEURODESK_SYNTHSEG_BIN must name an absolute path to an installed SynthSeg executable.');
  if (typeof request.parameters.ct !== 'boolean') throw new Error('Native SynthSeg requires an explicit ct parameter (true or false); browser intensity detection is unavailable.');
  const deadline = AbortSignal.timeout(request.timeoutMs);
  const active = signal ? AbortSignal.any([signal, deadline]) : deadline;
  active.throwIfAborted();
  const output = resolve(outputDirectory);
  await mkdir(output, { recursive: true });
  if (!(await lstat(output)).isDirectory()) throw new Error('Native output directory must not be a symbolic link');
  if ((await readdir(output)).length) throw new Error('Output directory must be empty');
  const input = request.inputs.image[0];
  const inputDescriptor = await describeFile(input);
  const inputs = { image: contract.schemaVersion === 2 ? [inputDescriptor] : inputDescriptor };
  const labelsPath = join(output, 'labels.nii.gz');
  const sidecarPath = join(output, 'labels.json');
  const args = ['--i', input, '--o', labelsPath, '--quiet'];
  if (request.parameters.mode === 'fast') args.push('--fast');
  if (request.parameters.ct) args.push('--ct');
  await runExecutable(binary, args, active, 'Native SynthSeg');
  active.throwIfAborted();
  await outputFile(labelsPath);
  await outputFile(sidecarPath);
  const provenance = provenanceSchema.parse(JSON.parse(await readFile(sidecarPath, 'utf8')));
  if (provenance.input !== await realpath(input) || resolve(provenance.output) !== labelsPath
      || provenance.ct !== request.parameters.ct || provenance.fast !== (request.parameters.mode === 'fast')) {
    throw new Error('Native SynthSeg provenance does not match the requested inputs, output or parameters');
  }
  const labelsBytes = gunzipSync(await readFile(labelsPath), { maxOutputLength: 2 ** 31 - 1 });
  if (!isValidNifti1(labelsBytes)) throw new Error('Native SynthSeg output is not a NIfTI-1 label map');
  const header = parseNiftiHeader(labelsBytes);
  const dimensions = [header.nx, header.ny, header.nz];
  const count = dimensions.reduce((product, dimension) => product * dimension, 1);
  if (header.datatype !== 8 || header.bitpix !== 32 || dimensions.some(dimension => dimension <= 0)
      || !Number.isInteger(header.voxOffset) || header.voxOffset < 352
      || header.voxOffset + count * 4 > labelsBytes.byteLength) {
    throw new Error('Native SynthSeg output has invalid int32 label-map dimensions or payload');
  }
  const image = parseNiftiVolume(labelsBytes, { OutputCtor: Float64Array });
  const measurements = summarizeLabels({ ...image, data: image.imageData }, freesurferLut);
  const { selector: _selector, minimum: _minimum, maximum: _maximum, ...declaration } = contract.artifacts.labels;
  const report = {
    schemaVersion: contract.schemaVersion,
    app: contract.app,
    appVersion: contract.appVersion,
    runId: randomUUID(),
    status: 'succeeded',
    ...(contract.schemaVersion === 2 && { operation: contract.operation }),
    inputs,
    parameters: request.parameters,
    provenance,
    measurements,
    artifacts: { labels: { ...declaration, ...(contract.schemaVersion === 2 && { role: 'labels' }), ...await describeFile(labelsPath) } },
  };
  active.throwIfAborted();
  const reportPath = join(output, 'report.json');
  const temporaryReport = join(output, '.report.json.partial');
  await writeFile(temporaryReport, `${JSON.stringify(report, null, 2)}\n`, { flag: 'wx', signal: active });
  active.throwIfAborted();
  await rename(temporaryReport, reportPath);
  const descriptor = await describeFile(reportPath);
  active.throwIfAborted();
  return { ...report, artifacts: { ...report.artifacts, report: { ...descriptor, type: 'neuro:report', mediaType: 'application/json' } } };
}

export async function runNativeTool({
  contract,
  operation,
  descriptor = null,
  catalogVerified = null,
  request,
  explicitOptions = null,
  outputDirectory,
  signal,
  binary,
  threads = 1,
}) {
  const op = operation ?? contract;
  const appId = op?.app ?? contract?.app;
  if (!binary || !isAbsolute(binary)) {
    if (appId === 'synthseg') {
      throw new Error('NEURODESK_SYNTHSEG_BIN must name an absolute path to an installed SynthSeg executable.');
    }
    throw new Error(`${nativeEnvVarForApp(appId)} must name an absolute path to an installed ${appId} executable.`);
  }
  if (catalogVerified === false) {
    throw new Error(`Native ${appId} descriptor failed catalog SHA-256 verification and cannot run.`);
  }
  if (appId === 'synthseg' && !descriptor) {
    return runNativeSynthseg({ contract: op, request, outputDirectory, signal, binary });
  }
  const activeDescriptor = descriptor
    ? validateNativeDescriptor(descriptor)
    : descriptorFromOperation(contract, op, { executable: basename(binary) });
  if (activeDescriptor.app !== appId) {
    throw new Error(`Native descriptor app "${activeDescriptor.app}" does not match requested app "${appId}"`);
  }
  if (appId === 'synthseg' && typeof request.parameters?.ct !== 'boolean') {
    throw new Error('Native SynthSeg requires an explicit ct parameter.');
  }
  const timeoutMs = request.timeoutMs ?? (activeDescriptor.invocation.timeoutSecs ?? 1800) * 1000;
  const deadline = AbortSignal.timeout(timeoutMs);
  const active = signal ? AbortSignal.any([signal, deadline]) : deadline;
  active.throwIfAborted();

  const output = resolve(outputDirectory);
  await mkdir(output, { recursive: true });
  if (!(await lstat(output)).isDirectory()) throw new Error('Native output directory must not be a symbolic link');
  if ((await readdir(output)).length) throw new Error('Output directory must be empty');

  const inputPaths = {};
  const describedInputs = {};
  for (const inputSpec of activeDescriptor.inputs) {
    const provided = request.inputs?.[inputSpec.role];
    if (!provided || (Array.isArray(provided) && !provided.length)) {
      if (inputSpec.required) throw new Error(`${appId}: missing required native input "${inputSpec.role}"`);
      continue;
    }
    if (!Array.isArray(provided) || provided.length !== 1 || typeof provided[0] !== 'string') {
      throw new Error(`${appId}: native input "${inputSpec.role}" requires a single local file path`);
    }
    const path = provided[0];
    if (!isAbsolute(path)) throw new Error(`${appId}: native input "${inputSpec.role}" must be an absolute path`);
    inputPaths[inputSpec.role] = path;
    const fileDescriptor = await describeFile(path);
    describedInputs[inputSpec.role] = op.schemaVersion === 2 ? [fileDescriptor] : fileDescriptor;
  }

  const nonReportOutputs = activeDescriptor.outputs.filter(out => out.encoding !== 'qc-report');
  const usesOutputFile = invocationUsesPlaceholder(activeDescriptor, '{output_file}');
  const usesReport = invocationUsesPlaceholder(activeDescriptor, '{report}');
  const primaryOutput = nonReportOutputs[0] ?? activeDescriptor.outputs[0];
  const outputFilePath = usesOutputFile ? join(output, defaultOutputFilename(primaryOutput)) : undefined;
  const nativeReportPath = usesReport ? join(output, '.native-report.json') : undefined;

  const effectiveParameters = resolveNativeOptions(activeDescriptor, {
    options: request.parameters ?? {},
    explicitOptions,
    contractParameters: op.parameters ?? null,
  });
  const args = expandNativeInvocation(activeDescriptor, {
    inputs: inputPaths,
    outputDir: output,
    outputFile: outputFilePath,
    reportPath: nativeReportPath,
    options: effectiveParameters,
    explicitOptions: Object.keys(effectiveParameters),
    threads,
  });

  await runExecutable(binary, args, active, `Native ${activeDescriptor.displayName ?? appId}`);
  active.throwIfAborted();

  let nativeReport = null;
  if (nativeReportPath) {
    await outputFile(nativeReportPath);
    const parsed = JSON.parse(await readFile(nativeReportPath, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error(`Native ${appId} report must be a JSON object`);
    }
    nativeReport = parsed;
  }

  const reported = reportedOutputsMap(nativeReport);
  const artifacts = {};
  const verifiedPaths = new Map();
  for (const out of activeDescriptor.outputs) {
    let candidate = reported.get(out.role);
    if (!candidate && usesOutputFile && out.role === primaryOutput.role) {
      candidate = outputFilePath;
    }
    if (!candidate) {
      for (const ext of ['.nii.gz', '.nii', '.json', '.csv', '.tsv', '.txt']) {
        const probe = join(output, `${out.role}${ext}`);
        const info = await lstat(probe).catch(() => null);
        if (info?.isFile() && info.size > 0) {
          candidate = probe;
          break;
        }
      }
    }
    if (!candidate) {
      if (out.required !== false && out.encoding !== 'qc-report') {
        throw new Error(`Native ${appId} did not produce required output "${out.role}"`);
      }
      continue;
    }
    const verified = await verifyScopedOutput(output, candidate);
    verifiedPaths.set(out.role, verified);
    const declaration = op.artifacts?.[out.role] ?? {};
    const { selector: _selector, minimum: _minimum, maximum: _maximum, ...rest } = declaration;
    artifacts[out.role] = {
      type: out.encoding === 'label-map' ? 'neuro:label-map' : out.encoding === 'qc-report' ? 'file:json' : 'neuro:volume',
      mediaType: out.mediaType ?? 'application/octet-stream',
      ...(out.space ? { space: out.space } : {}),
      ...(out.labelSystem ? { labelSystem: out.labelSystem } : {}),
      ...rest,
      ...(op.schemaVersion === 2 && { role: out.role }),
      ...await describeFile(verified),
    };
  }

  let measurements;
  if (appId === 'synthseg') {
    const labelsPath = verifiedPaths.get('labels');
    if (!labelsPath) throw new Error('Native SynthSeg did not produce required output "labels"');
    const rawLabels = await readFile(labelsPath);
    const labelsBytes = rawLabels[0] === 0x1f && rawLabels[1] === 0x8b
      ? gunzipSync(rawLabels, { maxOutputLength: 2 ** 31 - 1 })
      : rawLabels;
    if (!isValidNifti1(labelsBytes)) throw new Error('Native SynthSeg output is not a NIfTI-1 label map');
    const header = parseNiftiHeader(labelsBytes);
    const dimensions = [header.nx, header.ny, header.nz];
    const count = dimensions.reduce((product, dimension) => product * dimension, 1);
    if (header.datatype !== 8 || header.bitpix !== 32 || dimensions.some(dimension => dimension <= 0)
        || !Number.isInteger(header.voxOffset) || header.voxOffset < 352
        || header.voxOffset + count * 4 > labelsBytes.byteLength) {
      throw new Error('Native SynthSeg output has invalid int32 label-map dimensions or payload');
    }
    const image = parseNiftiVolume(labelsBytes, { OutputCtor: Float64Array });
    measurements = summarizeLabels({ ...image, data: image.imageData }, freesurferLut);
  }

  const report = {
    schemaVersion: op.schemaVersion ?? 2,
    app: appId,
    appVersion: op.appVersion ?? contract?.appVersion ?? activeDescriptor.version,
    runId: randomUUID(),
    status: 'succeeded',
    ...(op.schemaVersion === 2 && { operation: op.operation ?? activeDescriptor.operation }),
    inputs: describedInputs,
    parameters: effectiveParameters,
    provenance: {
      descriptor: {
        app: activeDescriptor.app,
        operation: activeDescriptor.operation,
        version: activeDescriptor.version ?? null,
        target: activeDescriptor.target,
        executable: activeDescriptor.executable,
        displayName: activeDescriptor.displayName,
        sha256: canonicalDescriptorSha256(activeDescriptor),
        catalogVerified,
      },
      ...(nativeReport ? { report: nativeReport } : {}),
    },
    ...(measurements ? { measurements } : {}),
    artifacts,
  };

  active.throwIfAborted();
  const reportPath = join(output, 'report.json');
  const temporaryReport = join(output, '.report.json.partial');
  await writeFile(temporaryReport, `${JSON.stringify(report, null, 2)}\n`, { flag: 'wx', signal: active });
  active.throwIfAborted();
  await rename(temporaryReport, reportPath);
  const reportDescriptor = await describeFile(reportPath);
  active.throwIfAborted();
  return {
    ...report,
    artifacts: {
      ...report.artifacts,
      report: { ...reportDescriptor, type: 'neuro:report', mediaType: 'application/json' },
    },
  };
}
