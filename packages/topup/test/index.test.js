import assert from "node:assert/strict";
import test from "node:test";
import { acqparamsText, cropVolumes, evenPadding, padVolumes, peVector } from "../src/index.js";

test("acqparamsText writes one FSL line per volume in input order", () => {
  const text = acqparamsText([
    { direction: "j-", readout: 0.0632499, volumes: 2 },
    { direction: "j", readout: 0.05, volumes: 1 },
  ]);
  assert.equal(text, "0 -1 0 0.0632499\n0 -1 0 0.0632499\n0 1 0 0.05\n");
});

test("peVector accepts i and j axes and rejects k", () => {
  assert.deepEqual(peVector("i-"), [-1, 0, 0]);
  assert.throws(() => peVector("k"), /along i or j/);
  assert.throws(() => acqparamsText([{ direction: "j", readout: 0, volumes: 1 }]), /TotalReadoutTime/);
});

test("evenPadding pads odd axes by one voxel", () => {
  assert.deepEqual(evenPadding([116, 116, 81]), [0, 0, 1]);
  assert.deepEqual(evenPadding([5, 6, 7, 3]), [1, 0, 1]);
});

test("padVolumes repeats the last slice and cropVolumes undoes it", () => {
  const dims = [3, 2, 1];
  const data = Float32Array.from({ length: 12 }, (_, k) => k);
  const padded = padVolumes(data, dims, 2, [1, 0, 1]);
  assert.equal(padded.length, 4 * 2 * 2 * 2);
  // Volume 0, z = 0, y = 0: 0 1 2 2; z = 1 repeats z = 0.
  assert.deepEqual([...padded.subarray(0, 4)], [0, 1, 2, 2]);
  assert.deepEqual([...padded.subarray(8, 12)], [0, 1, 2, 2]);
  assert.deepEqual([...cropVolumes(padded, [4, 2, 2], dims, 2)], [...data]);
});
