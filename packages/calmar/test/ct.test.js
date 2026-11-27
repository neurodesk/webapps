import assert from 'node:assert/strict';
import test from 'node:test';
import {
  CT_BRAIN_RANGE,
  CT_MODEL_WINDOW,
  ctModelInput,
  hounsfieldEvidence,
  toHounsfield,
  trimBrainMaskByHounsfield,
  windowHounsfield
} from '../src/ct.js';

// A head phantom in Hounsfield units: air, a skull shell, brain with a CSF
// space, a calcification and a dense clot. Values are textbook HU, not fitted.
const N = 48;
const dims = [N, N, N];
const at = (x, y, z) => x + N * (y + N * z);
function phantom() {
  const hu = new Float32Array(N ** 3).fill(-1000);
  const brain = new Uint8Array(N ** 3);
  const skull = new Uint8Array(N ** 3);
  const c = (N - 1) / 2;
  for (let z = 0; z < N; z++) for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) {
    const r = Math.hypot(x - c, y - c, z - c);
    const i = at(x, y, z);
    if (r <= 16) { hu[i] = 34; brain[i] = 1; }
    else if (r <= 19) { hu[i] = 900; skull[i] = 1; }
    else if (r <= 21) hu[i] = 20; // scalp
  }
  for (let z = 22; z <= 25; z++) for (let y = 22; y <= 25; y++) for (let x = 20; x <= 27; x++) hu[at(x, y, z)] = 8; // ventricle
  for (let z = 23; z <= 24; z++) for (let y = 28; y <= 29; y++) for (let x = 23; x <= 24; x++) hu[at(x, y, z)] = 260; // calcification
  for (let z = 30; z <= 32; z++) for (let y = 18; y <= 20; y++) for (let x = 30; x <= 32; x++) hu[at(x, y, z)] = 75; // clot
  return { hu, brain, skull };
}

test('Hounsfield evidence recognises a head CT and refuses other intensity scales', () => {
  const { hu } = phantom();
  const ct = hounsfieldEvidence(hu);
  assert.equal(ct.kind, 'hounsfield');
  assert.equal(ct.offset, 0);
  assert.ok(ct.air > 0.3 && ct.softTissue > 0.1 && ct.bone > 0.05, JSON.stringify(ct));

  // The same scan with the DICOM rescale intercept lost: stored value = HU + 1024.
  const stored = hu.map(v => v + 1024);
  const lost = hounsfieldEvidence(stored);
  assert.equal(lost.kind, 'offset-1024');
  assert.equal(lost.offset, 1024);

  // A T1-like image: non-negative, arbitrary units, no physical scale.
  const t1 = hu.map(v => (v === 34 ? 600 : v === 8 ? 150 : v === 900 ? 60 : v === 20 ? 800 : 0));
  assert.equal(hounsfieldEvidence(t1).kind, 'unknown');
  // An intensity-normalised image in [0, 1].
  assert.equal(hounsfieldEvidence(hu.map(v => (v + 1000) / 1900)).kind, 'unknown');

  // A skull-stripped CT has no air and no bone, only soft tissue above zero background.
  const { brain } = phantom();
  const stripped = hu.map((v, i) => (brain[i] ? v : 0));
  assert.equal(hounsfieldEvidence(stripped).kind, 'unknown', 'a stripped CT cannot be told from an MRI by its values');
});

test('the model window clips to soft tissue and leaves the input untouched', () => {
  const { hu } = phantom();
  const before = hu.slice();
  const windowed = windowHounsfield(hu);
  assert.deepEqual(hu, before);
  assert.equal(windowed.reduce((a, b) => Math.min(a, b)), CT_MODEL_WINDOW.lo);
  assert.equal(windowed.reduce((a, b) => Math.max(a, b)), CT_MODEL_WINDOW.hi);
  const c = (N - 1) / 2 | 0;
  assert.equal(windowed[at(c, c, 20)], 34, 'brain keeps its value');
  assert.equal(windowed[at(22, 23, 23)], 8, 'CSF keeps its value');
  assert.equal(windowed[at(31, 19, 31)], 75, 'a clot stays inside the window');
  assert.equal(windowed[at(0, 0, 0)], 0, 'air is clipped up');
  assert.equal(windowed[at(c, c + 18, c)], 100, 'bone is clipped down');
  assert.deepEqual([...new Set(windowHounsfield(hu, { lo: 0, hi: 80 }))].sort((a, b) => a - b), [0, 8, 20, 34, 75, 80]);
  assert.throws(() => windowHounsfield(hu, { lo: 50, hi: 50 }), /hi above lo/);
});

test('a brain mask that leaks into skull and air is trimmed back to brain, keeping enclosed dense tissue', () => {
  const { hu, brain, skull } = phantom();
  // What SynthStrip tends to return on CT: brain plus inner skull, plus a detached blob in air.
  const leaky = new Uint8Array(N ** 3);
  for (let i = 0; i < leaky.length; i++) leaky[i] = brain[i] || skull[i] ? 1 : 0;
  for (let z = 2; z <= 4; z++) for (let y = 2; y <= 4; y++) for (let x = 2; x <= 4; x++) leaky[at(x, y, z)] = 1;
  const input = leaky.slice();
  const { mask, before, after, removed } = trimBrainMaskByHounsfield(leaky, hu, dims);
  assert.deepEqual(leaky, input, 'the input mask is not modified');
  assert.deepEqual(mask, brain, 'exactly the brain remains');
  const brainVoxels = brain.reduce((s, v) => s + v, 0);
  assert.equal(after, brainVoxels);
  assert.equal(before - after, removed);
  assert.equal(removed, skull.reduce((s, v) => s + v, 0) + 27);
  assert.equal(mask[at(23, 28, 23)], 1, 'the calcification (260 HU) is inside the brain and stays');
  assert.equal(mask[at(31, 19, 31)], 1, 'the clot stays');
  assert.equal(mask[at(22, 23, 23)], 1, 'CSF stays');

  // Dense tissue at the surface is not enclosed, so it goes: that is the skull case.
  assert.ok(CT_BRAIN_RANGE.hi < 260);
  // The mask never grows beyond what it was given.
  const partial = brain.map((v, i) => (v && i % 2 ? 1 : 0));
  const trimmedPartial = trimBrainMaskByHounsfield(partial, hu, dims).mask;
  for (let i = 0; i < partial.length; i++) assert.ok(trimmedPartial[i] <= partial[i]);
  // Nothing in range: an empty mask, not an exception.
  const none = trimBrainMaskByHounsfield(skull, hu, dims);
  assert.equal(none.after, 0);
  assert.throws(() => trimBrainMaskByHounsfield(new Uint8Array(8), hu, dims), /same grid/);
});

test('a CT is turned into Hounsfield units and masked to the brain for the lesion model', () => {
  const { hu, brain } = phantom();
  const direct = toHounsfield(Int16Array.from(hu));
  assert.equal(direct.evidence.kind, 'hounsfield');
  assert.deepEqual(direct.hu, hu);
  // The rescale intercept was lost: the offset is removed and reported.
  const shifted = toHounsfield(Int16Array.from(hu, (v) => v + 1024));
  assert.equal(shifted.evidence.offset, 1024);
  assert.deepEqual(shifted.hu, hu);
  // An MRI-like intensity scale is refused, not windowed.
  assert.throws(() => toHounsfield(Float32Array.from(hu, (v) => (v + 1000) / 4)), /not in Hounsfield units/);

  const windowed = windowHounsfield(hu);
  const input = ctModelInput(windowed, brain);
  let outside = 0;
  for (let i = 0; i < input.length; i++) {
    if (brain[i]) assert.equal(input[i], windowed[i]);
    else outside = Math.max(outside, input[i]);
  }
  assert.equal(outside, CT_MODEL_WINDOW.lo, 'skull and scalp are gone from the model input');
  assert.equal(input[at(31, 19, 31)], 75, 'the clot keeps its units');
  assert.throws(() => ctModelInput(windowed, new Uint8Array(8)), /same grid/);
});
