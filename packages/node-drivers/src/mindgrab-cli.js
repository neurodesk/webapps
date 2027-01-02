// The command line of the native brainchop-mindgrab (brainchop-core), limited to the
// options the CPU WebAssembly build runs, plus the isomorphic MindGrab pipeline argv driver.
// Usage errors read as the native ones do. (Pure JS; no Node built-ins.)

export class UsageError extends Error {}

// Native options the Node driver does not pass to the module. -cpu sets a thread
// count; the driver always runs one thread per core.
const UNSUPPORTED = new Set(['--crop', '--export-classes', '-cpu']);

/**
 * Split argv (including argv[0]) into declared options (with fixed or Infinity arity)
 * and positional arguments, rejecting undeclared flags.
 */
export function parseDeclaredArgv(argv, arity) {
  const opts = new Map();
  const pos = [];
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i];
    if (a in arity) {
      const n = arity[a] === Infinity ? argv.length - i - 1 : arity[a];
      const vals = argv.slice(i + 1, i + 1 + n);
      if (vals.length < n) throw new Error(`${argv[0]}: ${a} needs ${n} value(s)`);
      opts.set(a, [...(opts.get(a) ?? []), vals]);
      i += n;
    } else if (a.startsWith('-')) {
      throw new Error(`${argv[0]}: option ${a} is not supported in the browser`);
    } else {
      pos.push(a);
    }
  }
  const one = (k) => opts.get(k)?.at(-1);
  return { opts, pos, one, has: (k) => opts.has(k) };
}

/**
 * Pipeline driver for `brainchop-mindgrab` / `brainchop-mindmap` over an in-memory `files`
 * store (`{ bytes, put }`), backed by either `@brainchop/core`'s browser wrapper or
 * `@neurodesk/node-drivers/mindgrab`'s CPU driver (`{ segment, segmentTissues }`).
 */
export function createMindgrabDriver({ segment, segmentTissues }, options = {}, { encodeFor } = {}) {
  const arity = { '-backend': 1, '-cpu': 1, '-o': 1, '--mask': 1, '--pve': 0 };
  const encode = encodeFor ?? (async (path, bytes) => {
    const isGzip = bytes.length > 1 && bytes[0] === 0x1f && bytes[1] === 0x8b;
    if (!path.endsWith('.gz') || isGzip) return bytes;
    const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream('gzip'));
    return new Uint8Array(await new Response(stream).arrayBuffer());
  });
  return async (argv, { files }) => {
    const a = parseDeclaredArgv(argv, arity);
    const [input] = a.pos;
    const out = a.one('-o')?.[0];
    if (!input || !out || a.pos.length !== 1) throw new Error(`${argv[0]}: expected -o OUT and one input`);
    const bytes = await files.bytes(input);
    const gzipOutput = out.endsWith('.gz');
    if (argv[0] === 'brainchop-mindmap') {
      if (!a.has('--pve')) throw new Error('brainchop-mindmap: only --pve is supported in the browser');
      const { tissues } = await segmentTissues(bytes, { ...options, model: 'mindmap', gzipOutput });
      const stem = out.replace(/\.nii(\.gz)?$/, '');
      for (const t of ['gm', 'wm', 'csf']) files.put(`${stem}_${t}${out.slice(stem.length)}`, new Uint8Array(tissues[t]));
    } else {
      const mask = a.one('--mask')?.[0];
      const r = await segment(bytes, { ...options, model: 'mindgrab', mask: Boolean(mask), gzipOutput });
      files.put(out, new Uint8Array(r.image));
      if (mask) files.put(mask, await encode(mask, new Uint8Array(r.mask)));
    }
    return { code: 0, stdout: '', stderr: '' };
  };
}

/**
 * @param {string[]} argv the arguments after the program name
 * @returns {{ help: true } | { version: true } | { help: false, version: false, input: string, output: string, mask?: string, borderMm?: number, ct: boolean, comply: boolean, noTurbo?: boolean }}
 */
export function parseMindgrabArgs(argv) {
  const parsed = { help: false, version: false, output: 'output.nii.gz', ct: false, comply: false };
  const inputs = [];
  const value = (i, name) => {
    if (i >= argv.length) throw new UsageError(`${name} requires a value`);
    return argv[i];
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') return { help: true };
    else if (arg === '-v' || arg === '--version') return { version: true };
    else if (arg === '-o' || arg === '--output') parsed.output = value(++i, arg);
    else if (arg === '--ct') parsed.ct = true;
    else if (arg === '--comply') parsed.comply = true;
    else if (arg === '--no-turbo') parsed.noTurbo = true;
    else if (arg === '--mask') {
      // An optional value, as in the native parser: the next argument is the path unless it is an option.
      parsed.mask = i + 1 < argv.length && !argv[i + 1].startsWith('-') ? argv[++i] : 'mask.nii.gz';
    } else if (arg === '--border') {
      const mm = value(++i, arg);
      if (!/^\d+$/.test(mm)) throw new UsageError('--border expects a nonnegative integer');
      parsed.borderMm = Number(mm);
    } else if (arg === '-backend' || arg === '--backend') {
      const backend = value(++i, arg);
      if (backend !== 'auto' && backend !== 'cpu') throw new UsageError(`backend '${backend}' is not available; this build runs only the cpu backend`);
    } else if (UNSUPPORTED.has(arg)) {
      throw new UsageError(`${arg} is not supported by the Node CPU build`);
    } else if (arg.startsWith('-') && arg !== '-') {
      throw new UsageError(`unrecognized argument '${arg}'`);
    } else inputs.push(arg);
  }
  if (inputs.length === 0) throw new UsageError('no input image given');
  if (inputs.length > 1) throw new UsageError('only one input is currently supported');
  return { ...parsed, input: inputs[0] };
}

export function mindgrabHelp(version, { packageName = '@brainchop/core', supportsNoTurbo = packageName === '@brainchop/core' } = {}) {
  const usageFlags = supportsNoTurbo
    ? '[--mask [PATH]] [--border MM] [--no-turbo] [-backend auto|cpu] input'
    : '[--mask [PATH]] [--border MM] [-backend auto|cpu] input';
  const noTurboLine = supportsNoTurbo
    ? '  --no-turbo            Exact CPU instead of approximate default\n'
    : '';
  return `usage: brainchop-mindgrab [-h] [-v] [-o OUTPUT] [--ct] [--comply]
                          ${usageFlags}

BrainChop mindgrab: skull stripping in any modality (v${version})
Node CPU build of ${packageName} ${version} (@neurodesk/node-drivers)

positional arguments:
  input                 Input NIfTI file (.nii or .nii.gz)

options:
  -h, --help            show this help message and exit
  -v, --version         show the version and exit
  -o OUTPUT, --output OUTPUT
                        Output path (default: output.nii.gz)
  --ct                  CT scan: convert Hounsfield to Cormack units
  --comply              Insert compliance transform before conform
  --mask [PATH]         Save binary brain mask (default: mask.nii.gz)
  --border MM           Grow mask border in mm (default: 0)
${noTurboLine}  -backend NAME, --backend NAME
                        Select auto|cpu

Outputs ending in .gz are gzipped. Set BRAINCHOP_MINDGRAB_PACKAGE to the directory
of an installed ${packageName} to use it instead of the one Node resolves.

Examples:
  brainchop-mindgrab input.nii.gz -o output.nii.gz
  brainchop-mindgrab input.nii.gz --ct --mask brain_mask.nii.gz`;
}
