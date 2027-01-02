import assert from "node:assert/strict";
import test from "node:test";
import { testBrainExtraction } from "../../../test-utils/brain-extraction.mjs";
import { testRegistrationRunner } from "../../../test-utils/registration-runner.mjs";
import { createRegistrationRunner } from "../src/runner.js";
import { extractBrain, strippedName } from "../src/brain-extraction.js";

testBrainExtraction(extractBrain);
testRegistrationRunner(createRegistrationRunner);
testRegistrationRunner(createRegistrationRunner, "affine");

test("createRegistrationRunner forwards log lines before completion and ignores late logs", async () => {
  const started = Promise.withResolvers();
  const worker = { postMessage: started.resolve, terminate() {} };
  const logs = [];
  const runner = createRegistrationRunner({
    createWorker: () => worker,
    onLog: (line) => logs.push(line),
    workerName: "ANTs",
  });
  const job = runner.run(new File(["fixed"], "fixed.nii"), new File(["moving"], "moving.nii"), () => {});
  await started.promise;
  worker.onmessage({ data: { log: "SyN iteration 1" } });
  worker.onmessage({ data: { result: "registered" } });
  worker.onmessage({ data: { log: "late log" } });
  assert.deepEqual(await job, { result: "registered" });
  assert.deepEqual(logs, ["SyN iteration 1"]);
});

test("strippedName inserts _brain before .nii or .nii.gz suffix", () => {
  assert.equal(strippedName("scan.nii.gz"), "scan_brain.nii.gz");
  assert.equal(strippedName("scan.nii"), "scan_brain.nii");
  assert.equal(strippedName("scan"), "scan_brain");
});
