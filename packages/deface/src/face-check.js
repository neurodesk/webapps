// Checks that a defaced image has no face left. `niimath -deface` also ends without an error when
// the template lands on the wrong part of the head, and then the eyes stay in the image.
//
// `-allineate` finds the registration that `-deface` uses and can save it. The scan and the result
// are brought to the grid of the template with it, so a cropped result needs no extra step.
//
// Ghosts of a head that moved can pull the template away by centimetres and still fit it. So the
// brain that MindGrab finds without a template has to lie where the brain of the template lies.

import { BACK, FIRST, FRONT, STEP } from './brain-outline.js';
import { createFaceMask } from './face-mask.js';
import { TEMPLATE_NAME, inputName } from './pipeline.js';

const [NX, NY, NZ] = [193, 229, 193];
const ORIGIN = [-96, -132, -78];

// Template millimetres: x to the right, y to the front, z up.
const EYES = [[-33, 60, -38], [33, 60, -38]];
const EYE_RADIUS = 12;
// Columns under the centre of each eye, from 18 mm below it to the end of the template.
const BELOW_EYES = 18;
const COLUMN_RADIUS = 5;
// Half the edge of the block around each eye that is fitted on its own.
const EYE_BLOCK = 20;
// The shifts in mm that are tried for that block, and front to back for a single slice.
const steps = (last, step) => Array.from({ length: 2 * Math.floor(last / step) + 1 }, (_, i) => (i - Math.floor(last / step)) * step);
const EYE_SHIFTS = steps(24, 4).flatMap((dz) => steps(24, 4).flatMap((dy) => steps(6, 6).map((dx) => [dx, dy, dz])));
const SLICE_SHIFTS = steps(28, 4).map((dy) => [0, dy, 0]);
// Fewer voxels than this say nothing about the fit.
const MIN_VOXELS = 1000;
const MIN_POINTS = 250;

export const LIMITS = Object.freeze({
  // Mutual information (nats) between the scan and the four intensity classes of the template.
  headAlignment: 0.115,
  // How much better the template fits than one that faces backwards.
  turnedRatio: 1.5,
  faceAlignment: 0.25,
  // How much better the template may fit the block around an eye when it is shifted.
  eyeShiftGain: 1.9,
  // The same for the front of the head in one slice.
  sliceShiftGain: 1.4,
  // How much of the brain in the scan and in the template has to overlap (Dice).
  brainOverlap: 0.91,
  // It has to get at least 1 % smaller when the template is moved up or down by 8 mm.
  brainShiftGain: 0.99,
  // Distance in mm between the front of both.
  brainShift: 8,
  // Part of one slice of the column below each eye that has to be tissue.
  belowEye: 0.5,
  // Largest part of each eye, and of the tissue in front of the face mask, that may be left.
  eyeLeft: 0.25,
  faceLeft: 0.1,
});

const FACE_BACK = 25;
const isFace = (x, z) => Math.abs(x) < 62 && z > -58 && z < 5;
const isEye = ([ex, ey, ez], x, y, z) => (x - ex) ** 2 + (y - ey) ** 2 + (z - ez) ** 2 < EYE_RADIUS ** 2;
const isBelow = ([ex, ey, ez], x, y, z) => Math.abs(x - ex) < COLUMN_RADIUS && Math.abs(y - ey) < COLUMN_RADIUS && z < ez - BELOW_EYES;

function voxels(bytes) {
  const offset = new DataView(bytes.buffer, bytes.byteOffset).getFloat32(108, true);
  const values = new Float32Array(bytes.slice(offset).buffer);
  if (values.length !== NX * NY * NZ) throw new Error('The face check expected an image on the template grid.');
  return values;
}

function percentiles(values, fractions) {
  // A part of a large image is enough.
  const step = Math.ceil(values.length / 500_000);
  const sorted = values.filter((_, i) => i % step === 0).sort();
  return fractions.map((fraction) => sorted[Math.round(fraction * (sorted.length - 1))]);
}

/** The values of the voxels that `at` picks, or all their indices. */
function pick(count, at, values) {
  const picked = values ? new Float32Array(count) : new Uint32Array(count);
  let n = 0;
  for (let i = 0; i < count; i++) if (at(i)) picked[n++] = values ? values[i] : i;
  return picked.subarray(0, n);
}

/** The intensity class (0 to 3) of each template voxel, and of the template turned front to back. */
function templateClasses(template) {
  const count = template.length;
  let highest = 0;
  for (let i = 0; i < count; i++) highest = Math.max(highest, template[i]);
  const tissue = pick(count, (i) => template[i] > 0.1 * highest);
  const [low, middle, high] = percentiles(Float32Array.from(tissue, (i) => template[i]), [0.25, 0.5, 0.75]);
  const classes = new Uint8Array(count);
  for (let i = 0; i < count; i++) classes[i] = (template[i] >= low) + (template[i] >= middle) + (template[i] >= high);
  // Turn the head around the middle of its tissue.
  const rowOf = (i) => Math.floor(i / NX) % NY;
  const rows = tissue.reduce((sum, i) => sum + rowOf(i), 0);
  const twiceMiddle = Math.round((2 * rows) / tissue.length);
  const turned = new Uint8Array(count);
  for (let i = 0; i < count; i++) {
    const from = twiceMiddle - rowOf(i);
    if (from >= 0 && from < NY) turned[i] = classes[i + NX * (from - rowOf(i))];
  }
  return { classes, turned };
}

/** Sort intensities into 32 bins between their 1st and 99th percentile. */
function binned(values) {
  const [low, high] = percentiles(values, [0.01, 0.99]);
  const scale = 32 / Math.max(high - low, 1e-6);
  return Uint8Array.from(values, (value) => Math.min(31, Math.max(0, Math.floor((value - low) * scale))));
}

/** Mutual information in nats between binned intensities and the class of each. */
function mutualInformation(bins, classOf) {
  const count = bins.length;
  const joint = new Float64Array(32 * 4);
  const rows = new Float64Array(32);
  const columns = new Float64Array(4);
  for (let n = 0; n < count; n++) {
    const column = classOf(n);
    joint[4 * bins[n] + column]++;
    rows[bins[n]]++;
    columns[column]++;
  }
  return joint.reduce((sum, seen, j) => (seen
    ? sum + (seen / count) * Math.log((seen * count) / (rows[j >> 2] * columns[j & 3]))
    : sum), 0);
}

/** How well each set of classes explains the scan at the given voxels. */
function alignments(scan, indices, classSets) {
  if (indices.length < MIN_VOXELS) return classSets.map(() => 0);
  const bins = binned(Float32Array.from(indices, (i) => scan[i]));
  return classSets.map((classes) => mutualInformation(bins, (n) => classes[indices[n]]));
}

/**
 * How much better the template fits the scan at the given points ([x, y, z] in voxels) when it is
 * shifted by the best of `shifts`. 1 means that it already lies where it fits best.
 */
function shiftGain(points, shifts, { scan, classes }) {
  if (points.length < MIN_POINTS) return 100;
  const bins = binned(Float32Array.from(points, ([x, y, z]) => scan[x + NX * (y + NY * z)]));
  const within = (value, size) => Math.min(size - 1, Math.max(0, value));
  const shifted = ([dx, dy, dz]) => mutualInformation(bins, (n) => {
    const [x, y, z] = points[n];
    return classes[within(x + dx, NX) + NX * (within(y + dy, NY) + NY * within(z + dz, NZ))];
  });
  return Math.max(...shifts.map(shifted)) / Math.max(shifted([0, 0, 0]), 1e-6);
}

/** Every `step`-th voxel of a box that the scan covers. `box` holds the first and last voxel along each axis. */
function pointsIn([[x0, x1], [y0, y1], [z0, z1]], step, inScan) {
  const points = [];
  for (let z = z0; z <= z1; z += step) {
    for (let y = y0; y <= y1; y += step) {
      for (let x = x0; x <= x1; x += step) if (inScan[x + NX * (y + NY * z)] === 1) points.push([x, y, z]);
    }
  }
  return points;
}

/**
 * Movement can take an eye away from where the registration of the whole head expects it:
 * fit the block around it on its own, up to 24 mm away.
 */
function eyeShiftGain(centre, scans) {
  const box = centre.map((mm, axis) => [mm - ORIGIN[axis] - EYE_BLOCK, mm - ORIGIN[axis] + EYE_BLOCK]);
  box[2][0] = Math.max(2, box[2][0]);
  return shiftGain(pointsIn(box, 2, scans.inScan), EYE_SHIFTS, scans);
}

/** Movement can also displace a few slices, even one at a time: fit the front of the head in each slice through the eyes. */
function sliceShiftGain(scans) {
  let worst = 0;
  for (let mm = EYES[0][2] - EYE_RADIUS; mm <= EYES[0][2] + EYE_RADIUS; mm++) {
    const z = mm - ORIGIN[2];
    worst = Math.max(worst, shiftGain(pointsIn([[20, NX - 20], [-ORIGIN[1], NY - 1], [z, z]], 3, scans.inScan), SLICE_SHIFTS, scans));
  }
  return worst;
}

/**
 * Measure how well the template fits the scan and what is left of the face.
 * All arguments are voxels on the template grid; `inScan` is 1 inside the scan's field of view.
 */
export function measureFace({ scan, result, inScan, template, kept }) {
  const count = scan.length;
  const values = pick(count, (i) => inScan[i] === 1, scan);
  if (!values.length) return { headAlignment: 0, turnedRatio: 0, faceAlignment: 0, eyeShiftGains: [100, 100], sliceShiftGain: 100, eyesLeft: [0, 0], faceLeft: 0, reachesBelowEyes: false };
  // Not from the lowest value: one very negative voxel would turn empty slices into tissue.
  const [dark, bright] = percentiles(values, [0.01, 0.99]);
  const lowest = values.reduce((a, b) => (b < a ? b : a), Infinity);
  const isTissue = (value) => value > dark + 0.1 * (bright - dark) && value !== 0;
  const eyes = EYES.map(() => ({ all: 0, left: 0, below: new Uint32Array(NZ) }));
  const front = { all: 0, left: 0 };
  const inFace = new Uint8Array(count);
  for (let i = 0; i < count; i++) {
    const y = ORIGIN[1] + (Math.floor(i / NX) % NY);
    // The face, the eyes and the columns below them all lie in front of this.
    if (y <= FACE_BACK || inScan[i] !== 1) continue;
    const x = ORIGIN[0] + (i % NX);
    const z = ORIGIN[2] + Math.floor(i / (NX * NY));
    // Removed voxels get the lowest value of the scan or 0, so these say nothing.
    const known = scan[i] > lowest && scan[i] !== 0;
    const left = known && result[i] === scan[i];
    for (let n = 0; n < 2; n++) {
      if (known && isEye(EYES[n], x, y, z)) {
        eyes[n].all++;
        if (left) eyes[n].left++;
      }
      if (isTissue(scan[i]) && isBelow(EYES[n], x, y, z)) eyes[n].below[z - ORIGIN[2]]++;
    }
    if (!isFace(x, z)) continue;
    inFace[i] = 1;
    if (!kept[i] && isTissue(scan[i])) {
      front.all++;
      if (left) front.left++;
    }
  }
  const { classes, turned } = templateClasses(template);
  const [headAlignment, turnedAlignment] = alignments(scan, pick(count, (i) => inScan[i] === 1 && kept[i]), [classes, turned]);
  const [faceAlignment] = alignments(scan, pick(count, (i) => inFace[i]), [classes]);
  const slice = (2 * COLUMN_RADIUS - 1) ** 2;
  const part = ({ all, left }) => left / Math.max(all, 1);
  return {
    headAlignment,
    turnedRatio: headAlignment / Math.max(turnedAlignment, 1e-6),
    faceAlignment,
    eyeShiftGains: EYES.map((centre) => eyeShiftGain(centre, { scan, inScan, classes })),
    sliceShiftGain: sliceShiftGain({ scan, inScan, classes }),
    eyesLeft: eyes.map(part),
    faceLeft: part(front),
    reachesBelowEyes: eyes.every(({ below }) => Math.max(...below) >= LIMITS.belowEye * slice),
  };
}

/**
 * Compare a brain mask with the brain of the template, in columns from back to front.
 * - `brainOverlap` is their Dice coefficient inside the scan.
 * - `brainShiftGain` is how much larger it gets when the template is moved up or down by 8 mm. It gets
 *   smaller (below 1) for a brain that lies within 4 mm of the right height.
 * - `brainShift` is how far (in mm) the front of the brain lies before (+) or behind (-) that of the
 *   template: the median over the forehead columns that the scan covers.
 * Both arguments are on the template grid.
 */
export function brainFit(brain, inScan) {
  const overlap = (up) => {
    let both = 0;
    let sum = 0;
    // Over the whole grid: a brain that lies too high or too low also ends outside that of the template.
    for (let z = FIRST.z % STEP; z < NZ; z += STEP) {
      const j = (z - up - FIRST.z) / STEP;
      for (let x = FIRST.x % STEP; x < NX; x += STEP) {
        const i = (x - FIRST.x) / STEP;
        const front = FRONT[j]?.[i] ?? -1;
        const column = x + NX * NY * z;
        for (let y = 0; y < NY; y++) {
          if (inScan[column + NX * y] !== 1) continue;
          const found = brain[column + NX * y] > 0;
          const expected = front >= 0 && y >= BACK[j][i] && y <= front;
          both += found && expected;
          sum += found + expected;
        }
      }
    }
    return (2 * both) / Math.max(sum, 1);
  };
  const shifts = [];
  FRONT.forEach((row, j) => row.forEach((front, i) => {
    const x = FIRST.x + STEP * i;
    const z = FIRST.z + STEP * j;
    if (front < 0 || Math.abs(ORIGIN[0] + x) > 32 || Math.abs(ORIGIN[2] + z) > 36) return;
    const column = x + NX * NY * z;
    if (inScan[column + NX * front] !== 1) return;
    let last = NY - 1;
    while (last >= 0 && !(brain[column + NX * last] > 0)) last--;
    shifts.push(last - front);
  }));
  const brainOverlap = overlap(0);
  return {
    brainOverlap,
    brainShiftGain: Math.max(overlap(-8), overlap(8)) / Math.max(brainOverlap, 1e-6),
    brainShift: shifts.length < 30 ? -100 : shifts.sort((a, b) => a - b)[shifts.length >> 1],
  };
}

/** Why the measured result cannot be trusted, or null. */
export function faceProblem({ headAlignment, turnedRatio, faceAlignment, eyeShiftGains, sliceShiftGain: sliceGain, eyesLeft, faceLeft, reachesBelowEyes, brainOverlap = 1, brainShiftGain = 0, brainShift = 0 }) {
  if (headAlignment < LIMITS.headAlignment || turnedRatio < LIMITS.turnedRatio) return 'the template does not fit this scan';
  if (!reachesBelowEyes) return 'the scan has to reach at least 2 cm below both eyes, otherwise the face cannot be found reliably';
  if (faceAlignment < LIMITS.faceAlignment) return 'the template does not fit the face';
  if (Math.max(...eyeShiftGains) > LIMITS.eyeShiftGain) return 'an eye is not where the template expects it, for example after movement';
  if (sliceGain > LIMITS.sliceShiftGain) return 'a slice through the eyes is not where the template expects it, for example after movement';
  if (brainOverlap < LIMITS.brainOverlap || brainShiftGain > LIMITS.brainShiftGain || Math.abs(brainShift) > LIMITS.brainShift) {
    return 'the brain is not where the template expects it, for example after movement';
  }
  if (Math.max(...eyesLeft) > LIMITS.eyeLeft || faceLeft > LIMITS.faceLeft) return 'a part of the face is left';
  return null;
}

/**
 * Throws unless the face is gone from `result`, the defaced `input`. Returns the measurements.
 *
 * @param {object} options
 * @param {Uint8Array} options.input
 * @param {Uint8Array} options.result
 * @param {Uint8Array} options.template
 * @param {() => Promise<Uint8Array>} options.findBrain a brain mask of the scan, on any grid
 * @param {{ run(args: string[], files: { inputs: Record<string, Uint8Array>, output: string }): Promise<Uint8Array> }} options.niimath
 */
export async function checkFace({ input, result, template, niimath, findBrain }) {
  const image = inputName(input);
  const matrix = await niimath.run(
    [image, '-gz', '0', '-allineate', TEMPLATE_NAME, '-savemat', 'matrix.json', 'aligned.nii'],
    { inputs: { [image]: input, [TEMPLATE_NAME]: template }, output: 'matrix.json' },
  );
  const onTemplate = async (name, bytes, operations = []) => voxels(await niimath.run(
    [name, '-gz', '0', ...operations, '-allineate', TEMPLATE_NAME, '-applymat', 'matrix.json', '-final', 'NN', 'aligned.nii', '-odt', 'float'],
    { inputs: { [name]: bytes, [TEMPLATE_NAME]: template, 'matrix.json': matrix }, output: 'aligned.nii' },
  ));
  const refuse = (measured) => {
    const problem = faceProblem(measured);
    if (problem) throw new Error(`Not defaced: ${problem}. Nothing was written. Face check: ${JSON.stringify(measured)}`);
  };
  const inScan = await onTemplate(image, input, ['-mul', '0', '-add', '1']);
  const measured = measureFace({
    scan: await onTemplate(image, input),
    result: await onTemplate('defaced.nii', result),
    inScan,
    template: voxels(await niimath.run([TEMPLATE_NAME, '-gz', '0', 'template.nii', '-odt', 'float'], { inputs: { [TEMPLATE_NAME]: template }, output: 'template.nii' })),
    kept: createFaceMask().subarray(-NX * NY * NZ),
  });
  // MindGrab takes longer than all the rest, so it only runs for a result that is good so far.
  refuse(measured);
  Object.assign(measured, brainFit(await onTemplate('brain.nii', await findBrain()), inScan));
  refuse(measured);
  return measured;
}
