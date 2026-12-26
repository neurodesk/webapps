import assert from "node:assert/strict";
import { test } from "node:test";
import { applyLoadedEchoes, applyMask, createSessionState, formatFileSummary, formatMs, groupEchoes, parseEchoTimes } from "../src/inputs.js";

const file = (name, text = "") => ({ name, text: async () => text });

test("sidecars give echo times and order", async () => {
  const files = [
    file("e3_bold.nii.gz"), file("e1_bold.nii.gz"), file("e2_bold.nii.gz"),
    file("e1_bold.json", '{"EchoTime": 0.0152}'), file("e2_bold.json", '{"EchoTime": 0.03532}'),
    file("e3_bold.json", '{"EchoTime": 0.05542}'), file("events.tsv"),
  ];
  const { echoes, echoTimes, ignored } = await groupEchoes(files);
  assert.deepEqual(echoes.map((e) => e.file.name), ["e1_bold.nii.gz", "e2_bold.nii.gz", "e3_bold.nii.gz"]);
  assert.equal(echoTimes, "15.2 35.32 55.42");
  assert.deepEqual(ignored, ["events.tsv"]);
});

test("without sidecars echoes sort by name and need typed times", async () => {
  const { echoes, echoTimes } = await groupEchoes([file("echo-10.nii"), file("echo-2.nii")]);
  assert.deepEqual(echoes.map((e) => e.file.name), ["echo-2.nii", "echo-10.nii"]);
  assert.equal(echoTimes, "");
});

test("echo-time field", () => {
  assert.deepEqual(parseEchoTimes("15.2, 35.32 55.42", 3), [15.2, 35.32, 55.42]);
  assert.throws(() => parseEchoTimes("15 30", 3), /Give 3 echo times/);
  assert.throws(() => parseEchoTimes("30 15", 2), /increase/);
  assert.throws(() => parseEchoTimes("15 x", 2), /positive/);
  assert.equal(formatMs(0.03532), "35.32");
});

test("a confounds TSV is the regressors; events are ignored", async () => {
  const echo = [file("e1.nii.gz"), file("e2.nii.gz"), file("e3.nii.gz")];
  const pick = async (...names) => (await groupEchoes([...echo, ...names.map((n) => file(n))])).regressors?.name ?? null;
  assert.equal(await pick("sub-01_events.tsv", "sub-01_desc-confounds_timeseries.tsv", "other.tsv"), "sub-01_desc-confounds_timeseries.tsv");
  assert.equal(await pick("events.tsv", "motion.tsv"), "motion.tsv");
  assert.equal(await pick("a.tsv", "b.tsv"), null);
  assert.equal(await pick("sub-01_task-motor_events.tsv"), null);
});

test("sidecar EchoTime written in milliseconds (>= 1) is interpreted as milliseconds with a warning", async () => {
  const msFiles = [
    file("e1_bold.nii.gz"), file("e2_bold.nii.gz"), file("e3_bold.nii.gz"), file("e4_bold.nii.gz"),
    file("e1_bold.json", '{"EchoTime": 12}'), file("e2_bold.json", '{"EchoTime": 28}'),
    file("e3_bold.json", '{"EchoTime": 44}'), file("e4_bold.json", '{"EchoTime": 60}'),
  ];
  const ms = await groupEchoes(msFiles);
  assert.equal(ms.echoTimes, "12 28 44 60");
  assert.match(ms.echoTimeWarning, /interpreted as milliseconds/);

  const mixedFiles = [
    file("echo-1_bold.nii.gz"), file("echo-2_bold.nii.gz"), file("echo-3_bold.nii.gz"), file("echo-4_bold.nii.gz"),
    file("echo-1_bold.json", '{"EchoTime": 12}'), file("echo-2_bold.json", '{"EchoTime": 28}'),
    file("echo-3_bold.json", '{"EchoTime": 44}'), file("echo-4_bold.json", '{"EchoTime": 0.06}'),
  ];
  const mixed = await groupEchoes(mixedFiles);
  assert.equal(mixed.echoTimes, "");
  assert.match(mixed.echoTimeWarning, /mix seconds and milliseconds/);
  assert.deepEqual(
    mixed.echoes.map((e) => e.file.name),
    ["echo-1_bold.nii.gz", "echo-2_bold.nii.gz", "echo-3_bold.nii.gz", "echo-4_bold.nii.gz"],
  );
});

test("loading new echoes clears an older mask, preserves a mask selected during import, and shows active masks in the summary", async () => {
  const scanA = await groupEchoes([file("a1.nii.gz"), file("a2.nii.gz"), file("a3.nii.gz")]);
  const scanB = await groupEchoes([file("b1.nii.gz"), file("b2.nii.gz"), file("b3.nii.gz")]);
  const scanC = await groupEchoes([file("c1.nii.gz"), file("c2.nii.gz"), file("c3.nii.gz")]);

  let session = createSessionState();
  session = applyLoadedEchoes(session, scanA).state;
  session = applyMask(session, file("mask_A.nii.gz"));
  assert.equal(session.mask?.name, "mask_A.nii.gz");
  assert.match(formatFileSummary(session), /mask mask_A\.nii\.gz/);

  // Loading scan B clears scan A's mask when no new mask was chosen during import.
  const bStartVersion = session.maskVersion;
  const loadedB = applyLoadedEchoes(session, scanB, { maskVersionAtStart: bStartVersion });
  assert.equal(loadedB.clearedMask, true);
  session = loadedB.state;
  assert.equal(session.mask, null);
  assert.doesNotMatch(formatFileSummary(session), /mask/);
  assert.deepEqual(session.echoes.map((e) => e.file.name), ["b1.nii.gz", "b2.nii.gz", "b3.nii.gz"]);

  // Selecting mask_C while scan C is still importing must be preserved when scan C commits.
  const cStartVersion = session.maskVersion;
  session = applyMask(session, file("mask_C.nii.gz"));
  const loadedC = applyLoadedEchoes(session, scanC, { maskVersionAtStart: cStartVersion });
  assert.equal(loadedC.clearedMask, false);
  session = loadedC.state;
  assert.equal(session.mask?.name, "mask_C.nii.gz");
  assert.match(formatFileSummary(session), /mask mask_C\.nii\.gz/);
});
