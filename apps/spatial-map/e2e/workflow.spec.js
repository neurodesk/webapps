import { test } from "@playwright/test";
import { download } from "../../../test-utils/analysis-workflow.mjs";
import { verifyOffline } from "../test/offline.mjs";

test("the public example produces the reference tables, plot and summary", async ({ page }) => {
  test.setTimeout(240000);
  await page.goto("./");
  await verifyOffline(page, { download: selector => download(page, selector) });
});
