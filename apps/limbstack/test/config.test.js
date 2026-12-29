import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { boneNames } from "@neurodesk/limbstack";
import { MODELS_BY_ID } from "@neurodesk/musclemap/catalog";
import { resolveAcqMatrixOption, selectInitialResultArtifact } from "../src/config.js";

test("selectInitialResultArtifact displays muscle labels overlay first when ROIs exist, else resampled/native FSE", () => {
  const fseNative = { id: "fse-stitched", kind: "base" };
  const fseResampled = { id: "fse-resampled", kind: "base" };
  const labels = { id: "labels", kind: "labels" };
  const bodyMask = { id: "body-mask", kind: "mask" };

  assert.equal(
    selectInitialResultArtifact([fseNative, fseResampled, bodyMask, labels], [{ code: "VL_L" }]),
    labels,
  );
  assert.equal(
    selectInitialResultArtifact([fseNative, fseResampled, bodyMask, labels], []),
    fseResampled,
  );
  assert.equal(
    selectInitialResultArtifact([fseNative, bodyMask], [{ code: "VL_L" }]),
    fseNative,
  );
  assert.equal(selectInitialResultArtifact([], []), null);
});

test("LimbStack anatomy select offers lower leg, thigh/pelvis, and arm/forearm", () => {
  const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");
  const select = html.match(/<select id="bodyPart">([\s\S]*?)<\/select>/)?.[1] ?? "";
  assert.match(select, /value="leg"/);
  assert.match(select, /value="thigh"/);
  assert.match(select, /value="arm"/);
});

test("resolveAcqMatrixOption derives default matrix from overridden bodyPart unless sidecar or explicit acqMatrix is set", () => {
  // Automation overrides bodyPart to thigh on an arm-classified input (stale UI #acqMatrix=192) -> 256
  assert.equal(
    resolveAcqMatrixOption({
      overrideBodyPart: "thigh",
      uiBodyPart: "arm",
      uiAcqMatrix: "192",
      acqMatrixFromSidecar: false,
    }),
    256,
  );

  // Automation overrides bodyPart to arm on a leg-classified input (stale UI #acqMatrix=256) -> 192
  assert.equal(
    resolveAcqMatrixOption({
      overrideBodyPart: "arm",
      uiBodyPart: "leg",
      uiAcqMatrix: "256",
      acqMatrixFromSidecar: false,
    }),
    192,
  );

  // Sidecar AcquisitionMatrixPE is preserved even when bodyPart is overridden
  assert.equal(
    resolveAcqMatrixOption({
      overrideBodyPart: "thigh",
      uiBodyPart: "arm",
      uiAcqMatrix: "320",
      acqMatrixFromSidecar: true,
    }),
    320,
  );

  // Explicit automation/caller acqMatrix always wins
  assert.equal(
    resolveAcqMatrixOption({
      overrideBodyPart: "thigh",
      overrideAcqMatrix: 128,
      uiBodyPart: "arm",
      uiAcqMatrix: "320",
      acqMatrixFromSidecar: true,
    }),
    128,
  );

  // Interactive run without bodyPart override preserves manual UI #acqMatrix edits
  assert.equal(
    resolveAcqMatrixOption({
      uiBodyPart: "arm",
      uiAcqMatrix: "384",
      acqMatrixFromSidecar: false,
    }),
    384,
  );
});

test("the label editor knows the bones of every MuscleMap model on offer", () => {
  const { assets } = JSON.parse(readFileSync(new URL("../../../models/limbstack.manifest.json", import.meta.url), "utf8"));
  for (const { id } of assets) {
    const { labelSpaceId, labelSpace } = MODELS_BY_ID[id];
    const bones = labelSpace.labels.filter(({ value, isMuscle }) => value > 0 && !isMuscle);
    assert.ok(bones.length > 0);
    assert.deepEqual(
      bones.map(({ value }) => [value, boneNames(labelSpaceId).get(value)]),
      bones.map(({ value, name }) => [value, name.replace(/ ([LR])$/, " ($1)")]),
    );
  }
});
