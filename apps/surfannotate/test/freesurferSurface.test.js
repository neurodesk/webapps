import test from 'node:test';
import assert from 'node:assert/strict';

import { isFreeSurferTriangle, readFreeSurferSurface } from '../src/io/freesurferSurface.js';
import { niivueTranslation } from '../src/io/geometryOffset.js';

function makeFreeSurferTriangle(coords, faces, { footer = '' } = {}) {
  const creator = new TextEncoder().encode('created by test\n\n');
  const footerBytes = footer ? new TextEncoder().encode(footer) : new Uint8Array(0);
  const headerLen = 3 + creator.length + 8;
  const bodyLen = coords.length * 4 + faces.length * 4;
  const total = headerLen + bodyLen + footerBytes.length;
  const buffer = new ArrayBuffer(total);
  const bytes = new Uint8Array(buffer);
  const view = new DataView(buffer);

  bytes[0] = 0xff;
  bytes[1] = 0xff;
  bytes[2] = 0xfe;
  bytes.set(creator, 3);
  let offset = 3 + creator.length;
  view.setUint32(offset, coords.length / 3, false);
  offset += 4;
  view.setUint32(offset, faces.length / 3, false);
  offset += 4;
  for (let i = 0; i < coords.length; i++) {
    view.setFloat32(offset, coords[i], false);
    offset += 4;
  }
  for (let i = 0; i < faces.length; i++) {
    view.setUint32(offset, faces[i], false);
    offset += 4;
  }
  if (footerBytes.length) {
    bytes.set(footerBytes, offset);
  }
  return buffer;
}

test('FreeSurfer triangle surfaces without a volume-geometry footer load cleanly', () => {
  const coords = [0, 0, 0, 10, 0, 0, 0, 10, 0, 0, 0, 10];
  const faces = [0, 1, 2, 0, 2, 3];
  const buffer = makeFreeSurferTriangle(coords, faces);
  assert.ok(isFreeSurferTriangle(buffer));

  const parsed = readFreeSurferSurface(buffer);
  assert.equal(parsed.positions.length, 12);
  assert.equal(parsed.indices.length, 6);
  assert.deepEqual([...parsed.positions], coords);
  assert.deepEqual([...parsed.indices], faces);
  assert.deepEqual(niivueTranslation(buffer), [0, 0, 0]);
});

test('FreeSurfer triangle surfaces with a volume-geometry footer apply cras matching geometryOffset', () => {
  const coords = [1, 2, 3, 4, 5, 6, 7, 8, 9];
  const faces = [0, 1, 2];
  // Tag 20 (TAG_OLD_USEREALRAS / volume geometry block) as big-endian uint32 followed by text footer.
  const tag = String.fromCharCode(0, 0, 0, 20);
  const footerText = 'valid = 1\ncras   = -2.5 1.25 4.0\n';
  const buffer = makeFreeSurferTriangle(coords, faces, { footer: tag + footerText });

  const parsed = readFreeSurferSurface(buffer);
  const offset = niivueTranslation(buffer);
  assert.deepEqual(offset, [-2.5, 1.25, 4.0]);
  assert.deepEqual([...parsed.positions], [
    1 - 2.5, 2 + 1.25, 3 + 4.0,
    4 - 2.5, 5 + 1.25, 6 + 4.0,
    7 - 2.5, 8 + 1.25, 9 + 4.0
  ]);
});

test('truncated FreeSurfer surfaces fail with a readable error', () => {
  const coords = [0, 0, 0, 1, 0, 0, 0, 1, 0];
  const faces = [0, 1, 2];
  const full = makeFreeSurferTriangle(coords, faces);
  assert.throws(() => readFreeSurferSurface(full.slice(0, full.byteLength - 4)), /shorter than/);
  assert.ok(!isFreeSurferTriangle(new ArrayBuffer(16)));
});
