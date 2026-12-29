// Checks for the 64-pixel EMPIAR-10204 tutorial only. These are not general
// quality thresholds for other molecules, pixel sizes or detectors.
import { EXAMPLE_SETTINGS } from '../../../apps/cryo-em/src/example.js';
import { readMrc } from '../../../apps/cryo-em/src/mrc.js';
import { postprocessFsc } from '../../../apps/cryo-em/src/star.js';

// Use the same unflipped Movies/gain.mrc and acquisition settings as the app.
export const tutorialMotion = EXAMPLE_SETTINGS.motioncorr;

// The maps are already aligned and symmetrised in D2. The symmetry axes
// diagonalise the density covariance, in any permutation of X, Y and Z.
export function checkTutorialMap(buffer) {
  const { nx, ny, nz, angpix, stack, data } = readMrc(buffer, 'map.mrc');
  if (stack || nx !== 64 || ny !== nx || nz !== nx || Math.abs(angpix - 3.54) > 0.001) {
    throw new Error('Expected a 64³ tutorial volume at 3.54 Å per voxel');
  }
  const mean = data.reduce((sum, value) => sum + value, 0) / data.length;
  const variance = data.reduce((sum, value) => sum + (value - mean) ** 2, 0) / data.length;
  if (!Number.isFinite(variance) || variance === 0) throw new Error('Invalid or constant map density');
  const threshold = 2 * Math.sqrt(variance);
  let mass = 0;
  const first = [0, 0, 0];
  const second = [0, 0, 0];
  for (let i = 0; i < data.length; i++) {
    const weight = data[i] - threshold;
    if (weight <= 0) continue;
    const xyz = [i % nx, Math.floor(i / nx) % ny, Math.floor(i / (nx * ny))];
    mass += weight;
    for (let axis = 0; axis < 3; axis++) {
      first[axis] += weight * xyz[axis];
      second[axis] += weight * xyz[axis] ** 2;
    }
  }
  if (!mass) throw new Error('No density above the tutorial contour');
  const spreads = second.map((sum, axis) => Math.sqrt(sum / mass - (first[axis] / mass) ** 2));
  const ratio = Math.min(...spreads) / Math.max(...spreads);
  // Failed runs measured 0.19–0.29, recovered runs 0.47–0.50.
  if (!(ratio >= 0.35)) {
    throw new Error(`Flattened tutorial map (short/long RMS spread ${ratio.toFixed(3)}, expected ≥0.35). Check gain orientation and 2D classes.`);
  }
  return ratio;
}

export function checkTutorialFsc(text) {
  const { finalResolution, shells } = postprocessFsc(text);
  if (shells.length !== 33 || !Number.isFinite(finalResolution) || finalResolution < 7.08 - 0.001) {
    throw new Error('Invalid resolution or incomplete 64-pixel tutorial FSC');
  }
  for (const [i, { resolution, fsc, randomised }] of shells.entries()) {
    // RELION writes a small nonzero placeholder frequency for the DC shell.
    if (!Number.isFinite(resolution) || (i > 0 && Math.abs(resolution - i / (64 * 3.54)) > 0.00001)
      || !Number.isFinite(fsc) || !Number.isFinite(randomised) || Math.abs(fsc) > 1.001 || Math.abs(randomised) > 1.001) {
      throw new Error(`Invalid corrected or phase-randomised FSC at shell ${i}`);
    }
  }
  const crossing = shells.findIndex(shell => shell.fsc < 0.143);
  const last = crossing < 0 ? shells.length - 1 : crossing;
  // Require signal through 10 Å, and little residual mask correlation
  // where the curve crosses 0.143 (or at Nyquist for a sampling-limited map).
  if (last < 23 || finalResolution > 10 || Math.abs(shells[last].randomised) >= 0.1) {
    throw new Error(`Poor tutorial FSC at shell ${last}, randomised ${shells[last].randomised}, resolution ${finalResolution} Å`);
  }
  // RELION reports the last shell before the crossing, or Nyquist if
  // signal extends all the way through the sampled band.
  const expected = 1 / shells[crossing < 0 ? last : last - 1].resolution;
  if (Math.abs(finalResolution - expected) > 0.01) {
    throw new Error('Reported resolution disagrees with the corrected FSC');
  }
  return { finalResolution, samplingLimited: crossing < 0, randomised: shells[last].randomised };
}
