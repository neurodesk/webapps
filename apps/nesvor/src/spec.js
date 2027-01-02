// The nesvor job specification: protocol presets, validation shared with the
// reference server and exes/compute-server/src/tools/nesvor.rs via spec.json.
// Contract: docs/architecture/remote-compute-protocol.md.

import specData from './spec.json' with { type: 'json' };

export const NESVOR_SPEC = Object.freeze(specData);
export const NESVOR_IMAGE = specData.image;
export const NESVOR_VERSION = specData.version;
export const NESVOR_SIMG_NAME = specData.simgName;
export const NESVOR_SIMG_URL = specData.simgUrl;
export const REGISTRATIONS = Object.freeze([...specData.registrations]);

export const DEFAULT_OPTIONS = Object.freeze(
  Object.fromEntries(specData.options.map(opt => [opt.name, opt.default])),
);

const OPTION_BY_NAME = new Map(specData.options.map(opt => [opt.name, opt]));

/** Upstream quick-start recipes, in the order shown in the protocol select. */
export const PRESETS = Object.freeze(
  specData.presets.map(preset => ({
    id: preset.id,
    label: preset.label,
    description: preset.description,
    options: preset.overrides ? { ...DEFAULT_OPTIONS, ...preset.overrides } : null,
  })),
);

export function presetOptions(id) {
  const preset = PRESETS.find(item => item.id === id);
  if (!preset) throw new Error(`Unknown protocol ${id}`);
  return preset.options ? { ...preset.options } : null;
}

function isFinitePositive(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

/**
 * Validate a job spec against the received multipart part names. Returns the
 * spec with every option filled in. Throws an Error whose message names the
 * first problem; both servers answer that message as `invalid-spec`.
 */
export function validateNesvorSpec(spec, receivedParts = []) {
  if (!spec || typeof spec !== 'object') throw new Error('spec must be an object');
  if (spec.tool !== specData.tool) throw new Error(`tool must be "${specData.tool}"`);
  if (!specData.commands.includes(spec.command)) throw new Error(`command must be "${specData.commands[0]}"`);
  if (!Array.isArray(spec.stacks) || spec.stacks.length < 1 || spec.stacks.length > specData.maxStacks) {
    throw new Error(`stacks must list 1 to ${specData.maxStacks} stacks`);
  }
  const parts = new Set(receivedParts);
  const seen = new Set();
  const stacks = spec.stacks.map((stack, index) => {
    if (!stack || typeof stack !== 'object') throw new Error(`stacks[${index}] must be an object`);
    if (typeof stack.file !== 'string' || !parts.has(stack.file)) throw new Error(`stacks[${index}].file must name an uploaded part`);
    if (seen.has(stack.file)) throw new Error(`stacks[${index}].file ${stack.file} is used twice`);
    seen.add(stack.file);
    if (!isFinitePositive(stack.thickness) || stack.thickness > specData.maxThickness) {
      throw new Error(`stacks[${index}].thickness must be in (0, ${specData.maxThickness}]`);
    }
    if (stack.mask !== undefined) {
      if (typeof stack.mask !== 'string' || !parts.has(stack.mask)) throw new Error(`stacks[${index}].mask must name an uploaded part`);
      if (seen.has(stack.mask)) throw new Error(`stacks[${index}].mask ${stack.mask} is used twice`);
      seen.add(stack.mask);
    }
    const entry = { file: stack.file, thickness: stack.thickness };
    if (stack.mask !== undefined) entry.mask = stack.mask;
    return entry;
  });
  const maskCount = stacks.filter(stack => stack.mask !== undefined).length;
  if (maskCount !== 0 && maskCount !== stacks.length) throw new Error('supply masks for every stack or none');
  const options = { ...DEFAULT_OPTIONS };
  const given = spec.options ?? {};
  if (typeof given !== 'object' || Array.isArray(given)) throw new Error('options must be an object');
  for (const [key, value] of Object.entries(given)) {
    const def = OPTION_BY_NAME.get(key);
    if (!def) throw new Error(`unknown option ${key}`);
    if (def.kind === 'choice') {
      if (!REGISTRATIONS.includes(value)) throw new Error(`registration must be one of ${REGISTRATIONS.join(', ')}`);
    } else if (def.kind === 'bool') {
      if (typeof value !== 'boolean') throw new Error(`${key} must be a boolean`);
    } else {
      if (typeof value !== 'number' || !Number.isFinite(value) || value < def.min || value > def.max) {
        throw new Error(`${key} must be a number in [${def.min}, ${def.max}]`);
      }
      if (def.kind === 'integer' && !Number.isInteger(value)) throw new Error(`${key} must be an integer`);
    }
    options[key] = value;
  }
  return { tool: specData.tool, command: spec.command, stacks, options };
}

function inputPath(name, gzipped = true) {
  return `/job/in/${name}.nii${gzipped ? '.gz' : ''}`;
}

function number(value) {
  return Number.isInteger(value) ? `${value}.0` : String(value);
}

/** Most points of the volume that NeSVoR samples at once; see `nesvorArgv`. */
const MAX_INFERENCE_BATCH_SIZE = specData.maxInferenceBatchSize;

/**
 * The argv after `nesvor` for a validated spec. `gzipped` tells which parts
 * arrived gzipped so the file names match what the server stored. `cpu` is the
 * server's `--cpu` mode. The server never passes `--output-json`: NeSVoR 0.5.0
 * cannot write that record and fails after it has written the volume. It limits
 * the inference batch, which is 8 times the training batch if left to NeSVoR and
 * then runs out of GPU memory with the default settings.
 */
export function nesvorArgv(validated, gzipped = () => true, { cpu = false } = {}) {
  const { stacks, options } = validated;
  const argv = [validated.command, '--input-stacks', ...stacks.map(stack => inputPath(stack.file, gzipped(stack.file)))];
  const everyMask = stacks.every(stack => stack.mask);
  if (everyMask) argv.push('--stack-masks', ...stacks.map(stack => inputPath(stack.mask, gzipped(stack.mask))));
  argv.push('--thicknesses', ...stacks.map(stack => number(stack.thickness)));
  argv.push('--output-volume', `/job/out/${specData.outputs[0].name}`);
  for (const def of specData.options) {
    const value = options[def.name];
    if (value === undefined) continue;
    if (def.kind === 'bool') {
      if (value) argv.push(def.flag);
    } else if (def.kind === 'number') {
      argv.push(def.flag, number(value));
    } else {
      argv.push(def.flag, String(value));
    }
  }
  argv.push(
    '--inference-batch-size', String(Math.min(8 * options.batchSize, MAX_INFERENCE_BATCH_SIZE)),
    '--verbose', '1',
  );
  if (cpu) argv.push('--device', '-1');
  return argv;
}

/** True when the masks can be passed to nesvor (one per stack). */
export function masksComplete(stacks) {
  return stacks.length > 0 && stacks.every(stack => stack.mask);
}
