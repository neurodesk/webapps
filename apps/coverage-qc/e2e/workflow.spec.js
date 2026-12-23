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
  await page.evaluate(() => {
    const sel = document.getElementById("depthScale");
    window.__depthScaleDisabledTransitions = [];
    const obs = new MutationObserver(() => {
      window.__depthScaleDisabledTransitions.push(Boolean(sel.disabled));
    });
    obs.observe(sel, { attributes: true, attributeFilter: ["disabled"] });
    window.__depthScaleObserver = obs;
  });
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("Coverage ready", { timeout: 60000 });
  await expect(page.locator("#depthScale")).toBeEnabled();

  const transitions = await page.evaluate(() => {
    window.__depthScaleObserver?.disconnect();
    return window.__depthScaleDisabledTransitions;
  });
  expect(transitions[0]).toBe(true);
  expect(transitions[transitions.length - 1]).toBe(false);

  const linearDl = page.waitForEvent("download");
  await page.locator("#resultList .nd-volume-toggle").filter({ hasText: "Coverage plot (PNG)" }).getByRole("button", { name: "Download", exact: true }).click();
  const linearPng = readFileSync(await (await linearDl).path());
  expect(linearPng.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");

  const linearSummaryDl = page.waitForEvent("download");
  await page.locator("#resultList .nd-volume-toggle").filter({ hasText: "Summary report (JSON)" }).getByRole("button", { name: "Download", exact: true }).click();
  const linearSummary = JSON.parse(readFileSync(await (await linearSummaryDl).path(), "utf8"));
  expect(linearSummary.parameters.depthScale).toBe("linear");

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

  // Programmatic depthScale mutation during an active run reconciles PNG and JSON atomically once complete.
  await page.locator("#depthScale").selectOption("linear");
  await expect.poll(async () => {
    const dl = page.waitForEvent("download");
    await page.locator("#resultList .nd-volume-toggle").filter({ hasText: "Summary report (JSON)" }).getByRole("button", { name: "Download", exact: true }).click();
    return JSON.parse(readFileSync(await (await dl).path(), "utf8")).parameters.depthScale;
  }, { timeout: 10000 }).toBe("linear");

  await page.evaluate(() => {
    const sel = document.getElementById("depthScale");
    window.__midRunDepthScaleMutated = false;
    const obs = new MutationObserver(() => {
      if (sel.disabled && !window.__midRunDepthScaleMutated) {
        window.__midRunDepthScaleMutated = true;
        sel.value = "log";
        sel.dispatchEvent(new Event("change", { bubbles: true }));
        obs.disconnect();
      }
    });
    obs.observe(sel, { attributes: true, attributeFilter: ["disabled"] });
  });
  await page.locator("#runButton").click();
  await expect.poll(() => page.evaluate(() => window.__midRunDepthScaleMutated), { timeout: 10000 }).toBe(true);
  await expect(page.locator("#depthScale")).toBeEnabled({ timeout: 60000 });
  await expect(page.locator("#statusText")).toContainText("Coverage ready", { timeout: 60000 });

  await expect.poll(async () => {
    const pngDl = page.waitForEvent("download");
    await page.locator("#resultList .nd-volume-toggle").filter({ hasText: "Coverage plot (PNG)" }).getByRole("button", { name: "Download", exact: true }).click();
    const reconciledPng = readFileSync(await (await pngDl).path());
    const jsonDl = page.waitForEvent("download");
    await page.locator("#resultList .nd-volume-toggle").filter({ hasText: "Summary report (JSON)" }).getByRole("button", { name: "Download", exact: true }).click();
    const reconciledSummary = JSON.parse(readFileSync(await (await jsonDl).path(), "utf8"));
    return reconciledSummary.parameters.depthScale === "log" && !reconciledPng.equals(linearPng);
  }, { timeout: 10000 }).toBe(true);
});
