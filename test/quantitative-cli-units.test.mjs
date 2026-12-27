import assert from "node:assert/strict";
import test from "node:test";
import { nii } from "../test-utils/analysis-volume.mjs";

const readers = [
  "asl-perfusion", "b1-b0-mapping", "cartilage-t1rho", "cest-mri", "dce-mri",
  "dixon-fat", "dsc-mri", "ivim-dki", "microct-bone", "mt-mri", "myelin-water",
  "pc-flow", "pet-kinetics", "r2star-iron", "t1-mapping", "t2-mapping",
];

for (const name of readers) {
  test(name + " CLI warns only when assuming spatial units", async (t) => {
    const { readNifti4d } = await import("../packages/" + name + "/src/nifti-node.js");
    const bytes = new Uint8Array(await nii([1, 2])[0].arrayBuffer());
    const warn = t.mock.method(console, "warn", () => {});
    bytes[123] = 10; // seconds and millimetres
    const coded = readNifti4d(bytes);
    assert.equal(warn.mock.callCount(), 0);
    for (const code of [0, 8]) {
      bytes[123] = code;
      const assumed = readNifti4d(bytes, { allowUnitless: true });
      assert.deepEqual(assumed.pixDims, coded.pixDims);
      assert.deepEqual(assumed.data, coded.data);
      assert.match(warn.mock.calls.at(-1)?.arguments[0] ?? "", /assumed millimetres/);
    }
    assert.equal(warn.mock.callCount(), 2);
  });
}
