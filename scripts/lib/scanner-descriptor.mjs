// Build, validate and expand resolved `scanner.json` run descriptors derived from
// apps/<id>/automation.json + portable release metadata.
// Schema constants live in scripts/lib/scanner-descriptor-schema.json so JS and Python stay in lockstep.
// Uses only Node built-ins so both release tooling and standalone checks can import it.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

export const SCANNER_DESCRIPTOR_SCHEMA = JSON.parse(
  readFileSync(new URL('./scanner-descriptor-schema.json', import.meta.url), 'utf8'),
);

export const SCANNER_DESCRIPTOR_SCHEMA_VERSION = SCANNER_DESCRIPTOR_SCHEMA.schemaVersion;

const SAFE_ID = new RegExp(SCANNER_DESCRIPTOR_SCHEMA.patterns.safeId);
const SAFE_FIELD = new RegExp(SCANNER_DESCRIPTOR_SCHEMA.patterns.safeField);
const VERSION_RE = new RegExp(SCANNER_DESCRIPTOR_SCHEMA.patterns.version);
const SAFE_REL_PATH = new RegExp(SCANNER_DESCRIPTOR_SCHEMA.patterns.safeRelPath);
const PLACEHOLDER_RE = /\{([^{}]+)\}/g;
const VALID_PLACEHOLDER = new RegExp(SCANNER_DESCRIPTOR_SCHEMA.patterns.validPlaceholder);
const REPORT_FLAG_RE = new RegExp(SCANNER_DESCRIPTOR_SCHEMA.patterns.reportFlag);
const ALLOWED_TOP_LEVEL_KEYS = new Set(SCANNER_DESCRIPTOR_SCHEMA.allowedTopLevelKeys);
const VALID_TARGETS = new Set(SCANNER_DESCRIPTOR_SCHEMA.targets);
const VALID_LAYOUTS = new Set(SCANNER_DESCRIPTOR_SCHEMA.archiveLayouts);
const VALID_OPTION_TYPES = new Set(SCANNER_DESCRIPTOR_SCHEMA.optionTypes);
const VALID_ENCODINGS = new Set(SCANNER_DESCRIPTOR_SCHEMA.encodings);
const VALID_GRID_MODES = new Set(SCANNER_DESCRIPTOR_SCHEMA.gridModes);
const VALID_GRID_CHECKS = new Set(SCANNER_DESCRIPTOR_SCHEMA.gridChecks);
const VALID_CAPABILITIES = new Set(SCANNER_DESCRIPTOR_SCHEMA.capabilities);
const DEFAULTS = SCANNER_DESCRIPTOR_SCHEMA.defaults;

function assertSafeArgToken(token, where, inputRoles, optionNames) {
  if (typeof token !== 'string' || !token.length) {
    throw new Error(`${where}: argv token must be a non-empty string`);
  }
  let stripped = token;
  for (const match of token.matchAll(PLACEHOLDER_RE)) {
    const key = match[1];
    if (!VALID_PLACEHOLDER.test(key)) {
      throw new Error(`${where}: disallowed placeholder {${key}}`);
    }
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

export function validateScannerDescriptor(descriptor) {
  if (!descriptor || typeof descriptor !== 'object' || Array.isArray(descriptor)) {
    throw new Error('scanner.json: must be a JSON object');
  }
  for (const key of Object.keys(descriptor)) {
    if (!ALLOWED_TOP_LEVEL_KEYS.has(key)) {
      throw new Error(`scanner.json: unexpected top-level field "${key}"`);
    }
  }
  if (descriptor.schemaVersion !== SCANNER_DESCRIPTOR_SCHEMA_VERSION) {
    throw new Error(`scanner.json: unsupported schemaVersion ${descriptor.schemaVersion}`);
  }
  if (!SAFE_ID.test(descriptor.app || '')) throw new Error(`scanner.json: invalid app id ${descriptor.app}`);
  if (!VERSION_RE.test(descriptor.version || '')) throw new Error(`scanner.json: invalid version ${descriptor.version}`);
  if (!VALID_TARGETS.has(descriptor.target)) {
    throw new Error(`scanner.json: unsupported target ${descriptor.target}`);
  }
  if (!SAFE_REL_PATH.test(descriptor.executable || '') || descriptor.executable.includes('\\')) {
    throw new Error(`scanner.json: unsafe executable path ${descriptor.executable}`);
  }
  if (!VALID_LAYOUTS.has(descriptor.archiveLayout)) {
    throw new Error(`scanner.json: invalid archiveLayout ${descriptor.archiveLayout}`);
  }
  if (typeof descriptor.displayName !== 'string' || !descriptor.displayName.trim()) {
    throw new Error('scanner.json: missing displayName');
  }
  if (typeof descriptor.description !== 'string' || !descriptor.description.trim()) {
    throw new Error('scanner.json: missing description');
  }
  if (!Array.isArray(descriptor.notices) || !descriptor.notices.every((p) => SAFE_REL_PATH.test(p) && !p.includes('\\'))) {
    throw new Error('scanner.json: notices must be safe relative paths');
  }

  const sc = descriptor.selfCheck;
  if (!sc || !Array.isArray(sc.args) || !sc.args.length || !sc.args.every((a) => typeof a === 'string' && a.length)) {
    throw new Error('scanner.json: selfCheck.args must be a non-empty string array');
  }
  if (!Number.isSafeInteger(sc.minFreeRamMiB) || sc.minFreeRamMiB <= 0) {
    throw new Error('scanner.json: selfCheck.minFreeRamMiB must be a positive integer');
  }

  if (!Array.isArray(descriptor.inputs) || !descriptor.inputs.length) {
    throw new Error('scanner.json: inputs must be non-empty');
  }
  const inputRoles = new Set();
  for (const input of descriptor.inputs) {
    if (!SAFE_FIELD.test(input?.role || '')) throw new Error(`scanner.json: invalid input role ${input?.role}`);
    if (inputRoles.has(input.role)) throw new Error(`scanner.json: duplicate input role ${input.role}`);
    inputRoles.add(input.role);
    if (typeof input.required !== 'boolean') throw new Error(`scanner.json: input ${input.role} requires boolean required`);
  }

  const options = descriptor.options ?? [];
  if (!Array.isArray(options)) throw new Error('scanner.json: options must be an array');
  const optionNames = new Set();
  for (const opt of options) {
    if (!SAFE_FIELD.test(opt?.name || '')) throw new Error(`scanner.json: invalid option name ${opt?.name}`);
    if (optionNames.has(opt.name)) throw new Error(`scanner.json: duplicate option ${opt.name}`);
    optionNames.add(opt.name);
    if (!VALID_OPTION_TYPES.has(opt.type)) {
      throw new Error(`scanner.json: option ${opt.name} has unsupported type ${opt.type}`);
    }
  }

  if (!Array.isArray(descriptor.outputs) || !descriptor.outputs.length) {
    throw new Error('scanner.json: outputs must be non-empty');
  }
  const outputRoles = new Set();
  const maxSeriesLen = SCANNER_DESCRIPTOR_SCHEMA.maxSeriesDescriptionLength;
  for (const out of descriptor.outputs) {
    if (!SAFE_FIELD.test(out?.role || '')) throw new Error(`scanner.json: invalid output role ${out?.role}`);
    if (outputRoles.has(out.role)) throw new Error(`scanner.json: duplicate output role ${out.role}`);
    outputRoles.add(out.role);
    if (!VALID_ENCODINGS.has(out.encoding)) throw new Error(`scanner.json: invalid output encoding ${out.encoding}`);
    if (!VALID_GRID_MODES.has(out.gridMode)) throw new Error(`scanner.json: invalid gridMode ${out.gridMode}`);
    if (!VALID_GRID_CHECKS.has(out.gridCheck)) throw new Error(`scanner.json: invalid gridCheck ${out.gridCheck}`);
    if (typeof out.seriesDescription !== 'string' || !out.seriesDescription.trim() || out.seriesDescription.length > maxSeriesLen) {
      throw new Error(`scanner.json: output ${out.role} requires seriesDescription (1..${maxSeriesLen} chars)`);
    }
    if (typeof out.derivationDescription !== 'string' || !out.derivationDescription.trim()) {
      throw new Error(`scanner.json: output ${out.role} requires derivationDescription`);
    }
    if (out.encoding === 'quantitative-map' && (!out.ucumUnit || typeof out.ucumUnit !== 'string')) {
      throw new Error(`scanner.json: quantitative output ${out.role} requires ucumUnit`);
    }
  }

  const inv = descriptor.invocation;
  if (!inv || !Array.isArray(inv.args) || !inv.args.length) {
    throw new Error('scanner.json: invocation.args must be non-empty');
  }
  for (const token of inv.args) assertSafeArgToken(token, 'invocation.args', inputRoles, optionNames);
  if (inv.optionalArgs) {
    for (const [role, tokens] of Object.entries(inv.optionalArgs)) {
      if (!inputRoles.has(role)) throw new Error(`invocation.optionalArgs: unknown input role ${role}`);
      if (!Array.isArray(tokens) || !tokens.length) throw new Error(`invocation.optionalArgs.${role}: must be non-empty`);
      for (const token of tokens) assertSafeArgToken(token, `invocation.optionalArgs.${role}`, inputRoles, optionNames);
    }
  }
  if (inv.optionArgs) {
    for (const [name, spec] of Object.entries(inv.optionArgs)) {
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
  }
  const maxTimeout = SCANNER_DESCRIPTOR_SCHEMA.maxTimeoutSecs;
  if (!Number.isSafeInteger(inv.timeoutSecs) || inv.timeoutSecs <= 0 || inv.timeoutSecs > maxTimeout) {
    throw new Error(`scanner.json: invocation.timeoutSecs must be in 1..${maxTimeout}`);
  }
  if (!Array.isArray(inv.capabilities) || !inv.capabilities.every((cap) => VALID_CAPABILITIES.has(cap))) {
    throw new Error('scanner.json: invalid invocation.capabilities');
  }
  if (typeof inv.reportFlag !== 'string' || !REPORT_FLAG_RE.test(inv.reportFlag)) {
    throw new Error('scanner.json: invalid invocation.reportFlag');
  }
  return descriptor;
}

export function resolveScannerOperation(contract) {
  const operations = contract?.operations ?? {};
  const defaultName = contract?.defaultOperation;
  if (defaultName && operations[defaultName]?.scanner) {
    return { opName: defaultName, op: operations[defaultName] };
  }
  const matches = Object.entries(operations).filter(([, op]) => Boolean(op?.scanner));
  if (matches.length === 1) {
    const [opName, op] = matches[0];
    return { opName, op };
  }
  if (matches.length > 1) {
    throw new Error(`${contract?.app}: multiple operations declare scanner bindings (${matches.map(([name]) => name).join(', ')})`);
  }
  return null;
}

export function buildScannerDescriptor({
  contract,
  version,
  target,
  executable,
  archiveLayout = DEFAULTS.archiveLayout,
  notices = [...DEFAULTS.notices],
}) {
  const resolved = resolveScannerOperation(contract);
  if (!resolved) {
    throw new Error(`${contract.app}: automation.json lacks a scanner binding`);
  }
  const { opName, op } = resolved;
  const s = op.scanner;

  const inputs = s.inputs.map((entry) => {
    const def = op.inputs[entry.role];
    const kind = entry.kind ?? (def.type === 'neuro:volume' ? 'volume' : 'sidecar');
    const inputType = kind === 'volume' && (def.type === 'neuro:mask' || def.type === 'neuro:label-map' || def.type === 'neuro:labelmap')
      ? 'neuro:volume'
      : def.type;
    return {
      role: entry.role,
      kind,
      required: entry.required ?? DEFAULTS.required,
      type: inputType,
      formats: def.formats ?? ['nifti'],
      description: def.description,
      allowEnhancedMr: entry.allowEnhancedMr ?? DEFAULTS.allowEnhancedMr,
      minContrasts: entry.minContrasts ?? DEFAULTS.minContrasts,
      ...(entry.modalityHint ? { modalityHint: entry.modalityHint } : {}),
    };
  });

  const optionArgNames = new Set(Object.keys(s.invocation.optionArgs ?? {}));
  const overrides = s.optionOverrides ?? {};
  const allParams = { ...(op.parameters ?? {}), ...(s.extraOptions ?? {}) };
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

  const outputs = s.outputs.map((out) => {
    const art = op.artifacts[out.role];
    return {
      role: out.role,
      encoding: out.encoding,
      mediaType: art?.mediaType ?? (out.encoding === 'qc-report' ? 'application/json' : 'application/gzip'),
      space: art?.space ?? (out.gridMode === 'nifti-grid' ? 'subject-1mm' : 'input'),
      ...(art?.labelSystem ? { labelSystem: art.labelSystem } : {}),
      seriesDescription: out.seriesDescription,
      ...(out.imageType ? { imageType: out.imageType } : {}),
      derivationDescription: out.derivationDescription,
      ...(out.ucumUnit ? { ucumUnit: out.ucumUnit } : {}),
      gridMode: out.gridMode ?? DEFAULTS.gridMode,
      gridCheck: out.gridCheck ?? DEFAULTS.gridCheck,
      minInBoundsPercent: out.minInBoundsPercent ?? DEFAULTS.minInBoundsPercent,
      requireNonzeroVoxels: out.requireNonzeroVoxels ?? DEFAULTS.requireNonzeroVoxels,
      allowEmptyMask: out.allowEmptyMask ?? DEFAULTS.allowEmptyMask,
      required: out.required ?? DEFAULTS.required,
    };
  });

  return validateScannerDescriptor({
    schemaVersion: SCANNER_DESCRIPTOR_SCHEMA_VERSION,
    app: contract.app,
    operation: opName,
    version,
    target,
    executable,
    archiveLayout,
    displayName: s.displayName,
    description: s.description,
    notices,
    selfCheck: {
      args: [...s.selfCheck.args],
      minFreeRamMiB: s.selfCheck.minFreeRamMiB,
    },
    invocation: {
      args: [...s.invocation.args],
      ...(s.invocation.optionalArgs ? { optionalArgs: s.invocation.optionalArgs } : {}),
      ...(s.invocation.optionArgs ? { optionArgs: s.invocation.optionArgs } : {}),
      timeoutSecs: s.invocation.timeoutSecs ?? DEFAULTS.timeoutSecs,
      capabilities: s.invocation.capabilities ?? [...DEFAULTS.capabilities],
      reportFlag: s.invocation.reportFlag ?? DEFAULTS.reportFlag,
    },
    inputs,
    options,
    outputs,
  });
}

// Expand a validated scanner.json invocation into a literal argv array (never a shell string).
export function expandScannerCommand(descriptor, {
  inputs = {},
  outputDir,
  outputFile,
  reportPath,
  options = {},
  threads,
}) {
  validateScannerDescriptor(descriptor);
  const resolvedOptions = {};
  for (const opt of descriptor.options ?? []) {
    const val = Object.hasOwn(options, opt.name) ? options[opt.name] : opt.default;
    if (val === undefined) continue;
    if (opt.enum && !opt.enum.includes(val)) {
      throw new Error(`${descriptor.app}: invalid value ${JSON.stringify(val)} for option ${opt.name}`);
    }
    resolvedOptions[opt.name] = val;
  }

  for (const input of descriptor.inputs) {
    if (input.required && !inputs[input.role]) {
      throw new Error(`${descriptor.app}: missing required input role "${input.role}"`);
    }
  }

  const substitute = (token) => token.replace(PLACEHOLDER_RE, (_, key) => {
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
    if (key === 'threads') {
      return String(threads ?? 1);
    }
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

export function canonicalJsonBytes(value) {
  const sort = (node) => {
    if (Array.isArray(node)) return node.map(sort);
    if (node && typeof node === 'object') {
      return Object.fromEntries(Object.keys(node).sort().map((key) => [key, sort(node[key])]));
    }
    return node;
  };
  return Buffer.from(`${JSON.stringify(sort(value), null, 2)}\n`, 'utf8');
}

export function descriptorSha256(descriptor) {
  return createHash('sha256').update(canonicalJsonBytes(descriptor)).digest('hex');
}
