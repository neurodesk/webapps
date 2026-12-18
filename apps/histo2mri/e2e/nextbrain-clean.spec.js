import { expect, test } from "@playwright/test";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { registerNextBrainSection, upload } from "./nextbrain-browser.mjs";
import reference from "./nextbrain-reference.json" with { type: "json" };

const fixtures = process.env.HISTO2MRI_CLEAN_FIXTURES;
test.skip(!fixtures, "Provision the pinned NextBrain data with scripts/e2e-test-data.mjs.");
test.use({ serviceWorkers: "block" });

test("the clean-MRI workflow preserves the pre-Stage-5B transform grid byte for byte", async ({ page, context }) => {
  test.setTimeout(300000);
  const preprocessingRequests = [];
  context.on("request", request => {
    if (/mri-preprocess|n4-bias|synthseg|\.onnx/i.test(request.url())) preprocessingRequests.push(request.url());
  });
  await page.goto("/");
  await upload(page, "mri", join(fixtures, "sub-NBEX919_T1w.nii.gz"));
  await upload(page, "brainMask", join(fixtures, "sub-NBEX919_desc-brain_mask.nii.gz"));
  await expect(page.locator("#preprocessMri")).not.toBeChecked();
  const grid = await registerNextBrainSection(page, fixtures);
  expect(createHash("sha256").update(grid).digest("hex")).toBe(reference.cleanGridSha256);
  expect(preprocessingRequests).toEqual([]);
});
