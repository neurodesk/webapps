/**
 * Build ANTs 2.6.2 WASM rigid registration argument arrays.
 * Uses float precision (--float 1) and deterministic seed (--random-seed) as required
 * by @neurodesk/registration's 3D float32 WASM kernel.
 */

export const REGISTRATION_PRESETS = {
  standard: {
    id: 'standard',
    label: 'Standard (1000×500×250×0)',
    convergence: '[1000x500x250x0,1e-6,10]',
    shrinkFactors: '8x4x2x1',
    smoothingSigmas: '3x2x1x0',
  },
  fast: {
    id: 'fast',
    label: 'Fast (200×100×50×0)',
    convergence: '[200x100x50x0,1e-6,10]',
    shrinkFactors: '8x4x2x1',
    smoothingSigmas: '3x2x1x0',
  },
};

export const PET_REGISTRATION_PRESETS = {
  standard: {
    id: 'standard',
    label: 'Standard PET (1000×500×250×100)',
    convergence: '[1000x500x250x100,1e-6,10]',
    shrinkFactors: '8x4x2x1',
    smoothingSigmas: '3x2x1x0',
  },
  fast: {
    id: 'fast',
    label: 'Fast PET (200×100×50×20)',
    convergence: '[200x100x50x20,1e-6,10]',
    shrinkFactors: '8x4x2x1',
    smoothingSigmas: '3x2x1x0',
  },
};

export function buildMriRigidArgs({
  fixedPath,
  movingPath,
  prefix,
  outPath,
  preset = 'standard',
  seed = 42,
}) {
  if (!Number.isSafeInteger(seed) || seed < 1) {
    throw new Error('Registration seed must be a positive integer.');
  }
  const schedule = REGISTRATION_PRESETS[preset] || REGISTRATION_PRESETS.standard;
  return [
    '--dimensionality', '3',
    '--float', '1',
    '--random-seed', String(seed),
    '--interpolation', 'Linear',
    '--use-histogram-matching', '1',
    '--winsorize-image-intensities', '[0.005,0.995]',
    '--initial-moving-transform', `[${fixedPath},${movingPath},1]`,
    '--transform', 'Rigid[0.1]',
    '--metric', `MI[${fixedPath},${movingPath},1,32,Regular,0.25]`,
    '--convergence', schedule.convergence,
    '--shrink-factors', schedule.shrinkFactors,
    '--smoothing-sigmas', `${schedule.smoothingSigmas}vox`,
    '--output', `[${prefix},${outPath}]`,
    '--verbose', '1',
  ];
}

export function buildPetRigidArgs({
  fixedPath,
  movingPath,
  normalisedMovingPath,
  fixedMaskPath,
  movingMaskPath,
  prefix,
  outPath,
  preset = 'standard',
  seed = 42,
}) {
  if (!Number.isSafeInteger(seed) || seed < 1) {
    throw new Error('Registration seed must be a positive integer.');
  }
  const schedule = PET_REGISTRATION_PRESETS[preset] || PET_REGISTRATION_PRESETS.standard;
  const initMoving = normalisedMovingPath || movingPath;
  const args = [
    '-d', '3',
    '--float', '1',
    '--random-seed', String(seed),
    '-o', `[${prefix},${outPath}]`,
    '-r', `[${fixedPath},${initMoving},1]`,
    '-m', `MI[${fixedPath},${movingPath},1,32,Regular,0.25]`,
    '-t', 'Rigid[0.1]',
    '-c', schedule.convergence,
    '-s', `${schedule.smoothingSigmas}mm`,
    '-f', schedule.shrinkFactors,
    '-u', '1',
    '-v', '1',
  ];
  if (fixedMaskPath && movingMaskPath) {
    args.push('-x', `[${fixedMaskPath},${movingMaskPath}]`);
  }
  return args;
}
