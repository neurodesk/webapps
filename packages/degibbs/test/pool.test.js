// The pool in Node: fake workers run the real module and answer out of order.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { correctVolumes } from "../src/pool.js";
import { loadDegibbs } from "../src/wasm.js";

Object.defineProperty(navigator, "hardwareConcurrency", { value: 5 }); // four workers on any machine
const { degibbs } = await loadDegibbs(readFileSync(new URL("../src/degibbs.wasm", import.meta.url)));
const dims = [16, 12, 2];
const frames = 9;
const axes = [0, 2];
const voxels = dims[0] * dims[1] * dims[2];
const data = Float32Array.from({ length: voxels * frames }, (_, i) => ((i % 16) > 5 && (i % 16) < 11 ? 100 : (i * 7919) % 13));

function pool(reply) {
  const workers = [];
  const spawn = () => {
    const worker = {
      handled: 0,
      terminated: false,
      postMessage(message, transfer) {
        const copy = structuredClone(message, { transfer });
        worker.handled++;
        setTimeout(() => {
          worker.onmessage?.({ data: reply(copy) });
        }, copy.id === 0 ? 20 : 1);
      },
      terminate() {
        worker.terminated = true;
      },
    };
    workers.push(worker);
    return worker;
  };
  return { spawn, workers };
}
const correct = (message) => ({ id: message.id, data: degibbs(message.data, message.dims, 1, { axes: message.axes }) });

test("the workers' result equals one call on the whole series bit for bit", async () => {
  const { spawn, workers } = pool(correct);
  const seen = [];
  const out = await correctVolumes({ data, dims, frames, axes, spawn, onProgress: (fraction) => seen.push(fraction) });
  assert.deepEqual(out, degibbs(data, dims, frames, { axes }));
  assert.equal(workers.reduce((sum, worker) => sum + worker.handled, 0), frames);
  assert.ok(workers.every((worker) => worker.terminated));
  assert.equal(seen.at(-1), 1);
});

test("a failed volume, a refused worker or a cancel rejects and stops every worker", async () => {
  const failing = pool((message) => (message.id === 2 ? { id: 2, error: "bad volume" } : correct(message)));
  await assert.rejects(correctVolumes({ data, dims, frames, axes, spawn: failing.spawn }), /bad volume/);
  assert.ok(failing.workers.every((worker) => worker.terminated));

  const refused = pool(correct);
  const spawnOnce = () => {
    if (refused.workers.length) throw new Error("no more workers");
    return refused.spawn();
  };
  await assert.rejects(correctVolumes({ data, dims, frames, axes, spawn: spawnOnce }), /no more workers/);
  assert.ok(refused.workers.every((worker) => worker.terminated));

  const cancelled = pool(correct);
  const controller = new AbortController();
  const run = correctVolumes({ data, dims, frames, axes, spawn: cancelled.spawn, signal: controller.signal });
  controller.abort();
  await assert.rejects(run, { name: "AbortError" });
  assert.ok(cancelled.workers.every((worker) => worker.terminated));
});

test("a progress report that throws or cancels ends the correction", async () => {
  const throwing = pool(correct);
  const onProgress = () => {
    throw new Error("no display");
  };
  await assert.rejects(correctVolumes({ data, dims, frames, axes, spawn: throwing.spawn, onProgress }), /no display/);
  assert.ok(throwing.workers.every((worker) => worker.terminated));

  const { spawn, workers } = pool(correct);
  const controller = new AbortController();
  let reports = 0;
  const cancel = () => {
    reports++;
    controller.abort();
  };
  await assert.rejects(correctVolumes({ data, dims, frames, axes, spawn, signal: controller.signal, onProgress: cancel }), { name: "AbortError" });
  await new Promise((resolve) => setTimeout(resolve, 40)); // the other workers answer after the cancel
  assert.equal(reports, 1);
  assert.ok(workers.every((worker) => worker.handled === 1));
});

test("a series that does not fill its volumes is refused", async () => {
  const { spawn } = pool(correct);
  await assert.rejects(correctVolumes({ data, dims, frames: frames - 1, axes, spawn }), /Expected 3072 voxels, received 3456/);
  await assert.rejects(correctVolumes({ data: new Float32Array(0), dims, frames: 0, axes, spawn }), /no volumes/);
});

test("a worker that crashes or never starts ends the correction, a slow volume does not", async () => {
  const never = () => {
    const { spawn, workers } = pool(correct);
    return { workers, spawn: () => Object.assign(spawn(), { postMessage() {} }) };
  };
  const silent = never();
  await assert.rejects(correctVolumes({ data, dims, frames, axes, spawn: silent.spawn, startTimeoutMs: 20 }), /did not start/);
  assert.equal(silent.workers.length, 4);
  assert.ok(silent.workers.every((worker) => worker.terminated));

  const crashing = never();
  const crashed = correctVolumes({ data, dims, frames, axes, spawn: crashing.spawn });
  const event = new Event("error", { cancelable: true });
  crashing.workers[1].onerror(event);
  await assert.rejects(crashed, /worker failed/);
  assert.ok(event.defaultPrevented, "the error must not reach the worker that runs the pool");
  assert.ok(crashing.workers.every((worker) => worker.terminated));

  const slow = pool(correct);
  const run = correctVolumes({ data, dims, frames, axes, spawn: slow.spawn, startTimeoutMs: 10 }); // volume 0 takes 20 ms
  for (const worker of slow.workers) worker.onmessage({ data: { ready: true } });
  assert.deepEqual(await run, degibbs(data, dims, frames, { axes }));
});
