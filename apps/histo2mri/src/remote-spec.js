// The `histo2mri` job of the remote compute protocol (docs/architecture/remote-compute-protocol.md,
// "Job specification: histo2mri"): spec validation, the `histo2mri register` and
// `histo2mri preprocess-mri` argv the server runs, and the progress mapping of their console lines.
// Shared constants and output tables live in remote-spec.json and are embedded by
// exes/compute-server/src/tools/histo2mri/mod.rs. DOM-free.
//
// Pixel size and mounting are never defaulted: a wrong pixel size silently rescales every
// cleanslide filter and a wrong flip registers plausibly onto the wrong side.

import specData from './remote-spec.json' with { type: 'json' };

export const HISTO2MRI_SPEC = Object.freeze(specData);
/** The Neurodesk container the server runs. Single source of truth: remote-spec.json. */
export const HISTO2MRI_IMAGE = specData.image;
/** histo2mri release inside HISTO2MRI_IMAGE. */
export const HISTO2MRI_VERSION = specData.version;
export const HISTO2MRI_COMMANDS = Object.freeze([...specData.commands]);
export const REMOTE_ORIENTATIONS = Object.freeze([...specData.orientations]);
/** `none` maps to histo2mri's empty --flip. */
export const REMOTE_FLIPS = Object.freeze([...specData.flips]);
export const REMOTE_PROFILES = Object.freeze([...specData.profiles]);
export const MAX_PIXEL_SIZE_UM = specData.maxPixelSizeUm;
export const RANSAC_SAMPLE_SIZE_RANGE = Object.freeze([...specData.ransacSampleSizeRange]);
/** Output prefix inside the job's out/: histo2mri writes `section_*`. */
export const OUTPUT_PREFIX = specData.outputPrefix;
export const PARTS = Object.freeze([...specData.parts]);
/** Parts of `preprocess-mri`: the raw T1w only. */
export const PREPROCESS_PARTS = Object.freeze([...specData.preprocessParts]);
/** Progress of a register job once cleanslide cleaned the slide / the MRI is prepared. */
export const CLEANED_PROGRESS = specData.progress.cleaned;
export const PREPARED_PROGRESS = specData.progress.prepared;
export const CLEANED_PREPARED_PROGRESS = specData.progress.cleanedPrepared;
/** `preprocess-mri --verbose` stages (`    PREFIX: stage`) and their progress. */
export const PREPROCESS_STAGES = Object.freeze(specData.progress.preprocessStages);
/** The steps histo2mri prints as `[k/N] name` with --verbose (pipeline._STEPS). */
export const HISTO2MRI_STEPS = Object.freeze([...specData.steps]);

const OPTION_KEYS = specData.optionKeys;
const TRANSFORM = specData.outputs.transform;
const CLEANSLIDE_QC = specData.outputs.cleanslideQc;
const QC = specData.outputs.qc;
const CLEANSLIDE = specData.outputs.cleanslide;
const LOG = specData.outputs.log;
const MRI_QC = specData.outputs.mriQc;
/** What `--preprocess-mri` / `preprocess-mri` write, required when the MRI is prepared. */
export const PREPARED_MRI_OUTPUTS = Object.freeze([...specData.outputs.preparedMri]);

/** The outputs a validated job lists, in order, with the file histo2mri writes for each. */
export function histo2mriOutputs(validated) {
  if (validated.command === 'preprocess-mri') return [...PREPARED_MRI_OUTPUTS, MRI_QC, LOG];
  const cleanslide = validated.options.cleanslide === true;
  const prepared = validated.options.preprocessMri === true;
  return [
    TRANSFORM,
    ...(cleanslide ? CLEANSLIDE_QC : []),
    ...(prepared ? [MRI_QC] : []),
    ...QC,
    ...(cleanslide ? CLEANSLIDE : []),
    ...(prepared ? PREPARED_MRI_OUTPUTS : []),
    LOG,
  ];
}

/** True when the bytes start with a TIFF (II*\0, MM\0*) or BigTIFF (II+\0, MM\0+) magic. */
export function isTiff(bytes) {
  if (!bytes || bytes.length < 4) return false;
  const [a, b, c, d] = bytes;
  return (a === 0x49 && b === 0x49 && ((c === 0x2a && d === 0) || (c === 0x2b && d === 0)))
    || (a === 0x4d && b === 0x4d && c === 0 && (d === 0x2a || d === 0x2b));
}

const isFiniteNumber = (value) => typeof value === 'number' && Number.isFinite(value);
const pixelSize = (value) => isFiniteNumber(value) && value > 0 && value <= MAX_PIXEL_SIZE_UM;
const isInteger = (value) => isFiniteNumber(value) && Number.isInteger(value);

function choice(options, key, choices) {
  if (!(key in options)) return undefined;
  if (typeof options[key] !== 'string' || !choices.includes(options[key])) throw new Error(`options.${key} must be one of ${choices.join(', ')}`);
  return options[key];
}

/**
 * Validates a histo2mri spec against the received part names (and, when given, the parts'
 * bytes for the format checks) and returns `{ tool, command, options, inputs }`.
 * Throws an Error whose message is the invalid-spec reason.
 * @param {object} spec
 * @param {string[]} parts Received multipart part names.
 * @param {Record<string, Uint8Array>} [files] Part bytes by name: checks TIFF magic.
 */
export function validateHisto2mriSpec(spec, parts, files = null) {
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) throw new Error('spec must be a JSON object');
  for (const key of Object.keys(spec)) {
    if (!['tool', 'command', 'options'].includes(key)) throw new Error(`unknown field '${key}'`);
  }
  if (spec.tool !== specData.tool) throw new Error(`tool must be ${specData.tool}`);
  if (!HISTO2MRI_COMMANDS.includes(spec.command)) throw new Error('command must be register or preprocess-mri');
  const raw = spec.options;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('options must be an object');
  if (spec.command === 'preprocess-mri') {
    const [key] = Object.keys(raw);
    if (key !== undefined) throw new Error(`preprocess-mri takes no options; unknown option '${key}'`);
    for (const name of parts) {
      if (!PREPROCESS_PARTS.includes(name)) throw new Error(`unexpected part '${name}'`);
    }
    if (!parts.includes('mri')) throw new Error("part 'mri' is required");
    return { tool: specData.tool, command: spec.command, options: {} };
  }
  for (const key of Object.keys(raw)) {
    if (!OPTION_KEYS.includes(key)) throw new Error(`unknown option '${key}'`);
  }
  const required = (key) => {
    if (!(key in raw)) throw new Error(`options.${key} is required`);
    return raw[key];
  };
  required('orientation');
  const orientation = choice(raw, 'orientation', REMOTE_ORIENTATIONS);
  const sizeError = `options.pixelSizeUm must be a number or [x, y] of numbers in (0, ${MAX_PIXEL_SIZE_UM}] µm`;
  const sizeValue = required('pixelSizeUm');
  let sizes;
  if (Array.isArray(sizeValue) && sizeValue.length === 2 && sizeValue.every(pixelSize)) sizes = [...sizeValue];
  else if (pixelSize(sizeValue)) sizes = [sizeValue];
  else throw new Error(sizeError);
  const rotation = required('rotation');
  if (!isFiniteNumber(rotation) || rotation < -360 || rotation > 360) throw new Error('options.rotation must be a number of degrees in [-360, 360]');
  required('flip');
  const flip = choice(raw, 'flip', REMOTE_FLIPS);
  if ('cleanslide' in raw && typeof raw.cleanslide !== 'boolean') throw new Error('options.cleanslide must be a boolean');
  const cleanslide = raw.cleanslide === true;
  if (cleanslide && sizes.length === 2 && sizes[0] !== sizes[1]) throw new Error('cleanslide needs square pixels: options.pixelSizeUm must be one value');
  let threshold;
  if ('backgroundThreshold' in raw) {
    if (!cleanslide) throw new Error('options.backgroundThreshold only applies with options.cleanslide');
    const value = raw.backgroundThreshold;
    if (value === 'auto') threshold = 'auto';
    else if (isInteger(value) && value >= 0 && value <= 255) threshold = value;
    else throw new Error('options.backgroundThreshold must be "auto" or an integer in [0, 255]');
  }
  if ('preprocessMri' in raw && typeof raw.preprocessMri !== 'boolean') throw new Error('options.preprocessMri must be a boolean');
  const preprocessMri = raw.preprocessMri === true;
  const profile = choice(raw, 'profile', REMOTE_PROFILES);
  let ransac;
  if ('ransacSampleSize' in raw) {
    const [min, max] = RANSAC_SAMPLE_SIZE_RANGE;
    ransac = raw.ransacSampleSize;
    if (!isInteger(ransac) || ransac < min || ransac > max) throw new Error(`options.ransacSampleSize must be an integer in [${min}, ${max}]`);
  }

  for (const name of parts) {
    if (!PARTS.includes(name)) throw new Error(`unexpected part '${name}'`);
  }
  const need = (name) => {
    if (!parts.includes(name)) throw new Error(`part '${name}' is required`);
  };
  need('mri');
  if (preprocessMri && parts.includes('mri_mask')) throw new Error("MRI preprocessing makes the brain mask; do not send 'mri_mask'");
  if (!preprocessMri && !parts.includes('mri_mask')) throw new Error("part 'mri_mask' is required (required unless options.preprocessMri)");
  need('histo');
  if (cleanslide && parts.includes('histo_mask')) throw new Error("cleanslide makes the tissue mask; do not send 'histo_mask'");
  if (!cleanslide && !parts.includes('histo_mask')) throw new Error("part 'histo_mask' is required (required unless options.cleanslide)");
  if (files) {
    for (const name of ['histo', 'histo_mask']) {
      if (files[name] && !isTiff(files[name])) throw new Error(`part '${name}' is not a TIFF or BigTIFF file`);
    }
  }

  const options = { orientation, pixelSizeUm: sizes.length === 1 ? sizes[0] : sizes, rotation, flip };
  if ('cleanslide' in raw) options.cleanslide = cleanslide;
  if (threshold !== undefined) options.backgroundThreshold = threshold;
  if ('preprocessMri' in raw) options.preprocessMri = preprocessMri;
  if (profile !== undefined) options.profile = profile;
  if (ransac !== undefined) options.ransacSampleSize = ransac;
  return { tool: specData.tool, command: spec.command, options };
}

/** Shortest round-trip form, as the Rust server writes it (`4`, `0.5`, `-90`; never `-0`). */
function numberText(value) {
  return value === 0 ? '0' : String(value);
}

/**
 * The `histo2mri register` or `histo2mri preprocess-mri` argv for a validated spec.
 * @param {ReturnType<typeof validateHisto2mriSpec>} validated
 * @param {Record<string, string>} fileNames Stored file name per part (`mri` → `mri.nii.gz`).
 */
export function histo2mriArgv(validated, fileNames, { inputDir = '/job/in', outputDir = '/job/out' } = {}) {
  const { options } = validated;
  const input = (part) => `${inputDir}/${fileNames[part]}`;
  const output = `${outputDir}/${OUTPUT_PREFIX}`;
  if (validated.command === 'preprocess-mri') return ['histo2mri', 'preprocess-mri', '--mri', input('mri'), '-o', output, '--verbose'];
  const argv = ['histo2mri', 'register', '--histo', input('histo')];
  if (!options.cleanslide) argv.push('--histo-mask', input('histo_mask'));
  argv.push('--mri', input('mri'));
  if (!options.preprocessMri) argv.push('--mri-mask', input('mri_mask'));
  argv.push(
    '-o', output,
    '--orientation', options.orientation,
    '--histo-pixel-size', ...[options.pixelSizeUm].flat().map(numberText),
    '--rotation', numberText(options.rotation),
  );
  if (options.flip !== 'none') argv.push('--flip', options.flip);
  if (options.cleanslide) {
    argv.push('--cleanslide');
    if (options.backgroundThreshold !== undefined) argv.push('--cleanslide-background-threshold', String(options.backgroundThreshold));
  }
  if (options.preprocessMri) argv.push('--preprocess-mri');
  if (options.profile !== undefined) argv.push('--profile', options.profile);
  if (options.ransacSampleSize !== undefined) argv.push('--ransac-sample-size', String(options.ransacSampleSize));
  argv.push('--save-roi-qc', '--verbose');
  return argv;
}

const PYTHON_LOG = /^(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d) \[([A-Z]+)\] (.*)$/;
const RANK = { info: 0, warning: 1, error: 2 };
const PY_IDENT = /^[A-Za-z_][A-Za-z0-9_]*$/;
const PY_EXCEPTION_SUFFIX = /^.+?(?:Error|Exception|Interrupt|Exit)$/;

function isPythonException(line) {
  const colon = line.indexOf(':');
  const name = colon === -1 ? line : line.slice(0, colon);
  const parts = name.split('.');
  if (!parts.every((part) => PY_IDENT.test(part))) return false;
  if (parts.length > 1) return /^[A-Z]/.test(parts.at(-1));
  return name === 'Exception' || PY_EXCEPTION_SUFFIX.test(name);
}

function pythonLevel(name) {
  if (name === 'WARNING' || name === 'WARN') return 'warning';
  if (name === 'ERROR' || name === 'CRITICAL' || name === 'FATAL') return 'error';
  return 'info';
}

const capitalized = (text) => text.charAt(0).toUpperCase() + text.slice(1);

/**
 * Level and progress of one console line of `histo2mri register --verbose` or
 * `histo2mri preprocess-mri --verbose` (protocol: "Progress mapping for histo2mri").
 * `progress` is `[fraction, stage]` or null.
 * @param {{ command?: string, options: { cleanslide?: boolean, preprocessMri?: boolean } }} validated
 * @param {string} line
 */
export function parseHisto2mriLogLine(validated, line) {
  const trimmed = String(line).replace(/\s+$/, '');
  const match = trimmed.match(PYTHON_LOG);
  const message = match ? match[3] : trimmed;
  const text = message.replace(/^\s+/, '');
  let level = 'info';
  if (
    /^(ERROR|CRITICAL) /.test(text)
    || text.startsWith('Traceback')
    || text.includes(' ... FAILED (')
    || (!match && !/^\s/.test(message) && isPythonException(message))
  ) level = 'error';
  else if (text.startsWith('WARNING ')) level = 'warning';
  if (match && RANK[pythonLevel(match[2])] > RANK[level]) level = pythonLevel(match[2]);
  const stage = PREPROCESS_STAGES.find(([name]) => {
    if (!text.endsWith(name)) return false;
    const head = text.slice(0, text.length - name.length);
    return head.length > 2 && head.endsWith(': ');
  });
  let progress = null;
  if (validated?.command === 'preprocess-mri') {
    if (text.endsWith(' ... RUNNING')) progress = [0.01, 'Preparing the MRI'];
    else if (text.includes(' ... DONE (')) progress = [1, 'Finished'];
    else if (stage) progress = [stage[1], capitalized(stage[0])];
    return { level, progress };
  }
  const cleanslide = validated?.options?.cleanslide === true;
  const preprocessMri = validated?.options?.preprocessMri === true;
  const cleaned = cleanslide ? CLEANED_PROGRESS : 0.01;
  const prepared = preprocessMri ? (cleanslide ? CLEANED_PREPARED_PROGRESS : PREPARED_PROGRESS) : cleaned;
  const base = cleanslide || preprocessMri ? prepared : 0.02;
  if (text.endsWith(' ... RUNNING')) progress = [0.01, cleanslide ? 'Cleaning with cleanslide' : preprocessMri ? 'Preparing the MRI' : 'Starting'];
  else if (text.includes(' ... cleaned with cleanslide')) progress = [CLEANED_PROGRESS, preprocessMri ? 'Preparing the MRI' : 'Cleaned with cleanslide'];
  else if (text.includes(' ... prepared the MRI')) progress = [prepared, 'Prepared the MRI'];
  else if (text.includes(' ... DONE (')) progress = [1, 'Finished'];
  else if (stage && preprocessMri) progress = [cleaned + (prepared - cleaned) * stage[1], capitalized(stage[0])];
  else {
    const step = text.match(/^\[(\d+)\/(\d+)\] (.+)$/);
    if (step) {
      const k = Number(step[1]);
      const n = Number(step[2]);
      const name = step[3].trim();
      if (k >= 1 && k <= n && name) progress = [base + ((0.97 - base) * (k - 1)) / n, name];
    }
  }
  return { level, progress };
}
