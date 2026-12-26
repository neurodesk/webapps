import assert from 'node:assert/strict';
import test from 'node:test';
import { brainShift, checkFace, faceProblem, measureFace } from '../src/face-check.js';
import { createFaceMask } from '../src/face-mask.js';
import { TEMPLATE_NAME } from '../src/pipeline.js';

const [NX, NY, NZ] = [193, 229, 193];
const ORIGIN = [-96, -132, -78];
const size = NX * NY * NZ;
const kept = createFaceMask().subarray(-size);

// An ellipsoid with a texture of 8 mm cubes that never repeats.
function drawHead(facing = 1) {
  const head = new Float32Array(size);
  for (let i = 0, z = ORIGIN[2]; z < ORIGIN[2] + NZ; z++) {
    for (let y = ORIGIN[1]; y < ORIGIN[1] + NY; y++) {
      for (let x = ORIGIN[0]; x < ORIGIN[0] + NX; x++, i++) {
        const front = facing * (y + 18);
        if ((x / 85) ** 2 + (front / 113) ** 2 + ((z - 5) / 130) ** 2 >= 1) continue;
        const cube = Math.floor(x / 8) * 71 + Math.floor(front / 8) * 113 + Math.floor(z / 8) * 157;
        const noise = Math.sin(cube) * 43758.5453;
        head[i] = 50 + 100 * (noise - Math.floor(noise));
      }
    }
  }
  return head;
}

const template = drawHead();
const everywhere = new Float32Array(size).fill(1);
const remove = (scan) => scan.map((value, i) => (kept[i] ? value : 0));
const problem = (images) => faceProblem(measureFace({ template, kept, inScan: everywhere, ...images }));

test('a head without its face passes', () => {
  assert.equal(problem({ scan: template, result: remove(template) }), null);
});

test('a result that keeps the eyes is refused', () => {
  assert.match(problem({ scan: template, result: template }), /part of the face is left/);
  // One eyeball alone is enough, although it is a small part of the face.
  const oneEye = remove(template).map((value, i) => {
    const [x, y, z] = [i % NX, Math.floor(i / NX) % NY, Math.floor(i / (NX * NY))].map((voxel, axis) => voxel + ORIGIN[axis]);
    return Math.hypot(x - 33, y - 60, z + 38) < 12 ? template[i] : value;
  });
  const measured = measureFace({ template, kept, inScan: everywhere, scan: template, result: oneEye });
  assert.ok(measured.faceLeft < 0.1 && measured.eyesLeft[0] < 0.1 && measured.eyesLeft[1] === 1);
  assert.match(faceProblem(measured), /part of the face is left/);
});

test('a head that faces backwards is refused even where the mask removed everything it covers', () => {
  const scan = drawHead(-1);
  assert.match(problem({ scan, result: remove(scan) }), /does not fit this scan/);
});

test('a scan that ends near the eyes is refused, also when empty slices follow', () => {
  const end = NX * NY * (-38 - 15 - ORIGIN[2]);
  const inScan = everywhere.map((value, i) => (i < end ? 0 : value));
  const scan = template.map((value, i) => (i < end ? 0 : value));
  assert.match(problem({ scan, result: remove(scan), inScan }), /at least 2 cm below both eyes/);
  assert.match(problem({ scan, result: remove(scan) }), /at least 2 cm below both eyes/);
});

test('noise in empty slices is no tissue below the eyes', () => {
  const end = NX * NY * (-38 - 15 - ORIGIN[2]);
  const scan = template.map((value, i) => (i >= end ? value : i % 5 ? 2 : 40));
  assert.match(problem({ scan, result: remove(scan) }), /at least 2 cm below both eyes/);
});

test('a template that lies in front of the brain is refused', () => {
  // The brain of a scan: everything behind a plane at y = 65 mm, and the same 12 mm further back.
  const brain = (front) => Uint8Array.from({ length: size }, (_, i) => (Math.floor(i / NX) % NY <= front - ORIGIN[1] ? 1 : 0));
  const good = measureFace({ template, kept, inScan: everywhere, scan: template, result: remove(template) });
  const verdict = (front, inScan = everywhere) => faceProblem({ ...good, brainShift: brainShift(brain(front), inScan) });
  assert.equal(verdict(65), null);
  assert.match(verdict(53), /the brain is not where the template expects it/);
  assert.match(verdict(65, new Float32Array(size)), /the brain is not where the template expects it/);
});

test('one very negative voxel does not turn empty slices into tissue', () => {
  const end = NX * NY * (-38 - 15 - ORIGIN[2]);
  const scan = template.map((value, i) => (i < end ? 0 : value));
  scan[80 + NX * (125 + NY * 10)] = -1500;
  assert.match(problem({ scan, result: remove(scan) }), /at least 2 cm below both eyes/);
});

test('an eye that moved away from the rest of the head is refused', () => {
  // The part around one eye lies 16 mm further back, as after movement.
  const scan = template.map((value, i) => {
    const x = i % NX;
    if (x < 47 || x > 79 || i < NX * NY * 25) return value;
    return Math.floor(i / NX) % NY + 16 < NY ? template[i + 16 * NX] : 0;
  });
  assert.match(problem({ scan, result: remove(scan) }), /an eye is not where the template expects it/);
});

test('an image that is empty or does not overlap the template is refused', () => {
  assert.match(problem({ scan: template, result: template, inScan: new Float32Array(size) }), /does not fit this scan/);
  assert.match(problem({ scan: new Float32Array(size), result: new Float32Array(size) }), /does not fit this scan/);
});

test('the scan and the result reach the template grid with the registration of the scan', async () => {
  const image = (values) => {
    const bytes = new Uint8Array(352 + 4 * size);
    new DataView(bytes.buffer).setFloat32(108, 352, true);
    bytes.set(new Uint8Array(values.buffer, values.byteOffset, values.byteLength), 352);
    return bytes;
  };
  const files = { 'input.nii': image(template), 'defaced.nii': image(template) };
  const brain = image(Float32Array.from({ length: size }, (_, i) => (Math.floor(i / NX) % NY <= 65 - ORIGIN[1] ? 1 : 0)));
  const niimath = {
    async run(args, { inputs, output }) {
      if (output === 'matrix.json') {
        assert.deepEqual(args, ['input.nii', '-gz', '0', '-allineate', TEMPLATE_NAME, '-savemat', 'matrix.json', 'aligned.nii']);
        return Uint8Array.of(7);
      }
      if (output === 'template.nii') return image(template);
      assert.deepEqual(inputs['matrix.json'], Uint8Array.of(7));
      assert.deepEqual(args.slice(-9), ['-allineate', TEMPLATE_NAME, '-applymat', 'matrix.json', '-final', 'NN', 'aligned.nii', '-odt', 'float']);
      return args.includes('-mul') ? image(everywhere) : inputs[args[0]];
    },
  };
  const options = { input: files['input.nii'], template: Uint8Array.of(1), niimath, findBrain: async () => brain };
  await assert.rejects(checkFace({ ...options, result: files['defaced.nii'] }), /^Error: Not defaced: a part of the face is left\. Nothing was written\./);
  const measured = await checkFace({ ...options, result: image(remove(template)) });
  assert.ok(Math.max(...measured.eyesLeft) < 0.02);
  assert.ok(Math.abs(measured.brainShift) <= 5);
});
