import assert from 'node:assert/strict';
import test from 'node:test';
import { checkFace, faceProblem, measureFace } from '../src/face-check.js';
import { createFaceMask } from '../src/face-mask.js';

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
  // One eye alone is enough.
  const oneEye = remove(template).map((value, i) => (i % NX > 96 ? template[i] : value));
  assert.match(problem({ scan: template, result: oneEye }), /part of the face is left/);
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
  const niimath = {
    async run(args, { inputs, output }) {
      if (output === 'matrix.json') return Uint8Array.of(7);
      if (output === 'template.nii') return image(template);
      assert.deepEqual(inputs['matrix.json'], Uint8Array.of(7));
      return args.includes('-mul') ? image(everywhere) : inputs[args[0]];
    },
  };
  const options = { input: files['input.nii'], template: Uint8Array.of(1), niimath };
  await assert.rejects(checkFace({ ...options, result: files['defaced.nii'] }), /^Error: Not defaced: a part of the face is left\. Nothing was written\./);
  const measured = await checkFace({ ...options, result: image(remove(template)) });
  assert.ok(Math.max(...measured.eyesLeft) < 0.02);
});
