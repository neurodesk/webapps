import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";

const examples = JSON.parse(readFileSync(new URL("../examples.json", import.meta.url), "utf8"));

test("pinned synthetic GWAS table renders Manhattan & QQ plots, shows rs100751, and downloads CSV", async ({ page }) => {
  const example = examples[0];
  await page.goto("./");
  await page.locator("select[data-neurodesk-example]").selectOption(example.id);
  await expect(page.locator("#fileInfo")).toContainText(example.files[0].name, { timeout: 60000 });
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("GWAS ready · 3,000 SNPs · 8 hits", { timeout: 60000 });

  for (const label of ["QQ Plot", "Top Hits"]) {
    await page.locator("nd-viewer-toolbar").getByRole("button", { name: label, exact: true }).click();
  }
  await expect(page.locator("#report")).toContainText("rs100751");

  const pending = page.waitForEvent("download");
  await page.locator("#resultList .nd-volume-toggle").filter({ hasText: "Top hits (CSV)" }).getByRole("button", { name: "Download", exact: true }).click();
  const dl = await pending;
  const csv = readFileSync(await dl.path(), "utf8");
  expect(csv).toContain("rs100751,2,");
});
