import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import { buildBamAndBaiBytes } from "@neurodesk/genomics-core/indexed";
import { download } from "../../../test-utils/analysis-workflow.mjs";
import { verifyOffline } from "../test/offline.mjs";

test("the public example produces the reference tables, plot and summary", async ({ page }) => {
  test.setTimeout(240000);
  await page.goto("./");
  await verifyOffline(page, { download: selector => download(page, selector) });
});

test("synthetic BAM shows immediate preview and refreshes PNG and summary when depthScale changes", async ({ page }) => {
  const { bamBytes } = buildBamAndBaiBytes(
    [{ name: "chr1", length: 2000 }],
    [
      { name: "base_1", refId: 0, pos: 0, mapq: 60, flag: 0, cigar: [[0, 200]], seq: "A".repeat(200) },
      ...Array.from({ length: 30 }, (_, i) => ({
        name: `spike_${i}`,
        refId: 0,
        pos: 500,
        mapq: 60,
        flag: 0,
        cigar: [[0, 100]],
        seq: "C".repeat(100),
      })),
    ],
  );

  await page.goto("./");
  await page.locator("#datasetInput").setInputFiles({
    name: "skewed.bam",
    mimeType: "application/octet-stream",
    buffer: Buffer.from(bamBytes),
  });

  await expect(page.locator("#emptyState")).toBeHidden();
  await expect(page.locator("#report")).toBeVisible();
  await expect(page.locator("#report")).toContainText("chr1");

  await page.locator("#depthScale").selectOption("linear");
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("Coverage ready", { timeout: 60000 });

  const linearDl = page.waitForEvent("download");
  await page.locator("#resultList .nd-volume-toggle").filter({ hasText: "Coverage plot (PNG)" }).getByRole("button", { name: "Download", exact: true }).click();
  const linearPng = readFileSync(await (await linearDl).path());
  expect(linearPng.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");

  await page.locator("nd-viewer-toolbar").getByRole("button", { name: "Breadth Curve", exact: true }).click();
  await page.locator("#depthScale").selectOption("log");

  await expect.poll(async () => {
    const logDl = page.waitForEvent("download");
    await page.locator("#resultList .nd-volume-toggle").filter({ hasText: "Coverage plot (PNG)" }).getByRole("button", { name: "Download", exact: true }).click();
    const logPng = readFileSync(await (await logDl).path());
    return !logPng.equals(linearPng);
  }, { timeout: 10000 }).toBe(true);

  const summaryDl = page.waitForEvent("download");
  await page.locator("#resultList .nd-volume-toggle").filter({ hasText: "Summary report (JSON)" }).getByRole("button", { name: "Download", exact: true }).click();
  const summary = JSON.parse(readFileSync(await (await summaryDl).path(), "utf8"));
  expect(summary.parameters.depthScale).toBe("log");
});
