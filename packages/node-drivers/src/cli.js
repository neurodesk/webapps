// Shared Node.js CLI argument parsing, option validation, help formatting, and
// subcommand scaffolding for Neurodesk standalone command-line tools.
import { basename, resolve } from 'node:path';
import { parseArgs } from 'node:util';

const DEFAULT_LIKELY_INPUT_FILE_RE = /\.(?:bam|bai|bed|gff3?|gtf|vcf|fastq|fq|fasta|fa|fna|gb|gbk|gbff|ab1|tsv|csv|fai|genome|sizes)(?:\.gz)?$/i;

/**
 * Resolve the kebab-case CLI flag name for an option key (optionally backed by an OPTIONS schema).
 */
export function optionName(key, optionsSchema = null) {
  return optionsSchema?.[key]?.flag ?? key.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);
}

/**
 * Validates that `options` is a plain object (`Object.prototype` or `null` prototype)
 * and contains only keys in `allowedKeys` (inspecting all own keys including Symbols
 * and non-enumerable properties so polluted/hidden keys cannot slip past).
 *
 * Accepts either `(options, allowedKeys, contextString)` or
 * `(options, allowedKeys, { context, prefixFlag, typeError })`.
 */
export function assertPlainOptions(options, allowedKeys, contextOrConfig = 'Options') {
  const config = typeof contextOrConfig === 'string'
    ? { context: contextOrConfig }
    : (contextOrConfig ?? {});
  const {
    context = 'Options',
    prefixFlag = false,
    typeError = false,
  } = config;

  if (options === undefined) return {};
  const Ctor = typeError ? TypeError : Error;
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    throw new Ctor(`${context} must be a plain object.`);
  }
  const proto = Object.getPrototypeOf(options);
  if (proto !== Object.prototype && proto !== null) {
    throw new Ctor(`${context} must be a plain object.`);
  }
  if (allowedKeys !== undefined && allowedKeys !== null) {
    const allowed = allowedKeys instanceof Set ? allowedKeys : new Set(allowedKeys);
    for (const key of Reflect.ownKeys(options)) {
      if (!allowed.has(key)) {
        const label = prefixFlag ? `--${String(key)}` : String(key);
        throw new Error(`Unknown option '${label}'.`);
      }
    }
  }
  return options;
}

/**
 * Reads an option that accepts either kebab-case (`primary`) or camelCase (`alias`),
 * rejecting inputs that specify both simultaneously.
 */
export function readAliasedOption(options, primary, alias) {
  const hasPrimary = Object.hasOwn(options, primary) && options[primary] !== undefined;
  const hasAlias = Boolean(alias) && Object.hasOwn(options, alias) && options[alias] !== undefined;
  if (hasPrimary && hasAlias) {
    throw new Error(`Specify either '${primary}' or '${alias}', not both.`);
  }
  if (hasPrimary) return options[primary];
  if (hasAlias) return options[alias];
  return undefined;
}

/**
 * Validates that a CLI value (when provided) is a non-empty string or number, returning it trimmed.
 */
export function assertNonEmptyString(raw, flag) {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string' && typeof raw !== 'number') {
    throw new Error(`--${flag} must be a non-empty string.`);
  }
  const trimmed = String(raw).trim();
  if (!trimmed) throw new Error(`--${flag} requires a non-empty value.`);
  return trimmed;
}

/**
 * Rejects any string value in `values` that is empty or whitespace-only.
 */
export function rejectEmptyStringOptions(values, { prefix = 'Option ' } = {}) {
  for (const [key, value] of Object.entries(values)) {
    if (typeof value === 'string' && !value.trim()) {
      throw new Error(`${prefix}--${key} requires a non-empty value.`);
    }
  }
}

/**
 * Rejects flags not in `allowed` for a subcommand (microscopy/neuro style: `--k is not allowed with CMD.`).
 */
export function rejectDisallowedFlags(values, allowed, command, { verb = 'allowed' } = {}) {
  const allowedSet = allowed instanceof Set ? allowed : new Set(allowed);
  for (const [key, value] of Object.entries(values)) {
    if (value !== undefined && !allowedSet.has(key)) {
      throw new Error(`--${key} is not ${verb} with ${command}.`);
    }
  }
}

/**
 * Validates subcommand flags against `allowed` and rejects empty string values for `stringOptions`.
 */
export function validateSubcommandFlags(values, allowed, context, stringOptions = null) {
  rejectDisallowedFlags(values, allowed, context, { verb: 'valid' });
  const strings = stringOptions ? new Set(stringOptions) : null;
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) continue;
    if ((strings ? strings.has(key) : typeof value === 'string') && String(value).trim() === '') {
      throw new Error(`--${key} requires a non-empty value.`);
    }
  }
}

/**
 * Rejects options not valid for a given subcommand (genomics style: `Option --k is not valid for CMD.`).
 */
export function rejectDisallowedOptions(subcommand, values, allowed) {
  const allowedSet = allowed instanceof Set ? allowed : new Set(allowed);
  for (const [key, value] of Object.entries(values)) {
    if (value !== undefined && !allowedSet.has(key)) {
      throw new Error(`Option --${key} is not valid for ${subcommand}.`);
    }
  }
}

/**
 * Validates a raw boolean flag value (`undefined` -> `defaultValue`).
 */
export function parseBooleanFlag(raw, flag, defaultValue = false) {
  if (raw === undefined) return defaultValue;
  if (typeof raw !== 'boolean') {
    throw new Error(`--${flag} must be a boolean, got ${typeof raw} (${JSON.stringify(raw)}).`);
  }
  return raw;
}

/**
 * Validates a raw numeric flag value with optional integer and `[min, max]` bounds.
 */
export function parseNumericFlag(
  raw,
  flag,
  { defaultValue = undefined, integer = false, min = -Infinity, max = Infinity, minExclusive = false } = {},
) {
  if (raw === undefined) return defaultValue;
  if (typeof raw === 'boolean' || raw === null) {
    throw new Error(`--${flag} must be a finite number, got ${JSON.stringify(raw)}.`);
  }
  const trimmed = assertNonEmptyString(raw, flag);
  const value = Number(trimmed);
  if (!Number.isFinite(value)) throw new Error(`--${flag} must be a finite number, got '${raw}'.`);
  if (integer && !Number.isInteger(value)) throw new Error(`--${flag} must be an integer, got '${raw}'.`);
  if (minExclusive ? value <= min : value < min || value > max) {
    if (Number.isFinite(min) && Number.isFinite(max) && !minExclusive) {
      throw new Error(`--${flag} must be between ${min} and ${max}.`);
    }
    if (minExclusive ? value <= min : value < min) {
      throw new Error(`--${flag} must be ${minExclusive ? '>' : '>='} ${min}, got '${raw}'.`);
    }
    throw new Error(`--${flag} must be <= ${max}, got '${raw}'.`);
  }
  return value;
}

/**
 * Parses and validates a boolean CLI option from a `values` map.
 */
export function parseBooleanOption(values, name, defaultValue = false) {
  const raw = values[name];
  if (raw === undefined) return defaultValue;
  if (typeof raw !== 'boolean') {
    throw new Error(`Option --${name} must be a boolean, got ${typeof raw}.`);
  }
  return raw;
}

/**
 * Parses and validates a numeric CLI option from a `values` map.
 */
export function parseNumericOption(
  values,
  name,
  { defaultValue, min = -Infinity, max = Infinity, integer = false, minExclusive = false } = {},
) {
  const raw = values[name];
  if (raw === undefined) return defaultValue;
  if (typeof raw !== 'number' && typeof raw !== 'string') {
    throw new Error(`Option --${name} must be a finite number, got ${typeof raw}.`);
  }
  const trimmed = String(raw).trim();
  if (!trimmed) {
    throw new Error(`Option --${name} requires a non-empty value.`);
  }
  const num = Number(trimmed);
  if (!Number.isFinite(num)) {
    throw new Error(`Option --${name} must be a finite number, got '${raw}'.`);
  }
  if (integer && !Number.isInteger(num)) {
    throw new Error(`Option --${name} must be an integer, got '${raw}'.`);
  }
  if (minExclusive ? num <= min : num < min) {
    throw new Error(`Option --${name} must be ${minExclusive ? '>' : '>='} ${min}, got '${raw}'.`);
  }
  if (num > max) {
    throw new Error(`Option --${name} must be <= ${max}, got '${raw}'.`);
  }
  return num;
}

/**
 * Parses and validates a string CLI option from a `values` map with an optional allowlist.
 */
export function parseStringOption(values, name, { defaultValue = '', allowed = null, caseInsensitive = false } = {}) {
  const raw = values[name];
  if (raw === undefined) return defaultValue;
  if (typeof raw !== 'string') {
    throw new Error(`Option --${name} must be a string, got ${typeof raw}.`);
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error(`Option --${name} requires a non-empty value.`);
  }
  if (allowed) {
    const match = caseInsensitive
      ? allowed.find((item) => item.toLowerCase() === trimmed.toLowerCase())
      : allowed.find((item) => item === trimmed);
    if (match === undefined) {
      throw new Error(`Option --${name} must be one of ${allowed.join(', ')}, got '${raw}'.`);
    }
    return match;
  }
  return trimmed;
}

/**
 * Parses a strict finite number from either a number or non-empty numeric string.
 */
export function parseStrictNumber(raw, label) {
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw)) throw new Error(`${label} must be a finite number, got "${raw}".`);
    return raw;
  }
  if (typeof raw !== 'string' || raw.trim() === '') {
    throw new Error(`${label} must be a finite number, got "${raw}".`);
  }
  const value = Number(raw.trim());
  if (!Number.isFinite(value)) {
    throw new Error(`${label} must be a finite number, got "${raw}".`);
  }
  return value;
}

/**
 * Resolves the `offline` boolean flag against `NEURODESK_OFFLINE=1`, refusing an explicit
 * `offline: false` when `NEURODESK_OFFLINE=1` is active.
 */
export function resolveOfflineOption(opts, { envOffline = process.env.NEURODESK_OFFLINE === '1' } = {}) {
  let offline = envOffline;
  if (opts && Object.hasOwn(opts, 'offline') && opts.offline !== undefined) {
    const explicit = parseBooleanFlag(opts.offline, 'offline');
    if (envOffline && explicit === false) {
      throw new Error('Cannot set offline: false while NEURODESK_OFFLINE=1 is active.');
    }
    offline = envOffline || explicit;
  }
  return offline;
}

/** Validates optional `--cache-dir` passed to `self-check` or `download-models`. */
export function validateCacheDir(cacheDir) {
  if (cacheDir === undefined) return undefined;
  if (typeof cacheDir !== 'string' || !cacheDir.trim()) {
    throw new Error('cacheDir must be a non-empty path.');
  }
  return resolve(cacheDir);
}

/** Guards against accidentally omitting OUTPUT_DIR so the last input file is not created as a directory. */
export function assertOutputDirNotInputFile(outputDir, pattern = DEFAULT_LIKELY_INPUT_FILE_RE) {
  if (typeof outputDir !== 'string' || !outputDir.trim()) return;
  const base = basename(outputDir.trim());
  if (pattern.test(base)) {
    throw new Error(
      `Output directory '${outputDir}' looks like an input file name. Provide a new or empty output directory as the final argument.`,
    );
  }
}

/** Rejects duplicate input file paths (after resolving) to prevent double-counting reads. */
export function assertDistinctPaths(paths, label = 'Input') {
  const seen = new Set();
  for (const p of paths) {
    const resolved = resolve(String(p));
    if (seen.has(resolved)) {
      throw new Error(`Duplicate ${label.toLowerCase()} path '${p}'. Pass each input file once.`);
    }
    seen.add(resolved);
  }
}

/** Emits each warning string to `onLog` prefixed with `Warning: `. */
export function logWarnings(warnings, onLog) {
  if (!Array.isArray(warnings) || typeof onLog !== 'function') return;
  for (const warning of warnings) {
    if (warning) onLog(`Warning: ${warning}`);
  }
}

/** Formula-injection-safe CSV text cell escaping (trims leading whitespace before checking =/+/-/@). */
export function csvTextCell(value) {
  const s = value === null || value === undefined ? '' : String(value);
  const trimmed = s.trimStart();
  const safe = /^[=+\-@\t\r]/.test(trimmed) ? `'${s}` : s;
  return /[",\r\n]/.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe;
}

/**
 * Formats a declarative `OPTIONS` metadata object into aligned CLI `--help` lines.
 */
export function formatOptionsHelp(
  optionsSchema,
  { stringPlaceholder = 'PATH', numberPlaceholder = 'N' } = {},
) {
  return Object.entries(optionsSchema)
    .map(([key, option]) => {
      const placeholder = typeof stringPlaceholder === 'function'
        ? stringPlaceholder(key, option)
        : stringPlaceholder;
      const value = option.type === 'boolean'
        ? ''
        : option.enum
          ? ` ${option.enum.join('|')}`
          : option.type === 'string'
            ? ` ${option.placeholder ?? placeholder}`
            : ` ${option.placeholder ?? numberPlaceholder}`;
      const flag = `  --${optionName(key, optionsSchema)}${value}`;
      const fallback = option.default === undefined || option.type === 'boolean' ? '' : ` Default ${option.default}.`;
      return `${flag}\n      ${option.description}${fallback}`;
    })
    .join('\n');
}

/**
 * Converts a declarative `OPTIONS` metadata object into `node:util` `parseArgs` options.
 */
export function buildParseArgsOptions(optionsSchema, extra = {}) {
  return {
    help: { type: 'boolean', short: 'h' },
    ...extra,
    ...Object.fromEntries(
      Object.entries(optionsSchema).map(([key, option]) => [
        optionName(key, optionsSchema),
        {
          type: option.type === 'boolean' ? 'boolean' : 'string',
          ...(option.short ? { short: option.short } : {}),
          ...(option.multiple ? { multiple: true } : {}),
        },
      ]),
    ),
  };
}

/**
 * Builds the canonical structured `self-check` JSON payload shared across Neurodesk CLIs.
 */
export function formatSelfCheckReport({
  ok = true,
  packageJson = null,
  includeOk = true,
  includePackage = false,
  includeVersion = false,
  extra = {},
} = {}) {
  return {
    ...(includeOk ? { ok } : {}),
    ...(includePackage && packageJson?.name ? { package: packageJson.name } : {}),
    ...(includeVersion && packageJson?.version ? { version: packageJson.version } : {}),
    platform: process.platform,
    arch: process.arch,
    node: process.version,
    executable: process.execPath,
    ...extra,
  };
}

/**
 * Reusable `bin/*.js` dispatcher handling `--help`, `--version`, `self-check`,
 * `download-models`, and the primary command with consistent exit code handling.
 */
export async function runCli({
  argv = process.argv.slice(2),
  options = {},
  help = '',
  version = null,
  onSelfCheck = null,
  onDownloadModels = null,
  onRun,
  onError = null,
  allowPositionals = true,
  strict = true,
} = {}) {
  try {
    const { values, positionals } = parseArgs({
      args: argv,
      allowPositionals,
      strict,
      options: {
        help: { type: 'boolean', short: 'h' },
        ...(version ? { version: { type: 'boolean', short: 'v' } } : {}),
        ...options,
      },
    });
    const [command] = positionals;
    if (values.help) {
      console.log(typeof help === 'function' ? help() : help);
      return;
    }
    if (version && values.version) {
      console.log(typeof version === 'function' ? version() : version);
      return;
    }
    if (command === 'self-check' && onSelfCheck) {
      await onSelfCheck({ values, positionals });
      return;
    }
    if (command === 'download-models' && onDownloadModels) {
      await onDownloadModels({ values, positionals });
      return;
    }
    await onRun({ values, positionals });
  } catch (error) {
    if (onError) {
      onError(error);
    } else {
      console.error(error?.message ?? String(error));
    }
    process.exitCode = 1;
  }
}
