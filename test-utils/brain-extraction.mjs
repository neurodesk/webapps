import assert from "node:assert/strict";
import { test } from "node:test";

// Each registration app supplies its own adapter between a dropped File and MindGrab.
export function testBrainExtraction(extractBrain) {
  test("MindGrab receives the scan and returns the extracted bytes with the original NIfTI suffix", async () => {
    for (const suffix of [".nii", ".nii.gz"]) {
      const file = new File([Uint8Array.of(1, 2)], "T1_head" + suffix);
      const messages = [];
      const result = await extractBrain({
        file,
        assetPath: "/registration/brainchop/",
        onLog: (message) => messages.push(message),
        segmenter: async (input, options) => {
          assert.deepEqual(new Uint8Array(input), Uint8Array.of(1, 2));
          assert.equal(options.model, "mindgrab");
          assert.equal(options.assetPath, "/registration/brainchop/");
          options.onLog("Mask applied");
          // Only the view belongs in the output, even if the backing buffer is larger.
          return { image: Uint8Array.of(9, 3, 4, 9).subarray(1, 3), backend: "webgpu" };
        },
      });
      assert.deepEqual(messages, ["Mask applied"]);
      assert.equal(result.backend, "webgpu");
      assert.equal(result.file.name, "T1_head_brain" + suffix);
      assert.deepEqual(new Uint8Array(await result.file.arrayBuffer()), Uint8Array.of(3, 4));
    }
  });

  test("a MindGrab response without an image cannot become a registration input", async () => {
    await assert.rejects(extractBrain({
      file: new File([Uint8Array.of(1, 2)], "T1_head.nii.gz"),
      assetPath: "/brainchop/",
      segmenter: async () => ({ backend: "webgpu" }),
    }), /did not return a brain-extracted image/);
  });
}
