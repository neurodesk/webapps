import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { availableParallelism } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { checkSupport, register } from '@fireants/fireants';
import {
  choosePlausibleRegistration,
  describeFireantsFailure,
  finalNcc,
  MAX_PLAUSIBLE_ROTATION_DEG,
  parseAffineRotationDeg,
  prepareFireantsInput,
  rotationWarningMessage,
  validateFireantsOutput,
} from './nifti.js';
import { registeredFileName } from './outputs.js';

export { finalNcc };

// The web app's automation operation offers these presets; rigid and affine alone are not exposed.
export const TRANSFORMS = Object.freeze(['greedy', 'syn']);

// The engine requires a limit. A command line run is stopped with Ctrl-C instead, so this only
// catches a stalled module.
const TIMEOUT_MS = 24 * 60 * 60 * 1000;

const require = createRequire(import.meta.url);
const enginePackage = require('@fireants/fireants/package.json');
const engineDirectory = join(dirname(require.resolve('@fireants/fireants/package.json')), 'dist');

export function resolveThreads(value = process.env.SLURM_CPUS_PER_TASK || availableParallelism()) {
  const threads = typeof value === 'string' && /^[1-9]\d*$/.test(value) ? Number(value) : value;
  if (!Number.isSafeInteger(threads) || threads < 1) throw new Error(`Threads must be a positive integer, not "${value}".`);
  return threads;
}

export async function checkInstallation() {
  const support = checkSupport();
  if (!support.threaded) throw new Error(`Threaded WebAssembly is unavailable: ${support.reasons.join('; ')}`);
  for (const name of ['cfireants-mt.wasm', 'cfireants.wasm']) await WebAssembly.compile(await readFile(join(engineDirectory, name)));
  return {
    platform: process.platform,
    arch: process.arch,
    node: process.version,
    executable: process.execPath,
    engine: `@fireants/fireants ${enginePackage.version}`,
    backend: 'cpu',
    threads: resolveThreads(),
  };
}

async function assertNewOutput(directory) {
  let entries;
  try {
    entries = await readdir(directory);
  } catch (error) {
    if (error.code === 'ENOENT') return;
    throw error;
  }
  if (entries.length) throw new Error(`Output directory ${directory} is not empty. Choose a new or empty directory.`);
}

export async function registerImages({ moving, fixed, output, transform = 'greedy', threads, verbose = 1, onLog = () => {} }) {
  if (!moving || !fixed || !output) throw new Error('A moving image, a fixed image and an output directory are required.');
  if (!TRANSFORMS.includes(transform)) throw new Error(`Transform must be ${TRANSFORMS.join(' or ')}, not "${transform}".`);
  const threadCount = resolveThreads(threads);
  const destination = resolve(output);
  await assertNewOutput(destination);
  const [movingRaw, fixedRaw] = await Promise.all([readFile(moving), readFile(fixed)]);
  const movingPrep = await prepareFireantsInput(movingRaw, `The moving image ${basename(moving)}`);
  const fixedPrep = await prepareFireantsInput(fixedRaw, `The fixed image ${basename(fixed)}`);
  const notices = [fixedPrep.notice, movingPrep.notice].filter(Boolean);
  for (const notice of notices) onLog(notice);

  const runOnce = async (initArgs) => {
    const capturedLogs = [];
    try {
      const result = await register(fixedPrep.bytes, movingPrep.bytes, {
        backend: 'cpu',
        transform,
        threads: threadCount,
        worker: false,
        gzip: true,
        // verbose >= 2 logs the physical-space affine matrix so rotation can be checked.
        verbose: Math.max(verbose, 2),
        timeoutMs: TIMEOUT_MS,
        args: initArgs,
        onLog: (line) => {
          capturedLogs.push(line);
          onLog(line);
        },
      });
      return {
        result,
        rotationDeg: parseAffineRotationDeg(result.log),
        ncc: finalNcc(result.log),
        initMode: initArgs[0] === '--no-moments' ? 'no-moments' : 'try-identity',
      };
    } catch (error) {
      throw new Error(describeFireantsFailure(error, capturedLogs), { cause: error });
    }
  };

  let chosen = await runOnce(['--try-identity']);
  let totalElapsedMs = chosen.result.elapsedMs;
  if (chosen.rotationDeg !== null && chosen.rotationDeg > MAX_PLAUSIBLE_ROTATION_DEG) {
    onLog(
      `Affine rotation from scanner position is ${chosen.rotationDeg.toFixed(1)}° (limit ${MAX_PLAUSIBLE_ROTATION_DEG}°); retrying from scanner identity alone (--no-moments).`,
    );
    const retry = await runOnce(['--no-moments']);
    totalElapsedMs += retry.result.elapsedMs;
    const { winner, selected } = choosePlausibleRegistration(chosen, retry);
    chosen = selected;
    if (winner === 'retry') {
      onLog(`Kept scanner-identity retry (--no-moments, rotation ${chosen.rotationDeg.toFixed(1)}°).`);
    }
  }

  await validateFireantsOutput(chosen.result.image);
  const warning = rotationWarningMessage(chosen.rotationDeg);
  if (warning) onLog(warning);
  const name = registeredFileName(basename(moving));
  await mkdir(destination, { recursive: true });
  await writeFile(join(destination, name), new Uint8Array(chosen.result.image));
  return {
    output: destination,
    files: [name],
    transform,
    variant: chosen.result.variant,
    threads: chosen.result.threads,
    engineSeconds: totalElapsedMs / 1000,
    ncc: chosen.ncc,
    initMode: chosen.initMode,
    ...(chosen.rotationDeg !== null ? { rotationDeg: Number(chosen.rotationDeg.toFixed(2)) } : {}),
    ...(notices.length ? { notices } : {}),
    ...(warning ? { warning } : {}),
  };
}
