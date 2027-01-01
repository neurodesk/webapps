import assert from "node:assert/strict";
import test from "node:test";
import { testRegistrationRunner } from "../../../test-utils/registration-runner.mjs";
import { createRegistrationRunner } from "../src/registration-runner.js";

testRegistrationRunner(createRegistrationRunner);

test("ANTs log messages can precede the result, and late messages are ignored", async () => {
  const started = Promise.withResolvers();
  const worker = { postMessage: started.resolve, terminate() {} };
  const logs = [];
  const runner = createRegistrationRunner({ createWorker: () => worker, onLog: (line) => logs.push(line) });
  const job = runner.run(new File(["fixed"], "fixed.nii"), new File(["moving"], "moving.nii"), () => {});
  await started.promise;
  worker.onmessage({ data: { log: "SyN iteration 1" } });
  worker.onmessage({ data: { result: "registered" } });
  worker.onmessage({ data: { log: "late log" } });
  assert.deepEqual(await job, { result: "registered" });
  assert.deepEqual(logs, ["SyN iteration 1"]);
});
