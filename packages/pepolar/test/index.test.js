import assert from "node:assert/strict";
import test from "node:test";
import { MAX_THREADS, acqparamsText, peVector, threadCount } from "../src/index.js";

test("peVector maps all six BIDS phase-encoding directions and refuses others", () => {
  assert.deepEqual(peVector("i"), [1, 0, 0]);
  assert.deepEqual(peVector("i-"), [-1, 0, 0]);
  assert.deepEqual(peVector("j"), [0, 1, 0]);
  assert.deepEqual(peVector("j-"), [0, -1, 0]);
  assert.deepEqual(peVector("k"), [0, 0, 1]);
  assert.deepEqual(peVector("k-"), [0, 0, -1]);
  assert.throws(() => peVector("x"), /PhaseEncodingDirection/);
});

test("acqparamsText repeats each series line for its volume count and validates inputs", () => {
  const text = acqparamsText([
    { direction: "j-", readout: 0.035, volumes: 2 },
    { direction: "j", readout: 0.05, volumes: 1 },
  ]);
  assert.equal(text, "0 -1 0 0.035\n0 -1 0 0.035\n0 1 0 0.05\n");
  assert.throws(() => acqparamsText([{ direction: "j", readout: -0.05, volumes: 1 }]), /TotalReadoutTime/);
  assert.throws(() => acqparamsText([{ direction: "j", readout: 0, volumes: 1 }]), /positive TotalReadoutTime/);
  assert.equal(
    acqparamsText([
      { direction: "j-", readout: 0.06, volumes: 1 },
      { direction: "j-", readout: 0, volumes: 1 },
    ]),
    "0 -1 0 0.06\n0 -1 0 0\n",
  );
  assert.throws(() => acqparamsText([{ direction: "j", readout: 0.05, volumes: 0 }]), /at least one volume/);
});

test("threadCount caps at MAX_THREADS when isolated and drops to 1 otherwise", () => {
  assert.equal(threadCount({ isolated: false, hardware: 16 }), 1);
  assert.equal(threadCount({ isolated: true, hardware: 32 }), MAX_THREADS);
  assert.equal(threadCount({ isolated: true, hardware: 4 }), 4);
  assert.equal(threadCount({ isolated: true, hardware: null }), 1);
});
