import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { selectInitialResultArtifact } from "../src/config.js";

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
